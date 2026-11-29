import { useCallback, useEffect, useRef, useState, type Dispatch } from "react";
import { cancelChat, streamChat, withPlan, type DoneReason, type Plan } from "./chat";
import type { Browser } from "./chrome";
import type { Conversation, ConversationAction, Message } from "./conversations";
import { NO_KEY } from "./health";
import type { VoiceStatus } from "./status";

const NOTES: Partial<Record<DoneReason, string>> = {
  length: "The reply was cut short because it reached the length limit.",
  filtered: "Adral withheld the reply.",
  cancelled: "Stopped.",
  tools_planned: "Planned only. Nothing was opened or changed: browser control arrives in a later phase.",
  tools_refused: "VoiceMate blocked every action it was asked to take.",
  step_limit: "Stopped after the most actions allowed for one request.",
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
  const running = useRef<{ conversation: Conversation; abort: AbortController } | null>(null);
  const stopping = useRef<Promise<unknown>>(Promise.resolve());

  const stop = useCallback(() => {
    const turn = running.current;
    if (!turn) return;
    // Ask the server as well as hanging up: a proxy may not pass the hang-up on.
    stopping.current = cancelChat(turn.conversation);
    turn.abort.abort();
  }, []);

  const send = useCallback(async (conversation: Conversation, text: string, browser: Browser) => {
    if (running.current) return;
    const { id } = conversation;
    const abort = new AbortController();
    running.current = { conversation, abort };
    dispatch({ type: "add", id, messages: [{ role: "user", text }] });
    setPlanSet(null);
    setLive({ conversationId: id, text: "" });
    setStatus("Thinking");

    let reply = "";
    let outcome: DoneReason | "error" = "cancelled";
    let failure = "";
    let frame = 0;
    let plans: Plan[] = [];
    const show = () => {
      frame = 0;
      setLive({ conversationId: id, text: reply });
    };
    await stopping.current; // the previous turn must be settled, or this one is refused as busy
    for await (const event of streamChat({ conversation, text, browser }, abort.signal)) {
      if (abort.signal.aborted) break;
      if (event.type === "text") {
        reply += event.delta;
        frame ||= requestAnimationFrame(show); // at most one render per frame
      } else if (event.type === "tool") {
        plans = withPlan(plans, event.plan);
        setPlanSet({ conversationId: id, plans });
        setStatus(event.plan.state === "running" || event.plan.state === "awaiting_approval" ? "Browser working" : "Thinking");
      } else if (event.type === "done") {
        outcome = event.reason;
      } else if (event.type === "error") {
        outcome = "error";
        failure = event.message;
      }
    }
    cancelAnimationFrame(frame);
    // Stopping hangs up before the server can say how the last action ended.
    if (outcome === "cancelled" || outcome === "error") {
      plans = plans.map((p) => (p.state === "running" || p.state === "awaiting_approval" ? { ...p, state: "cancelled" as const } : p));
      setPlanSet({ conversationId: id, plans });
    }

    const messages: Pick<Message, "role" | "text">[] = [];
    if (reply.trim()) messages.push({ role: "assistant", text: reply.trim() });
    const note = outcome === "error" ? failure : NOTES[outcome];
    if (note) messages.push({ role: "notice", text: note });
    dispatch({ type: "add", id, messages });
    running.current = null;
    setLive(null);
    // Having no key yet is not something going wrong.
    setStatus(outcome === "error" ? (failure === NO_KEY ? "Idle" : "Error") : outcome === "cancelled" ? "Interrupted" : "Idle");
  }, [dispatch]);

  useEffect(() => () => stop(), [stop]);

  return { live, planSet, status, send, stop, stopping };
}
