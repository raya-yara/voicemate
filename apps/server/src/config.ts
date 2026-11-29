// Reads the environment without ever throwing: a missing or malformed value becomes a flag that
// /health reports, so the app can start and tell the user what to fix.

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
    const value = (env[key] ?? "").trim();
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

  const missing = REQUIRED_KEYS.filter((key) => states[key] === "missing");
  const invalid = REQUIRED_KEYS.filter((key) => states[key] === "invalid");
  return {
    host: (env.HOST ?? "").trim() || "127.0.0.1",
    port,
    logLevel,
    model,
    allowedHosts: [...LOOPBACK, ...extraHosts],
    values,
    states,
    missing,
    invalid,
    ready: missing.length === 0 && invalid.length === 0,
    warnings,
  };
}
