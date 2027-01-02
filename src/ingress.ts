import {
  createChannelIngressMonitor,
  createChannelIngressError,
  type ChannelIngressQueue,
} from "openclaw/plugin-sdk/channel-outbound";
import type { PhotonEvent } from "./events.js";

export type PhotonQueuedEvent = { projectId: string; event: PhotonEvent };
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

/**
 * The queue orders by received time, then by event ID, so a message and its
 * edit stored in the same millisecond could swap. Give every stored event a
 * received time of its own: both SDK versions then claim in admission order,
 * also after a restart.
 */
function withDistinctReceivedAt(queue: PhotonQueue): PhotonQueue {
  let last = 0;
  return new Proxy(queue, {
    get(target, property) {
      if (property === "enqueue") {
        return (
          ...[id, payload, options]: Parameters<PhotonQueue["enqueue"]>
        ) => {
          last = Math.max(options?.receivedAt ?? Date.now(), last + 1);
          return target.enqueue(id, payload, { ...options, receivedAt: last });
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
      withDistinctReceivedAt(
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
