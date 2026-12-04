#!/usr/bin/env node
// Validates required environment variables and merges Photon + OpenRouter
// template settings into OpenClaw's openclaw.json without writing any secrets
// to disk. Secret values are never printed; only variable names are.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_MODEL = "openrouter/auto";
export const DEFAULT_PLUGIN_DIR = "/opt/openclaw-photon";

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
  OPENROUTER_API_KEY: "create a key at https://openrouter.ai/settings/keys",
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

export function resolveModel(raw) {
  const value = (raw ?? "").trim();
  if (!value) {
    return DEFAULT_MODEL;
  }
  return value.startsWith("openrouter/") ? value : `openrouter/${value}`;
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

  const rawModel = (env.OPENCLAW_MODEL ?? "").trim();
  const model = resolveModel(rawModel);
  if (rawModel && (WHITESPACE_RE.test(rawModel) || !/^openrouter\/.+$/.test(model))) {
    errors.push(`OPENCLAW_MODEL must be an OpenRouter model id with no spaces, like ${DEFAULT_MODEL}.`);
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

  return {
    allowedUsers,
    errors,
    model,
    ok: errors.length === 0,
  };
}

export function mergeOpenClawConfig(existing, options) {
  const root = isRecord(existing) ? structuredClone(existing) : {};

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
    // The model runs through the bundled openrouter plugin, so an existing
    // allowlist has to let it load next to photon.
    const allow = plugins.allow.filter((id) => typeof id === "string");
    for (const id of ["photon", "openrouter"]) {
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
    // control: the container's environment holds the Photon and OpenRouter
    // keys) and give each sender their own session. The denies and the
    // elevated switch are what `openclaw security audit` asks of an open DM
    // policy.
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
    model: checked.model,
    pluginDir,
  });

  const tmpPath = `${configPath}.template-tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, configPath);

  info(`Model: ${checked.model} through OpenRouter.`);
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
