import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";

export function photonPayloadIndex(payload: ReplyPayload): number | undefined {
  const value = payload.channelData?.photonDelivery;
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const index = (value as { payloadIndex?: unknown }).payloadIndex;
  return typeof index === "number" && Number.isSafeInteger(index) && index >= 0
    ? index
    : undefined;
}

/** The host persists this normalization before capture; never reindex a replay. */
export function normalizePhotonPayloadBatch(
  payloads: readonly ReplyPayload[],
): ReplyPayload[] {
  return payloads.map((payload, index) => ({
    ...payload,
    channelData: {
      ...payload.channelData,
      photonDelivery: { payloadIndex: photonPayloadIndex(payload) ?? index },
    },
  }));
}
