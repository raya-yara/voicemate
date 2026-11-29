// Conversation history, kept in memory. Stored as whole turns (a user message and everything that
// answered it) so trimming can never separate a tool call from its result, which the API rejects.

import type { ChatMessage } from "./types.js";

export interface SeedMessage {
  role: "user" | "assistant";
  text: string;
}

export interface Limits {
  /** Characters of history sent with a request. */
  budget: number;
  conversations: number;
}

export const DEFAULT_LIMITS: Limits = { budget: 60_000, conversations: 100 };

const size = (turn: ChatMessage[]) =>
  turn.reduce((sum, m) => sum + (m.content?.length ?? 0) +
    ("tool_calls" in m && m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0);

export class Conversation {
  #turns: ChatMessage[][] = [];
  readonly #budget: number;
  /** The turn being answered. One at a time: interleaved turns would corrupt the order. */
  running: { abort: AbortController; finished: Promise<void> } | null = null;

  constructor(budget: number) {
    this.#budget = budget;
  }

  /** The most recent turns that fit the budget, oldest first. */
  messages(): ChatMessage[] {
    return this.#turns.flat();
  }

  commit(turn: ChatMessage[]): void {
    this.#turns.push(turn);
    let total = this.#turns.reduce((sum, t) => sum + size(t), 0);
    while (total > this.#budget && this.#turns.length > 1) total -= size(this.#turns.shift()!);
  }

  /** Rebuild from what the user's screen shows, after a server restart. Text only, never tools. */
  seed(messages: SeedMessage[]): void {
    let turn: ChatMessage[] = [];
    for (const { role, text } of messages) {
      if (role === "user") {
        if (turn.length) this.commit(turn);
        turn = [{ role, content: text }];
      } else if (turn.length) {
        turn.push({ role, content: text });
      }
    }
    if (turn.length) this.commit(turn);
  }
}

export class ConversationStore {
  readonly #items = new Map<string, Conversation>();
  readonly #limits: Limits;

  constructor(limits: Limits = DEFAULT_LIMITS) {
    this.#limits = limits;
  }

  get(id: string): Conversation | undefined {
    return this.#items.get(id);
  }

  /** The conversation, created from `seed` if unknown. Least recently used ones are dropped. */
  open(id: string, seed: SeedMessage[]): Conversation {
    let item = this.#items.get(id);
    if (item) {
      this.#items.delete(id);
    } else {
      item = new Conversation(this.#limits.budget);
      item.seed(seed);
    }
    this.#items.set(id, item);
    for (const [key, old] of this.#items) {
      if (this.#items.size <= this.#limits.conversations) break;
      if (key !== id && !old.running) this.#items.delete(key);
    }
    return item;
  }

  /** Stop the running turn, if any, and wait until its history is settled. */
  async cancel(id: string): Promise<boolean> {
    const running = this.#items.get(id)?.running;
    if (!running) return false;
    running.abort.abort();
    await running.finished;
    return true;
  }

  async remove(id: string): Promise<void> {
    await this.cancel(id);
    this.#items.delete(id);
  }

  async cancelAll(): Promise<void> {
    await Promise.all([...this.#items.keys()].map((id) => this.cancel(id)));
  }
}
