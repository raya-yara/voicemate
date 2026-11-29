import { useCallback, useEffect, useRef, useState, type Dispatch } from "react";
import { cancelChat, streamChat, type DoneReason, type Plan } from "./chat";
import type { Conversation, ConversationAction, Message } from "./conversations";
import type { VoiceStatus } from "./status";

const NOTES: Partial<Record<DoneReason, string>> = {
  length: "The reply was cut short because it reached the length limit.",
  filtered: "Adral withheld the reply.",
  cancelled: "Stopped.",
  tools_planned: "Planned only. Nothing was opened or changed: browser control arrives in a later phase.",
  tools_refused: "VoiceMate blocked every action it was asked to take.",
};

/** The reply being received. It joins the saved conversation only once it ends. */
export interface Live {
  conversationId: string;
  text: string;
}

export interface PlanSet {
  conversationId: string;
  plans: Plan[];
}

export function useChat(dispatch: Dispatch<ConversationAction>) {
  const [live, setLive] = useState<Live | null>(null);
  const [planSet, setPlanSet] = useState<PlanSet | null>(null);
  const [status, setStatus] = useState<VoiceStatus>("Idle");
  const running = useRef<{ id: string; abort: AbortController } | null>(null);
  const stopping = useRef<Promise<unknown>>(Promise.resolve());

  const stop = useCallback(() => {
    const turn = running.current;
    if (!turn) return;
    // Ask the server as well as hanging up: a proxy may not pass the hang-up on.
    stopping.current = cancelChat(turn.id);
    turn.abort.abort();
  }, []);

  const send = useCallback(async (conversation: Conversation, text: string) => {
    if (running.current) return;
    const { id } = conversation;
    const abort = new AbortController();
    running.current = { id, abort };
    dispatch({ type: "add", id, messages: [{ role: "user", text }] });
    setPlanSet(null);
    setLive({ conversationId: id, text: "" });
    setStatus("Thinking");

    let reply = "";
    let outcome: DoneReason | "error" = "cancelled";
    let failure = "";
    let frame = 0;
    const plans: Plan[] = [];
    const show = () => {
      frame = 0;
      setLive({ conversationId: id, text: reply });
    };
    await stopping.current; // the previous turn must be settled, or this one is refused as busy
    for await (const event of streamChat({ conversationId: id, text, history: conversation.messages }, abort.signal)) {
      if (abort.signal.aborted) break;
      if (event.type === "text") {
        reply += event.delta;
        frame ||= requestAnimationFrame(show); // at most one render per frame
      } else if (event.type === "tool") {
        plans.push(event.plan);
        setPlanSet({ conversationId: id, plans: [...plans] });
      } else if (event.type === "done") {
        outcome = event.reason;
      } else if (event.type === "error") {
        outcome = "error";
        failure = event.message;
      }
    }
    cancelAnimationFrame(frame);

    const messages: Pick<Message, "role" | "text">[] = [];
    if (reply.trim()) messages.push({ role: "assistant", text: reply.trim() });
    const note = outcome === "error" ? failure : NOTES[outcome];
    if (note) messages.push({ role: "notice", text: note });
    dispatch({ type: "add", id, messages });
    running.current = null;
    setLive(null);
    setStatus(outcome === "error" ? "Error" : outcome === "cancelled" ? "Interrupted" : "Idle");
  }, [dispatch]);

  useEffect(() => () => stop(), [stop]);

  return { live, planSet, status, send, stop, stopping };
}
