import { describe, expect, it, vi } from "vitest";
import {
  createPhotonIngress,
  photonIngressFacts,
  type PhotonIngressPayload,
  type PhotonQueuedEvent,
} from "./ingress.js";
import { createMemoryIngressQueue } from "./ingress.test-support.js";

const raw = (id: string, type = "message.received"): PhotonQueuedEvent => ({
  projectId: "pho_prj_test",
  event: {
    id,
    type,
    data: { object: { id: "pho_msg_poll", space: { id: "pho_spc_test" } } },
  },
});

describe("durable Photon ingress", () => {
  it("deduplicates received messages but not distinct update revisions", () => {
    expect(photonIngressFacts(raw("evt_1"))).toEqual(
      photonIngressFacts(raw("evt_2")),
    );
    expect(
      photonIngressFacts(raw("evt_1", "message.updated"))?.eventId,
    ).not.toBe(photonIngressFacts(raw("evt_2", "message.updated"))?.eventId);
  });

  it("retries failed delivery instead of completing the event", async () => {
    const queue = createMemoryIngressQueue<PhotonIngressPayload>();
    const deliver = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValue(undefined);
    const monitor = createPhotonIngress({
      projectId: "pho_prj_test",
      queue,
      deliver,
      onError: vi.fn(),
    });
    monitor.start();
    try {
      await monitor.admit(raw("evt_1"));
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2), {
        timeout: 10_000,
      });
      await monitor.waitForIdle();
      expect(
        (
          await queue.enqueue("pho_prj_test:pho_msg_poll", {
            version: 1,
            rawEvent: "{}",
          })
        ).kind,
      ).toBe("completed");
    } finally {
      await monitor.stop();
    }
  });

  it("preserves stream order for same-millisecond queued records after restart", async () => {
    const queue = createMemoryIngressQueue<PhotonIngressPayload>();
    // Mirror the durable SQLite queue's timestamp/ID ordering, not Map insertion.
    const list = queue.listPending.bind(queue);
    vi.spyOn(queue, "listPending").mockImplementation(async () =>
      (await list()).sort(
        (a, b) => a.receivedAt - b.receivedAt || a.id.localeCompare(b.id),
      ),
    );
    const received = { ...raw("pho_evt_received"), sequence: 40 };
    const updated = {
      ...raw("pho_evt_updated", "message.updated"),
      sequence: 41,
    };
    for (const event of [received, updated]) {
      const facts = photonIngressFacts(event)!;
      await queue.enqueue(
        facts.eventId,
        { version: 1, rawEvent: JSON.stringify(event) },
        { receivedAt: 1234, laneKey: facts.laneKey },
      );
    }
    const delivered: string[] = [];
    const monitor = createPhotonIngress({
      projectId: "pho_prj_test",
      queue,
      deliver: async (event) => {
        delivered.push(event.event.type!);
      },
      onError: vi.fn(),
    });
    monitor.start();
    try {
      await vi.waitFor(() => expect(delivered).toHaveLength(2));
      expect(delivered).toEqual(["message.received", "message.updated"]);
    } finally {
      await monitor.stop();
    }
  });

  it("does not deliver a queued event under a different project", async () => {
    const deliver = vi.fn();
    const monitor = createPhotonIngress({
      projectId: "pho_prj_other",
      queue: createMemoryIngressQueue<PhotonIngressPayload>(),
      deliver,
      onError: vi.fn(),
    });
    monitor.start();
    try {
      expect((await monitor.admit(raw("evt_1"))).kind).toBe("ignored");
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      await monitor.stop();
    }
  });
});
