export interface BrowserOptions {
  /** Chromium to run. Unset uses the one Playwright installed. */
  executablePath?: string;
  /** Only inside a container that provides its own isolation. */
  noSandbox: boolean;
  maxSessions: number;
  maxTabs: number;
  /** A session untouched for this long is closed. */
  idleMs: number;
  /** A session nobody has been watching for this long is closed. */
  disconnectMs: number;
  actionMs: number;
  navigationMs: number;
  /** Shortest time between preview frames. */
  frameMs: number;
  approvalMs: number;
  maxSteps: number;
  /** Where the search tool goes; the query is appended. */
  searchUrl: string;
  /** How long a page may leave a question unanswered before it is asked one last time, then replaced. */
  stuckMs?: number;
}

export const VIEWPORT = { width: 1280, height: 800 };

export type BrowserStatus = "closed" | "starting" | "idle" | "loading" | "error";
export type ActionState = "running" | "done" | "failed" | "refused" | "awaiting_approval" | "rejected" | "cancelled";

export interface BrowserState {
  status: BrowserStatus;
  url: string;
  title: string;
  tabs: number;
  error: string | null;
  /** The latest action and how far it has got. */
  action: { step: number; name: string; summary: string; state: ActionState } | null;
}

export const CLOSED: BrowserState = { status: "closed", url: "", title: "", tabs: 0, error: null, action: null };

export type BrowserErrorCode =
  | "unavailable" | "capacity" | "crashed" | "closed" | "cancelled" | "timeout" | "navigation" | "blocked"
  | "no_page" | "unknown_ref" | "stale_ref" | "ambiguous" | "sensitive" | "unsupported" | "rejected" | "failed";

/** A failure whose message is safe to show to the user and the model. */
export class BrowserError extends Error {
  readonly code: BrowserErrorCode;
  constructor(code: BrowserErrorCode, message: string) {
    super(message);
    this.name = "BrowserError";
    this.code = code;
  }
}
