import type { Message } from "./conversations";

export type DoneReason = "stop" | "length" | "filtered" | "cancelled" | "tools_planned" | "tools_refused";

export type Plan =
  | { id: string; name: string; state: "planned"; summary: string }
  | { id: string; name: string; state: "refused"; reason: string };

export type ChatEvent =
  | { type: "start" }
  | { type: "text"; delta: string }
  | { type: "tool"; plan: Plan }
  | { type: "done"; reason: DoneReason }
  | { type: "error"; message: string };

const REASONS: DoneReason[] = ["stop", "length", "filtered", "cancelled", "tools_planned", "tools_refused"];
const isText = (value: unknown): value is string => typeof value === "string";

/** One server event, or null for anything unrecognised. */
export function parseEvent(data: string): ChatEvent | null {
  let e: any;
  try {
    e = JSON.parse(data);
  } catch {
    return null;
  }
  if (e?.type === "start") return { type: "start" };
  if (e?.type === "text" && isText(e.delta)) return { type: "text", delta: e.delta };
  if (e?.type === "done" && REASONS.includes(e.reason)) return { type: "done", reason: e.reason };
  if (e?.type === "error" && isText(e.message)) return { type: "error", message: e.message };
  if (e?.type === "tool" && isText(e.id) && isText(e.name)) {
    const { id, name } = e;
    if (e.state === "planned" && isText(e.summary)) return { type: "tool", plan: { id, name, state: "planned", summary: e.summary } };
    if (e.state === "refused" && isText(e.reason)) return { type: "tool", plan: { id, name, state: "refused", reason: e.reason } };
  }
  return null;
}

export async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatEvent, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        const event = line.startsWith("data:") ? parseEvent(line.slice(5)) : null;
        if (event) yield event;
      }
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

/** What the server needs to pick up a conversation it no longer remembers. */
export function historyFor(messages: Message[]): { role: "user" | "assistant"; text: string }[] {
  return messages
    .flatMap((m) => (m.role === "notice" || !m.text.trim() ? [] : [{ role: m.role, text: m.text.slice(0, 8000) }]))
    .slice(-40);
}

const LOST = "The connection to the VoiceMate server was lost. Check that it's running, then try again.";

/** Always ends with exactly one done or error event, unless aborted, when it just ends. */
export async function* streamChat(
  request: { conversationId: string; text: string; history: Message[] }, signal: AbortSignal,
): AsyncGenerator<ChatEvent, void> {
  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...request, history: historyFor(request.history) }),
      signal,
    });
    if (!response.ok || !response.body) {
      const message = await response.json().then((b) => b?.error?.message, () => null);
      yield { type: "error", message: isText(message) ? message : LOST };
      return;
    }
    for await (const event of readEvents(response.body)) {
      yield event;
      if (event.type === "done" || event.type === "error") return;
    }
    if (!signal.aborted) yield { type: "error", message: LOST };
  } catch {
    if (!signal.aborted) yield { type: "error", message: LOST };
  }
}

const ignore = () => {};
const TIMEOUT = 5000;

export const cancelChat = (id: string): Promise<unknown> =>
  fetch(`/api/chat/${id}/cancel`, { method: "POST", signal: AbortSignal.timeout(TIMEOUT) }).catch(ignore);

export const forgetChat = (id: string): Promise<unknown> =>
  fetch(`/api/conversations/${id}`, { method: "DELETE", signal: AbortSignal.timeout(TIMEOUT) }).catch(ignore);
