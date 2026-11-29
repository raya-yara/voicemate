import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ConversationStore } from "./llm/conversation.js";
import { runTurn, type TurnEvent } from "./llm/turn.js";
import type { CompletionClient } from "./llm/types.js";
import type { Lookup } from "./tools/url-guard.js";

const KEEPALIVE_MS = 15_000;

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const ChatBody = z.strictObject({
  conversationId: Id,
  text: z.string().max(8000).refine((s) => s.trim() !== ""),
  history: z.array(z.strictObject({ role: z.enum(["user", "assistant"]), text: z.string().min(1).max(8000) })).max(40).default([]),
});

export interface ChatDeps {
  client: CompletionClient | null;
  store: ConversationStore;
  allowedHosts: string[];
  lookup?: Lookup;
}

const hostname = (host: string | undefined) => {
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return "";
  }
};

/**
 * Any website can make a browser send requests to localhost, and these routes spend the user's
 * tokens. The Host check stops DNS rebinding; the Origin check stops cross-site requests.
 */
function refusal(request: FastifyRequest, allowedHosts: string[]): string | null {
  const host = request.headers.host;
  if (!allowedHosts.includes(hostname(host))) return "This host is not allowed. Set ALLOWED_HOSTS.";
  const origin = request.headers.origin;
  if (origin === undefined) return null;
  try {
    return new URL(origin).host === host ? null : "Cross-site requests are not allowed.";
  } catch {
    return "Cross-site requests are not allowed.";
  }
}

export function chatRoutes(app: FastifyInstance, { client, store, allowedHosts, lookup }: ChatDeps): void {
  // Fastify parses text/plain by default, which a cross-site form can send without a preflight.
  app.removeContentTypeParser("text/plain");

  const fail = (code: string, message: string) => ({ error: { code, message } });

  app.addHook("onRequest", async (request, reply) => {
    if (request.routeOptions.url === "/health") return;
    const reason = refusal(request, allowedHosts);
    if (reason) return reply.code(403).send(fail("forbidden", reason));
  });

  // Open streams would otherwise hold up shutdown until they finished.
  app.addHook("preClose", () => store.cancelAll());

  app.post("/chat", { bodyLimit: 1_000_000 }, async (request, reply) => {
    const parsed = ChatBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(fail("bad_request", "The message is missing, too long or malformed."));
    if (!client) {
      return reply.code(503).send(fail("not_configured", "Adral isn't set up yet. Add ADRAL_API_KEY and ADRAL_API_BASE_URL to .env, then restart the server."));
    }
    const { conversationId, text, history } = parsed.data;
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
      await runTurn({ client, conversation, text, signal: abort.signal, emit, lookup });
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
    return { cancelled: await store.cancel(request.params.id) };
  });

  app.delete<{ Params: { id: string } }>("/conversations/:id", async (request, reply) => {
    if (!Id.safeParse(request.params.id).success) return reply.code(400).send(fail("bad_request", "Invalid id."));
    await store.remove(request.params.id);
    return reply.code(204).send();
  });
}
