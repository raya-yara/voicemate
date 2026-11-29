export interface Message {
  id: string;
  role: "user" | "assistant" | "notice";
  text: string;
  at: number;
}

export interface Conversation {
  id: string;
  /** Proves to the server that this conversation, and its browser, are ours. */
  key: string;
  messages: Message[];
  updatedAt: number;
}

export interface ConversationState {
  conversations: Conversation[];
  activeId: string;
}

export type ConversationAction =
  | { type: "new" }
  | { type: "open"; id: string }
  | { type: "clear" }
  | { type: "add"; id: string; messages: Pick<Message, "role" | "text">[] };

let counter = 0;
// Not crypto.randomUUID: it only exists in secure contexts, and these ids are only local keys.
const newId = () => `${Date.now().toString(36)}-${(counter++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** 256 random bits. getRandomValues, unlike randomUUID, also works without https. */
const newKey = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");

const blank = (): Conversation => ({ id: newId(), key: newKey(), messages: [], updatedAt: Date.now() });

export function initialState(): ConversationState {
  const first = blank();
  return { conversations: [first], activeId: first.id };
}

export function active(state: ConversationState): Conversation {
  return state.conversations.find((c) => c.id === state.activeId) ?? state.conversations[0]!;
}

export function titleOf(conversation: Conversation): string {
  const first = conversation.messages.find((m) => m.role === "user")?.text.replace(/\s+/g, " ").trim();
  if (!first) return "New conversation";
  return first.length > 48 ? `${first.slice(0, 47)}…` : first;
}

export function reducer(state: ConversationState, action: ConversationAction): ConversationState {
  const current = active(state);
  const replace = (next: Conversation) => ({
    ...state,
    conversations: state.conversations.map((c) => (c.id === next.id ? next : c)),
  });
  switch (action.type) {
    case "new": {
      // Reuse an empty conversation rather than piling up blank ones.
      const empty = state.conversations.find((c) => c.messages.length === 0);
      if (empty) return { ...state, activeId: empty.id };
      const next = blank();
      return { conversations: [next, ...state.conversations], activeId: next.id };
    }
    case "open":
      return state.conversations.some((c) => c.id === action.id) ? { ...state, activeId: action.id } : state;
    case "clear": {
      // A new id too, so a reply still arriving for the old one has nowhere to land.
      const next = blank();
      return { conversations: state.conversations.map((c) => (c.id === current.id ? next : c)), activeId: next.id };
    }
    case "add": {
      const now = Date.now();
      const added = action.messages.map((m) => ({ ...m, id: newId(), at: now }));
      const target = state.conversations.find((c) => c.id === action.id);
      if (!target || added.length === 0) return state;
      return replace({ ...target, messages: [...target.messages, ...added], updatedAt: now });
    }
  }
}

const isMessage = (m: any): m is Message =>
  typeof m?.id === "string" && typeof m.text === "string" && Number.isFinite(m.at) &&
  ["user", "assistant", "notice"].includes(m.role);

const isConversation = (c: any): c is Conversation =>
  typeof c?.id === "string" && Number.isFinite(c.updatedAt) && Array.isArray(c.messages) && c.messages.every(isMessage);

/** Saved state, or a fresh one if it is absent or not what we wrote. */
export function parseState(json: string | null): ConversationState {
  try {
    const raw = JSON.parse(json ?? "null");
    const conversations = (raw?.conversations ?? []).filter(isConversation)
      .map((c: Conversation) => (typeof c.key === "string" && c.key.length >= 32 ? c : { ...c, key: newKey() })); // saved before keys existed
    if (conversations.length === 0) return initialState();
    const activeId = conversations.some((c: Conversation) => c.id === raw.activeId) ? raw.activeId : conversations[0].id;
    return { conversations, activeId };
  } catch {
    return initialState();
  }
}
