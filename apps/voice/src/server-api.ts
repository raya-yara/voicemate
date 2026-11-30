// The voice worker uses VoiceMate's server exactly as the web app does: the same routes, the same
// conversation key, the same rules. It is just another client that happens to listen and speak.

import WebSocket from "ws";
import { z } from "zod";
import type { TurnEvent } from "./protocol.js";

/** What the server put in the dispatch (apps/server/src/voice.ts, VoiceJob). */
export const Job = z.object({
  conversationId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  key: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  browser: z.enum(["isolated", "chrome", "docker"]).optional(),
  client: z.string().optional(),
  maxMinutes: z.number().int().min(1).max(120),
});
export type Job = z.infer<typeof Job>;

export interface Approval {
  id: string;
  title: string;
  reason: string;
  site: string;
  details: { label: string; value: string }[];
  msLeft: number;
}

export type LiveEvent = { type: "approval"; approval: Approval } | { type: "approval_closed"; id: string; outcome: string };

export interface ServerApi {
  /** One chat turn. Always ends with a done or error event, unless the signal stops it first. */
  chat(text: string, signal: AbortSignal): AsyncGenerator<TurnEvent, void>;
  /** Stops this conversation's turn and waits until it has stopped. */
  cancel(): Promise<void>;
  /** False if the approval had already closed. */
  decide(approvalId: string, decision: "approve" | "reject"): Promise<boolean>;
  /** Approval requests for this conversation, as the right panel sees them. Returns a stop function. */
  watch(onEvent: (event: LiveEvent) => void): () => void;
}

const UNREACHABLE: TurnEvent = { type: "error", code: "unreachable", message: "VoiceMate's server can't be reached right now." };

export class HttpServerApi implements ServerApi {
  readonly #base: string;
  readonly #job: Job;
  readonly #retryMs: number;

  constructor(base: string, job: Job, options: { retryMs?: number } = {}) {
    this.#base = base.replace(/\/+$/, "");
    this.#job = job;
    this.#retryMs = options.retryMs ?? 2000;
  }

  #headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      "x-voicemate-session": this.#job.key,
      ...(this.#job.client ? { "x-voicemate-client": this.#job.client } : {}),
    };
  }

  async *chat(text: string, signal: AbortSignal): AsyncGenerator<TurnEvent, void> {
    const { conversationId, browser } = this.#job;
    let response: Response;
    try {
      response = await fetch(`${this.#base}/chat`, {
        method: "POST", headers: this.#headers(), signal,
        body: JSON.stringify({ conversationId, text: text.slice(0, 8000), browser, voice: true }),
      });
    } catch {
      if (!signal.aborted) yield UNREACHABLE;
      return;
    }
    if (!response.ok || !response.body) {
      const body: any = await response.json().catch(() => null);
      yield { type: "error", code: body?.error?.code ?? "server", message: body?.error?.message ?? "VoiceMate's server refused the request." };
      return;
    }
    try {
      for await (const data of sseData(response.body)) {
        try {
          yield JSON.parse(data) as TurnEvent;
        } catch {}
      }
    } catch {
      if (!signal.aborted) yield UNREACHABLE;
    }
  }

  async cancel(): Promise<void> {
    await fetch(`${this.#base}/chat/${this.#job.conversationId}/cancel`, { method: "POST", headers: this.#headers(), body: "{}" }).catch(() => {});
  }

  async decide(approvalId: string, decision: "approve" | "reject"): Promise<boolean> {
    if (!/^[0-9a-f]{32}$/.test(approvalId)) return false;
    const response = await fetch(`${this.#base}/approvals/${approvalId}`, {
      method: "POST", headers: this.#headers(), body: JSON.stringify({ conversationId: this.#job.conversationId, decision }),
    }).catch(() => null);
    return response?.ok ?? false;
  }

  watch(onEvent: (event: LiveEvent) => void): () => void {
    let stopped = false;
    let socket: WebSocket | null = null;
    let timer: NodeJS.Timeout | undefined;
    let failures = 0;
    const { conversationId, key, browser, client } = this.#job;
    const open = () => {
      if (stopped) return;
      const ws = new WebSocket(`${this.#base.replace(/^http/, "ws")}/live`, { origin: new URL(this.#base).origin, perMessageDeflate: false });
      socket = ws;
      ws.on("open", () => ws.send(JSON.stringify({ type: "auth", conversationId, key, browser, client })));
      ws.on("message", (data, isBinary) => {
        if (isBinary) return; // preview frames: only the panel wants those
        let message: any;
        try {
          message = JSON.parse(String(data));
        } catch {
          return;
        }
        if (message?.type === "ready") failures = 0;
        if (message?.type === "approval" && typeof message.approval?.id === "string") onEvent({ type: "approval", approval: message.approval });
        if (message?.type === "approval_closed" && typeof message.id === "string") onEvent({ type: "approval_closed", id: message.id, outcome: String(message.outcome) });
      });
      ws.on("error", () => {});
      ws.on("close", () => {
        socket = null;
        if (stopped) return;
        failures++;
        timer = setTimeout(open, Math.min(this.#retryMs * 2 ** Math.min(failures - 1, 4), 30_000));
      });
    };
    open();
    return () => {
      stopped = true;
      clearTimeout(timer);
      socket?.close();
    };
  }
}

/** The data of each server-sent event, as apps/server/src/llm/sse.ts reads them. */
export async function* sseData(body: AsyncIterable<Uint8Array>): AsyncGenerator<string, void> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  const take = function* (line: string) {
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (text === "") {
      if (data.length) yield data.join("\n");
      data = [];
    } else if (text.startsWith("data:")) {
      data.push(text.slice(text[5] === " " ? 6 : 5));
    }
  };
  for await (const part of body) {
    buffer += decoder.decode(part, { stream: true });
    let start = 0;
    let newline: number;
    while ((newline = buffer.indexOf("\n", start)) >= 0) {
      yield* take(buffer.slice(start, newline));
      start = newline + 1;
    }
    buffer = buffer.slice(start);
    if (buffer.length > 1_000_000) throw new Error("SSE line too long");
  }
  buffer += decoder.decode();
  if (buffer) yield* take(buffer);
  if (data.length) yield data.join("\n");
}
