import type { Browser } from "./chrome";

// The connection behind the right panel. It receives; it cannot act on the browser.

export interface BrowserAction {
  step: number;
  name: string;
  summary: string;
  state: string;
}

export interface BrowserState {
  status: "closed" | "starting" | "idle" | "loading" | "error";
  url: string;
  title: string;
  tabs: number;
  error: string | null;
  action: BrowserAction | null;
}

export interface Approval {
  id: string;
  title: string;
  reason: string;
  site: string;
  details: { label: string; value: string }[];
  /** When it expires, on this device's clock. */
  expiresAt: number;
}

export type Connection = "connecting" | "open" | "lost" | "refused";

export const CLOSED: BrowserState = { status: "closed", url: "", title: "", tabs: 0, error: null, action: null };

export type LiveMessage =
  | { type: "ready" }
  | { type: "state"; state: BrowserState }
  | { type: "approval"; approval: Approval }
  | { type: "approval_closed"; id: string; outcome: string };

const isText = (v: unknown): v is string => typeof v === "string";
const STATUSES = ["closed", "starting", "idle", "loading", "error"];

/** One server message, or null for anything unrecognised. */
export function parseLive(data: string, now = Date.now()): LiveMessage | null {
  let m: any;
  try {
    m = JSON.parse(data);
  } catch {
    return null;
  }
  if (m?.type === "ready") return { type: "ready" };
  if (m?.type === "approval_closed" && isText(m.id) && isText(m.outcome)) return { type: "approval_closed", id: m.id, outcome: m.outcome };
  if (m?.type === "state") {
    const s = m.state;
    if (!STATUSES.includes(s?.status) || !isText(s.url) || !isText(s.title) || !Number.isFinite(s.tabs)) return null;
    const a = s.action;
    const action = a && isText(a.name) && isText(a.summary) && isText(a.state) && Number.isFinite(a.step)
      ? { step: a.step, name: a.name, summary: a.summary, state: a.state } : null;
    return { type: "state", state: { status: s.status, url: s.url, title: s.title, tabs: s.tabs, error: isText(s.error) ? s.error : null, action } };
  }
  if (m?.type === "approval") {
    const a = m.approval;
    if (!isText(a?.id) || !isText(a.title) || !isText(a.reason) || !isText(a.site) || !Number.isFinite(a.msLeft) || !Array.isArray(a.details)) return null;
    const details = a.details.filter((d: any) => isText(d?.label) && isText(d.value)).map((d: any) => ({ label: d.label, value: d.value }));
    return { type: "approval", approval: { id: a.id, title: a.title, reason: a.reason, site: a.site, details, expiresAt: now + a.msLeft } };
  }
  return null;
}

export interface LiveHandlers {
  message(message: LiveMessage): void;
  frame(jpeg: ArrayBuffer): void;
  connection(state: Connection): void;
}

export interface LiveAuth {
  conversationId: string;
  key: string;
  browser: Browser;
  /** Needed to see the user's own Chrome. */
  client: string;
}

const FIRST_RETRY = 500;
const MAX_RETRY = 8000;

/** Stays connected until closed, reconnecting with growing pauses. Returns a function that closes it. */
export function openLive(url: string, auth: LiveAuth, on: LiveHandlers, Socket: typeof WebSocket = WebSocket): () => void {
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry = FIRST_RETRY;
  let stopped = false;

  const connect = () => {
    const ws = new Socket(url);
    socket = ws;
    ws.binaryType = "arraybuffer";
    ws.onopen = () => ws.send(JSON.stringify({ type: "auth", ...auth }));
    ws.onmessage = ({ data }) => {
      if (stopped || socket !== ws) return;
      if (data instanceof ArrayBuffer) return on.frame(data);
      const message = parseLive(String(data));
      if (!message) return;
      if (message.type === "ready") {
        retry = FIRST_RETRY;
        on.connection("open");
      }
      on.message(message);
    };
    ws.onclose = ({ code }) => {
      if (stopped || socket !== ws) return;
      if (code === 4001) return on.connection("refused"); // trying again would be refused again
      on.connection("lost");
      timer = setTimeout(connect, retry * (0.75 + Math.random() * 0.5));
      retry = Math.min(retry * 2, MAX_RETRY);
    };
  };

  on.connection("connecting");
  connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    socket?.close();
  };
}
