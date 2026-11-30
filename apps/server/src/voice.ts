// Spoken conversations. The web app asks here to join a LiveKit room; the token it gets also sends
// the voice worker (apps/voice) to that room, which listens, runs the same chat turn through POST
// /chat and speaks the reply. Nothing here touches audio.

import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { AccessToken, RoomAgentDispatch, RoomConfiguration, TrackSource } from "livekit-server-sdk";
import { z } from "zod";
import { HOSTS, type HostName } from "./browser/live.js";
import type { Config } from "./config.js";
import type { SessionKeys } from "./guard.js";

/** The worker registers under this name and joins only rooms whose token asks for it. */
export const AGENT_NAME = "voicemate";

/**
 * What the worker is told about the conversation it joins, carried in its dispatch. The key lets it
 * use POST /chat for this conversation, exactly as the web app that owns it does.
 */
export interface VoiceJob {
  conversationId: string;
  key: string;
  browser?: HostName;
  /** The web app's own id, needed to use the user's Chrome. */
  client?: string;
  maxMinutes: number;
}

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const TokenBody = z.strictObject({ conversationId: Id, browser: z.enum(HOSTS).optional() });
const EndBody = z.strictObject({ conversationId: Id });
const CLIENT = /^[A-Za-z0-9_-]{16,128}$/;

export interface VoiceDeps {
  config: Config;
  keys: SessionKeys;
  /** Tests only. */
  now?: () => number;
}

export function voiceRoutes(app: FastifyInstance, { config, keys, now = Date.now }: VoiceDeps): void {
  const { LIVEKIT_URL: url, LIVEKIT_API_KEY: apiKey, LIVEKIT_API_SECRET: apiSecret } = config.values;
  const { maxSessions, maxMinutes } = config.voice;
  /** Conversation id → when its voice session ends at the latest. One session per conversation. */
  const sessions = new Map<string, number>();
  const fail = (code: string, message: string) => ({ error: { code, message } });

  app.post("/voice/token", async (request, reply) => {
    const parsed = TokenBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(fail("bad_request", "The request is malformed."));
    const { conversationId, browser } = parsed.data;
    const key = request.headers["x-voicemate-session"];
    if (typeof key !== "string" || !keys.accept(conversationId, key)) {
      return reply.code(403).send(fail("not_yours", "This conversation belongs to another session. Start a new one."));
    }
    if (!url || !apiKey || !apiSecret) {
      return reply.code(503).send(fail("not_configured", "Voice isn't set up on this server. Add the LiveKit settings."));
    }
    const time = now();
    for (const [id, until] of sessions) if (until <= time) sessions.delete(id);
    if (!sessions.has(conversationId) && sessions.size >= maxSessions) {
      return reply.code(429).send(fail("busy", "Too many people are talking to VoiceMate right now. Try again in a few minutes."));
    }
    sessions.set(conversationId, time + maxMinutes * 60_000);

    const client = request.headers["x-voicemate-client"];
    const job: VoiceJob = { conversationId, key, browser, client: typeof client === "string" && CLIENT.test(client) ? client : undefined, maxMinutes };
    const room = `vm-${conversationId}-${randomBytes(4).toString("hex")}`;
    // The ttl only limits how long the token can be used to join; the worker ends the session itself.
    const token = new AccessToken(apiKey, apiSecret, { identity: `user-${randomBytes(6).toString("hex")}`, name: "You", ttl: "10m" });
    token.addGrant({
      roomJoin: true, room, canSubscribe: true, canPublishData: true,
      canPublish: true, canPublishSources: [TrackSource.MICROPHONE],
    });
    token.roomConfig = new RoomConfiguration({
      agents: [new RoomAgentDispatch({ agentName: AGENT_NAME, metadata: JSON.stringify(job) })],
      emptyTimeout: 30,
      departureTimeout: 10,
    });
    reply.header("cache-control", "no-store");
    // Browsers connect over WebSocket; an http(s) address names the same server.
    return { serverUrl: url.replace(/^http(s?):/, "ws$1:"), token: await token.toJwt(), maxMinutes };
  });

  /** The web app is done talking: let someone else have the slot. */
  app.post("/voice/end", async (request, reply) => {
    const parsed = EndBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(fail("bad_request", "The request is malformed."));
    if (!keys.accept(parsed.data.conversationId, request.headers["x-voicemate-session"])) {
      return reply.code(403).send(fail("not_yours", "This conversation belongs to another session. Start a new one."));
    }
    return { ended: sessions.delete(parsed.data.conversationId) };
  });
}
