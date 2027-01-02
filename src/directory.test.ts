import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  listUsers: vi.fn(),
  listSpaces: vi.fn(),
  getSpace: vi.fn(),
  getUser: vi.fn(),
}));
vi.mock("./send.js", () => ({
  withPhotonClient: async (
    _account: unknown,
    run: (client: unknown) => unknown,
  ) => run({ api: { photon: { projects: mocks }, getUser: mocks.getUser } }),
}));
import { photonDirectory } from "./directory.js";

beforeEach(() => vi.resetAllMocks());
const params = {
  cfg: {
    channels: {
      photon: { projectId: "pho_prj_test", apiKey: "pho_sk_fixture" },
    },
  },
  runtime: {},
};

describe("Photon directory", () => {
  it("lists iMessage human handles and preserves pagination across empty pages", async () => {
    mocks.listUsers
      .mockResolvedValueOnce({ items: [], nextPageToken: "next" })
      .mockResolvedValueOnce({
        items: [
          { platform: "imessage", kind: "human", handle: "+15551234567" },
          { platform: "imessage", kind: "agent", handle: "+15550000001" },
          { platform: "sms", kind: "human", handle: "+15559876543" },
        ],
      });
    expect(await photonDirectory.listPeers!(params as never)).toEqual([
      {
        kind: "user",
        id: "+15551234567",
        handle: "+15551234567",
        name: "+15551234567",
      },
    ]);
    expect(mocks.listUsers).toHaveBeenCalledTimes(2);
    expect(mocks.listUsers.mock.calls[0][0].query.pageSize).toBe(100);
  });
  it("does not loop forever on a repeated provider page token", async () => {
    mocks.listUsers.mockResolvedValue({ items: [], nextPageToken: "same" });
    await expect(photonDirectory.listPeers!(params as never)).rejects.toThrow(
      /repeated page token/,
    );
  });
});
