// Waiting for the user's decision. Only decide(), called by the authorised HTTP route, can approve:
// nothing the model or a page produces reaches it.

import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";

export interface ApprovalRequest {
  id: string;
  action: string;
  title: string;
  reason: string;
  site: string;
  details: { label: string; value: string }[];
  expiresAt: number;
  timeoutMs: number;
}

export type Outcome = "approved" | "rejected" | "expired" | "cancelled" | "disconnected";

interface Pending {
  conversationId: string;
  request: ApprovalRequest;
  settle: (outcome: Outcome) => void;
}

interface Events {
  opened: [conversationId: string, request: ApprovalRequest];
  closed: [conversationId: string, id: string, outcome: Outcome];
}

/** Identifies one exact action: the tool, its arguments, the page and the element as it is now. */
export function fingerprint(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export class Approvals extends EventEmitter<Events> {
  readonly #pending = new Map<string, Pending>();

  constructor() {
    super();
    this.setMaxListeners(0);
  }

  ask(
    conversationId: string, what: Omit<ApprovalRequest, "id" | "expiresAt" | "timeoutMs">, timeoutMs: number, signal: AbortSignal,
  ): Promise<Outcome> {
    if (signal.aborted) return Promise.resolve("cancelled");
    const id = randomBytes(16).toString("hex");
    const request: ApprovalRequest = { ...what, id, timeoutMs, expiresAt: Date.now() + timeoutMs };
    return new Promise((resolve) => {
      const onAbort = () => settle("cancelled");
      const settle = (outcome: Outcome) => {
        if (!this.#pending.delete(id)) return; // the first answer is the only one
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.emit("closed", conversationId, id, outcome);
        resolve(outcome);
      };
      const timer = setTimeout(() => settle("expired"), timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, { conversationId, request, settle });
      this.emit("opened", conversationId, request);
    });
  }

  /** False if there is no such request in this conversation: expired, answered, or someone else's. */
  decide(conversationId: string, id: string, approve: boolean): boolean {
    const pending = this.#pending.get(id);
    if (!pending || pending.conversationId !== conversationId || Date.now() >= pending.request.expiresAt) return false;
    pending.settle(approve ? "approved" : "rejected");
    return true;
  }

  open(conversationId: string): ApprovalRequest[] {
    return [...this.#pending.values()].filter((p) => p.conversationId === conversationId).map((p) => p.request);
  }

  /** Nobody is there to answer any more. */
  disconnect(conversationId: string): void {
    for (const p of this.#pending.values()) if (p.conversationId === conversationId) p.settle("disconnected");
  }
}
