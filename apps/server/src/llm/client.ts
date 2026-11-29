// Streaming client for the Adral Developer API (OpenAI-style chat completions over SSE).

import { sseData } from "./sse.js";
import {
  AdralError, type AdralErrorCode, type CompletionClient, type CompletionEvent, type CompletionRequest,
  type FinishReason, type ToolCall,
} from "./types.js";

export interface AdralClientOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Longest silence tolerated, before the first byte and between chunks. */
  idleMs?: number;
  /** Retries of a request that failed before producing anything. */
  retries?: number;
  backoffMs?: number;
}

const MAX_CALLS = 8;
const MAX_ARGUMENTS = 32_000;
const MAX_TEXT = 200_000;
const RETRIABLE = new Set<AdralErrorCode>(["rate_limit", "unavailable", "network"]);

function codeFor(status: number): AdralErrorCode {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "unavailable";
  return "bad_request";
}

const FINISH: FinishReason[] = ["stop", "length", "tool_calls", "content_filter"];

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(new AdralError("cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

export class AdralClient implements CompletionClient {
  readonly model: string;
  readonly #url: string;
  readonly #apiKey: string; // a private field, so logging or serialising the client can't reveal it
  readonly #idleMs: number;
  readonly #retries: number;
  readonly #backoffMs: number;

  constructor(options: AdralClientOptions) {
    this.model = options.model;
    this.#url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    this.#apiKey = options.apiKey;
    this.#idleMs = options.idleMs ?? 60_000;
    this.#retries = options.retries ?? 2;
    this.#backoffMs = options.backoffMs ?? 500;
  }

  async *stream(request: CompletionRequest): AsyncGenerator<CompletionEvent, void> {
    for (let attempt = 0; ; attempt++) {
      let started = false;
      try {
        for await (const event of this.#attempt(request)) {
          started = true;
          yield event;
        }
        return;
      } catch (error) {
        const failure = error instanceof AdralError ? error : new AdralError("protocol");
        // Once something has been shown, asking again would say it twice.
        if (started || attempt >= this.#retries || !RETRIABLE.has(failure.code)) throw failure;
        await pause(this.#backoffMs * 2 ** attempt, request.signal);
      }
    }
  }

  async *#attempt({ messages, tools, signal }: CompletionRequest): AsyncGenerator<CompletionEvent, void> {
    const abort = new AbortController();
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        abort.abort();
      }, this.#idleMs);
    };
    /** Why a read failed: we stopped it, it stalled, or the connection broke. */
    const cause = () =>
      new AdralError(signal.aborted ? "cancelled" : timedOut ? "timeout" : "network");
    const onAbort = () => abort.abort();

    if (signal.aborted) throw new AdralError("cancelled");
    signal.addEventListener("abort", onAbort, { once: true });
    alive();
    try {
      let response: Response;
      try {
        response = await fetch(this.#url, {
          method: "POST",
          redirect: "error", // a redirect could carry the key somewhere else
          headers: {
            authorization: `Bearer ${this.#apiKey}`,
            "content-type": "application/json",
            accept: "text/event-stream",
          },
          body: JSON.stringify({
            model: this.model,
            messages,
            stream: true,
            ...(tools?.length ? { tools, tool_choice: "auto" } : {}),
          }),
          signal: abort.signal,
        });
      } catch {
        throw cause();
      }
      if (!response.ok) throw new AdralError(codeFor(response.status), response.status);
      if (!response.body || !(response.headers.get("content-type") ?? "").includes("text/event-stream")) {
        throw new AdralError("protocol", response.status);
      }

      const body = response.body;
      const bytes = async function* () {
        const reader = body.getReader();
        try {
          for (;;) {
            let part;
            try {
              part = await reader.read();
            } catch {
              throw cause();
            }
            // A read can win the race with an abort; don't deliver text after a stop.
            if (signal.aborted) throw new AdralError("cancelled");
            if (part.done) return;
            alive();
            yield part.value;
          }
        } finally {
          reader.releaseLock();
        }
      };

      const calls: ToolCall[] = [];
      let finish: FinishReason | null = null;
      let length = 0;
      for await (const data of sseData(bytes())) {
        if (data.trim() === "[DONE]") break;
        let chunk: any;
        try {
          chunk = JSON.parse(data);
        } catch {
          throw new AdralError("protocol");
        }
        if (chunk?.error) throw new AdralError("unavailable");
        const choice = chunk?.choices?.[0];
        const text = choice?.delta?.content;
        if (typeof text === "string" && text) {
          length += text.length;
          if (length > MAX_TEXT) throw new AdralError("protocol");
          yield { type: "text", delta: text };
        }
        if (Array.isArray(choice?.delta?.tool_calls)) {
          for (const part of choice.delta.tool_calls) addCallPart(calls, part);
        }
        if (typeof choice?.finish_reason === "string") {
          finish = FINISH.find((reason) => reason === choice.finish_reason) ?? "other";
        }
      }
      // No finish reason means the stream was cut off, even if it ended cleanly.
      if (!finish) throw new AdralError("protocol");
      const complete = calls.filter(Boolean);
      // Arguments cut off by the length limit could still parse as something unintended.
      if (complete.length && finish !== "length") yield { type: "tool_calls", calls: withIds(complete) };
      yield { type: "finish", reason: finish };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      abort.abort(); // releases the connection when the consumer stops early
    }
  }
}

function addCallPart(calls: ToolCall[], part: any): void {
  const index = part?.index ?? 0;
  if (!Number.isInteger(index) || index < 0 || index >= MAX_CALLS) throw new AdralError("protocol");
  const call = (calls[index] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
  if (typeof part.id === "string" && !call.id) call.id = part.id;
  if (typeof part.function?.name === "string" && !call.function.name) call.function.name = part.function.name;
  if (typeof part.function?.arguments === "string") call.function.arguments += part.function.arguments;
  if (call.function.arguments.length > MAX_ARGUMENTS) throw new AdralError("protocol");
}

/** Every call needs a distinct id for its result to refer to. */
function withIds(calls: ToolCall[]): ToolCall[] {
  const seen = new Set<string>();
  return calls.map((call, i) => {
    const id = call.id && !seen.has(call.id) ? call.id : `call_${i}_${Math.random().toString(36).slice(2, 10)}`;
    seen.add(id);
    return { ...call, id };
  });
}
