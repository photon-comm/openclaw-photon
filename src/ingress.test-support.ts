import type { ChannelIngressQueue } from "openclaw/plugin-sdk/channel-outbound";

/** Storage fixture only: tests retain the real SDK monitor/drain implementation. */
export function createMemoryIngressQueue<T>(): ChannelIngressQueue<T> {
  type Queue = ChannelIngressQueue<T>;
  type Record = Awaited<ReturnType<Queue["listPending"]>>[number];
  type Claim = NonNullable<Awaited<ReturnType<Queue["claim"]>>>;
  type Result = Awaited<ReturnType<Queue["enqueue"]>>;
  const pending = new Map<string, Record>();
  const claims = new Map<string, Claim>();
  const completed = new Map<
    string,
    Extract<Result, { kind: "completed" }>["record"]
  >();
  const failed = new Map<
    string,
    Extract<Result, { kind: "failed" }>["record"]
  >();
  const idOf = (ref: string | { id: string }) =>
    typeof ref === "string" ? ref : ref.id;
  // The durable SQLite queue lists and claims by received time, then event ID.
  const ordered = () =>
    [...pending.values()].sort(
      (a, b) =>
        a.receivedAt - b.receivedAt ||
        Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)),
    );
  const queue: Queue = {
    async enqueue(id, payload, options = {}) {
      if (completed.has(id))
        return {
          kind: "completed",
          duplicate: true,
          record: completed.get(id)!,
        };
      if (failed.has(id))
        return { kind: "failed", duplicate: true, record: failed.get(id)! };
      if (claims.has(id))
        return { kind: "claimed", duplicate: true, record: claims.get(id)! };
      if (pending.has(id))
        return { kind: "pending", duplicate: true, record: pending.get(id)! };
      const record = {
        id,
        payload,
        channelId: "photon",
        accountId: "default",
        queueName: "test",
        receivedAt: options.receivedAt ?? Date.now(),
        updatedAt: Date.now(),
        attempts: 0,
        metadata: options.metadata,
        laneKey: options.laneKey,
      };
      pending.set(id, record);
      return { kind: "accepted", duplicate: false, record };
    },
    async listPending() {
      return ordered();
    },
    async listClaims() {
      return [...claims.values()];
    },
    async claim(id, options = {}) {
      const record = pending.get(id);
      if (!record || claims.has(id)) return null;
      pending.delete(id);
      const claim = {
        ...record,
        laneKey: record.laneKey,
        claim: {
          token: `${id}:${record.attempts}`,
          ownerId: options.ownerId ?? "test",
          claimedAt: Date.now(),
        },
      };
      claims.set(id, claim);
      return claim;
    },
    async claimNext(options = {}) {
      const blocked = new Set(options.blockedLaneKeys ?? []);
      for (const record of ordered()) {
        if (
          options.candidateIds &&
          !new Set(options.candidateIds).has(record.id)
        )
          continue;
        const lane = options.deriveLaneKey?.(record) ?? record.laneKey;
        if (lane && blocked.has(lane)) continue;
        return await queue.claim(record.id, {
          ownerId: options.ownerId,
        });
      }
      return null;
    },
    async complete(ref, options = {}) {
      const id = idOf(ref);
      const record = claims.get(id) ?? pending.get(id);
      if (!record) return false;
      pending.delete(id);
      claims.delete(id);
      completed.set(id, {
        id,
        channelId: "photon",
        accountId: "default",
        queueName: "test",
        completedAt: options.completedAt ?? Date.now(),
        metadata: options.metadata,
      });
      return true;
    },
    async release(ref, options = {}) {
      const id = idOf(ref);
      const record = claims.get(id);
      if (!record) return false;
      claims.delete(id);
      pending.set(id, {
        ...record,
        attempts: record.attempts + (options.recordAttempt === false ? 0 : 1),
        updatedAt: options.releasedAt ?? Date.now(),
        ...(options.recordAttempt === false
          ? {}
          : { lastAttemptAt: options.releasedAt ?? Date.now() }),
        lastError: options.lastError,
      });
      return true;
    },
    async fail(ref, options) {
      const id = idOf(ref);
      const record = claims.get(id) ?? pending.get(id);
      if (!record) return false;
      claims.delete(id);
      pending.delete(id);
      failed.set(id, {
        ...record,
        reason: options.reason,
        message: options.message,
        failedAt: options.failedAt ?? Date.now(),
      });
      return true;
    },
    async delete(ref) {
      const id = idOf(ref);
      return pending.delete(id) || claims.delete(id);
    },
    async recoverStaleClaims() {
      return 0;
    },
    async refreshClaim(ref) {
      return claims.has(ref.id);
    },
    async prune() {
      return 0;
    },
  };
  return queue;
}
