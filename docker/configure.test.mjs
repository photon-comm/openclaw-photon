import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  configureOpenClaw,
  DEFAULT_MODEL,
  DEFAULT_PLUGIN_DIR,
  mergeOpenClawConfig,
  validateEnv,
} from "./configure.mjs";

const BASE_ENV = {
  OPENROUTER_API_KEY: "sk-or-v1-secret-value-never-logged",
  PHOTON_API_KEY: "pho_sk_01h455vb4pex5vsknk084sn02q_secret",
  PHOTON_PROJECT_ID: "pho_prj_01h455vb4pex5vsknk084sn02q",
};

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-template-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { force: true, recursive: true });
  }
});

describe("docker/configure.mjs", () => {
  it("reports missing required variables without leaking values", () => {
    const result = validateEnv({
      OPENROUTER_API_KEY: "sk-or-v1-top-secret",
    });

    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("PHOTON_PROJECT_ID");
    expect(result.errors.join("\n")).toContain("PHOTON_API_KEY");
    expect(result.errors.join("\n")).not.toContain("sk-or-v1-top-secret");
  });

  it("normalizes E.164 phone numbers and iMessage emails in PHOTON_ALLOWED_USERS", () => {
    const result = validateEnv({
      ...BASE_ENV,
      PHOTON_ALLOWED_USERS: " +1 (415) 555-0100 , Ada@iCloud.com, +14155550100 ",
    });

    expect(result.ok).toBe(true);
    expect(result.allowedUsers).toEqual(["+14155550100", "ada@icloud.com"]);
  });

  it("rejects malformed PHOTON_ALLOWED_USERS entries, whitespace in OPENCLAW_MODEL, and invalid PHOTON_API_ORIGIN", () => {
    const result = validateEnv({
      ...BASE_ENV,
      OPENCLAW_MODEL: "anthropic/claude sonnet",
      PHOTON_ALLOWED_USERS: "+14155550100,not-a-handle",
      PHOTON_API_ORIGIN: "ftp://api.photon.codes",
    });

    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("entry 2"),
        expect.stringContaining("OPENCLAW_MODEL"),
        expect.stringContaining("PHOTON_API_ORIGIN"),
      ]),
    );

    const emptyEntries = validateEnv({
      ...BASE_ENV,
      OPENCLAW_MODEL: "openrouter/",
      PHOTON_ALLOWED_USERS: " , , ",
    });
    expect(emptyEntries.ok).toBe(false);
    expect(emptyEntries.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("PHOTON_ALLOWED_USERS"),
        expect.stringContaining("OPENCLAW_MODEL"),
      ]),
    );

    const missingPlus = validateEnv({
      ...BASE_ENV,
      PHOTON_ALLOWED_USERS: "415-555-0100",
    });
    expect(missingPlus.ok).toBe(false);
    expect(missingPlus.errors).toEqual(
      expect.arrayContaining([expect.stringContaining("entry 1")]),
    );
  });

  it("prefixes bare OpenRouter model slugs while preserving openrouter/ prefix", () => {
    expect(validateEnv(BASE_ENV).model).toBe(DEFAULT_MODEL);
    expect(validateEnv({ ...BASE_ENV, OPENCLAW_MODEL: "z-ai/glm-5.2" }).model).toBe(
      "openrouter/z-ai/glm-5.2",
    );
    expect(
      validateEnv({ ...BASE_ENV, OPENCLAW_MODEL: "openrouter/anthropic/claude-sonnet-4.5" }).model,
    ).toBe("openrouter/anthropic/claude-sonnet-4.5");
  });

  it("writes openclaw.json with allowlist policy, no secrets on disk, and preserves existing settings", () => {
    const stateDir = makeTempDir();
    const configPath = path.join(stateDir, "openclaw.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        channels: {
          photon: {
            apiKey: "pho_sk_stale",
            mediaMaxMb: 10,
            projectId: "pho_prj_stale",
          },
        },
        gateway: { bind: "lan", port: 18789 },
        plugins: {
          entries: { "memory-core": { enabled: true } },
          load: { paths: ["/custom/plugin"] },
        },
      }),
    );

    const logs = [];
    const ok = configureOpenClaw({
      env: {
        ...BASE_ENV,
        OPENCLAW_MODEL: "anthropic/claude-sonnet-4.5",
        OPENCLAW_STATE_DIR: stateDir,
        PHOTON_ALLOWED_USERS: "+14155550100,ada@icloud.com",
      },
      fail: (line) => logs.push(`ERR:${line}`),
      info: (line) => logs.push(`INFO:${line}`),
    });

    expect(ok).toBe(true);
    const writtenText = readFileSync(configPath, "utf8");
    expect(writtenText).not.toContain(BASE_ENV.PHOTON_API_KEY);
    expect(writtenText).not.toContain(BASE_ENV.OPENROUTER_API_KEY);
    expect(writtenText).not.toContain("pho_sk_stale");
    expect(writtenText).not.toContain("pho_prj_stale");

    const written = JSON.parse(writtenText);
    expect(written).toEqual({
      agents: {
        defaults: {
          model: { primary: "openrouter/anthropic/claude-sonnet-4.5" },
        },
      },
      channels: {
        photon: {
          allowFrom: ["+14155550100", "ada@icloud.com"],
          dmPolicy: "allowlist",
          enabled: true,
          mediaMaxMb: 10,
        },
      },
      gateway: { bind: "lan", mode: "local", port: 18789 },
      plugins: {
        entries: {
          "memory-core": { enabled: true },
          photon: { enabled: true },
        },
        load: { paths: ["/custom/plugin", DEFAULT_PLUGIN_DIR] },
      },
    });
  });

  it("configures open dmPolicy when PHOTON_ALLOWED_USERS is empty and defaults gateway bind to loopback", () => {
    const merged = mergeOpenClawConfig(
      {},
      { allowedUsers: [], model: DEFAULT_MODEL, pluginDir: DEFAULT_PLUGIN_DIR },
    );

    expect(merged.gateway).toEqual({ bind: "loopback", mode: "local" });
    expect(merged.plugins.allow).toBeUndefined();
    expect(merged.channels.photon).toEqual({
      allowFrom: ["*"],
      dmPolicy: "open",
      enabled: true,
    });
    expect(merged.tools).toEqual({
      deny: ["automations", "gateway", "plugins"],
      elevated: { enabled: false },
      profile: "messaging",
    });
    expect(merged.session).toEqual({ dmScope: "per-channel-peer" });
  });

  it("keeps explicit tools.profile and session.dmScope in open mode and adds neither in allowlist mode", () => {
    const options = { allowedUsers: [], model: DEFAULT_MODEL, pluginDir: DEFAULT_PLUGIN_DIR };
    const explicit = mergeOpenClawConfig(
      { session: { dmScope: "main" }, tools: { deny: ["browser"], profile: "full" } },
      options,
    );
    expect(explicit.tools).toEqual({ deny: ["browser"], profile: "full" });
    expect(explicit.session).toEqual({ dmScope: "main" });

    const allowlisted = mergeOpenClawConfig({}, { ...options, allowedUsers: ["+14155550100"] });
    expect(allowlisted.tools).toBeUndefined();
    expect(allowlisted.session).toBeUndefined();
  });

  it("adds both photon and openrouter to an existing plugins.allow", () => {
    const merged = mergeOpenClawConfig(
      { plugins: { allow: ["memory-core"] } },
      { allowedUsers: ["+14155550100"], model: DEFAULT_MODEL, pluginDir: DEFAULT_PLUGIN_DIR },
    );
    expect(merged.plugins.allow).toEqual(["memory-core", "photon", "openrouter"]);
  });

  it("parses JSON5 openclaw.json and ensures photon is present when plugins.allow is already set", () => {
    const stateDir = makeTempDir();
    const configPath = path.join(stateDir, "openclaw.json");
    writeFileSync(
      configPath,
      `{
        // Existing user comment and trailing comma
        plugins: {
          allow: ["openrouter", "memory-core"],
        },
      }\n`,
    );

    const ok = configureOpenClaw({
      env: {
        ...BASE_ENV,
        OPENCLAW_STATE_DIR: stateDir,
      },
      fail: () => {},
      info: () => {},
    });

    expect(ok).toBe(true);
    const written = JSON.parse(readFileSync(configPath, "utf8"));
    expect(written.plugins.allow).toEqual(["openrouter", "memory-core", "photon"]);
  });
});
