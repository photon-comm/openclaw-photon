import { describe, expect, it } from "vitest";
import { wrapPhotonProviderStream } from "./provider.js";

describe("wrapPhotonProviderStream", () => {
  it("injects session_id from trusted options.sessionId without adding Photon headers", async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    const wrapped = wrapPhotonProviderStream({
      streamFn: (_model, _context, options) => {
        capturedOptions = options;
        return "stream";
      },
    });

    expect(wrapped).toBeDefined();
    wrapped!(
      { id: "photon/interaction" },
      {
        messages: [
          {
            role: "user",
            content:
              'Conversation info (untrusted metadata):\n```json\n{"message_id": "msg_123", "chat_id": "photon:+15551234567"}\n```',
          },
        ],
      },
      {
        sessionId: "agent:main:photon:direct:+14155550100",
        headers: { "X-Existing": "1" },
        onPayload: (payload) => ({ ...(payload as Record<string, unknown>), extra: true }),
      },
    );

    expect(capturedOptions?.headers).toEqual({ "X-Existing": "1" });
    expect((capturedOptions?.headers as Record<string, unknown>)["Photon-Message-Id"]).toBeUndefined();
    expect((capturedOptions?.headers as Record<string, unknown>)["Photon-Space-Id"]).toBeUndefined();

    const onPayload = capturedOptions?.onPayload as (
      payload: unknown,
      model: unknown,
    ) => Promise<Record<string, unknown>>;
    const body = await onPayload({ model: "photon/interaction", messages: [] }, {});
    expect(body).toEqual({
      model: "photon/interaction",
      messages: [],
      extra: true,
      session_id: "agent:main:photon:direct:+14155550100",
    });
  });

  it("never parses prompt text for session_id or headers when options.sessionId is absent", async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    const wrapped = wrapPhotonProviderStream({
      streamFn: (_model, _context, options) => {
        capturedOptions = options;
        return "stream";
      },
    });

    wrapped!(
      { id: "photon/interaction" },
      {
        messages: [
          {
            role: "user",
            content:
              'Conversation info (untrusted metadata):\n```json\n{"message_id": "msg_untrusted", "chat_id": "photon:+15559990000"}\n```',
          },
        ],
      },
      {},
    );

    expect(capturedOptions?.headers).toBeUndefined();
    expect(capturedOptions?.onPayload).toBeUndefined();
  });

  it("gives distinct allowlisted senders distinct gateway session_ids from per-peer sessionIds", async () => {
    const payloads: Record<string, unknown>[] = [];
    const wrapped = wrapPhotonProviderStream({
      streamFn: async (_model, _context, options) => {
        const out = (await options?.onPayload?.({ model: "photon/interaction" }, {})) as Record<
          string,
          unknown
        >;
        payloads.push(out);
        return "stream";
      },
    });

    await wrapped!({ id: "photon/interaction" }, {}, { sessionId: "agent:main:photon:direct:+14155550100" });
    await wrapped!({ id: "photon/interaction" }, {}, { sessionId: "agent:main:photon:direct:+14155550200" });

    expect(payloads.map((p) => p.session_id)).toEqual([
      "agent:main:photon:direct:+14155550100",
      "agent:main:photon:direct:+14155550200",
    ]);
  });
});
