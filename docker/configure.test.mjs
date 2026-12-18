import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildGatewayBaseUrl,
  configureOpenClaw,
  DEFAULT_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  DEFAULT_PLUGIN_DIR,
  mergeOpenClawConfig,
  PHOTON_CATALOG_MODELS,
  resolveModel,
  validateEnv,
} from "./configure.mjs";

const PHOTON_ENV = {
  PHOTON_API_KEY: "pho_sk_01h455vb4pex5vsknk084sn02q_secret",
  PHOTON_PROJECT_ID: "pho_prj_01h455vb4pex5vsknk084sn02q",
};

const OPENROUTER_ENV = {
  ...PHOTON_ENV,
  OPENROUTER_API_KEY: "sk-or-v1-secret-value-never-logged",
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
  it("reports missing required variables without leaking values or requiring OPENROUTER_API_KEY", () => {
    const result = validateEnv({
      OPENROUTER_API_KEY: "sk-or-v1-top-secret",
    });

    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("PHOTON_PROJECT_ID");
    expect(result.errors.join("\n")).toContain("PHOTON_API_KEY");
    expect(result.errors.join("\n")).not.toContain("OPENROUTER_API_KEY");
    expect(result.errors.join("\n")).not.toContain("sk-or-v1-top-secret");

    expect(validateEnv(PHOTON_ENV).ok).toBe(true);
  });

  it("names the model variable that was used when it is invalid", () => {
    const legacy = validateEnv({
      ...PHOTON_ENV,
      OPENROUTER_API_KEY: "sk-or-v1-test",
      OPENCLAW_MODEL: "bad model",
    });
    expect(legacy.errors).toContain(
      `OPENCLAW_MODEL must be a valid model id with no spaces, like ${DEFAULT_OPENROUTER_MODEL}.`,
    );

    const picked = validateEnv({ ...PHOTON_ENV, MODEL: "bad model" });
    expect(picked.errors).toContain(
      "MODEL must be a valid model id with no spaces, like photon/interaction.",
    );
  });

  it("normalizes E.164 phone numbers and iMessage emails in PHOTON_ALLOWED_USERS", () => {
    const result = validateEnv({
      ...PHOTON_ENV,
      PHOTON_ALLOWED_USERS: " +1 (415) 555-0100 , Ada@iCloud.com, +14155550100 ",
    });

    expect(result.ok).toBe(true);
    expect(result.allowedUsers).toEqual(["+14155550100", "ada@icloud.com"]);
  });

  it("rejects malformed PHOTON_ALLOWED_USERS entries, whitespace in MODEL, and invalid PHOTON_API_ORIGIN", () => {
    const result = validateEnv({
      ...PHOTON_ENV,
      MODEL: "anthropic/claude sonnet",
      PHOTON_ALLOWED_USERS: "+14155550100,not-a-handle",
      PHOTON_API_ORIGIN: "ftp://api.photon.codes",
    });

    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("entry 2"),
        expect.stringContaining("MODEL"),
        expect.stringContaining("PHOTON_API_ORIGIN"),
      ]),
    );

    const emptyEntries = validateEnv({
      ...OPENROUTER_ENV,
      OPENCLAW_MODEL: "openrouter/",
      PHOTON_ALLOWED_USERS: " , , ",
    });
    expect(emptyEntries.ok).toBe(false);
    expect(emptyEntries.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("PHOTON_ALLOWED_USERS"),
        expect.stringContaining("MODEL"),
      ]),
    );

    const missingPlus = validateEnv({
      ...PHOTON_ENV,
      PHOTON_ALLOWED_USERS: "415-555-0100",
    });
    expect(missingPlus.ok).toBe(false);
    expect(missingPlus.errors).toEqual(
      expect.arrayContaining([expect.stringContaining("entry 1")]),
    );
  });

  it("defaults to Photon AI Gateway and falls back to OpenRouter models when OPENROUTER_API_KEY is set", () => {
    const defaultChecked = validateEnv(PHOTON_ENV);
    expect(defaultChecked.providerMode).toBe("photon");
    expect(defaultChecked.model).toBe(`photon/${DEFAULT_MODEL}`);
    expect(defaultChecked.gatewayBaseUrl).toBe(
      `https://api.photon.codes/v1/projects/${PHOTON_ENV.PHOTON_PROJECT_ID}/ai/v1`,
    );

    const stagingChecked = validateEnv({
      ...PHOTON_ENV,
      MODEL: "openai/gpt-6.1-terra",
      PHOTON_API_ORIGIN: "https://api.staging.photon.codes",
    });
    expect(stagingChecked.model).toBe("photon/openai/gpt-6.1-terra");
    expect(stagingChecked.gatewayBaseUrl).toBe(
      `https://api.staging.photon.codes/v1/projects/${PHOTON_ENV.PHOTON_PROJECT_ID}/ai/v1`,
    );

    expect(resolveModel("", { hasOpenRouterKey: true })).toBe(DEFAULT_OPENROUTER_MODEL);
    expect(resolveModel("photon/interaction", { hasOpenRouterKey: true })).toBe(
      DEFAULT_OPENROUTER_MODEL,
    );
    expect(resolveModel("z-ai/glm-5.2", { hasOpenRouterKey: true })).toBe("openrouter/z-ai/glm-5.2");
    expect(
      resolveModel("openrouter/anthropic/claude-sonnet-4.5", { hasOpenRouterKey: true }),
    ).toBe("openrouter/anthropic/claude-sonnet-4.5");
  });

  it("writes Photon AI Gateway custom provider with env apiKey, session affinity, and no secrets on disk", () => {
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
        ...PHOTON_ENV,
        OPENCLAW_STATE_DIR: stateDir,
        PHOTON_ALLOWED_USERS: "+14155550100,ada@icloud.com",
        PHOTON_API_ORIGIN: "https://api.staging.photon.codes",
      },
      fail: (line) => logs.push(`ERR:${line}`),
      info: (line) => logs.push(`INFO:${line}`),
    });

    expect(ok).toBe(true);
    const writtenText = readFileSync(configPath, "utf8");
    expect(writtenText).not.toContain(PHOTON_ENV.PHOTON_API_KEY);
    expect(writtenText).not.toContain("pho_sk_stale");
    expect(writtenText).not.toContain("pho_prj_stale");

    const written = JSON.parse(writtenText);
    expect(written).toEqual({
      agents: {
        defaults: {
          model: { primary: "photon/photon/interaction" },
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
      models: {
        providers: {
          photon: {
            api: "openai-completions",
            apiKey: { source: "env", provider: "default", id: "PHOTON_API_KEY" },
            baseUrl: buildGatewayBaseUrl(
              "https://api.staging.photon.codes",
              PHOTON_ENV.PHOTON_PROJECT_ID,
            ),
            models: PHOTON_CATALOG_MODELS.map((entry) => ({
              ...entry,
              compat: { sendSessionAffinityHeaders: true },
            })),
          },
        },
      },
      plugins: {
        entries: {
          "memory-core": { enabled: true },
          photon: { enabled: true },
        },
        load: { paths: ["/custom/plugin", DEFAULT_PLUGIN_DIR] },
      },
    });
  });

  it("ignores the OpenRouter-only OPENCLAW_MODEL when there is no OPENROUTER_API_KEY", () => {
    const leftover = validateEnv({ ...PHOTON_ENV, OPENCLAW_MODEL: "openrouter/auto" });
    expect(leftover.ok).toBe(true);
    expect(leftover.providerMode).toBe("photon");
    expect(leftover.model).toBe("photon/photon/interaction");
    expect(leftover.gatewayModelId).toBe("photon/interaction");

    const picked = validateEnv({
      ...PHOTON_ENV,
      MODEL: "anthropic/claude-sonnet-5.5",
      OPENCLAW_MODEL: "openrouter/auto",
    });
    expect(picked.model).toBe("photon/anthropic/claude-sonnet-5.5");
    expect(picked.gatewayModelId).toBe("anthropic/claude-sonnet-5.5");
  });

  it("lets legacy OPENCLAW_MODEL win over default MODEL=photon/interaction when OPENROUTER_API_KEY is set", () => {
    const legacyWins = validateEnv({
      ...OPENROUTER_ENV,
      MODEL: "photon/interaction",
      OPENCLAW_MODEL: "anthropic/claude-sonnet-4.5",
    });
    expect(legacyWins.ok).toBe(true);
    expect(legacyWins.providerMode).toBe("openrouter");
    expect(legacyWins.model).toBe("openrouter/anthropic/claude-sonnet-4.5");

    const explicitNewWins = validateEnv({
      ...OPENROUTER_ENV,
      MODEL: "openai/gpt-6.1-terra",
      OPENCLAW_MODEL: "anthropic/claude-sonnet-4.5",
    });
    expect(explicitNewWins.ok).toBe(true);
    expect(explicitNewWins.model).toBe("openrouter/openai/gpt-6.1-terra");
  });

  it("writes OpenRouter config when OPENROUTER_API_KEY is set", () => {
    const stateDir = makeTempDir();
    const configPath = path.join(stateDir, "openclaw.json");

    const ok = configureOpenClaw({
      env: {
        ...OPENROUTER_ENV,
        MODEL: "anthropic/claude-sonnet-5.5",
        OPENCLAW_STATE_DIR: stateDir,
        PHOTON_ALLOWED_USERS: "+14155550100",
      },
      fail: () => {},
      info: () => {},
    });

    expect(ok).toBe(true);
    const writtenText = readFileSync(configPath, "utf8");
    expect(writtenText).not.toContain(OPENROUTER_ENV.PHOTON_API_KEY);
    expect(writtenText).not.toContain(OPENROUTER_ENV.OPENROUTER_API_KEY);

    const written = JSON.parse(writtenText);
    expect(written.agents.defaults.model.primary).toBe("openrouter/anthropic/claude-sonnet-5.5");
    expect(written.models).toBeUndefined();
  });

  it("configures open dmPolicy when PHOTON_ALLOWED_USERS is empty and defaults gateway bind to loopback", () => {
    const merged = mergeOpenClawConfig(
      {},
      {
        allowedUsers: [],
        gatewayBaseUrl: "https://api.photon.codes/v1/projects/pho_prj_1/ai/v1",
        gatewayModelId: DEFAULT_MODEL,
        model: `photon/${DEFAULT_MODEL}`,
        pluginDir: DEFAULT_PLUGIN_DIR,
        providerMode: "photon",
      },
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
    const options = {
      allowedUsers: [],
      gatewayBaseUrl: "https://api.photon.codes/v1/projects/pho_prj_1/ai/v1",
      gatewayModelId: DEFAULT_MODEL,
      model: `photon/${DEFAULT_MODEL}`,
      pluginDir: DEFAULT_PLUGIN_DIR,
      providerMode: "photon",
    };
    const explicit = mergeOpenClawConfig(
      { session: { dmScope: "main" }, tools: { deny: ["browser"], profile: "full" } },
      options,
    );
    expect(explicit.tools).toEqual({ deny: ["browser"], profile: "full" });
    expect(explicit.session).toEqual({ dmScope: "main" });

    const allowlisted = mergeOpenClawConfig(
      {},
      { ...options, allowedUsers: ["+14155550100", "+14155550200"] },
    );
    expect(allowlisted.tools).toBeUndefined();
    expect(allowlisted.session).toBeUndefined();

    const explicitAllowlist = mergeOpenClawConfig(
      { session: { dmScope: "main" } },
      { ...options, allowedUsers: ["+14155550100", "+14155550200"] },
    );
    expect(explicitAllowlist.session).toEqual({ dmScope: "main" });
  });

  it("updates plugins.allow appropriately for Photon AI Gateway and OpenRouter modes", () => {
    const photonMerged = mergeOpenClawConfig(
      { plugins: { allow: ["memory-core"] } },
      {
        allowedUsers: ["+14155550100"],
        gatewayBaseUrl: "https://api.photon.codes/v1/projects/pho_prj_1/ai/v1",
        gatewayModelId: DEFAULT_MODEL,
        model: `photon/${DEFAULT_MODEL}`,
        pluginDir: DEFAULT_PLUGIN_DIR,
        providerMode: "photon",
      },
    );
    expect(photonMerged.plugins.allow).toEqual(["memory-core", "photon"]);

    const openRouterMerged = mergeOpenClawConfig(
      { plugins: { allow: ["memory-core"] } },
      {
        allowedUsers: ["+14155550100"],
        model: DEFAULT_OPENROUTER_MODEL,
        pluginDir: DEFAULT_PLUGIN_DIR,
        providerMode: "openrouter",
      },
    );
    expect(openRouterMerged.plugins.allow).toEqual(["memory-core", "photon", "openrouter"]);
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
        ...OPENROUTER_ENV,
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
