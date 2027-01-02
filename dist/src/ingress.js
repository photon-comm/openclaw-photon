import { createChannelIngressMonitor, createChannelIngressError, } from "openclaw/plugin-sdk/channel-outbound";
const InvalidPhotonIngress = createChannelIngressError("InvalidPhotonIngress");
export function photonIngressFacts(raw) {
    const object = raw.event.data?.object;
    if (!object ||
        typeof object.id !== "string" ||
        typeof object.space?.id !== "string")
        return null;
    const revision = raw.event.type === "message.received"
        ? object.id
        : (raw.event.id ??
            (typeof object.updatedAt === "string"
                ? `${raw.event.type}:${object.id}:${object.updatedAt}`
                : undefined));
    if (!revision)
        return null;
    return {
        eventId: `${raw.projectId}:${revision}`,
        laneKey: `${raw.projectId}:${object.space.id}`,
    };
}
function receiveSequence(record) {
    try {
        const sequence = JSON.parse(record.payload.rawEvent)
            .sequence;
        return typeof sequence === "number" &&
            Number.isSafeInteger(sequence) &&
            sequence >= 0
            ? sequence
            : 0;
    }
    catch {
        // Leave malformed envelopes for the SDK's normal dead-letter path.
        return 0;
    }
}
function compareReceived(left, right) {
    return (left.receivedAt - right.receivedAt ||
        receiveSequence(left) - receiveSequence(right) ||
        Buffer.compare(Buffer.from(left.id), Buffer.from(right.id)));
}
/** The minimum SDK has no receiveOrder hook; preserve ties in both read paths. */
function withPhotonReceiveOrder(queue) {
    return new Proxy(queue, {
        get(target, property) {
            if (property === "listPending") {
                return async (options) => {
                    const records = await target.listPending({
                        ...options,
                        limit: "all",
                    });
                    if (options?.orderBy !== "id")
                        records.sort(compareReceived);
                    return typeof options?.limit === "number"
                        ? records.slice(0, options.limit)
                        : records;
                };
            }
            if (property === "listUnsettled" && target.listUnsettled) {
                return async (options) => {
                    const snapshot = await target.listUnsettled(options);
                    if (options?.orderBy !== "id")
                        snapshot.pending.sort(compareReceived);
                    return snapshot;
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}
export function createPhotonIngress(options) {
    return createChannelIngressMonitor({
        queue: () => withPhotonReceiveOrder(typeof options.queue === "function" ? options.queue() : options.queue),
        inspect: (raw) => raw.projectId === options.projectId ? photonIngressFacts(raw) : null,
        payload: {
            version: 1,
            storage: "raw-event",
            serialize: (raw) => JSON.stringify(raw),
            deserialize: (raw) => {
                try {
                    const parsed = JSON.parse(raw);
                    if (!parsed ||
                        typeof parsed.projectId !== "string" ||
                        !parsed.event ||
                        !photonIngressFacts(parsed))
                        throw new Error("invalid envelope");
                    return parsed;
                }
                catch {
                    throw new InvalidPhotonIngress("Invalid persisted Photon event");
                }
            },
            createClaimError: (kind) => new InvalidPhotonIngress(`Invalid Photon ingress: ${kind}`),
        },
        deliver: options.deliver,
        // 2026.11.3 lacks the newer SDK's retry-at wakeup. Poll promptly there.
        pollIntervalMs: 1_000,
        retention: { completedMaxEntries: 2_000, failedMaxEntries: 1_000 },
        deferredClaims: "settle-on-abort",
        drain: {
            orderBy: "received",
            resolveNonRetryableFailure: (error) => error instanceof InvalidPhotonIngress
                ? { reason: "invalid-event", message: error.message }
                : null,
        },
        onError: options.onError,
    });
}
