// Photon-specific operations stay on OpenClaw's message tool, so the host
// retains delivery, conversation-read, and cross-context authorization gates.
import { randomUUID } from "node:crypto";
import { assertPhotonWrite } from "./api.js";
import { SendMessageInputSchema, UpdateSpaceInputSchema, } from "@photon-ai/api/2026-07-01";
import { jsonResult, readStringParam, readStringArrayParam, } from "openclaw/plugin-sdk/channel-actions";
import { loadPhotonMedia, preparePhotonText, recordPhotonOutboundActivity, sendMessagePhoton, withPhotonClient, } from "./send.js";
import { normalizePhotonMessagingTarget } from "./normalize.js";
import { resolvePhotonAccount } from "./types.js";
import { photonMediaMaxBytes } from "./media.js";
export async function handlePhotonAction(ctx) {
    const { action, params, accountId, cfg } = ctx;
    // Newer hosts supply cancellation; the minimum host still supplies custody.
    const abortSignal = ctx
        .abortSignal;
    const guard = abortSignal || ctx.assertDirectAdapterHandoff
        ? {
            signal: abortSignal,
            assertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,
        }
        : undefined;
    const guardArgs = guard ? [guard] : [];
    const assertWrite = () => assertPhotonWrite(guard);
    if (ctx.dryRun)
        return jsonResult({ ok: true, dryRun: true, action });
    const account = resolvePhotonAccount({ cfg, accountId });
    if (!account.configured)
        throw new Error("Photon needs projectId and apiKey");
    const to = normalizePhotonMessagingTarget(readStringParam(params, "to") ??
        readStringParam(params, "target") ??
        ctx.toolContext?.currentMessagingTarget ??
        ctx.toolContext?.currentChannelId ??
        "") ?? "";
    const info = readStringParam(params, "photonInfo") ?? "space";
    const operation = readStringParam(params, "photonOperation") ?? "space";
    const accountOperation = action === "channel-info" && info === "lines";
    if (!to && !accountOperation)
        throw new Error("Photon needs a phone, iMessage email, or space:pho_spc_... target");
    if (action === "channel-edit" &&
        ctx.senderIsOwner !== true &&
        !ctx.gatewayClientScopes?.includes("operator.admin")) {
        throw new Error("Photon background/notification management requires an owner or operator.admin requester");
    }
    const text = readStringParam(params, "message") ?? readStringParam(params, "text") ?? "";
    // Supported hosts validate generic text before invoking the native-send hook.
    if (action === "send" && params.photonContent && !text.trim())
        throw new Error("Photon native sends require nonempty message fallback text");
    const messageId = () => readStringParam(params, "messageId") ??
        readStringParam(params, "pollId") ??
        String(ctx.toolContext?.currentMessageId ?? "");
    const requiredMessageId = () => {
        const id = messageId();
        if (!id)
            throw new Error(`Photon ${action} requires messageId`);
        return id;
    };
    if (["reply", "sendWithEffect", "sendAttachment"].includes(action)) {
        const sendEffect = readStringParam(params, "effect") ?? readStringParam(params, "effectId");
        if (action === "sendWithEffect" && !sendEffect)
            throw new Error("Photon sendWithEffect requires effect");
        const sent = await sendMessagePhoton(to, text, {
            cfg: cfg,
            accountId: account.accountId,
            replyToId: action === "reply"
                ? requiredMessageId()
                : readStringParam(params, "replyTo"),
            sendEffect,
            mediaUrl: readStringParam(params, "media") ?? readStringParam(params, "filePath"),
            audioAsVoice: params.asVoice === true,
            mediaAccess: ctx.mediaAccess,
            mediaLocalRoots: ctx.mediaLocalRoots,
            mediaReadFile: ctx.mediaReadFile,
            signal: abortSignal,
            assertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,
        });
        return jsonResult({ ok: true, ...sent });
    }
    return await withPhotonClient(account, async (client) => {
        if (action === "channel-info" && info === "lines") {
            const resources = await client.api.photon.projects.platforms.listResources({
                path: { projectId: account.projectId },
                query: { pageToken: readStringParam(params, "photonPageToken") },
            });
            return jsonResult({
                ...resources,
                resources: resources.resources.filter((resource) => resource.abilities.includes("imessage")),
            });
        }
        const conversation = await client.conversationFor(to);
        const api = client.api;
        const path = { projectId: account.projectId };
        const query = { actorId: conversation.agentUserId };
        const headers = { idempotencyKey: `openclaw-action:${randomUUID()}` };
        if (action === "channel-info" && info !== "space") {
            if (info === "locations")
                return jsonResult(await api.photon.projects.listSpaceLocations({
                    path: { ...path, spaceId: conversation.spaceId },
                    query,
                }));
            if (info !== "focus" && info !== "location")
                throw new Error("Unknown Photon channel-info query");
            const peer = await api.peerInConversation(conversation, readStringParam(params, "photonUserId"));
            const args = { path: { ...path, userId: peer.id }, query };
            return jsonResult(info === "location"
                ? await api.photon.projects.getUserLocation(args)
                : await api.photon.projects.getUserNotificationStatus(args));
        }
        if (action === "channel-edit" && operation !== "space") {
            if (operation === "mark-read") {
                await api.markRead(conversation.spaceId, undefined, guard);
                return jsonResult({ ok: true, status: "accepted" });
            }
            if (operation !== "notify")
                throw new Error("Unknown Photon channel-edit operation");
            const id = requiredMessageId();
            const message = await api.messageInConversation(conversation, id);
            if (message.sentBy.platform !== "imessage" ||
                message.sentBy.id !== conversation.agentUserId ||
                message.space.platform !== "imessage" ||
                message.space.kind !== "direct")
                throw new Error("Notify Anyway requires this line's outgoing message in a direct conversation");
            assertWrite();
            await api.photon.projects.notifyMessage({
                path: { ...path, messageId: id },
                headers,
            });
            return jsonResult({
                ok: true,
                status: "accepted",
                messageId: id,
                notificationConfirmed: false,
            });
        }
        const result = (sent) => {
            recordPhotonOutboundActivity(account.accountId);
            return jsonResult({
                ok: true,
                status: "dispatched",
                messageId: sent.id,
                conversationId: conversation.spaceId,
                target: to,
            });
        };
        const send = async (content, parentMessageId) => result(await api.sendContent(conversation, content, {
            ...guard,
            parentMessageId,
        }));
        if (action === "send") {
            const body = SendMessageInputSchema.parse({
                path,
                body: {
                    spaceId: conversation.spaceId,
                    senderId: conversation.agentUserId,
                    content: params.photonContent ?? {
                        type: "text",
                        format: readStringParam(params, "photonFormat") ?? "plain",
                        text,
                    },
                    ...(params.photonImessage ? { imessage: params.photonImessage } : {}),
                    ...(readStringParam(params, "replyTo")
                        ? { parentMessageId: readStringParam(params, "replyTo") }
                        : {}),
                },
            }).body;
            return result(await api.sendContent(conversation, body.content, {
                ...guard,
                parentMessageId: body.parentMessageId,
                imessage: body.imessage,
            }));
        }
        if (action === "read") {
            const rawLimit = params.limit ?? 20;
            if (typeof rawLimit !== "number" ||
                !Number.isInteger(rawLimit) ||
                rawLimit < 1 ||
                rawLimit > 200)
                throw new Error("Photon read limit must be 1–200");
            if (params.before || params.after || params.around)
                throw new Error("Photon history uses photonPageToken, not before/after/around");
            const page = await api.photon.projects.listMessages({
                path,
                query: {
                    spaceId: conversation.spaceId,
                    perspectiveUserId: conversation.agentUserId,
                    pageSize: rawLimit,
                    pageToken: readStringParam(params, "photonPageToken"),
                },
            });
            return jsonResult(page);
        }
        if (action === "react") {
            const id = requiredMessageId();
            const original = await api.messageInConversation(conversation, id);
            if (params.remove === true) {
                // Deleting the parent would unsend a message. Removal instead needs
                // the id of the agent's own reaction, returned by the initial react.
                if (original.content.type !== "reaction" ||
                    original.sentBy.platform !== "imessage" ||
                    original.sentBy.kind !== "agent" ||
                    original.sentBy.id !== conversation.agentUserId) {
                    throw new Error("Photon reaction removal requires the reaction's messageId, not its parent's id");
                }
                await api.deleteMessage(conversation, id, ...guardArgs);
                return jsonResult({ ok: true, status: "accepted", removed: id });
            }
            const reaction = readStringParam(params, "emoji", { required: true });
            return await send({ type: "reaction", kind: "emoji", reaction }, id);
        }
        if (action === "edit") {
            const append = readStringArrayParam(params, "photonPollAddOptions");
            if (!text && !params.photonContent && !append?.length)
                throw new Error("Photon edit needs message text or photonContent");
            let content = params.photonContent ?? {
                type: "text",
                format: readStringParam(params, "photonFormat") ?? "plain",
                text: readStringParam(params, "photonFormat")
                    ? text
                    : preparePhotonText(text, cfg, account.accountId),
            };
            if (append?.length) {
                if (params.photonContent || text)
                    throw new Error("Append poll options separately from replacement content");
                const poll = await api.messageInConversation(conversation, requiredMessageId());
                if (poll.content.type !== "poll")
                    throw new Error("photonPollAddOptions requires a poll messageId");
                const options = [
                    ...poll.content.options.map(({ id, text }) => ({ id, text })),
                    ...append.map((text) => ({ text: text.trim() })),
                ];
                if (options.length > 12 || options.some((option) => !option.text))
                    throw new Error("A Photon poll needs at most 12 nonempty choices");
                content = { type: "poll", options };
            }
            // The versioned SDK validates UpdateContent at the request boundary.
            const { UpdateMessageInputSchema } = await import("@photon-ai/api/2026-07-01");
            const body = UpdateMessageInputSchema.parse({
                path: { ...path, messageId: requiredMessageId() },
                body: { content },
            }).body;
            await api.updateMessage(conversation, requiredMessageId(), body.content, ...guardArgs);
            return jsonResult({
                ok: true,
                status: "accepted",
                messageId: requiredMessageId(),
            });
        }
        if (action === "delete" || action === "unsend") {
            await api.deleteMessage(conversation, requiredMessageId(), ...guardArgs);
            return jsonResult({
                ok: true,
                status: "accepted",
                messageId: requiredMessageId(),
            });
        }
        if (action === "poll") {
            if (params.pollMulti === true || params.pollAnonymous === true)
                throw new Error("iMessage manages poll selection and anonymity; Photon cannot set them");
            const options = readStringArrayParam(params, "pollOption", {
                required: true,
            });
            if (options.length < 2 ||
                options.length > 12 ||
                options.some((option) => !option.trim()))
                throw new Error("Photon polls need 2–12 non-empty choices");
            const question = readStringParam(params, "pollQuestion");
            if (question)
                await client.sendText(to, question, ...guardArgs);
            return await send({
                type: "poll",
                options: options.map((option) => ({ text: option })),
            });
        }
        if (action === "poll-vote") {
            const id = requiredMessageId();
            const poll = await api.messageInConversation(conversation, id);
            if (poll.content.type !== "poll")
                throw new Error("Photon poll-vote needs a poll messageId");
            const options = poll.content.options;
            let optionIds = readStringArrayParam(params, "pollOptionIds") ?? [];
            const optionId = readStringParam(params, "pollOptionId");
            if (optionId)
                optionIds = [optionId];
            if (params.pollOptionIndex !== undefined) {
                const index = params.pollOptionIndex;
                if (typeof index !== "number" ||
                    !Number.isInteger(index) ||
                    index < 1 ||
                    index > options.length)
                    throw new Error("Invalid Photon pollOptionIndex (1-based)");
                const selected = options[index - 1].id;
                if (!selected)
                    throw new Error("Photon poll option has no ID yet");
                optionIds = [selected];
            }
            if (!optionIds.length ||
                optionIds.some((id) => !options.some((option) => option.id === id)))
                throw new Error("Choose option IDs from this Photon poll");
            return await send({ type: "poll.vote", optionIds }, id);
        }
        if (action === "sticker" || action === "upload-file") {
            const mediaUrl = readStringParam(params, "media") ?? readStringParam(params, "filePath");
            if (!mediaUrl)
                throw new Error(`Photon ${action} needs media`);
            const file = await loadPhotonMedia(mediaUrl, {
                cfg: cfg,
                mediaAccess: ctx.mediaAccess,
                mediaLocalRoots: ctx.mediaLocalRoots,
                mediaReadFile: ctx.mediaReadFile,
            }, photonMediaMaxBytes(cfg, account.accountId, action === "upload-file" ? 100_000_000 : 10_000_000));
            const attachmentId = await api.upload(file, guard);
            if (action === "upload-file")
                return jsonResult({ ok: true, attachmentId });
            return await send({ type: "sticker", attachmentId }, readStringParam(params, "replyTo"));
        }
        if (action === "channel-info")
            return jsonResult(await api.photon.projects.getSpace({
                path: { ...path, spaceId: conversation.spaceId },
            }));
        if (action === "channel-edit") {
            const body = UpdateSpaceInputSchema.parse({
                path: { ...path, spaceId: conversation.spaceId },
                body: params.photonSpaceUpdate,
            }).body;
            if (Object.keys(body).length !== 1 || !("background" in body))
                throw new Error("Free-plan Photon administration supports one background change per request");
            assertWrite();
            await api.photon.projects.updateSpace({
                path: { ...path, spaceId: conversation.spaceId },
                query,
                headers,
                body,
            });
            return jsonResult({ ok: true, status: "accepted" });
        }
        throw new Error(`Unsupported Photon action: ${action}`);
    });
}
