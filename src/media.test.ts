import { describe, expect, it } from "vitest";
import { photonMediaMaxBytes } from "./media.js";
import type { CoreConfig } from "./types.js";

describe("Photon media limits", () => {
  it("respects limits smaller than one MiB", () => {
    expect(
      photonMediaMaxBytes({
        channels: { photon: { mediaMaxMb: 0.25 } },
      } as CoreConfig),
    ).toBe(256 * 1024);
  });
  it("inherits the agent default and caps it to Photon", () => {
    expect(
      photonMediaMaxBytes({
        agents: { defaults: { mediaMaxMb: 2 } },
      } as CoreConfig),
    ).toBe(2 * 1024 * 1024);
    expect(
      photonMediaMaxBytes({
        channels: { photon: { mediaMaxMb: 200 } },
      } as CoreConfig),
    ).toBe(100_000_000);
  });
});
