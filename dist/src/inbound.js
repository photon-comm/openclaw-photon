// Photon plugin module implements inbound behavior.
import { buildChannelInboundEventContext, createChannelInboundEnvelopeBuilderAsync, toInboundMediaFacts, resolveInboundMentionDecision, } from "openclaw/plugin-sdk/channel-inbound";
import { createChannelIngressResolver, defineStableChannelIngressIdentity, resolveChannelImplicitMentions, } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { createChannelPairingController } from "openclaw/plugin-sdk/channel-pairing";
import { bindIngressLifecycleToReplyOptions } from "openclaw/plugin-sdk/channel-outbound";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-local-roots";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import { describePhotonError, isPhotonParentNotTargetableError, } from "./api.js";
import { getActivePhotonClient } from "./client.js";
import { normalizePhotonAllowEntry, normalizePhotonSenderId, } from "./normalize.js";
import { getPhotonRuntime } from "./runtime.js";
import { sendMessagePhoton } from "./send.js";
const CHANNEL_ID = "photon";
const photonIngressIdentity = defineStableChannelIngressIdentity({
    key: "photon-phone",
    normalizeEntry: (raw) => normalizePhotonAllowEntry(raw) || null,
    normalizeSubject: (raw) => normalizePhotonSenderId(raw) || null,
    sensitivity: "pii",
    entryIdPrefix: "photon-entry",
    isWildcardEntry: (entry) => normalizePhotonAllowEntry(entry) === "*",
});
async function deliverPhotonReply(params) {
    const text = params.payload.text?.trim() ?? "";
    const mediaUrls = normalizeStringEntries(params.payload.mediaUrls ??
        (params.payload.mediaUrl ? [params.payload.mediaUrl] : []));
    if (!text && mediaUrls.length === 0) {
        return;
    }
    const send = async (body, options) => {
        params.abortSignal?.throwIfAborted();
        options = {
            ...options,
            ...(params.abortSignal ? { signal: params.abortSignal } : {}),
        };
        try {
            await params.sendMessage(params.target, body, options);
        }
        catch (err) {
            // Photon exposes SMS/RCS as platform=imessage but rejects its quoted
            // parent. Only this definite rejection permits a single unquoted retry.
            if (!params.allowUnquotedFallback ||
                !options.replyToId ||
                !isPhotonParentNotTargetableError(err))
                throw err;
            await params.sendMessage(params.target, body, {
                ...options,
                replyToId: undefined,
            });
        }
    };
    // First media carries the text as its caption (sent as a bubble after the
    // image); remaining media and text-only replies send alone.
    if (mediaUrls.length > 0) {
        for (const [index, mediaUrl] of mediaUrls.entries()) {
            await send(index === 0 ? text : "", {
                cfg: params.cfg,
                accountId: params.accountId,
                mediaUrl,
                audioAsVoice: params.payload.audioAsVoice,
                // Voice messages cannot carry a quoted parent, even an explicit one.
                replyToId: params.payload.audioAsVoice
                    ? undefined
                    : params.payload.replyToId,
                mediaLocalRoots: params.mediaLocalRoots,
            });
        }
    }
    else {
        await send(text, {
            cfg: params.cfg,
            accountId: params.accountId,
            replyToId: params.payload.replyToId,
        });
    }
    params.statusSink?.({ lastOutboundAt: Date.now() });
}
function joinBody(parts) {
    return parts.filter(Boolean).join("\n").trim();
}
/**
 * Handle one inbound DM. Who may reach the agent (dmPolicy, allowFrom and
 * approved pairings) is decided first, from what the event itself says. A
 * sender who isn't let in costs no download, no saved file and no remembered
 * conversation: the gateway only reads the event and maybe sends a pairing
 * code.
 */
/** Admission is shared by durable capture and final dispatch; it has no side effects. */
export async function resolvePhotonInboundAdmission(message, account, config) {
    const core = getPhotonRuntime();
    const pairing = createChannelPairingController({
        core,
        channel: CHANNEL_ID,
        accountId: account.accountId,
    });
    const text = message.text.trim();
    const unsupportedMarkers = message.unsupported.map((type) => `[Photon message of type ${type} received]`);
    if (!text &&
        unsupportedMarkers.length === 0 &&
        message.attachments.length === 0) {
        return;
    }
    const senderId = normalizePhotonSenderId(message.senderId);
    const dmPolicy = account.config.dmPolicy ?? "pairing";
    const isGroup = message.direct === false;
    // Paid group support is deferred. Reject before body persistence or media work.
    if (isGroup)
        return;
    const allowTextCommands = core.channel.commands.shouldHandleTextCommands({
        cfg: config,
        surface: CHANNEL_ID,
    });
    // Commands are read from what the sender wrote, before any attachment is
    // fetched; markers for attachments that fail to download come later.
    const hasControlCommand = core.channel.text.hasControlCommand(joinBody([text, ...unsupportedMarkers]), config);
    const access = await createChannelIngressResolver({
        channelId: CHANNEL_ID,
        accountId: account.accountId,
        identity: photonIngressIdentity,
        cfg: config,
        readStoreAllowFrom: async () => await pairing.readAllowFromStore(),
    }).message({
        subject: { stableId: senderId },
        conversation: {
            kind: isGroup ? "group" : "direct",
            id: isGroup ? message.spaceId : senderId,
        },
        dmPolicy,
        groupPolicy: "disabled",
        allowFrom: account.config.allowFrom,
        command: {
            allowTextCommands,
            hasControlCommand,
        },
    });
    const mention = resolveInboundMentionDecision({
        facts: {
            canDetectMention: true,
            wasMentioned: message.mentioned === true,
            hasAnyMention: message.mentioned === true,
            implicitMentionKinds: [],
        },
        policy: {
            isGroup,
            requireMention: false,
            implicitMentions: resolveChannelImplicitMentions({
                cfg: config,
                channel: CHANNEL_ID,
                accountId: account.accountId,
            }),
            allowTextCommands,
            hasControlCommand,
            commandAuthorized: access.commandAccess.authorized,
        },
    });
    if (mention.shouldSkip)
        return;
    return {
        core,
        pairing,
        text,
        unsupportedMarkers,
        senderId,
        isGroup,
        access,
        dmPolicy,
        effectiveWasMentioned: mention.effectiveWasMentioned,
    };
}
export async function handlePhotonInbound(params) {
    const { message, account, config, runtime, statusSink } = params;
    const sendMessage = params.deps?.sendMessage ?? sendMessagePhoton;
    const admission = await resolvePhotonInboundAdmission(message, account, config);
    if (!admission)
        return;
    const { core, pairing, text, unsupportedMarkers, senderId, isGroup, access, dmPolicy, effectiveWasMentioned, } = admission;
    statusSink?.({ lastInboundAt: message.timestamp });
    // Replies go back to the sender's handle; the client already knows the DM
    // it arrived in.
    const replyTarget = isGroup ? `space:${message.spaceId}` : message.senderId;
    if (!isGroup && access.ingress.admission === "pairing-required") {
        await pairing.issueChallenge({
            senderId,
            senderIdLine: `Your Photon sender id: ${senderId}`,
            // Runs only when a new pairing code goes out, not for every message.
            sendPairingReply: async (replyText) => {
                params.rememberConversation?.();
                await deliverPhotonReply({
                    payload: { text: replyText },
                    cfg: config,
                    target: replyTarget,
                    accountId: account.accountId,
                    sendMessage,
                    abortSignal: params.abortSignal,
                    statusSink,
                });
            },
            onReplyError: (err) => {
                runtime.error?.(`photon: pairing reply failed for ${senderId}: ${String(err)}`);
            },
        });
        runtime.log?.(`photon: drop DM sender ${senderId} (dmPolicy=${dmPolicy})`);
        return;
    }
    if (access.ingress.admission !== "dispatch") {
        runtime.log?.(`photon: drop DM sender ${senderId} (dmPolicy=${dmPolicy})`);
        return;
    }
    // Approval can change while the pairing store is being read. The caller
    // must capture this newly admitted message durably before starting a turn.
    if (params.pairingOnly)
        return "dispatch-required";
    // The sender is let in: from here on the message gets the agent's turn.
    params.rememberConversation?.();
    const staged = message.attachments.length > 0
        ? await params.stageAttachments(message.attachments)
        : { media: [], placeholders: [] };
    const rawBody = joinBody([
        text,
        ...staged.placeholders,
        ...unsupportedMarkers,
    ]);
    const route = core.channel.routing.resolveAgentRoute({
        cfg: config,
        channel: CHANNEL_ID,
        accountId: account.accountId,
        peer: {
            kind: isGroup ? "group" : "direct",
            id: isGroup ? message.spaceId : senderId,
        },
    });
    const storePath = resolveStorePath(config.session?.store, {
        agentId: route.agentId,
    });
    const mediaLocalRoots = getAgentScopedMediaLocalRoots(config, route.agentId);
    const buildEnvelope = await createChannelInboundEnvelopeBuilderAsync({
        cfg: config,
        route,
    });
    const body = buildEnvelope({
        channel: "Photon",
        from: senderId,
        timestamp: message.timestamp,
        body: rawBody,
    });
    const ctxPayload = buildChannelInboundEventContext({
        channel: CHANNEL_ID,
        accountId: route.accountId,
        messageId: message.eventId ?? message.messageId,
        messageIdFull: message.messageId,
        timestamp: message.timestamp,
        from: `photon:${senderId}`,
        sender: {
            id: senderId,
        },
        conversation: {
            kind: isGroup ? "group" : "direct",
            id: isGroup ? message.spaceId : senderId,
            label: isGroup ? message.groupName || message.spaceId : senderId,
        },
        route: {
            agentId: route.agentId,
            accountId: route.accountId,
            routeSessionKey: route.sessionKey,
        },
        reply: {
            to: `photon:${replyTarget}`,
        },
        message: {
            body,
            rawBody,
            commandBody: rawBody,
        },
        access: {
            commands: access.commandAccess.requested
                ? { authorized: access.commandAccess.authorized }
                : undefined,
        },
        extra: {
            ...(message.parentMessageId
                ? { ReplyToId: message.parentMessageId }
                : {}),
            ...(isGroup ? { WasMentioned: effectiveWasMentioned } : {}),
        },
        media: toInboundMediaFacts(staged.media.map((item) => ({
            path: item.path,
            url: item.path,
            contentType: item.contentType,
        }))),
    });
    const client = getActivePhotonClient(account.accountId);
    // The agent has picked the message up: show the conversation as read.
    await client
        ?.markRead(replyTarget, message.messageId)
        .catch((err) => {
        runtime.log?.(`photon: read receipt failed: ${describePhotonError(err)}`);
    });
    let replied = false;
    let failed = false;
    let statusReactionId;
    // Polls, Tapbacks, stickers and app cards cannot be quoted or reacted to.
    const canQuoteMessage = ["text", "attachment", "group", "voice"].includes(message.contentType);
    if (account.config.reactions && client && canQuoteMessage) {
        try {
            const reaction = await client.sendContent(replyTarget, { type: "reaction", kind: "emoji", reaction: "👀" }, { parentMessageId: message.messageId });
            statusReactionId = reaction.messageId ?? undefined;
        }
        catch (err) {
            runtime.log?.(`photon: status Tapback failed: ${describePhotonError(err)}`);
        }
    }
    try {
        await core.channel.inbound.dispatchReply({
            cfg: config,
            channel: CHANNEL_ID,
            accountId: account.accountId,
            agentId: route.agentId,
            routeSessionKey: route.sessionKey,
            storePath,
            ctxPayload,
            recordInboundSession: core.channel.session.recordInboundSession,
            dispatchReplyWithBufferedBlockDispatcher: core.channel.reply.dispatchReplyWithBufferedBlockDispatcher,
            delivery: {
                deliver: async (payload) => {
                    await deliverPhotonReply({
                        payload: {
                            ...payload,
                            replyToId: payload.replyToId ??
                                (canQuoteMessage &&
                                    !payload.audioAsVoice &&
                                    (account.config.replyToMode === "all" ||
                                        (account.config.replyToMode === "first" && !replied))
                                    ? message.messageId
                                    : undefined),
                        },
                        cfg: config,
                        target: replyTarget,
                        accountId: account.accountId,
                        sendMessage,
                        // A reply tag such as [[reply_to_current]] quotes the message being
                        // answered. Losing that quote is better than losing the answer.
                        allowUnquotedFallback: !payload.replyToId ||
                            payload.replyToCurrent === true ||
                            payload.replyToId === message.messageId,
                        abortSignal: params.abortSignal,
                        mediaLocalRoots,
                        statusSink,
                    });
                    replied = true;
                },
                onError: (err, info) => {
                    failed = true;
                    runtime.error?.(`photon ${info.kind} reply failed: ${describePhotonError(err)}`);
                },
            },
            // iMessage typing bubble while the agent works; the shared pipeline
            // owns keepalive and teardown on final/error/abort.
            replyPipeline: {
                typing: {
                    start: async () => {
                        await getActivePhotonClient(account.accountId)?.setTyping(replyTarget, true);
                    },
                    stop: async () => {
                        await getActivePhotonClient(account.accountId)?.setTyping(replyTarget, false);
                    },
                    onStartError: (err) => {
                        runtime.log?.(`photon: typing start failed: ${String(err)}`);
                    },
                    onStopError: (err) => {
                        runtime.log?.(`photon: typing stop failed: ${String(err)}`);
                    },
                },
            },
            replyOptions: {
                ...(params.ingressLifecycle
                    ? bindIngressLifecycleToReplyOptions(params.ingressLifecycle)
                    : {}),
                disableBlockStreaming: typeof account.config.blockStreaming === "boolean"
                    ? !account.config.blockStreaming
                    : undefined,
            },
            record: {
                onRecordError: (err) => {
                    runtime.error?.(`photon: failed updating session meta: ${String(err)}`);
                },
            },
        });
    }
    catch (err) {
        failed = true;
        throw err;
    }
    finally {
        if (account.config.reactions && client && canQuoteMessage) {
            try {
                const conversation = await client.conversationFor(replyTarget);
                if (statusReactionId)
                    await client.api.deleteMessage(conversation, statusReactionId);
                await client.sendContent(replyTarget, { type: "reaction", kind: "emoji", reaction: failed ? "👎" : "👍" }, { parentMessageId: message.messageId });
            }
            catch (err) {
                runtime.log?.(`photon: status Tapback failed: ${describePhotonError(err)}`);
            }
        }
    }
}
