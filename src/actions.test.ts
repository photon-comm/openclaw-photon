import { afterEach, describe, expect, it, vi } from "vitest";
import { photonActions } from "./actions.js";
import {
  clearActivePhotonClient,
  PhotonClient,
  setActivePhotonClient,
} from "./client.js";
import type { CoreConfig } from "./types.js";

const cfg: CoreConfig = {
  channels: { photon: { projectId: "pho_prj_test", apiKey: "pho_sk_test" } },
} as CoreConfig;
const conversation = { spaceId: "pho_spc_test", agentUserId: "pho_usr_agent" };
const client = new PhotonClient({
  accountId: "default",
  projectId: "pho_prj_test",
  apiKey: "pho_sk_test",
});
function setup() {
  client.rememberConversation("space:pho_spc_test", conversation);
  setActivePhotonClient("default", client);
  const send = vi
    .spyOn(client.api, "sendContent")
    .mockResolvedValue({ id: "pho_msg_sent" });
  const get = vi.spyOn(client.api, "messageInConversation").mockResolvedValue({
    id: "pho_msg_original",
    content: { type: "text", text: "original", format: "plain" },
    sentBy: { id: "pho_usr_agent", kind: "agent", platform: "imessage" },
  } as never);
  const edit = vi.spyOn(client.api, "updateMessage").mockResolvedValue();
  const remove = vi.spyOn(client.api, "deleteMessage").mockResolvedValue();
  const updateSpace = vi
    .spyOn(client.api.photon.projects, "updateSpace")
    .mockResolvedValue(undefined);
  return { send, get, edit, remove, updateSpace };
}
async function act(
  action: string,
  params: Record<string, unknown> = {},
  owner = false,
) {
  return await photonActions.handleAction!({
    action,
    cfg,
    params: { to: "space:pho_spc_test", ...params },
    channel: "photon",
    senderIsOwner: owner,
  } as never);
}
afterEach(() => {
  vi.restoreAllMocks();
  clearActivePhotonClient("default", client);
});

describe("Photon action discovery", () => {
  it("advertises implemented actions only for configured accounts", () => {
    expect(photonActions.describeMessageTool({ cfg: {} })).toBeNull();
    const found = photonActions.describeMessageTool({ cfg });
    expect(found?.actions).toEqual(
      expect.arrayContaining(["react", "poll", "read", "edit", "channel-edit"]),
    );
    expect(found?.schema).toBeDefined();
    const schemas = [found?.schema].flat();
    expect(schemas.some((schema) => schema?.properties?.effect)).toBe(true);
  });
});

describe("Photon actions", () => {
  it("reads only an admitted conversation participant's location and keeps null fixes", async () => {
    setup();
    const peer = vi
      .spyOn(client.api, "peerInConversation")
      .mockResolvedValue({ id: "pho_usr_peer" } as never);
    const getLocation = vi
      .spyOn(client.api.photon.projects, "getUserLocation")
      .mockResolvedValue({ coordinates: null, address: null, locatedAt: null });
    const result = await act("channel-info", {
      photonInfo: "location",
      photonUserId: "pho_usr_peer",
    });
    expect(peer).toHaveBeenCalledWith(conversation, "pho_usr_peer");
    expect(getLocation).toHaveBeenCalledWith({
      path: { projectId: "pho_prj_test", userId: "pho_usr_peer" },
      query: { actorId: "pho_usr_agent" },
    });
    expect(result.details).toMatchObject({
      coordinates: null,
      locatedAt: null,
    });
    peer.mockRejectedValueOnce(new Error("outside participants"));
    await expect(
      act("channel-info", {
        photonInfo: "location",
        photonUserId: "pho_usr_other",
      }),
    ).rejects.toThrow("outside participants");
    expect(getLocation).toHaveBeenCalledTimes(1);
  });
  it("lists locations only in the selected Space using its agent perspective", async () => {
    setup();
    const list = vi
      .spyOn(client.api.photon.projects, "listSpaceLocations")
      .mockResolvedValue({ items: [] });
    await act("channel-info", { photonInfo: "locations" });
    expect(list).toHaveBeenCalledWith({
      path: { projectId: "pho_prj_test", spaceId: "pho_spc_test" },
      query: { actorId: "pho_usr_agent" },
    });
  });

  it("appends poll choices without replacing options or copying votes", async () => {
    const { get, edit } = setup();
    get.mockResolvedValueOnce({
      content: {
        type: "poll",
        options: [
          { id: "option-a", text: "A" },
          { id: "option-b", text: "B" },
        ],
        votes: [{ userId: "peer", optionIds: ["option-a"] }],
      },
    } as never);
    await act("edit", {
      messageId: "pho_msg_poll",
      photonPollAddOptions: ["C"],
    });
    expect(edit).toHaveBeenCalledWith(conversation, "pho_msg_poll", {
      type: "poll",
      options: [
        { id: "option-a", text: "A" },
        { id: "option-b", text: "B" },
        { text: "C" },
      ],
    });
  });

  it("scopes Focus lookups through the selected conversation", async () => {
    setup();
    const peer = vi.spyOn(client.api, "peerInConversation").mockResolvedValue({
      id: "pho_usr_peer",
      kind: "human",
      platform: "imessage",
    } as never);
    const focus = vi
      .spyOn(client.api.photon.projects, "getUserNotificationStatus")
      .mockResolvedValue({ silenced: false } as never);
    await act("channel-info", {
      photonInfo: "focus",
      photonUserId: "pho_usr_peer",
    });
    expect(peer).toHaveBeenCalledWith(conversation, "pho_usr_peer");
    expect(focus).toHaveBeenCalledWith({
      path: { projectId: "pho_prj_test", userId: "pho_usr_peer" },
      query: { actorId: conversation.agentUserId },
    });
  });
  it("requires an effect selector and passes it to the outbound send", async () => {
    setup();
    const sendText = vi.spyOn(client, "sendText").mockResolvedValue({
      messageId: "pho_msg_sent",
      spaceId: conversation.spaceId,
    });
    await expect(
      act("sendWithEffect", { message: "Celebrate" }),
    ).rejects.toThrow(/requires effect/);
    expect(sendText).not.toHaveBeenCalled();
    await act("sendWithEffect", { message: "Celebrate", effect: "confetti" });
    expect(sendText).toHaveBeenCalledWith("space:pho_spc_test", "Celebrate", {
      imessage: { sendEffect: "confetti" },
    });
  });
  it("sends native content and iMessage options after SDK validation", async () => {
    const { send } = setup();
    await act("send", {
      message: "Hi",
      photonContent: {
        type: "text",
        format: "xml",
        text: '<effect name="shake">Hi</effect>',
      },
      photonImessage: { sendEffect: "confetti" },
    });
    expect(send).toHaveBeenCalledWith(
      conversation,
      { type: "text", format: "xml", text: '<effect name="shake">Hi</effect>' },
      { parentMessageId: undefined, imessage: { sendEffect: "confetti" } },
    );
    await expect(
      act("send", {
        message: "Invalid native content",
        photonContent: { type: "not-a-content-type" },
      }),
    ).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("requires generic fallback text for native sends before contacting Photon", async () => {
    const { send } = setup();
    await expect(
      act("send", {
        photonContent: { type: "text", format: "plain", text: "Hi" },
      }),
    ).rejects.toThrow(/message fallback text/);
    expect(send).not.toHaveBeenCalled();
  });

  it("quotes the parent for Tapbacks and removes only agent reaction messages", async () => {
    const { send, get, remove } = setup();
    await act("react", { messageId: "pho_msg_parent", emoji: "👍" });
    expect(send).toHaveBeenCalledWith(
      conversation,
      { type: "reaction", kind: "emoji", reaction: "👍" },
      { parentMessageId: "pho_msg_parent" },
    );
    await expect(
      act("react", { messageId: "pho_msg_parent", remove: true }),
    ).rejects.toThrow(/reaction's messageId/);
    expect(remove).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({
      content: { type: "reaction" },
      sentBy: { id: "pho_usr_agent", kind: "agent", platform: "imessage" },
    } as never);
    await act("react", { messageId: "pho_msg_reaction", remove: true });
    expect(remove).toHaveBeenCalledWith(conversation, "pho_msg_reaction");
  });

  it("checks edits/deletes in the selected conversation and preserves explicit XML", async () => {
    const { edit, remove } = setup();
    await act("edit", {
      messageId: "pho_msg_original",
      message: "<b>Edited</b>",
      photonFormat: "xml",
    });
    expect(edit).toHaveBeenCalledWith(conversation, "pho_msg_original", {
      type: "text",
      format: "xml",
      text: "<b>Edited</b>",
    });
    await act("unsend", { messageId: "pho_msg_original" });
    expect(remove).toHaveBeenCalledWith(conversation, "pho_msg_original");
  });

  it("sends poll questions separately and uses Photon option IDs for votes", async () => {
    const { send, get } = setup();
    const text = vi.spyOn(client, "sendText").mockResolvedValue({
      messageId: "pho_msg_question",
      spaceId: conversation.spaceId,
    });
    await act("poll", {
      pollQuestion: "Day?",
      pollOption: ["Monday", "Tuesday"],
    });
    expect(text).toHaveBeenCalledWith("space:pho_spc_test", "Day?");
    expect(send).toHaveBeenCalledWith(
      conversation,
      { type: "poll", options: [{ text: "Monday" }, { text: "Tuesday" }] },
      { parentMessageId: undefined },
    );
    get.mockResolvedValue({
      content: {
        type: "poll",
        options: [
          { id: "a", text: "Monday" },
          { id: "b", text: "Tuesday" },
        ],
      },
    } as never);
    await act("poll-vote", { pollId: "pho_msg_poll", pollOptionIndex: 2 });
    expect(send).toHaveBeenLastCalledWith(
      conversation,
      { type: "poll.vote", optionIds: ["b"] },
      { parentMessageId: "pho_msg_poll" },
    );
    await expect(
      act("poll-vote", {
        pollId: "pho_msg_poll",
        pollOptionId: "other-poll-option",
      }),
    ).rejects.toThrow(/Choose option IDs/);
    await expect(act("poll", { pollOption: ["one"] })).rejects.toThrow(/2–12/);
  });

  it("bounds and scopes history to the selected Space and sender", async () => {
    setup();
    const list = vi
      .spyOn(client.api.photon.projects, "listMessages")
      .mockResolvedValue({ items: [], nextPageToken: "next" });
    await act("read", { limit: 12, photonPageToken: "page" });
    expect(list).toHaveBeenCalledWith({
      path: { projectId: "pho_prj_test" },
      query: {
        spaceId: "pho_spc_test",
        perspectiveUserId: "pho_usr_agent",
        pageSize: 12,
        pageToken: "page",
      },
    });
    await expect(act("read", { limit: 201 })).rejects.toThrow(/1–200/);
  });
});

describe("Photon send dispatch selection", () => {
  it("keeps ordinary media sends on core delivery and opts in only for native content", async () => {
    const payload = {
      text: "Photo",
      mediaUrl: "https://example.test/photo.png",
    };
    const prepare = photonActions.prepareSendPayload!;
    expect(await prepare({ ctx: { params: {} }, payload } as never)).toBe(
      payload,
    );
    expect(
      await prepare({
        ctx: {
          params: {
            photonContent: { type: "text", format: "plain", text: "Native" },
          },
        },
        payload: { text: "Fallback" },
      } as never),
    ).toMatchObject({
      text: "Fallback",
      channelData: {
        photon: { content: { type: "text", format: "plain", text: "Native" } },
      },
    });
    await expect(
      async () =>
        await prepare({
          ctx: { params: { photonContent: { type: "profile" } } },
          payload,
        } as never),
    ).rejects.toThrow(/do not combine/);
  });
});
