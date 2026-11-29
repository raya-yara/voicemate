import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig, REQUIRED_KEYS } from "../src/config.js";

/** The address has a default, so a key is all anyone needs to add. */
const WITHOUT_DEFAULT = REQUIRED_KEYS.filter((key) => key !== "ADRAL_API_BASE_URL");

const FULL = {
  ADRAL_API_KEY: "test-key-value",
  ADRAL_API_BASE_URL: "https://api.example.test/v1",
  LIVEKIT_URL: "wss://livekit.example.test",
  LIVEKIT_API_KEY: "test-lk-key",
  LIVEKIT_API_SECRET: "test-lk-secret",
};

describe("loadConfig", () => {
  it("does not throw with nothing set, and reports every key", () => {
    const config = loadConfig({});
    expect(config.ready).toBe(false);
    expect(config.missing).toEqual(WITHOUT_DEFAULT);
    expect(config.port).toBe(3001);
  });

  it.each(["", "  ", "[PASTE BASE URL]", undefined])("uses Adral's own address when it is given as %j", (value) => {
    expect(loadConfig({ ADRAL_API_BASE_URL: value }).values.ADRAL_API_BASE_URL).toBe("https://adral.ai/api/v1");
  });

  it.each(WITHOUT_DEFAULT)("flags only %s when it alone is missing", (key) => {
    const config = loadConfig({ ...FULL, [key]: undefined });
    expect(config.missing).toEqual([key]);
    expect(config.invalid).toEqual([]);
  });

  it("is ready when everything is valid", () => {
    expect(loadConfig(FULL)).toMatchObject({ ready: true, values: FULL });
  });

  it.each(["", "   ", "[PASTE BASE URL]", "<your-url>"])("treats %j as missing", (value) => {
    expect(loadConfig({ ...FULL, LIVEKIT_URL: value }).missing).toEqual(["LIVEKIT_URL"]);
  });

  it.each([
    ["ADRAL_API_BASE_URL", "not a url"],
    ["ADRAL_API_BASE_URL", "ftp://example.test"],
    ["ADRAL_API_BASE_URL", "wss://example.test"],
    ["LIVEKIT_URL", "livekit.example.test"],
    ["ADRAL_API_KEY", "two words"],
  ] as const)("flags %s=%j as invalid and withholds it", (key, value) => {
    const config = loadConfig({ ...FULL, [key]: value });
    expect(config.invalid).toEqual([key]);
    expect(config.values[key]).toBeUndefined();
  });

  it.each(["abc", "0", "70000", "3.5"])("falls back when PORT=%j", (PORT) => {
    const config = loadConfig({ ...FULL, PORT });
    expect(config.port).toBe(3001);
    expect(config.warnings).toHaveLength(1);
  });

  it("falls back on an unknown LOG_LEVEL, which would otherwise crash the logger", () => {
    expect(loadConfig({ LOG_LEVEL: "loud" }).logLevel).toBe("info");
  });
});

describe("GET /health", () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  it("is 200 and degraded when keys are missing", async () => {
    app = buildApp(loadConfig({ LOG_LEVEL: "silent", BROWSER_ENABLED: "false" }));
    const response = await app.inject("/health");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({
      status: "degraded",
      config: { ready: false, missing: WITHOUT_DEFAULT, flags: { LIVEKIT_URL: "missing" } },
    });
  });

  it("is ok when configured, and never returns a value", async () => {
    app = buildApp(loadConfig({ ...FULL, LOG_LEVEL: "silent" }));
    const response = await app.inject("/health");
    expect(response.json()).toMatchObject({
      status: "ok",
      config: { ready: true, missing: [], invalid: [] },
    });
    for (const value of Object.values(FULL)) expect(response.body).not.toContain(value);
  });
});
