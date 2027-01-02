import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { withPhotonClient } from "./send.js";
import { resolvePhotonAccount } from "./types.js";
type Directory = NonNullable<ChannelPlugin["directory"]>;
type ListParams = Parameters<NonNullable<Directory["listPeers"]>>[0];
async function listPeers(params: ListParams) {
  const account = resolvePhotonAccount(params);
  const limit = Math.max(1, Math.min(params.limit ?? 100, 200));
  const query = params.query?.trim().toLowerCase();
  return await withPhotonClient(account, async (client) => {
    const result: Array<{
      kind: "user";
      id: string;
      name: string;
      handle: string;
    }> = [];
    let pageToken: string | undefined;
    const tokens = new Set<string>();
    do {
      const page = await client.api.photon.projects.listUsers({
        path: { projectId: account.projectId },
        query: { platform: "imessage", pageSize: 100, pageToken },
      });
      for (const user of page.items)
        if (
          user.platform === "imessage" &&
          user.kind === "human" &&
          (!query || user.handle.toLowerCase().includes(query))
        )
          result.push({
            kind: "user",
            id: user.handle,
            name: user.handle,
            handle: user.handle,
          });
      pageToken = page.nextPageToken;
      if (pageToken && tokens.has(pageToken))
        throw new Error("Photon directory returned a repeated page token");
      if (pageToken) tokens.add(pageToken);
    } while (pageToken && result.length < limit);
    return result.slice(0, limit);
  });
}
export const photonDirectory: Directory = {
  listPeers,
  listPeersLive: listPeers,
};
