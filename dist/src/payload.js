export function photonPayloadIndex(payload) {
    const value = payload.channelData?.photonDelivery;
    if (!value || typeof value !== "object" || Array.isArray(value))
        return undefined;
    const index = value.payloadIndex;
    return typeof index === "number" && Number.isSafeInteger(index) && index >= 0
        ? index
        : undefined;
}
/** The host persists this normalization before capture; never reindex a replay. */
export function normalizePhotonPayloadBatch(payloads) {
    return payloads.map((payload, index) => ({
        ...payload,
        channelData: {
            ...payload.channelData,
            photonDelivery: { payloadIndex: photonPayloadIndex(payload) ?? index },
        },
    }));
}
