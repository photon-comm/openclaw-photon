import {
  createChannelIngressMonitor,
  createChannelIngressError,
  type ChannelIngressQueue,
} from "openclaw/plugin-sdk/channel-outbound";
import type { PhotonEvent } from "./events.js";

export type PhotonQueuedEvent = {
  projectId: string;
  event: PhotonEvent;
  /** Stream order is separate from the message/revision dedupe identity. */
  sequence?: number;
};
export type PhotonIngressPayload = { version: number; rawEvent: string };
const InvalidPhotonIngress = createChannelIngressError("InvalidPhotonIngress");

export function photonIngressFacts(raw: PhotonQueuedEvent) {
  const object = raw.event.data?.object as
    { id?: unknown; updatedAt?: unknown; space?: { id?: unknown } } | undefined;
  if (
    !object ||
    typeof object.id !== "string" ||
    typeof object.space?.id !== "string"
  )
    return null;
  const revision =
    raw.event.type === "message.received"
      ? object.id
      : (raw.event.id ??
        (typeof object.updatedAt === "string"
          ? `${raw.event.type}:${object.id}:${object.updatedAt}`
          : undefined));
  if (!revision) return null;
  return {
    eventId: `${raw.projectId}:${revision}`,
    laneKey: `${raw.projectId}:${object.space.id}`,
  };
}

type PhotonQueue = ChannelIngressQueue<PhotonIngressPayload>;
type PhotonQueueRecord = Awaited<
  ReturnType<PhotonQueue["listPending"]>
>[number];

function receiveSequence(record: PhotonQueueRecord): number {
  try {
    const sequence = (JSON.parse(record.payload.rawEvent) as PhotonQueuedEvent)
      .sequence;
    return typeof sequence === "number" &&
      Number.isSafeInteger(sequence) &&
      sequence >= 0
      ? sequence
      : 0;
  } catch {
    // Leave malformed envelopes for the SDK's normal dead-letter path.
    return 0;
  }
}

function compareReceived(left: PhotonQueueRecord, right: PhotonQueueRecord) {
  return (
    left.receivedAt - right.receivedAt ||
    receiveSequence(left) - receiveSequence(right) ||
    Buffer.compare(Buffer.from(left.id), Buffer.from(right.id))
  );
}

/** The minimum SDK has no receiveOrder hook; preserve ties in both read paths. */
function withPhotonReceiveOrder(queue: PhotonQueue): PhotonQueue {
  return new Proxy(queue, {
    get(target, property) {
      if (property === "listPending") {
        return async (options: Parameters<PhotonQueue["listPending"]>[0]) => {
          const records = await target.listPending({
            ...options,
            limit: "all",
          });
          if (options?.orderBy !== "id") records.sort(compareReceived);
          return typeof options?.limit === "number"
            ? records.slice(0, options.limit)
            : records;
        };
      }
      if (property === "listUnsettled" && target.listUnsettled) {
        return async (
          options: Parameters<NonNullable<PhotonQueue["listUnsettled"]>>[0],
        ) => {
          const snapshot = await target.listUnsettled!(options);
          if (options?.orderBy !== "id") snapshot.pending.sort(compareReceived);
          return snapshot;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function createPhotonIngress(options: {
  projectId: string;
  queue:
    | ChannelIngressQueue<PhotonIngressPayload>
    | (() => ChannelIngressQueue<PhotonIngressPayload>);
  deliver: Parameters<
    typeof createChannelIngressMonitor<
      PhotonQueuedEvent,
      string,
      PhotonIngressPayload
    >
  >[0]["deliver"];
  onError: (error: unknown) => void;
}) {
  return createChannelIngressMonitor<
    PhotonQueuedEvent,
    string,
    PhotonIngressPayload
  >({
    queue: () =>
      withPhotonReceiveOrder(
        typeof options.queue === "function" ? options.queue() : options.queue,
      ),
    inspect: (raw) =>
      raw.projectId === options.projectId ? photonIngressFacts(raw) : null,
    payload: {
      version: 1,
      storage: "raw-event",
      serialize: (raw) => JSON.stringify(raw),
      deserialize: (raw) => {
        try {
          const parsed = JSON.parse(raw) as PhotonQueuedEvent;
          if (
            !parsed ||
            typeof parsed.projectId !== "string" ||
            !parsed.event ||
            !photonIngressFacts(parsed)
          )
            throw new Error("invalid envelope");
          return parsed;
        } catch {
          throw new InvalidPhotonIngress("Invalid persisted Photon event");
        }
      },
      createClaimError: (kind) =>
        new InvalidPhotonIngress(`Invalid Photon ingress: ${kind}`),
    },
    deliver: options.deliver,
    // 2026.11.3 lacks the newer SDK's retry-at wakeup. Poll promptly there.
    pollIntervalMs: 1_000,
    retention: { completedMaxEntries: 2_000, failedMaxEntries: 1_000 },
    deferredClaims: "settle-on-abort",
    drain: {
      orderBy: "received",
      resolveNonRetryableFailure: (error) =>
        error instanceof InvalidPhotonIngress
          ? { reason: "invalid-event", message: error.message }
          : null,
    },
    onError: options.onError,
  });
}
