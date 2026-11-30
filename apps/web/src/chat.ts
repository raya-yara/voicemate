import { clientHeader, type Browser } from "./chrome";
import type { Conversation, Message } from "./conversations";

export type DoneReason = "stop" | "length" | "filtered" | "cancelled" | "tools_planned" | "tools_refused" | "step_limit";

const PLAN_STATES = ["planned", "refused", "running", "done", "failed", "awaiting_approval", "rejected", "cancelled"] as const;

/** One tool call and how far it has got. */
export interface Plan {
  id: string;
  name: string;
  state: (typeof PLAN_STATES)[number];
  summary: string;
  detail?: string;
}

export type ChatEvent =
  | { type: "start" }
  | { type: "text"; delta: string }
  | { type: "tool"; plan: Plan }
  | { type: "done"; reason: DoneReason }
  | { type: "error"; message: string };

/** What the transcript says after a reply that ended some way other than normally. */
export const NOTES: Partial<Record<DoneReason, string>> = {
  length: "The reply was cut short because it reached the length limit.",
  filtered: "Adral withheld the reply.",
  cancelled: "Stopped.",
  tools_planned: "Planned only. Nothing was opened or changed: browser control arrives in a later phase.",
  tools_refused: "VoiceMate blocked every action it was asked to take.",
  step_limit: "Stopped after the most actions allowed for one request.",
};

const REASONS: DoneReason[] =["stop", "length", "filtered", "cancelled", "tools_planned", "tools_refused", "step_limit"];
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
    const { id, name, state } = e;
    if (!PLAN_STATES.includes(state)) return null;
    const summary = isText(e.summary) ? e.summary : state === "refused" && isText(e.reason) ? e.reason : null;
    if (summary !== null) return { type: "tool", plan: { id, name, state, summary, ...(isText(e.detail) ? { detail: e.detail } : {}) } };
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

type Owner = Pick<Conversation, "id" | "key">;
const owner = ({ key }: Owner) => ({ "x-voicemate-session": key });

/** A plan's newest state replaces its earlier ones. */
export const withPlan = (plans: Plan[], plan: Plan): Plan[] =>
  plans.some((p) => p.id === plan.id) ? plans.map((p) => (p.id === plan.id ? plan : p)) : [...plans, plan];

const LOST = "The connection to the VoiceMate server was lost. Check that it's running, then try again.";

/** Always ends with exactly one done or error event, unless aborted, when it just ends. */
export async function* streamChat(
  { conversation, text, browser }: { conversation: Conversation; text: string; browser: Browser }, signal: AbortSignal,
): AsyncGenerator<ChatEvent, void> {
  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", ...owner(conversation), ...clientHeader() },
      body: JSON.stringify({ conversationId: conversation.id, text, browser, history: historyFor(conversation.messages) }),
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

export const cancelChat = (c: Owner): Promise<unknown> =>
  fetch(`/api/chat/${c.id}/cancel`, { method: "POST", headers: owner(c), signal: AbortSignal.timeout(TIMEOUT) }).catch(ignore);

export const forgetChat = (c: Owner): Promise<unknown> =>
  fetch(`/api/conversations/${c.id}`, { method: "DELETE", headers: owner(c), signal: AbortSignal.timeout(TIMEOUT) }).catch(ignore);

/** Null once the server has the answer, or what went wrong. */
export async function decideApproval(c: Owner, approvalId: string, approve: boolean): Promise<string | null> {
  try {
    const response = await fetch(`/api/approvals/${approvalId}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...owner(c) },
      body: JSON.stringify({ conversationId: c.id, decision: approve ? "approve" : "reject" }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (response.ok) return null;
    const message = (await response.json().catch(() => null))?.error?.message;
    return isText(message) ? message : "Your answer could not be sent.";
  } catch {
    return "Your answer could not be sent.";
  }
}
