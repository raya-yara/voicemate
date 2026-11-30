import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Approvals } from "./browser/approvals.js";
import type { ChromeBridge } from "./bridge/bridge.js";
import type { DockerBrowser } from "./bridge/docker.js";
import type { Pairing } from "./bridge/pairing.js";
import { HOSTS, type HostName, type Viewable } from "./browser/live.js";
import { refusal, type SessionKeys } from "./guard.js";
import type { ConversationStore } from "./llm/conversation.js";
import { runTurn, type Executor, type TurnEvent } from "./llm/turn.js";
import type { CompletionClient } from "./llm/types.js";
import type { Lookup } from "./tools/url-guard.js";

const KEEPALIVE_MS = 15_000;

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const ChatBody = z.strictObject({
  conversationId: Id,
  text: z.string().max(8000).refine((s) => s.trim() !== ""),
  /** Chosen by the user in the panel. Never by the model, and never changed without them. */
  browser: z.enum(HOSTS).optional(),
  history: z.array(z.strictObject({ role: z.enum(["user", "assistant"]), text: z.string().min(1).max(8000) })).max(40).default([]),
  /** Sent by the voice worker: the text was spoken, and the reply will be. */
  voice: z.boolean().optional(),
});
const DecisionBody = z.strictObject({ conversationId: Id, decision: z.enum(["approve", "reject"]) });

/** A browser that can be used, and how. */
export interface Choice {
  name: HostName;
  host: Viewable;
  executor: Executor;
  close: (conversationId: string) => Promise<void>;
  /** Why it can't be used right now by this web app, or null if it can. */
  unavailable: (client: unknown) => string | null;
}

export const NO_KEY = "Adral API key not configured. Add your key to enable AI features.";

export interface ChatDeps {
  /** What to say when there is no client. */
  keyProblem?: string;
  client: CompletionClient | null;
  store: ConversationStore;
  keys: SessionKeys;
  allowedHosts: string[];
  lookup?: Lookup;
  approvals: Approvals;
  /** Empty when there is no browser: tools are then planned but not run. The first is the default. */
  choices: Choice[];
  maxSteps?: number;
  docker: DockerBrowser | null;
  chrome: { bridge: ChromeBridge; pairing: Pairing } | null;
}

export function chatRoutes(app: FastifyInstance, { client, keyProblem = NO_KEY, store, keys, allowedHosts, lookup, approvals, choices, maxSteps, docker, chrome }: ChatDeps): void {
  // Fastify parses text/plain by default, which a cross-site form can send without a preflight.
  app.removeContentTypeParser("text/plain");

  const fail = (code: string, message: string) => ({ error: { code, message } });

  app.addHook("onRequest", async (request, reply) => {
    if (request.routeOptions.url === "/health") return;
    const reason = refusal(request.headers, allowedHosts);
    if (reason) return reply.code(403).send(fail("forbidden", reason));
  });

  /** Does the caller own this conversation? Answers the request itself if not. */
  const owns = (request: FastifyRequest, reply: FastifyReply, id: string): boolean => {
    if (keys.accept(id, request.headers["x-voicemate-session"])) return true;
    void reply.code(403).send(fail("not_yours", "This conversation belongs to another session. Start a new one."));
    return false;
  };

  // Open streams would otherwise hold up shutdown until they finished.
  app.addHook("preClose", () => store.cancelAll());

  app.post("/chat", { bodyLimit: 1_000_000 }, async (request, reply) => {
    const parsed = ChatBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(fail("bad_request", "The message is missing, too long or malformed."));
    const { conversationId, text, history } = parsed.data;
    const choice = parsed.data.browser ? choices.find((c) => c.name === parsed.data.browser) : choices[0];
    if (!owns(request, reply, conversationId)) return reply;
    if (!client) {
      return reply.code(503).send(fail("not_configured", keyProblem));
    }
    // No falling back to the other browser: one has the user's accounts and the other does not.
    if (choices.length) {
      const reason = choice ? choice.unavailable(request.headers["x-voicemate-client"]) : "That browser isn't available here.";
      if (reason) return reply.code(409).send(fail("browser_unavailable", reason));
    }
    const conversation = store.open(conversationId, history);
    if (conversation.running) return reply.code(409).send(fail("busy", "VoiceMate is still answering in this conversation."));

    const abort = new AbortController();
    let finish!: () => void;
    conversation.running = { abort, finished: new Promise<void>((resolve) => { finish = resolve; }) };

    reply.hijack();
    const raw = reply.raw;
    raw.on("error", () => {});
    raw.on("close", () => {
      if (!raw.writableEnded) abort.abort();
    });
    const write = (chunk: string) => {
      if (!raw.writableEnded && !raw.destroyed) raw.write(chunk);
    };
    raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    });
    raw.flushHeaders();
    const keepalive = setInterval(() => write(": waiting\n\n"), KEEPALIVE_MS);
    const emit = (event: TurnEvent) => {
      if (event.type === "error") request.log.warn({ code: event.code }, "chat turn failed");
      write(`data: ${JSON.stringify(event)}\n\n`);
    };
    try {
      await runTurn({
        client, conversation, conversationId, text, signal: abort.signal, emit, lookup,
        executor: choice?.executor, ownChrome: choice?.name === "chrome", maxSteps, voice: parsed.data.voice,
      });
    } catch (error) {
      request.log.error({ name: (error as Error)?.name }, "unexpected chat failure");
    } finally {
      clearInterval(keepalive);
      conversation.running = null;
      finish();
      raw.end();
    }
  });

  app.post<{ Params: { id: string } }>("/chat/:id/cancel", async (request, reply) => {
    if (!Id.safeParse(request.params.id).success) return reply.code(400).send(fail("bad_request", "Invalid id."));
    if (!owns(request, reply, request.params.id)) return reply;
    return { cancelled: await store.cancel(request.params.id) };
  });

  app.delete<{ Params: { id: string } }>("/conversations/:id", async (request, reply) => {
    if (!Id.safeParse(request.params.id).success) return reply.code(400).send(fail("bad_request", "Invalid id."));
    if (!owns(request, reply, request.params.id)) return reply;
    await store.remove(request.params.id);
    await Promise.all(choices.map((c) => c.close(request.params.id)));
    return reply.code(204).send();
  });

  // The only way to approve anything.
  app.post<{ Params: { id: string } }>("/approvals/:id", async (request, reply) => {
    const parsed = DecisionBody.safeParse(request.body);
    if (!parsed.success || !/^[0-9a-f]{32}$/.test(request.params.id)) return reply.code(400).send(fail("bad_request", "Invalid decision."));
    const { conversationId, decision } = parsed.data;
    if (!owns(request, reply, conversationId)) return reply;
    if (!approvals.decide(conversationId, request.params.id, decision === "approve")) {
      return reply.code(410).send(fail("gone", "That request has already been answered or has expired."));
    }
    return { ok: true };
  });

  // ---- which browsers there are ----

  app.get("/browsers", async () => ({ modes: choices.map((c) => c.name), docker: docker?.status() ?? null }));

  // ---- connecting the user's own Chrome ----

  const webClient = (request: FastifyRequest) => request.headers["x-voicemate-client"];

  app.get("/bridge", async (request) => ({
    available: chrome !== null, paired: chrome?.pairing.paired ?? false, yours: chrome?.pairing.owns(webClient(request)) ?? false, connected: chrome?.bridge.connected ?? false,
  }));

  app.post("/bridge/pair", async (request, reply) => {
    const code = chrome?.pairing.begin(webClient(request));
    return code ?? reply.code(400).send(fail("bad_request", "Chrome can't be connected right now."));
  });

  app.delete("/bridge", async (request, reply) => {
    if (!chrome?.pairing.owns(webClient(request))) return reply.code(403).send(fail("not_yours", "Chrome was connected from another browser."));
    chrome.pairing.forget();
    chrome.bridge.disconnect();
    return reply.code(204).send();
  });
}
