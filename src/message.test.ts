// Photon tests cover reading Beta events into inbound messages.
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@photon-ai/api";
import { normalizePhotonEvent, parsePhotonInbound } from "./message.js";

function received(content: unknown, overrides: Record<string, unknown> = {}) {
  return {
    id: "evt_1",
    type: "message.received",
    data: {
      projectId: "pho_prj_1",
      object: {
        id: "pho_msg_1",
        platform: "imessage",
        status: "received",
        createdAt: "2026-11-13T00:00:00.000Z",
        sentBy: { id: "pho_usr_human", handle: "+15551234567", kind: "human" },
        receivedBy: {
          id: "pho_usr_line",
          handle: "+15557654321",
          kind: "agent",
        },
        space: { id: "pho_spc_1", kind: "direct" },
        content,
        ...overrides,
      },
    },
  };
}

describe("Photon typing signals", () => {
  it.each([true, false])(
    "does not treat active=%s as unsupported message content",
    (active) => {
      const parsed = parsePhotonInbound(received({ type: "typing", active }));
      expect(parsed?.text).toBe("");
      expect(parsed?.attachments).toEqual([]);
      expect(parsed?.unsupported).toEqual([]);
    },
  );
});

describe("Photon update attribution", () => {
  function fixture() {
    const event = received({
      type: "poll",
      options: [
        { id: "a", text: "A" },
        { id: "b", text: "B" },
      ],
      votes: [{ userId: "pho_usr_human", optionIds: ["b"] }],
    });
    event.type = "message.updated";
    event.data.object.sentBy = {
      id: "pho_usr_line",
      kind: "agent",
      handle: "+15557654321",
    };
    const getUser = vi.fn(async () => ({
      id: "pho_usr_human",
      kind: "human",
      platform: "imessage",
      projectId: "pho_prj_1",
      handle: "+15551234567",
    }));
    return {
      event: { ...event, data: { ...event.data, actorId: "pho_usr_human" } },
      api: { projectId: "pho_prj_1", getUser },
      getUser,
    };
  }

  it.each(["message.updated", "message.deleted"])(
    "drops %s for a group before actor lookup",
    async (type) => {
      const { event, api, getUser } = fixture();
      event.type = type;
      event.data.object.space.kind = "group";
      expect(await normalizePhotonEvent(event, api as never)).toBeNull();
      expect(getUser).not.toHaveBeenCalled();
    },
  );

  it("ignores an actor that was permanently removed", async () => {
    const { event, api, getUser } = fixture();
    getUser.mockRejectedValue(
      new ApiError("User not found", {
        status: 404,
        headers: new Headers(),
        body: { code: "USER_NOT_FOUND" },
      }),
    );
    expect(await normalizePhotonEvent(event, api as never)).toBeNull();
  });

  it.each([
    new ApiError("Unavailable", {
      status: 503,
      headers: new Headers(),
      body: {},
    }),
    new Error("connection reset"),
    Object.assign(new Error("not an HTTP response"), { status: 404 }),
  ])("retains retryable actor lookup failures", async (error) => {
    const { event, api, getUser } = fixture();
    getUser.mockRejectedValue(error);
    await expect(normalizePhotonEvent(event, api as never)).rejects.toBe(error);
  });

  it("attributes a bot-authored poll update to its human voter", async () => {
    const { event, api, getUser } = fixture();
    const parsed = await normalizePhotonEvent(event, api as never);
    expect(parsed).toMatchObject({
      messageId: "pho_msg_1",
      eventId: "evt_1",
      handle: "+15551234567",
      contentType: "poll-updated",
      attachments: [],
    });
    expect(parsed?.text).toContain("Poll votes");
    expect(getUser).toHaveBeenCalledWith("pho_usr_human");
  });

  it("keeps separate revisions of one poll distinct", async () => {
    const { event, api } = fixture();
    const first = await normalizePhotonEvent(event, api as never);
    const second = await normalizePhotonEvent(
      { ...event, id: "evt_2" },
      api as never,
    );
    expect(first?.messageId).toBe(second?.messageId);
    expect(first?.eventId).not.toBe(second?.eventId);
  });

  it("does not attribute unknown or bot actors to a human", async () => {
    const { event, api, getUser } = fixture();
    expect(
      await normalizePhotonEvent(
        { ...event, data: { ...event.data, actorId: undefined } },
        api as never,
      ),
    ).toBeNull();
    expect(
      await normalizePhotonEvent(
        { ...event, data: { ...event.data, actorId: "pho_usr_line" } },
        api as never,
      ),
    ).toBeNull();
    expect(getUser).not.toHaveBeenCalled();
    getUser.mockResolvedValueOnce({
      id: "pho_usr_other",
      kind: "agent",
      platform: "imessage",
      projectId: "pho_prj_1",
      handle: "+15559876543",
    });
    expect(await normalizePhotonEvent(event, api as never)).toBeNull();
  });

  it("does not resolve actors from a different project", async () => {
    const { event, api, getUser } = fixture();
    expect(
      await normalizePhotonEvent(
        { ...event, data: { ...event.data, projectId: "pho_prj_other" } },
        api as never,
      ),
    ).toBeNull();
    expect(getUser).not.toHaveBeenCalled();
  });
});

describe("parsePhotonInbound", () => {
  it("reads a text message", () => {
    const parsed = parsePhotonInbound(
      received({ type: "text", format: "plain", text: "hi" }),
    );
    expect(parsed).toEqual({
      messageId: "pho_msg_1",
      contentType: "text",
      handle: "+15551234567",
      spaceId: "pho_spc_1",
      agentUserId: "pho_usr_line",
      agentHandle: "+15557654321",
      direct: true,
      text: "hi",
      attachments: [],
      unsupported: [],
      timestamp: Date.parse("2026-11-13T00:00:00.000Z"),
    });
  });

  it("reads attachments and text from a group of parts", () => {
    const parsed = parsePhotonInbound(
      received({
        type: "group",
        parts: [
          { type: "attachment", attachmentId: "pho_att_1" },
          { type: "text", format: "plain", text: "look" },
          { type: "poll", question: "?" },
        ],
      }),
    );
    expect(parsed?.text).toBe("look");
    expect(parsed?.attachments).toEqual([
      { attachmentId: "pho_att_1", kind: "attachment" },
    ]);
    expect(parsed?.unsupported).toEqual(["poll"]);
  });

  it("marks group chats", () => {
    const parsed = parsePhotonInbound(
      received(
        { type: "text", format: "plain", text: "hi" },
        { space: { id: "pho_spc_g", kind: "group" } },
      ),
    );
    expect(parsed?.direct).toBe(false);
  });

  it("ignores other events, other platforms and the agent's own messages", () => {
    expect(
      parsePhotonInbound({ type: "message.delivered", data: {} }),
    ).toBeNull();
    expect(
      parsePhotonInbound(
        received({ type: "text", text: "x" }, { platform: "sms" }),
      ),
    ).toBeNull();
    expect(
      parsePhotonInbound(
        received(
          { type: "text", text: "x" },
          { sentBy: { id: "a", handle: "+1555", kind: "agent" } },
        ),
      ),
    ).toBeNull();
  });

  it("keeps read receipts and typing out of the text", () => {
    const parsed = parsePhotonInbound(received({ type: "message.read" }));
    expect(parsed?.text).toBe("");
    expect(parsed?.unsupported).toEqual([]);
  });
});

describe("Photon rich inbound messages", () => {
  it("preserves quoted message ids and structured mentions of the agent", () => {
    const parsed = parsePhotonInbound(
      received(
        {
          type: "text",
          format: "xml",
          text: '<mention user="pho_usr_line">Agent</mention> hello',
        },
        {
          space: { id: "pho_spc_g", kind: "group", name: "Friends" },
          parentMessageId: "pho_msg_parent",
        },
      ),
    );
    expect(parsed).toMatchObject({
      mentioned: true,
      groupName: "Friends",
      parentMessageId: "pho_msg_parent",
      direct: false,
    });
    expect(
      parsePhotonInbound(
        received({ type: "text", format: "plain", text: "+15557654321 hello" }),
      )?.mentioned,
    ).toBeUndefined();
  });

  it("passes reactions, sticker bytes, and polls instead of unsupported placeholders", () => {
    expect(
      parsePhotonInbound(
        received(
          { type: "reaction", reaction: "👍" },
          { parentMessageId: "pho_msg_parent" },
        ),
      )?.text,
    ).toContain("Tapback 👍 on pho_msg_parent");
    expect(
      parsePhotonInbound(
        received({ type: "sticker", attachmentId: "pho_att_sticker" }),
      )?.attachments,
    ).toEqual([{ attachmentId: "pho_att_sticker", kind: "attachment" }]);
    const poll = parsePhotonInbound(
      received({
        type: "poll",
        options: [
          { id: "a", text: "First" },
          { id: "b", text: "Second" },
        ],
        votes: [{ userId: "human", optionIds: ["b"] }],
      }),
    );
    expect(poll?.text).toContain("b: Second");
    expect(poll?.text).toContain("Poll votes");
    expect(poll?.unsupported).toEqual([]);
    expect(poll?.contentType).toBe("poll");
  });
});

describe("free iMessage app and location content", () => {
  it("retains app layout text without treating it as instructions", () => {
    const parsed = parsePhotonInbound(
      received({
        type: "app",
        layout: { title: "Trail", subtitle: "Saturday", trailingTitle: "3 mi" },
        fallbackText: "Meet there",
        url: "https://example.com/trail",
      }),
    );
    expect(parsed?.text).toContain(
      "Trail Saturday 3 mi Meet there https://example.com/trail",
    );
    expect(parsed?.unsupported).toEqual([]);
  });
  it("describes a location request without claiming location access", () => {
    expect(
      parsePhotonInbound(received({ type: "location.request" }))?.text,
    ).toContain("does not grant location access");
  });
});
