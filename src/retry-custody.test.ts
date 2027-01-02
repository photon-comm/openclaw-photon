import { afterEach, describe, expect, it, vi } from "vitest";
import { PhotonProjectApi } from "./api.js";
import { handlePhotonAction } from "./actions-runtime.js";
import {
  PhotonClient,
  setActivePhotonClient,
  clearActivePhotonClient,
} from "./client.js";

const conversation = { spaceId: "pho_spc_test", agentUserId: "pho_usr_line" };
const file = {
  buffer: Buffer.from("fixture"),
  contentType: "image/png",
  fileName: "fixture.png",
};
afterEach(() => vi.restoreAllMocks());

describe("Photon retry and write custody", () => {
  it("replays the upload before recovering a lost durable send response", async () => {
    const attachments = new Map<string, string>();
    const upload = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const key = new Headers(init?.headers).get("Idempotency-Key")!;
      if (!attachments.has(key))
        attachments.set(key, `pho_att_${attachments.size + 1}`);
      return new Response(JSON.stringify({ id: attachments.get(key) }), {
        status: 201,
      });
    });
    const api = new PhotonProjectApi("pho_prj_test", "pho_sk_fixture", {
      fetch: upload as typeof fetch,
    });
    const send = vi
      .spyOn(api.photon.projects, "sendMessage")
      .mockRejectedValueOnce(new Error("response lost after acceptance"))
      .mockResolvedValue({ id: "pho_msg_sent" } as never);
    const options = { idempotencyKey: "openclaw-durable:fixture:0" };
    await expect(api.sendFile(conversation, file, options)).rejects.toThrow(
      "response lost",
    );
    await expect(api.sendFile(conversation, file, options)).resolves.toEqual({
      id: "pho_msg_sent",
    });
    expect(attachments.size).toBe(1);
    expect(
      new Headers(upload.mock.calls[0][1]?.headers).get("Idempotency-Key"),
    ).toBe("openclaw-durable:fixture:0:upload");
    expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
  });

  it("does not deduplicate independent manual read-position changes", async () => {
    const api = new PhotonProjectApi("pho_prj_test", "pho_sk_fixture");
    const read = vi
      .spyOn(api.photon.projects, "markSpaceRead")
      .mockResolvedValue(undefined);
    await api.markRead("pho_spc_first");
    await api.markRead("pho_spc_first");
    await api.markRead("pho_spc_second");
    const keys = read.mock.calls.map(
      ([input]) => input.headers?.idempotencyKey,
    );
    expect(new Set(keys).size).toBe(3);
    expect(keys.every((key) => key && key !== "openclaw-read:")).toBe(true);
  });

  it("rechecks cancellation after message-scope validation", async () => {
    const api = new PhotonProjectApi("pho_prj_test", "pho_sk_fixture");
    const abort = new AbortController();
    vi.spyOn(api, "messageInConversation").mockImplementation(async () => {
      abort.abort();
      return {} as never;
    });
    const update = vi
      .spyOn(api.photon.projects, "updateMessage")
      .mockResolvedValue(undefined);
    await expect(
      api.updateMessage(
        conversation,
        "pho_msg_test",
        { type: "text", format: "plain", text: "new" },
        { signal: abort.signal },
      ),
    ).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "revoked"])(
    "does not change the background after scope resolution when %s",
    async (reason) => {
      const client = new PhotonClient({
        accountId: "default",
        projectId: "pho_prj_test",
        apiKey: "pho_sk_fixture",
      });
      client.rememberConversation("space:pho_spc_test", conversation);
      setActivePhotonClient("default", client);
      const abort = new AbortController();
      let authorized = true;
      vi.spyOn(client, "conversationFor").mockImplementation(async () => {
        if (reason === "cancelled") abort.abort();
        else authorized = false;
        return conversation;
      });
      const update = vi
        .spyOn(client.api.photon.projects, "updateSpace")
        .mockResolvedValue(undefined);
      try {
        await expect(
          handlePhotonAction({
            action: "channel-edit",
            channel: "photon",
            senderIsOwner: true,
            cfg: {
              channels: {
                photon: { projectId: "pho_prj_test", apiKey: "pho_sk_fixture" },
              },
            },
            params: {
              to: "space:pho_spc_test",
              photonSpaceUpdate: { background: { preset: "colorStone" } },
            },
            abortSignal: abort.signal,
            assertDirectAdapterHandoff: () => {
              if (!authorized) throw new Error("authority revoked");
            },
          } as never),
        ).rejects.toThrow();
        expect(update).not.toHaveBeenCalled();
      } finally {
        clearActivePhotonClient("default", client);
      }
    },
  );
});

describe("reaction removal custody", () => {
  it("does not delete after authority is revoked in the final message lookup", async () => {
    const client = new PhotonClient({
      accountId: "default",
      projectId: "pho_prj_test",
      apiKey: "pho_sk_fixture",
    });
    client.rememberConversation("space:pho_spc_test", conversation);
    setActivePhotonClient("default", client);
    let authorized = true;
    let reads = 0;
    vi.spyOn(client.api, "messageInConversation").mockImplementation(
      async () => {
        if (++reads === 2) authorized = false;
        return {
          content: { type: "reaction" },
          sentBy: {
            id: conversation.agentUserId,
            kind: "agent",
            platform: "imessage",
          },
        } as never;
      },
    );
    const remove = vi
      .spyOn(client.api.photon.projects, "deleteMessage")
      .mockResolvedValue(undefined);
    try {
      await expect(
        handlePhotonAction({
          action: "react",
          channel: "photon",
          cfg: {
            channels: {
              photon: { projectId: "pho_prj_test", apiKey: "pho_sk_fixture" },
            },
          },
          params: {
            to: "space:pho_spc_test",
            messageId: "pho_msg_reaction",
            remove: true,
          },
          assertDirectAdapterHandoff: () => {
            if (!authorized) throw new Error("revoked");
          },
        } as never),
      ).rejects.toThrow(/revoked/);
      expect(remove).not.toHaveBeenCalled();
    } finally {
      clearActivePhotonClient("default", client);
    }
  });
});
