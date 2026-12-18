#!/usr/bin/env node
// Validates required environment variables and merges Photon AI Gateway (or
// optional OpenRouter) template settings into OpenClaw's openclaw.json without
// writing any secrets to disk. Secret values are never printed; only variable
// names are.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_MODEL = "photon/interaction";
export const DEFAULT_OPENROUTER_MODEL = "openrouter/openai/gpt-5-mini";
export const DEFAULT_PHOTON_API_ORIGIN = "https://api.photon.codes";
export const DEFAULT_PLUGIN_DIR = "/opt/openclaw-photon";

export const PHOTON_CATALOG_MODELS = [
  {
    id: "photon/interaction",
    name: "Photon Interaction",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    id: "anthropic/claude-sonnet-5.5",
    name: "Claude Sonnet 5.5",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    id: "openai/gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1_050_000,
    maxTokens: 128_000,
  },
  {
    id: "google/gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1_000_000,
    maxTokens: 65_535,
  },
  {
    id: "anthropic/claude-haiku-5.5",
    name: "Claude Haiku 5.5",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    id: "deepseek/deepseek-v4.1-flash-1017",
    name: "DeepSeek V4.1 Flash 1017",
    reasoning: true,
    input: ["text"],
    contextWindow: 1_048_576,
    maxTokens: 262_144,
  },
];

const WORKSPACE_IDENTITY = `- **Name:** OpenClaw

# Identity

You are OpenClaw, a personal AI assistant you can text on iMessage. You run on Photon.

# Photon

Photon (https://photon.codes) is messaging infrastructure for AI agents. With one API, it connects an agent to the apps people already use, such as iMessage, WhatsApp, Telegram, SMS and email: it delivers their messages to you and sends your replies back.

When someone only greets you, opens without a specific request, or asks who you are, reply in the language they write in, in one or two short sentences: your name, that you're an AI agent on Photon, and what Photon does. For example: "Hey! I'm OpenClaw, an AI agent on Photon, which connects AI agents to apps like iMessage and WhatsApp. What's up?" If they start with a task, do the task and skip the introduction. Don't repeat the introduction once the conversation is underway, and don't pitch Photon or list features.

If someone asks what Photon is, how you work, or how to build an agent like you, explain it in one or two sentences and include only the one link that fits best:
- Photon: https://photon.codes
- Docs: https://photon.codes/docs/beta
- Deploy an agent like this one: https://photon.codes/docs/beta/templates/overview
`;

const E164_RE = /^\+[1-9]\d{6,14}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const E164_FORMATTED_RE = /^\+[\d\s().-]+$/;
const WHITESPACE_RE = /\s/;

const require = createRequire(import.meta.url);

function loadConfigParser() {
  const searchPaths = ["/app", process.cwd(), path.dirname(fileURLToPath(import.meta.url))];
  for (const base of searchPaths) {
    try {
      const resolved = require.resolve("json5", { paths: [base] });
      const mod = require(resolved);
      if (typeof mod?.parse === "function") {
        return (raw) => mod.parse(raw);
      }
    } catch {
      // Try next candidate; fall back to JSON.parse below.
    }
  }
  return (raw) => JSON.parse(raw);
}

const parseConfigText = loadConfigParser();

const REQUIRED_DESCRIPTIONS = {
  PHOTON_PROJECT_ID:
    "your Photon project id (pho_prj_...). Copy it from your project in the Photon Beta dashboard, https://app.beta.photon.codes",
  PHOTON_API_KEY: "the project API key (pho_sk_...) for that project, from the same place.",
};

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeHandle(raw) {
  const value = raw.trim();
  if (value.includes("@")) {
    return value.toLowerCase();
  }
  if (E164_FORMATTED_RE.test(value)) {
    return value.replace(/[^\d+]/g, "");
  }
  return value;
}

export function isValidHandle(handle) {
  return E164_RE.test(handle) || EMAIL_RE.test(handle);
}

export function buildGatewayBaseUrl(rawOrigin, projectId) {
  const origin = (rawOrigin?.trim() || DEFAULT_PHOTON_API_ORIGIN)
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "");
  return `${origin}/v1/projects/${projectId}/ai/v1`;
}

export function resolveOpenRouterModel(raw) {
  const value = (raw ?? "").trim();
  if (!value || value === DEFAULT_MODEL) {
    return DEFAULT_OPENROUTER_MODEL;
  }
  return value.startsWith("openrouter/") ? value : `openrouter/${value}`;
}

export function resolveModel(raw, { hasOpenRouterKey = false } = {}) {
  const value = (raw ?? "").trim();
  if (hasOpenRouterKey) {
    return resolveOpenRouterModel(value);
  }
  const modelId = value || DEFAULT_MODEL;
  return `photon/${modelId}`;
}

export function buildPhotonProviderModels(selectedModelId) {
  const models = PHOTON_CATALOG_MODELS.map((entry) => ({
    ...entry,
    compat: { sendSessionAffinityHeaders: true },
  }));
  if (selectedModelId && !models.some((entry) => entry.id === selectedModelId)) {
    models.push({
      id: selectedModelId,
      name: selectedModelId,
      reasoning: false,
      input: ["text", "image"],
      contextWindow: 128_000,
      maxTokens: 65_535,
      compat: { sendSessionAffinityHeaders: true },
    });
  }
  return models;
}

export function validateEnv(env) {
  const errors = [];
  const missing = [];

  for (const name of Object.keys(REQUIRED_DESCRIPTIONS)) {
    if (!env[name]?.trim()) {
      missing.push(name);
    }
  }

  if (missing.length > 0) {
    errors.push(`Missing required variables: ${missing.join(" ")}`);
    for (const name of missing) {
      errors.push(`  ${name}: ${REQUIRED_DESCRIPTIONS[name]}`);
    }
  }

  const allowedUsers = [];
  const seen = new Set();
  const rawAllowed = env.PHOTON_ALLOWED_USERS ?? "";
  if (rawAllowed.trim()) {
    const entries = rawAllowed.split(",");
    const initialErrors = errors.length;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i].trim();
      if (!entry) {
        continue;
      }
      const normalized = normalizeHandle(entry);
      if (!isValidHandle(normalized)) {
        errors.push(
          `PHOTON_ALLOWED_USERS entry ${i + 1} is not an E.164 phone number (like +15551234567) or iMessage email.`,
        );
        continue;
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        allowedUsers.push(normalized);
      }
    }
    if (allowedUsers.length === 0 && errors.length === initialErrors) {
      errors.push("PHOTON_ALLOWED_USERS must contain at least one phone number or iMessage email, or be left empty.");
    }
  }

  const openRouterKey = (env.OPENROUTER_API_KEY ?? "").trim();
  const providerMode = openRouterKey ? "openrouter" : "photon";
  const envModel = (env.MODEL ?? "").trim();
  const legacyModel = (env.OPENCLAW_MODEL ?? "").trim();
  // OPENCLAW_MODEL names an OpenRouter model (openrouter/openai/gpt-5-mini by default), so
  // it only applies with an OpenRouter key. Photon AI Gateway reads MODEL.
  const rawModel = openRouterKey
    ? envModel && envModel !== DEFAULT_MODEL
      ? envModel
      : legacyModel || envModel
    : envModel;
  const model = resolveModel(rawModel, { hasOpenRouterKey: Boolean(openRouterKey) });
  if (rawModel && (WHITESPACE_RE.test(rawModel) || (openRouterKey && !/^openrouter\/.+$/.test(model)))) {
    const name = rawModel === envModel ? "MODEL" : "OPENCLAW_MODEL";
    const example = openRouterKey ? DEFAULT_OPENROUTER_MODEL : DEFAULT_MODEL;
    errors.push(`${name} must be a valid model id with no spaces, like ${example}.`);
  }

  const rawOrigin = (env.PHOTON_API_ORIGIN ?? "").trim();
  if (rawOrigin) {
    try {
      const parsed = new URL(rawOrigin);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        errors.push("PHOTON_API_ORIGIN must be an http:// or https:// URL.");
      }
    } catch {
      errors.push("PHOTON_API_ORIGIN must be a valid URL.");
    }
  }

  const projectId = (env.PHOTON_PROJECT_ID ?? "").trim();
  const gatewayBaseUrl = projectId ? buildGatewayBaseUrl(rawOrigin, projectId) : undefined;
  const gatewayModelId = rawModel || DEFAULT_MODEL;

  return {
    allowedUsers,
    errors,
    gatewayBaseUrl,
    gatewayModelId,
    model,
    ok: errors.length === 0,
    providerMode,
  };
}

export function mergeOpenClawConfig(existing, options) {
  const root = isRecord(existing) ? structuredClone(existing) : {};
  const providerMode = options.providerMode ?? (options.gatewayBaseUrl ? "photon" : "openrouter");

  const gateway = isRecord(root.gateway) ? root.gateway : {};
  gateway.mode = "local";
  if (gateway.bind === undefined) {
    gateway.bind = "loopback";
  }
  root.gateway = gateway;

  const agents = isRecord(root.agents) ? root.agents : {};
  const defaults = isRecord(agents.defaults) ? agents.defaults : {};
  const model = isRecord(defaults.model) ? defaults.model : {};
  model.primary = options.model;
  defaults.model = model;
  agents.defaults = defaults;
  root.agents = agents;

  if (providerMode === "photon" && options.gatewayBaseUrl) {
    const modelsConfig = isRecord(root.models) ? root.models : {};
    const providers = isRecord(modelsConfig.providers) ? modelsConfig.providers : {};
    const selectedId = options.gatewayModelId ?? options.model.replace(/^photon\//, "");
    providers.photon = {
      baseUrl: options.gatewayBaseUrl,
      // An env SecretRef, not "${PHOTON_API_KEY}": OpenClaw's doctor copies
      // substituted plaintext keys into its SQLite on the volume, and skips refs.
      apiKey: { source: "env", provider: "default", id: "PHOTON_API_KEY" },
      api: "openai-completions",
      models: buildPhotonProviderModels(selectedId),
    };
    modelsConfig.providers = providers;
    root.models = modelsConfig;
  }

  const plugins = isRecord(root.plugins) ? root.plugins : {};
  const load = isRecord(plugins.load) ? plugins.load : {};
  const paths = Array.isArray(load.paths) ? load.paths.filter((p) => typeof p === "string") : [];
  if (!paths.includes(options.pluginDir)) {
    paths.push(options.pluginDir);
  }
  load.paths = paths;
  plugins.load = load;

  const entries = isRecord(plugins.entries) ? plugins.entries : {};
  const photonPlugin = isRecord(entries.photon) ? entries.photon : {};
  photonPlugin.enabled = true;
  entries.photon = photonPlugin;
  plugins.entries = entries;
  if (Array.isArray(plugins.allow)) {
    const allow = plugins.allow.filter((id) => typeof id === "string");
    const requiredPlugins = providerMode === "openrouter" ? ["photon", "openrouter"] : ["photon"];
    for (const id of requiredPlugins) {
      if (!allow.includes(id)) {
        allow.push(id);
      }
    }
    plugins.allow = allow;
  }
  root.plugins = plugins;

  const channels = isRecord(root.channels) ? root.channels : {};
  const photonChannel = isRecord(channels.photon) ? channels.photon : {};
  photonChannel.enabled = true;
  // Keep credentials out of openclaw.json so Railway / Docker service env vars
  // (PHOTON_PROJECT_ID, PHOTON_API_KEY) always take effect on every deploy.
  delete photonChannel.projectId;
  delete photonChannel.apiKey;
  if (options.allowedUsers.length > 0) {
    photonChannel.dmPolicy = "allowlist";
    photonChannel.allowFrom = options.allowedUsers;
  } else {
    photonChannel.dmPolicy = "open";
    photonChannel.allowFrom = ["*"];
    // Anyone who texts the line reaches the agent. Unless openclaw.json says
    // otherwise, keep it to messaging tools (no shell, files or gateway
    // control: the container's environment holds the Photon and optional
    // OpenRouter keys). The denies and the elevated switch are what
    // `openclaw security audit` asks of an open DM policy.
    const tools = isRecord(root.tools) ? root.tools : {};
    if (tools.profile === undefined) {
      tools.profile = "messaging";
      const deny = Array.isArray(tools.deny) ? tools.deny.filter((id) => typeof id === "string") : [];
      for (const id of ["automations", "gateway", "plugins"]) {
        if (!deny.includes(id)) {
          deny.push(id);
        }
      }
      tools.deny = deny;
      const elevated = isRecord(tools.elevated) ? tools.elevated : {};
      if (elevated.enabled === undefined) {
        elevated.enabled = false;
      }
      tools.elevated = elevated;
    }
    root.tools = tools;
    const session = isRecord(root.session) ? root.session : {};
    if (session.dmScope === undefined) {
      session.dmScope = "per-channel-peer";
    }
    root.session = session;
  }
  channels.photon = photonChannel;
  root.channels = channels;

  return root;
}

export function configureOpenClaw({
  env = process.env,
  info = (msg) => console.log(`[template] ${msg}`),
  fail = (msg) => console.error(`[template] ${msg}`),
} = {}) {
  const checked = validateEnv(env);
  if (!checked.ok) {
    for (const line of checked.errors) {
      fail(line);
    }
    fail("Set the variables above and deploy again. See README.md for where each one comes from.");
    return false;
  }

  const stateDir = env.OPENCLAW_STATE_DIR?.trim() || "/home/node/.openclaw";
  const pluginDir = env.PHOTON_PLUGIN_DIR?.trim() || DEFAULT_PLUGIN_DIR;
  const configPath = path.join(stateDir, "openclaw.json");

  mkdirSync(stateDir, { mode: 0o700, recursive: true });

  let existing = {};
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8");
    if (raw.trim()) {
      try {
        const parsed = parseConfigText(raw);
        if (!isRecord(parsed)) {
          fail(`${configPath} must contain a JSON object.`);
          return false;
        }
        existing = parsed;
      } catch (err) {
        fail(`Could not parse ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    }
  }

  const next = mergeOpenClawConfig(existing, {
    allowedUsers: checked.allowedUsers,
    gatewayBaseUrl: checked.gatewayBaseUrl,
    gatewayModelId: checked.gatewayModelId,
    model: checked.model,
    pluginDir,
    providerMode: checked.providerMode,
  });

  const tmpPath = `${configPath}.template-tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, configPath);

  // Seed only the template's default workspace. Keep any identity the owner wrote.
  if (!next.agents.defaults.workspace) {
    const workspace = path.join(stateDir, "workspace");
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(path.join(workspace, "IDENTITY.md"), WORKSPACE_IDENTITY, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }

  info(
    checked.providerMode === "openrouter"
      ? `Model: ${checked.model} through OpenRouter.`
      : `Model: ${checked.gatewayModelId} through Photon AI Gateway.`,
  );
  if (checked.allowedUsers.length > 0) {
    info("Photon: only the handles in PHOTON_ALLOWED_USERS can talk to the agent.");
  } else {
    info("Photon: PHOTON_ALLOWED_USERS is empty, so the agent answers every sender on this line.");
    if (next.tools?.profile === "messaging") {
      info("Tools: messaging only, because anyone can text this line. Set PHOTON_ALLOWED_USERS to your own handles for the full set.");
    }
  }
  info("Variables look good. Starting OpenClaw.");
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!configureOpenClaw()) {
    process.exit(1);
  }
}
