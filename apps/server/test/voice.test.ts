import Fastify, { type FastifyInstance } from "fastify";
import { TokenVerifier } from "livekit-server-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { SessionKeys } from "../src/guard.js";
import { VOICE_PROMPT } from "../src/llm/turn.js";
import type { ChatMessage, CompletionClient } from "../src/llm/types.js";
import { voiceRoutes, type VoiceJob } from "../src/voice.js";

const KEY = "k".repeat(43);
const OTHER = "o".repeat(43);
const LIVEKIT = {
  LIVEKIT_URL: "https://voicemate-test.livekit.cloud",
  LIVEKIT_API_KEY: "APItestkey",
  LIVEKIT_API_SECRET: "test-secret-that-is-long-enough-for-hs256",
};
const BASE = { LOG_LEVEL: "silent", BROWSER_ENABLED: "false" };

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const start = (env: Record<string, string> = {}, client?: CompletionClient) => (app = buildApp(loadConfig({ ...BASE, ...LIVEKIT, ...env }), { client }));
const post = (url: string, payload: object, key = KEY, headers: Record<string, string> = {}) =>
  app!.inject({ method: "POST", url, payload, headers: { host: "localhost:3001", "x-voicemate-session": key, ...headers } });

describe("POST /voice/token", () => {
  it("gives a token for this conversation's room that also sends the voice worker", async () => {
    start();
    const res = await post("/voice/token", { conversationId: "c1", browser: "isolated" }, KEY, { "x-voicemate-client": "c".repeat(32) });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { serverUrl, token, maxMinutes } = res.json();
    expect(serverUrl).toBe("wss://voicemate-test.livekit.cloud");
    expect(maxMinutes).toBe(10);

    const claims = await new TokenVerifier(LIVEKIT.LIVEKIT_API_KEY, LIVEKIT.LIVEKIT_API_SECRET).verify(token);
    expect(claims.sub).toMatch(/^user-[0-9a-f]{12}$/);
    expect(claims.video).toMatchObject({ roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true });
    expect(claims.video?.room).toMatch(/^vm-c1-[0-9a-f]{8}$/);
    expect(JSON.stringify(claims.video?.canPublishSources)).toMatch(/microphone/i);
    expect(claims.video?.canPublishSources).toHaveLength(1);

    const agents = claims.roomConfig?.agents ?? [];
    expect(agents).toHaveLength(1);
    expect(agents[0]!.agentName).toBe("voicemate");
    const job: VoiceJob = JSON.parse(agents[0]!.metadata);
    expect(job).toEqual({ conversationId: "c1", key: KEY, browser: "isolated", client: "c".repeat(32), maxMinutes: 10 });
  });

  it("refuses someone else's conversation", async () => {
    start();
    expect((await post("/voice/token", { conversationId: "c1" })).statusCode).toBe(200);
    const res = await post("/voice/token", { conversationId: "c1" }, OTHER);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("not_yours");
  });

  it("says so when voice is not set up, and refuses malformed requests", async () => {
    app = buildApp(loadConfig(BASE));
    const off = await post("/voice/token", { conversationId: "c1" });
    expect(off.statusCode).toBe(503);
    expect(off.json().error).toEqual({ code: "not_configured", message: "Voice isn't set up on this server. Add the LiveKit settings." });
    expect((await post("/voice/token", { conversationId: "c 1" })).statusCode).toBe(400);
    expect((await post("/voice/token", { conversationId: "c1", extra: 1 })).statusCode).toBe(400);
    expect((await post("/voice/token", { conversationId: "c1", browser: "firefox" })).statusCode).toBe(400);
  });

  it("refuses other sites and unknown hosts, like every other route", async () => {
    start();
    const foreign = await app!.inject({
      method: "POST", url: "/voice/token", payload: { conversationId: "c1" },
      headers: { host: "localhost:3001", origin: "https://evil.example", "x-voicemate-session": KEY },
    });
    expect(foreign.statusCode).toBe(403);
    const rebound = await app!.inject({
      method: "POST", url: "/voice/token", payload: { conversationId: "c1" }, headers: { host: "evil.example", "x-voicemate-session": KEY },
    });
    expect(rebound.statusCode).toBe(403);
  });

  it("caps sessions, one per conversation, and frees a slot when one ends", async () => {
    start({ VOICE_MAX_SESSIONS: "1", VOICE_MAX_MINUTES: "5" });
    const first = await post("/voice/token", { conversationId: "c1" });
    expect(first.json().maxMinutes).toBe(5);
    // The same conversation joining again replaces its own session.
    expect((await post("/voice/token", { conversationId: "c1" })).statusCode).toBe(200);
    const full = await post("/voice/token", { conversationId: "c2" }, OTHER);
    expect(full.statusCode).toBe(429);
    expect(full.json().error.code).toBe("busy");

    expect((await post("/voice/end", { conversationId: "c1" }, OTHER)).statusCode).toBe(403);
    expect((await post("/voice/end", { conversationId: "c1" })).json()).toEqual({ ended: true });
    expect((await post("/voice/token", { conversationId: "c2" }, OTHER)).statusCode).toBe(200);
  });

  it("frees a slot when its time is up, even if nobody says so", async () => {
    let time = 0;
    const config = loadConfig({ ...BASE, ...LIVEKIT, VOICE_MAX_SESSIONS: "1", VOICE_MAX_MINUTES: "2" });
    app = Fastify();
    voiceRoutes(app, { config, keys: new SessionKeys(), now: () => time });
    const ask = (id: string, key: string) => app!.inject({ method: "POST", url: "/voice/token", payload: { conversationId: id }, headers: { "x-voicemate-session": key } });
    expect((await ask("c1", KEY)).statusCode).toBe(200);
    time = 119_999;
    expect((await ask("c2", OTHER)).statusCode).toBe(429);
    time = 120_000;
    expect((await ask("c2", OTHER)).statusCode).toBe(200);
  });
});

describe("POST /chat with voice", () => {
  it("tells the model the reply will be spoken, only when it will be", async () => {
    const seen: ChatMessage[][] = [];
    const client: CompletionClient = {
      model: "test",
      async *stream({ messages }) {
        seen.push(messages);
        yield { type: "text", delta: "Hi" };
        yield { type: "finish", reason: "stop" };
      },
    };
    start({ ADRAL_API_KEY: "sk-test" }, client);
    expect((await post("/chat", { conversationId: "c1", text: "hello", voice: true })).statusCode).toBe(200);
    expect((await post("/chat", { conversationId: "c1", text: "again" })).statusCode).toBe(200);
    expect(seen[0]![0]!.content).toContain(VOICE_PROMPT.trim());
    expect(seen[1]![0]!.content).not.toContain(VOICE_PROMPT.trim());
    expect((await post("/chat", { conversationId: "c1", text: "x", voice: "yes" })).statusCode).toBe(400);
  });
});
