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

  it("keeps admission order for events stored in the same millisecond", async () => {
    const queue = createMemoryIngressQueue<PhotonIngressPayload>();
    const delivered: string[] = [];
    const ingress = () =>
      createPhotonIngress({
        projectId: "pho_prj_test",
        queue,
        deliver: async (event) => {
          delivered.push(event.event.type!);
        },
        onError: vi.fn(),
      });
    const clock = vi.spyOn(Date, "now").mockReturnValue(1234);
    const before = ingress();
    // By ID alone the edit's pho_evt_... would come before the pho_msg_... it edits.
    await before.admit(raw("pho_evt_1"));
    await before.admit(raw("pho_evt_2", "message.updated"));
    clock.mockRestore();
    expect(delivered).toEqual([]);

    const after = ingress();
    after.start();
    try {
      await vi.waitFor(() => expect(delivered).toHaveLength(2));
      expect(delivered).toEqual(["message.received", "message.updated"]);
    } finally {
      await after.stop();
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
