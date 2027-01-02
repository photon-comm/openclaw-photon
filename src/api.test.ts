// Photon tests cover finding the conversation for a handle and attachment uploads.
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@photon-ai/api";
import { isPhotonParentNotTargetableError, PhotonProjectApi } from "./api.js";
import { PhotonClient } from "./client.js";

function api() {
  return new PhotonProjectApi("pho_prj_1", "pho_sk_test", {
    origin: "https://api.test",
  });
}

describe("isPhotonParentNotTargetableError", () => {
  const issue = {
    code: "parent_message_not_targetable",
    path: "/parentMessageId",
  };
  it.each([
    { status: 422, code: "INVALID_CONTENT", issues: [issue], expected: true },
    { status: 500, code: "INVALID_CONTENT", issues: [issue], expected: false },
    { status: 422, code: "OTHER", issues: [issue], expected: false },
    { status: 422, code: "INVALID_CONTENT", issues: [], expected: false },
    {
      status: 422,
      code: "INVALID_CONTENT",
      issues: [issue, { code: "other", path: "/content" }],
      expected: false,
    },
    {
      status: 422,
      code: "INVALID_CONTENT",
      issues: [{ ...issue, path: "/content" }],
      expected: false,
    },
  ])(
    "only accepts a definite parent rejection ($status, $code, $expected)",
    ({ status, code, issues, expected }) => {
      const error = new ApiError("Invalid Content", {
        status,
        headers: new Headers(),
        body: { code, issues },
      });
      expect(isPhotonParentNotTargetableError(error)).toBe(expected);
    },
  );

  it("rejects lookalike transport errors", () => {
    expect(
      isPhotonParentNotTargetableError({
        status: 422,
        body: { code: "INVALID_CONTENT", issues: [issue] },
      }),
    ).toBe(false);
  });
});

describe("PhotonProjectApi.resolveConversation", () => {
  it("does not query a peer outside the selected conversation", async () => {
    const photon = api();
    vi.spyOn(photon.photon.projects, "getSpace").mockResolvedValue({
      platform: "imessage",
      participantIds: ["pho_usr_line", "pho_usr_peer"],
    } as never);
    const getUser = vi.spyOn(photon, "getUser");
    await expect(
      photon.peerInConversation(
        { spaceId: "pho_spc_1", agentUserId: "pho_usr_line" },
        "pho_usr_other",
      ),
    ).rejects.toThrow(/participants/);
    expect(getUser).not.toHaveBeenCalled();
  });
  it("does not write after the host revokes send custody", async () => {
    const photon = api();
    const send = vi.spyOn(photon.photon.projects, "sendMessage");
    const dispatch = vi.fn(async () => {});
    await expect(
      photon.sendContent(
        { spaceId: "pho_spc_1", agentUserId: "pho_usr_line" },
        { type: "text", format: "plain", text: "Hello" },
        {
          onPlatformSendDispatch: dispatch,
          assertDirectAdapterHandoff: () => {
            throw new Error("custody revoked");
          },
        },
      ),
    ).rejects.toThrow(/custody revoked/);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
  it("uses the handle's shared-line assignment", async () => {
    const photon = api();
    vi.spyOn(photon, "listAssignments").mockResolvedValue([
      { handle: "+15551234567", line: "+15550000001" },
    ]);
    const dedicated = vi
      .spyOn(photon, "listDedicatedLines")
      .mockResolvedValue(["+15550000009"]);
    const user = vi
      .spyOn(photon, "createOrGetUser")
      .mockImplementation(async (handle) =>
        handle === "+15550000001" ? "pho_usr_line" : "pho_usr_peer",
      );
    const space = vi
      .spyOn(photon, "createOrGetSpace")
      .mockResolvedValue("pho_spc_1");

    const conversation = await photon.resolveConversation("+1 555 123 4567");
    expect(conversation).toEqual({
      spaceId: "pho_spc_1",
      agentUserId: "pho_usr_line",
      agentHandle: "+15550000001",
    });
    expect(dedicated).not.toHaveBeenCalled();
    expect(user).toHaveBeenCalledWith("+15551234567");
    expect(space).toHaveBeenCalledWith("pho_usr_line", "pho_usr_peer");
  });

  it("falls back to the project's dedicated line", async () => {
    const photon = api();
    vi.spyOn(photon, "listAssignments").mockResolvedValue([]);
    vi.spyOn(photon, "listDedicatedLines").mockResolvedValue(["+15550000009"]);
    vi.spyOn(photon, "createOrGetUser").mockImplementation(
      async (handle) => `user:${handle}`,
    );
    vi.spyOn(photon, "createOrGetSpace").mockResolvedValue("pho_spc_2");

    const conversation = await photon.resolveConversation("friend@example.com");
    expect(conversation.agentHandle).toBe("+15550000009");
    expect(conversation.agentUserId).toBe("user:+15550000009");
  });

  it("explains a project with no line for the handle", async () => {
    const photon = api();
    vi.spyOn(photon, "listAssignments").mockResolvedValue([]);
    vi.spyOn(photon, "listDedicatedLines").mockResolvedValue([]);
    await expect(photon.resolveConversation("+15551234567")).rejects.toThrow(
      /no iMessage line/,
    );
  });
});

// The bodies below have the shape api.photon.codes returned on 2026-12-04; the
// client's response validation must accept them, or startup and sends fail.
describe("PhotonProjectApi response shapes", () => {
  function apiReturning(body: unknown) {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify(body), { status: 200 }),
    );
    const photon = new PhotonProjectApi("pho_prj_1", "pho_sk_test", {
      origin: "https://api.test",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    return { photon, fetchImpl };
  }

  it("reads a project without createdBy fields", async () => {
    const { photon } = apiReturning({
      agentProfile: {
        avatarUrl: "https://assets.test/a.png",
        firstName: "Agent",
        lastName: null,
      },
      billingInitialization: "completed",
      createdAt: "2026-12-04T09:27:20.114Z",
      deletedAt: null,
      name: "OpenClaw",
      organizationId: "pho_org_1",
      projectId: "pho_prj_1",
      slug: "openclaw-740a12",
      updatedAt: "2026-12-04T09:27:20.114Z",
    });
    await expect(photon.getProject()).resolves.toEqual({
      projectId: "pho_prj_1",
      name: "OpenClaw",
    });
  });

  it("reads shared-line assignments identified by id", async () => {
    const { photon, fetchImpl } = apiReturning({
      assignments: [
        {
          assignedPhoneNumber: "+15550000001",
          createdAt: "2026-12-04T09:27:27.832Z",
          handle: "+15551234567",
          id: "pho_asg_1",
          optIn: { state: "pending" },
          platform: "imessage",
          projectId: "pho_prj_1",
          updatedAt: "2026-12-04T09:27:27.832Z",
        },
      ],
    });
    await expect(photon.listAssignments()).resolves.toEqual([
      { handle: "+15551234567", line: "+15550000001" },
    ]);
    const [request] = fetchImpl.mock.calls[0] as unknown as [Request | string];
    const url = typeof request === "string" ? request : request.url;
    expect(url).toBe(
      "https://api.test/v1/projects/pho_prj_1/platforms/imessage/assignments",
    );
  });
});

describe("PhotonProjectApi.upload", () => {
  it("posts multipart/related with the metadata part first", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "pho_att_1" }), { status: 201 }),
    );
    const photon = new PhotonProjectApi("pho_prj_1", "pho_sk_test", {
      origin: "https://api.test",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    // Not hex, so it can't turn up inside the random boundary.
    const id = await photon.upload({
      buffer: Buffer.from("xyz"),
      contentType: "image/png",
      fileName: "a.png",
    });
    expect(id).toBe("pho_att_1");
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.test/v1/projects/pho_prj_1/attachments");
    const headers = init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toMatch(
      /^multipart\/related; boundary=openclaw-/,
    );
    expect(headers.Authorization).toBe("Bearer pho_sk_test");
    const body = (init.body as Buffer).toString();
    expect(body).toContain(
      '{"contentType":"image/png","sizeBytes":3,"filename":"a.png"}',
    );
    expect(body.indexOf("application/json")).toBeLessThan(body.indexOf("xyz"));
  });
});

describe("PhotonProjectApi typing and read receipts", () => {
  const conversation = { spaceId: "pho_spc_1", agentUserId: "pho_usr_line" };

  function apiAnswering(response: () => Response) {
    const fetchImpl = vi.fn(async (_request: Request) => response());
    const photon = new PhotonProjectApi("pho_prj_1", "pho_sk_test", {
      origin: "https://api.test",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    return { photon, fetchImpl };
  }

  it("sends typing as typing content", async () => {
    const { photon, fetchImpl } = apiAnswering(
      () =>
        new Response(
          JSON.stringify({
            id: "pho_msg_2",
            projectId: "pho_prj_1",
            platform: "imessage",
            status: "dispatched",
            space: {
              id: "pho_spc_1",
              projectId: "pho_prj_1",
              kind: "direct",
              platform: "imessage",
              participantIds: ["pho_usr_line", "pho_usr_peer"],
              details: {},
              metadata: {},
            },
            sentBy: {
              id: "pho_usr_line",
              projectId: "pho_prj_1",
              handle: "+15550000001",
              kind: "agent",
              platform: "imessage",
              details: {},
              metadata: {},
            },
            content: { type: "typing", active: true },
            createdAt: "2026-12-10T03:00:00.000Z",
            updatedAt: "2026-12-10T03:00:00.000Z",
            deletedAt: null,
            metadata: {},
            timestamps: { dispatchedAt: "2026-12-10T03:00:00.000Z" },
          }),
          { status: 202 },
        ),
    );
    await photon.setTyping(conversation, true);
    await photon.setTyping(conversation, false);

    const sent = await Promise.all(
      fetchImpl.mock.calls.map(async ([request]) => ({
        url: request.url,
        method: request.method,
        body: await request.json(),
      })),
    );
    expect(sent).toEqual([
      {
        url: "https://api.test/v1/projects/pho_prj_1/messages",
        method: "POST",
        body: {
          spaceId: "pho_spc_1",
          senderId: "pho_usr_line",
          content: { type: "typing", active: true },
        },
      },
      {
        url: "https://api.test/v1/projects/pho_prj_1/messages",
        method: "POST",
        body: {
          spaceId: "pho_spc_1",
          senderId: "pho_usr_line",
          content: { type: "typing", active: false },
        },
      },
    ]);
  });

  it("reads the id of a message on a platform this API date doesn't know", async () => {
    const { photon } = apiAnswering(
      () =>
        new Response(
          JSON.stringify({
            id: "pho_msg_3",
            projectId: "pho_prj_1",
            platform: "carrier-pigeon",
            status: "dispatched",
            space: {
              id: "pho_spc_1",
              projectId: "pho_prj_1",
              kind: "direct",
              platform: "carrier-pigeon",
              participantIds: ["pho_usr_line", "pho_usr_peer"],
              details: {},
              metadata: {},
            },
            sentBy: {
              id: "pho_usr_line",
              projectId: "pho_prj_1",
              handle: "+15550000001",
              kind: "agent",
              platform: "carrier-pigeon",
              details: {},
              metadata: {},
            },
            content: { type: "text", format: "plain", text: "hi" },
            createdAt: "2026-12-10T03:00:00.000Z",
            updatedAt: "2026-12-10T03:00:00.000Z",
            deletedAt: null,
            metadata: {},
            timestamps: { dispatchedAt: "2026-12-10T03:00:00.000Z" },
          }),
          { status: 202 },
        ),
    );
    await expect(photon.sendText(conversation, "hi")).resolves.toEqual({
      id: "pho_msg_3",
    });
  });

  it("marks the message's Space read", async () => {
    const { photon, fetchImpl } = apiAnswering(
      () => new Response(null, { status: 204 }),
    );
    await photon.markRead("pho_spc_1", "pho_msg_1");

    const [request] = fetchImpl.mock.calls[0];
    expect(`${request.method} ${request.url}`).toBe(
      "POST https://api.test/v1/projects/pho_prj_1/spaces/pho_spc_1/read",
    );
    expect(request.headers.get("idempotency-key")).toBe(
      "openclaw-read:pho_msg_1",
    );
  });

  it("explains a Space Photon is still creating", async () => {
    const { photon } = apiAnswering(() => new Response(null, { status: 202 }));
    await expect(
      photon.createOrGetSpace("pho_usr_line", "pho_usr_peer"),
    ).rejects.toThrow(/still creating/);
  });
});

describe("PhotonClient", () => {
  it("reuses the conversation an inbound message arrived in", async () => {
    const client = new PhotonClient({
      accountId: "default",
      projectId: "pho_prj_1",
      apiKey: "k",
    });
    client.rememberConversation("+1 555 123 4567", {
      spaceId: "pho_spc_1",
      agentUserId: "pho_usr_line",
    });
    const resolve = vi.spyOn(client.api, "resolveConversation");
    const send = vi
      .spyOn(client.api, "sendText")
      .mockResolvedValue({ id: "pho_msg_9" });

    const result = await client.sendText("+15551234567", "hello");
    expect(result).toEqual({ messageId: "pho_msg_9", spaceId: "pho_spc_1" });
    expect(resolve).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      { spaceId: "pho_spc_1", agentUserId: "pho_usr_line" },
      "hello",
    );
  });
});

describe("Photon rich send boundaries", () => {
  const conversation = { spaceId: "pho_spc_1", agentUserId: "pho_usr_line" };
  it("checks quoted message scope before dispatch", async () => {
    const photon = api();
    const get = vi
      .spyOn(photon.photon.projects, "getMessage")
      .mockResolvedValue({
        platform: "imessage",
        space: { platform: "imessage", id: "pho_spc_other" },
      } as never);
    const send = vi.spyOn(photon.photon.projects, "sendMessage");
    await expect(
      photon.sendContent(
        conversation,
        { type: "reaction", reaction: "👍" },
        { parentMessageId: "pho_msg_other" },
      ),
    ).rejects.toThrow(/selected iMessage conversation/);
    expect(get).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("sends quoted text and effects with the versioned SDK", async () => {
    const photon = api();
    vi.spyOn(photon, "messageInConversation").mockResolvedValue({} as never);
    const send = vi
      .spyOn(photon.photon.projects, "sendMessage")
      .mockResolvedValue({ id: "pho_msg_result" } as never);
    await photon.sendText(conversation, "Hi", {
      parentMessageId: "pho_msg_parent",
      imessage: { sendEffect: "confetti" },
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        body: {
          spaceId: "pho_spc_1",
          senderId: "pho_usr_line",
          content: { type: "text", format: "plain", text: "Hi" },
          parentMessageId: "pho_msg_parent",
          imessage: { sendEffect: "confetti" },
        },
      }),
    );
  });

  it("validates voice-note constraints before uploading", async () => {
    const photon = api();
    const upload = vi
      .spyOn(photon, "upload")
      .mockResolvedValue("pho_att_voice");
    const send = vi
      .spyOn(photon, "sendContent")
      .mockResolvedValue({ id: "pho_msg_voice" });
    const file = {
      buffer: Buffer.from("aac"),
      fileName: "note.m4a",
      contentType: "audio/mp4",
    };
    await expect(
      photon.sendFile(conversation, file, {
        audioAsVoice: true,
        parentMessageId: "pho_msg_parent",
      }),
    ).rejects.toThrow(/cannot quote/);
    await expect(
      photon.sendFile(
        conversation,
        { ...file, contentType: "audio/mpeg" },
        { audioAsVoice: true },
      ),
    ).rejects.toThrow(/AAC/);
    expect(upload).not.toHaveBeenCalled();
    await photon.sendFile(conversation, file, { audioAsVoice: true });
    expect(send).toHaveBeenCalledWith(
      conversation,
      { type: "voice", attachmentId: "pho_att_voice" },
      {},
    );
  });

  it("never re-resolves an explicit Space as a direct conversation", async () => {
    const client = new PhotonClient({
      accountId: "default",
      projectId: "pho_prj_1",
      apiKey: "pho_sk_test",
    });
    const lookup = vi
      .spyOn(client.api, "conversationBySpace")
      .mockResolvedValue(conversation);
    const dm = vi.spyOn(client.api, "resolveConversation");
    const send = vi
      .spyOn(client.api, "sendText")
      .mockResolvedValue({ id: "pho_msg_result" });
    await client.sendText("space:pho_spc_1", "Group reply");
    expect(lookup).toHaveBeenCalledWith("pho_spc_1");
    expect(dm).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(conversation, "Group reply");
  });

  it("enforces the download limit while streaming even with incorrect metadata", async () => {
    let cancelled = false;
    const photon = new PhotonProjectApi("pho_prj_1", "pho_sk_test", {
      origin: "https://api.test",
      fetch: vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(6));
              },
              cancel() {
                cancelled = true;
              },
            }),
          ),
      ) as typeof fetch,
    });
    vi.spyOn(photon.photon.projects, "getAttachment").mockResolvedValue({
      sizeBytes: 1,
      contentType: "image/png",
    } as never);
    await expect(photon.downloadAttachment("pho_att_big", 5)).rejects.toThrow(
      /exceeds mediaMaxMb/,
    );
    expect(cancelled).toBe(true);
  });
});
