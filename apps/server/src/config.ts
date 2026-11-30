// Reads the environment without ever throwing: a missing or malformed value becomes a flag that
// /health reports, so the app can start and tell the user what to fix.

import type { DockerOptions } from "./bridge/docker.js";
import type { BrowserOptions } from "./browser/types.js";
import { checkUrl } from "./tools/url-guard.js";

export const REQUIRED_KEYS = [
  "ADRAL_API_KEY",
  "ADRAL_API_BASE_URL",
  "LIVEKIT_URL",
  "LIVEKIT_API_KEY",
  "LIVEKIT_API_SECRET",
] as const;

export type RequiredKey = (typeof REQUIRED_KEYS)[number];
export type KeyState = "ok" | "missing" | "invalid";

export interface Config {
  host: string;
  port: number;
  logLevel: string;
  /** Adral model id used for chat. */
  model: string;
  /** Host names the chat routes answer to. */
  allowedHosts: string[];
  /** Set when the browser runs in its own container; then it is the only browser. */
  docker: DockerOptions | null;
  /** Whether the extension may connect the user's own Chrome, and where the pairing is kept. */
  bridge: boolean;
  bridgeFile: string | null;
  /** Null when BROWSER_ENABLED is false: tools are then planned but not run. */
  browser: BrowserOptions | null;
  /** Limits on spoken conversations. Voice itself is on when the three LiveKit settings are valid. */
  voice: { maxSessions: number; maxMinutes: number };
  /** Valid values only; a missing or invalid key is absent. */
  values: Partial<Record<RequiredKey, string>>;
  states: Record<RequiredKey, KeyState>;
  missing: RequiredKey[];
  invalid: RequiredKey[];
  ready: boolean;
  /** Problems with optional settings that fell back to a default. Never contains values. */
  warnings: string[];
}

const URL_PROTOCOLS: Partial<Record<RequiredKey, string[]>> = {
  ADRAL_API_BASE_URL: ["http:", "https:"],
  LIVEKIT_URL: ["ws:", "wss:", "http:", "https:"],
};

/** Used when the setting is blank, so that a key is all anyone needs to add. */
const DEFAULTS: Partial<Record<RequiredKey, string>> = { ADRAL_API_BASE_URL: "https://adral.ai/api/v1" };

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];

/** Blank, or a template such as "[PASTE BASE URL]" or "<your-key>" nobody has filled in. */
function isUnset(value: string): boolean {
  return value === "" || /^\[.*\]$/.test(value) || /^<.*>$/.test(value);
}

function check(key: RequiredKey, value: string): KeyState {
  if (isUnset(value)) return "missing";
  const protocols = URL_PROTOCOLS[key];
  if (protocols) {
    try {
      const url = new URL(value);
      if (!protocols.includes(url.protocol) || !url.hostname || url.username || url.password) return "invalid";
      // The key is sent to this address, so plain http is only for a server on this machine.
      if (key === "ADRAL_API_BASE_URL" && url.protocol === "http:" && !LOOPBACK.includes(url.hostname)) return "invalid";
      return "ok";
    } catch {
      return "invalid";
    }
  }
  // Keys travel in headers, where whitespace is never legitimate.
  return /\s/.test(value) ? "invalid" : "ok";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const warnings: string[] = [];
  const values: Config["values"] = {};
  const states = {} as Config["states"];
  for (const key of REQUIRED_KEYS) {
    const given = (env[key] ?? "").trim();
    const value = isUnset(given) ? DEFAULTS[key] ?? given : given;
    states[key] = check(key, value);
    if (states[key] === "ok") values[key] = value;
  }

  let port = 3001;
  const rawPort = (env.PORT ?? "").trim();
  if (rawPort) {
    const parsed = Number(rawPort);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) port = parsed;
    else warnings.push("PORT is not a valid port number; using 3001.");
  }

  let logLevel = "info";
  const rawLevel = (env.LOG_LEVEL ?? "").trim();
  if (rawLevel) {
    if (LOG_LEVELS.includes(rawLevel)) logLevel = rawLevel;
    else warnings.push("LOG_LEVEL is not recognised; using info.");
  }

  let model = "adral/fast";
  const rawModel = (env.ADRAL_MODEL ?? "").trim();
  if (rawModel) {
    if (/^[A-Za-z0-9._:/-]{1,100}$/.test(rawModel)) model = rawModel;
    else warnings.push("ADRAL_MODEL is not a valid model id; using adral/fast.");
  }

  const extraHosts = (env.ALLOWED_HOSTS ?? "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);

  const whole = (name: string, fallback: number, min: number, max: number): number => {
    const raw = (env[name] ?? "").trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (Number.isInteger(value) && value >= min && value <= max) return value;
    warnings.push(`${name} must be a whole number from ${min} to ${max}; using ${fallback}.`);
    return fallback;
  };
  const isOn = (name: string, fallback: boolean): boolean => {
    const raw = (env[name] ?? "").trim().toLowerCase();
    return raw === "" ? fallback : ["1", "true", "yes", "on"].includes(raw);
  };
  // General search engines turn automated browsers away, and VoiceMate does not disguise itself.
  let searchUrl = "https://en.wikipedia.org/w/index.php?fulltext=1&ns0=1&search=";
  const rawSearch = (env.SEARCH_URL ?? "").trim();
  if (rawSearch) {
    if (checkUrl(rawSearch).ok) searchUrl = rawSearch;
    else warnings.push("SEARCH_URL is not a public web address; using Wikipedia.");
  }
  // Chromium's sandbox is only ever given up inside a Linux container that isolates it instead.
  const noSandbox = isOn("BROWSER_NO_SANDBOX", false) && process.platform === "linux";
  if (isOn("BROWSER_NO_SANDBOX", false) && !noSandbox) warnings.push("BROWSER_NO_SANDBOX is ignored outside Linux containers.");
  const browser: BrowserOptions | null = !isOn("BROWSER_ENABLED", true) ? null : {
    executablePath: (env.BROWSER_EXECUTABLE ?? "").trim() || undefined,
    noSandbox,
    maxSessions: whole("BROWSER_MAX_SESSIONS", 3, 1, 20),
    maxTabs: whole("BROWSER_MAX_TABS", 4, 1, 20),
    idleMs: whole("BROWSER_IDLE_SECONDS", 600, 10, 86_400) * 1000,
    disconnectMs: whole("BROWSER_DISCONNECT_SECONDS", 60, 1, 3600) * 1000,
    actionMs: whole("BROWSER_ACTION_SECONDS", 8, 1, 60) * 1000,
    navigationMs: whole("BROWSER_NAVIGATION_SECONDS", 20, 1, 120) * 1000,
    frameMs: whole("BROWSER_FRAME_MS", 150, 30, 5000),
    approvalMs: whole("APPROVAL_SECONDS", 60, 5, 600) * 1000,
    maxSteps: whole("BROWSER_MAX_STEPS", 25, 1, 100),
    searchUrl,
  };

  const rawMode = (env.BROWSER_MODE ?? "").trim().toLowerCase();
  if (rawMode && rawMode !== "local" && rawMode !== "docker") warnings.push("BROWSER_MODE must be local or docker; using local.");
  const docker: DockerOptions | null = !browser || rawMode !== "docker" ? null : {
    secretFile: (env.DOCKER_SECRET_FILE ?? "").trim() || "/run/voicemate/secret",
    bridgePort: whole("DOCKER_BRIDGE_PORT", 3002, 1, 65535),
    proxyPort: whole("DOCKER_PROXY_PORT", 3128, 1, 65535),
    host: (env.DOCKER_BRIDGE_HOST ?? "").trim().toLowerCase() || "server",
  };

  const missing = REQUIRED_KEYS.filter((key) => states[key] === "missing");
  const invalid = REQUIRED_KEYS.filter((key) => states[key] === "invalid");
  return {
    host: (env.HOST ?? "").trim() || "127.0.0.1",
    port,
    logLevel,
    model,
    browser,
    // Each spoken minute costs speech-to-text, text-to-speech and LiveKit time, and there is no sign-in.
    voice: { maxSessions: whole("VOICE_MAX_SESSIONS", 3, 1, 50), maxMinutes: whole("VOICE_MAX_MINUTES", 10, 1, 120) },
    docker,
    bridge: !docker && isOn("BRIDGE_ENABLED", true),
    bridgeFile: (env.BRIDGE_FILE ?? "").trim() || null,
    allowedHosts: [...LOOPBACK, ...extraHosts],
    values,
    states,
    missing,
    invalid,
    ready: missing.length === 0 && invalid.length === 0,
    warnings,
  };
}
