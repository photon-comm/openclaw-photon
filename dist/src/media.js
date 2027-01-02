import { resolveChannelMediaMaxBytes } from "openclaw/plugin-sdk/account-helpers";
import { resolvePhotonAccount } from "./types.js";
export function photonMediaMaxBytes(cfg, accountId, platformLimit = 100_000_000) {
    const limit = resolveChannelMediaMaxBytes({
        cfg,
        accountId,
        resolveChannelLimitMb: ({ accountId: id }) => resolvePhotonAccount({ cfg, accountId: id }).config.mediaMaxMb,
    });
    return Math.min(limit ?? 20 * 1024 * 1024, platformLimit);
}
