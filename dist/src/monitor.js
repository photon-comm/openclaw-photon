import { createPhotonIngress } from "./ingress.js";
import { photonMediaMaxBytes } from "./media.js";
import { resolveLoggerBackedRuntime } from "openclaw/plugin-sdk/extension-shared";
import { saveMediaBuffer } from "openclaw/plugin-sdk/media-store";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { describePhotonError, photonApiOrigin, } from "./api.js";
import { clearActivePhotonClient, PhotonClient, setActivePhotonClient, } from "./client.js";
import { subscribePhotonEvents, } from "./events.js";
import { handlePhotonInbound, resolvePhotonInboundAdmission, } from "./inbound.js";
import { normalizePhotonEvent, } from "./message.js";
import { getPhotonRuntime } from "./runtime.js";
import { CursorTracker, photonStateFile } from "./state.js";
import { resolvePhotonAccount, } from "./types.js";
export const DEFAULT_MEDIA_MAX_MB = 20;
/**
 * Download a message's attachments and save them where the agent can read
 * them. Only `handlePhotonInbound` calls this, once the sender is let in.
 */
export async function stagePhotonAttachments(api, attachments, params) {
    const media = [];
    const placeholders = [];
    for (const item of attachments) {
        const label = item.kind === "voice" ? "voice note" : "attachment";
        try {
            const size = await api.attachmentSize(item.attachmentId);
            if (typeof size === "number" && size > params.maxBytes) {
                placeholders.push(`[Photon ${label} received: too large to read (${size} bytes)]`);
                continue;
            }
            const file = await api.downloadAttachment(item.attachmentId, params.maxBytes);
            const saved = await saveMediaBuffer(file.buffer, file.contentType, "inbound", params.maxBytes, file.fileName);
            media.push({ path: saved.path, contentType: saved.contentType });
        }
        catch (err) {
            params.log(`photon: could not read ${label} ${item.attachmentId}: ${describePhotonError(err)}`);
            placeholders.push(`[Photon ${label} received: ${item.attachmentId}]`);
        }
    }
    return { media, placeholders };
}
export async function monitorPhotonProvider(opts) {
    const core = getPhotonRuntime();
    const cfg = opts.config ?? core.config.current();
    const account = resolvePhotonAccount({ cfg, accountId: opts.accountId });
    const runtime = resolveLoggerBackedRuntime(opts.runtime, core.logging.getChildLogger());
    if (!account.configured) {
        throw new Error(`Photon is not configured for account "${account.accountId}" (need projectId and apiKey in channels.photon).`);
    }
    const logger = core.logging.getChildLogger({
        channel: "photon",
        accountId: account.accountId,
    });
    const logVerbose = (message) => {
        if (core.logging.shouldLogVerbose()) {
            logger.debug?.(message);
        }
    };
    const client = new PhotonClient({
        accountId: account.accountId,
        projectId: account.projectId,
        apiKey: account.apiKey,
        stateFile: photonStateFile(resolveStateDir(), account.accountId),
        onStateError: (err) => {
            logger.error(`[${account.accountId}] photon: could not save state: ${String(err)}`);
        },
    });
    // Fail fast on a wrong key or project instead of retrying the socket forever.
    const project = await client.api.getProject();
    const maxBytes = photonMediaMaxBytes(cfg, account.accountId);
    const tracker = new CursorTracker(client.state.getCursor());
    let stopped = false;
    const transportAbort = new AbortController();
    let admissionEpoch = 0;
    let admissionPaused = false;
    const admissionLanes = new Map();
    const handleInbound = async (inbound, ingressLifecycle, pairingOnly = false) => {
        core.channel.activity.record({
            channel: "photon",
            accountId: account.accountId,
            direction: "inbound",
        });
        // Nothing is downloaded, saved or remembered here: handlePhotonInbound
        // checks the sender first and calls these only for one it lets in.
        return await handlePhotonInbound({
            message: {
                messageId: inbound.messageId,
                eventId: inbound.eventId,
                contentType: inbound.contentType,
                spaceId: inbound.spaceId,
                direct: inbound.direct,
                groupName: inbound.groupName,
                mentioned: inbound.mentioned,
                parentMessageId: inbound.parentMessageId,
                senderId: inbound.handle,
                text: inbound.text,
                attachments: inbound.attachments,
                unsupported: inbound.unsupported,
                timestamp: inbound.timestamp,
            },
            account,
            ingressLifecycle,
            pairingOnly,
            abortSignal: ingressLifecycle?.abortSignal ?? transportAbort.signal,
            config: cfg,
            runtime,
            statusSink: opts.statusSink,
            stageAttachments: async (attachments) => await stagePhotonAttachments(client.api, attachments, {
                maxBytes,
                log: (message) => logger.error(`[${account.accountId}] ${message}`),
            }),
            rememberConversation: () => {
                client.rememberConversation(inbound.direct ? inbound.handle : `space:${inbound.spaceId}`, {
                    spaceId: inbound.spaceId,
                    agentUserId: inbound.agentUserId,
                    agentHandle: inbound.agentHandle,
                });
            },
        });
    };
    const ingress = createPhotonIngress({
        projectId: account.projectId,
        queue: () => core.state.openChannelIngressQueue({
            accountId: account.accountId,
        }),
        deliver: async (raw, lifecycle) => {
            const inbound = await normalizePhotonEvent(raw.event, client.api);
            if (!inbound)
                return;
            await handleInbound(inbound, lifecycle);
            client.state.markSeen(inbound.eventId ?? inbound.messageId);
            client.state.save();
        },
        onError: (error) => logger.error(`[${account.accountId}] Photon ingress: ${describePhotonError(error)}`),
    });
    await ingress.ensureQueueAvailable();
    ingress.start();
    setActivePhotonClient(account.accountId, client);
    const admissions = new Set();
    const onEvent = (event, meta) => {
        if (stopped || admissionPaused)
            return;
        const epoch = admissionEpoch;
        const lane = event.data?.object?.space
            ?.id ?? "ignored";
        const seq = typeof meta.seq === "number" &&
            Number.isSafeInteger(meta.seq) &&
            meta.seq >= 0
            ? meta.seq
            : undefined;
        if (seq !== undefined)
            tracker.start(seq);
        const finish = () => {
            if (seq === undefined || stopped || epoch !== admissionEpoch)
                return;
            const advanced = tracker.finish(seq);
            if (advanced !== undefined)
                client.state.setCursor(advanced);
        };
        const work = (admissionLanes.get(lane) ?? Promise.resolve()).then(async () => {
            if (stopped || admissionPaused || epoch !== admissionEpoch)
                return;
            const inbound = await normalizePhotonEvent(event, client.api);
            if (stopped || epoch !== admissionEpoch)
                return;
            if (!inbound ||
                client.state.hasSeen(inbound.eventId ?? inbound.messageId)) {
                finish();
                return;
            }
            const policy = await resolvePhotonInboundAdmission({ ...inbound, senderId: inbound.handle }, account, cfg);
            if (stopped || epoch !== admissionEpoch)
                return;
            if (!policy || policy.access.ingress.admission !== "dispatch") {
                // Pairing notices and rejected senders never persist their message body.
                const outcome = await handleInbound(inbound, undefined, true);
                if (stopped || admissionPaused || epoch !== admissionEpoch)
                    return;
                if (outcome === "dispatch-required") {
                    await ingress.admit({
                        projectId: account.projectId,
                        event,
                        sequence: seq,
                    });
                }
                else {
                    client.state.markSeen(inbound.eventId ?? inbound.messageId);
                    client.state.save();
                }
            }
            else {
                await ingress.admit({
                    projectId: account.projectId,
                    event,
                    sequence: seq,
                });
            }
            // A stream cursor acknowledges durable capture, not agent completion.
            finish();
        });
        admissionLanes.set(lane, work);
        const admission = work
            .catch((error) => {
            if (stopped || admissionPaused || epoch !== admissionEpoch)
                return;
            admissionPaused = true;
            admissionEpoch += 1;
            logger.error(`[${account.accountId}] Photon admission failed: ${describePhotonError(error)}`);
            if (!stopped)
                subscription.reconnect();
        })
            .finally(() => {
            admissions.delete(admission);
            if (!admissionPaused && admissionLanes.get(lane) === work)
                admissionLanes.delete(lane);
        });
        admissions.add(admission);
    };
    const subscription = subscribePhotonEvents({
        origin: photonApiOrigin(),
        projectId: account.projectId,
        apiKey: account.apiKey,
        cursor: () => client.state.getCursor(),
        onEvent,
        // On a first start (cursor 0), keep the cursor Photon accepted, so a
        // disconnect before the first message doesn't skip the time offline.
        onSubscribed: (acceptedSeq) => {
            if (client.state.getCursor() === 0 && acceptedSeq > 0) {
                client.state.setCursor(acceptedSeq);
            }
        },
        onConnectionState: (state) => {
            admissionEpoch += 1;
            admissionPaused = state !== "connected";
            if (state === "connected")
                admissionLanes.clear();
            if (state === "connected")
                opts.statusSink?.({
                    connected: true,
                    lifecycle: "ready",
                    lastConnectedAt: Date.now(),
                    lastDisconnect: null,
                });
            else
                opts.statusSink?.({
                    connected: false,
                    lifecycle: "recovering",
                    lastDisconnect: { at: Date.now() },
                });
        },
        log: (message) => logger.info(`[${account.accountId}] ${message}`),
    });
    logger.info(`[${account.accountId}] photon connected (project ${project.name}, ${account.projectId}, cursor ${client.state.getCursor()})`);
    let stopPromise;
    const stop = () => {
        stopPromise ??= (async () => {
            stopped = true;
            transportAbort.abort();
            subscription.stop();
            await Promise.allSettled(admissions);
            await ingress.stop();
            opts.statusSink?.({ connected: false, lifecycle: "stopped" });
            clearActivePhotonClient(account.accountId, client);
        })();
        return stopPromise;
    };
    opts.abortSignal?.addEventListener("abort", () => {
        void stop().catch((error) => logger.error(`Photon shutdown failed: ${describePhotonError(error)}`));
    }, { once: true });
    return { stop };
}
