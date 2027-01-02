import { photonPayloadIndex } from "./payload.js";
// Outbound sends: agent replies, `openclaw message send`, pairing notices.
import { basename } from "node:path";
import { sendPayloadWithChunkedTextAndMedia } from "openclaw/plugin-sdk/reply-payload";
import { createMessageReceiptFromOutboundResults, } from "openclaw/plugin-sdk/channel-outbound";
import { loadOutboundMediaFromUrl } from "openclaw/plugin-sdk/outbound-media";
import { requireRuntimeConfig } from "openclaw/plugin-sdk/plugin-config-runtime";
import { stripMarkdown } from "openclaw/plugin-sdk/text-chunking";
import { chunkText } from "openclaw/plugin-sdk/reply-chunking";
import { getActivePhotonClient, PhotonClient, } from "./client.js";
import { normalizePhotonMessagingTarget } from "./normalize.js";
import { getPhotonRuntime } from "./runtime.js";
import { resolvePhotonAccount } from "./types.js";
import { preparePhotonNativeData } from "./native.js";
import { photonMediaMaxBytes } from "./media.js";
const DEFAULT_MEDIA_MAX_MB = 20;
export function recordPhotonOutboundActivity(accountId) {
    try {
        getPhotonRuntime().channel.activity.record({
            channel: "photon",
            accountId,
            direction: "outbound",
        });
    }
    catch (error) {
        if (!(error instanceof Error) ||
            error.message !== "Photon runtime not initialized") {
            throw error;
        }
    }
}
/**
 * Photon Beta sends iMessage text as plain text, so Markdown is flattened:
 * tables follow the channel's markdown.tables setting, then the rest of the
 * syntax is removed.
 */
export function preparePhotonText(text, cfg, accountId) {
    let prepared = text.trim();
    if (!prepared) {
        return prepared;
    }
    try {
        const textRuntime = getPhotonRuntime().channel.text;
        const mode = textRuntime.resolveMarkdownTableMode({
            cfg,
            channel: "photon",
            accountId,
        });
        prepared = textRuntime.convertMarkdownTables(prepared, mode);
    }
    catch {
        // No runtime (unit tests): keep the tables as they are.
    }
    return stripMarkdown(prepared).trim();
}
const EXTENSIONS = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/heic": ".heic",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
    "application/pdf": ".pdf",
};
function fileNameFor(mediaUrl, contentType, given) {
    const fromUrl = (() => {
        try {
            return basename(new URL(mediaUrl).pathname);
        }
        catch {
            return basename(mediaUrl);
        }
    })();
    const name = (given || fromUrl || "attachment").replace(/[^\w.-]+/g, "_").slice(-80) ||
        "attachment";
    return /\.[A-Za-z0-9]{1,5}$/.test(name)
        ? name
        : `${name}${EXTENSIONS[contentType] ?? ""}`;
}
export async function loadPhotonMedia(mediaUrl, opts, maxBytes) {
    const loaded = await loadOutboundMediaFromUrl(mediaUrl, {
        maxBytes,
        mediaAccess: opts.mediaAccess,
        mediaLocalRoots: opts.mediaLocalRoots,
        mediaReadFile: opts.mediaReadFile,
    });
    const contentType = loaded.contentType || "application/octet-stream";
    return {
        buffer: loaded.buffer,
        contentType,
        fileName: fileNameFor(mediaUrl, contentType, loaded.fileName),
    };
}
export async function withPhotonClient(params, run) {
    // The gateway's client knows the conversations already; a one-off CLI send
    // without a running gateway looks them up.
    const active = getActivePhotonClient(params.accountId);
    const client = (active?.projectId === params.projectId &&
        active.options.apiKey === params.apiKey
        ? active
        : undefined) ??
        new PhotonClient({
            accountId: params.accountId,
            projectId: params.projectId,
            apiKey: params.apiKey,
        });
    return await run(client);
}
export async function sendMessagePhoton(to, text, opts) {
    const cfg = requireRuntimeConfig(opts.cfg, "Photon send");
    const account = resolvePhotonAccount({ cfg, accountId: opts.accountId });
    if (!account.configured) {
        throw new Error(`Photon is not configured for account "${account.accountId}" (need projectId and apiKey in channels.photon).`);
    }
    const target = normalizePhotonMessagingTarget(to);
    if (!target) {
        throw new Error(`Invalid Photon target: ${to} (use a phone number like +15551234567 or an iMessage email)`);
    }
    const prepared = preparePhotonText(text, cfg, account.accountId);
    const mediaUrl = opts.mediaUrl?.trim();
    if (!prepared && !mediaUrl) {
        throw new Error("Message must include text or media for Photon sends");
    }
    const maxBytes = photonMediaMaxBytes(cfg, account.accountId);
    const result = await withPhotonClient({
        accountId: account.accountId,
        projectId: account.projectId,
        apiKey: account.apiKey,
    }, async (client) => {
        const options = opts.replyToId ||
            opts.sendEffect ||
            opts.signal ||
            opts.idempotencyKey ||
            opts.onPlatformSendDispatch ||
            opts.assertDirectAdapterHandoff
            ? {
                ...(opts.replyToId ? { parentMessageId: opts.replyToId } : {}),
                ...(opts.sendEffect
                    ? { imessage: { sendEffect: opts.sendEffect } }
                    : {}),
                ...(opts.signal ? { signal: opts.signal } : {}),
                ...(opts.idempotencyKey
                    ? { idempotencyKey: opts.idempotencyKey }
                    : {}),
                ...(opts.onPlatformSendDispatch
                    ? { onPlatformSendDispatch: opts.onPlatformSendDispatch }
                    : {}),
                ...(opts.assertDirectAdapterHandoff
                    ? {
                        assertDirectAdapterHandoff: opts.assertDirectAdapterHandoff,
                    }
                    : {}),
            }
            : undefined;
        if (!mediaUrl) {
            return options
                ? await client.sendText(target, prepared, options)
                : await client.sendText(target, prepared);
        }
        const file = await loadPhotonMedia(mediaUrl, opts, maxBytes);
        const sent = options || opts.audioAsVoice
            ? await client.sendFile(target, file, {
                ...options,
                ...(opts.audioAsVoice ? { audioAsVoice: true } : {}),
            })
            : await client.sendFile(target, file);
        // The caption goes after the image as its own bubble.
        if (prepared) {
            try {
                if (options)
                    await client.sendText(target, prepared, {
                        ...options,
                        ...(options.idempotencyKey
                            ? { idempotencyKey: `${options.idempotencyKey}:caption` }
                            : {}),
                    });
                else
                    await client.sendText(target, prepared);
            }
            catch (err) {
                // The attachment is already delivered; failing here would invite a
                // retry that sends it twice.
                console.warn(`photon: caption send failed after media delivery: ${String(err)}`);
            }
        }
        return sent;
    });
    recordPhotonOutboundActivity(account.accountId);
    const messageId = result.messageId;
    if (!messageId)
        throw new Error("Photon accepted a send without returning its message ID");
    return {
        messageId,
        conversationId: result.spaceId,
        target: { kind: "chat", id: target },
        receipt: createMessageReceiptFromOutboundResults({
            results: [
                {
                    channel: "photon",
                    messageId,
                    conversationId: result.spaceId,
                },
            ],
            kind: mediaUrl ? "media" : "text",
        }),
    };
}
/** All serializable native sends stay in the host's durable delivery path. */
export async function sendPhotonPayload(ctx) {
    const cfg = ctx.cfg;
    const account = resolvePhotonAccount({ cfg, accountId: ctx.accountId });
    if (!account.configured)
        throw new Error("Photon is not configured for this account");
    const payloadIndex = photonPayloadIndex(ctx.payload);
    const options = {
        cfg,
        accountId: account.accountId,
        replyToId: ctx.replyToId ?? ctx.payload.replyToId,
        mediaAccess: ctx.mediaAccess,
        mediaLocalRoots: ctx.mediaLocalRoots,
        mediaReadFile: ctx.mediaReadFile,
        audioAsVoice: ctx.payload.audioAsVoice ?? ctx.audioAsVoice,
        signal: ctx.signal,
        onPlatformSendDispatch: ctx.onPlatformSendDispatch,
        assertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,
        ...(ctx.deliveryQueueId
            ? {
                idempotencyKey: payloadIndex === undefined
                    ? `openclaw-durable:${ctx.deliveryQueueId}:${ctx.deliveryPartIndex ?? 0}`
                    : `openclaw-durable:${ctx.deliveryQueueId}:payload:${payloadIndex}:part:${ctx.deliveryPartIndex ?? 0}`,
            }
            : {}),
    };
    const native = ctx.payload.channelData?.photon;
    if (native !== undefined) {
        if (!native || typeof native !== "object" || Array.isArray(native))
            throw new Error("Invalid Photon native payload");
        const data = preparePhotonNativeData(native);
        const sent = await withPhotonClient(account, (client) => client.sendContent(ctx.to, data.content, {
            parentMessageId: options.replyToId,
            imessage: data.imessage,
            signal: options.signal,
            idempotencyKey: options.idempotencyKey,
            onPlatformSendDispatch: options.onPlatformSendDispatch,
            assertDirectAdapterHandoff: options.assertDirectAdapterHandoff,
        }));
        if (!sent.messageId)
            throw new Error("Photon native send returned no message ID");
        recordPhotonOutboundActivity(account.accountId);
        return {
            channel: "photon",
            messageId: sent.messageId,
            conversationId: sent.spaceId,
            target: { kind: "chat", id: ctx.to },
            receipt: createMessageReceiptFromOutboundResults({
                results: [
                    {
                        channel: "photon",
                        messageId: sent.messageId,
                        conversationId: sent.spaceId,
                    },
                ],
                kind: ["attachment", "voice", "group", "sticker"].includes(data.content.type)
                    ? "media"
                    : "text",
            }),
        };
    }
    let part = 0;
    const nextOptions = () => ({
        ...options,
        ...(options.idempotencyKey
            ? { idempotencyKey: `${options.idempotencyKey}:${part++}` }
            : {}),
    });
    const result = await sendPayloadWithChunkedTextAndMedia({
        ctx,
        textChunkLimit: account.config.textChunkLimit ?? 4000,
        chunker: chunkText,
        sendText: async ({ text }) => ({
            channel: "photon",
            ...(await sendMessagePhoton(ctx.to, text, nextOptions())),
        }),
        sendMedia: async ({ text, mediaUrl }) => ({
            channel: "photon",
            ...(await sendMessagePhoton(ctx.to, text, {
                ...nextOptions(),
                mediaUrl,
            })),
        }),
        onResult: async (sent) => {
            if (sent)
                await ctx.onDeliveryResult?.(sent);
        },
        emptyResult: undefined,
    });
    if (!result)
        throw new Error("Message must include text or media for Photon sends");
    return result;
}
