import { useCallback, useEffect, useRef, useState, type Dispatch } from "react";
import type { Browser } from "./chrome";
import type { Conversation, ConversationAction } from "./conversations";
import type { Health } from "./health";
import type { VoiceStatus } from "./status";
import {
  endVoice, requestVoice, TurnRecorder, VoiceConnection, voiceReady, voiceStatus, type AgentState, type LiveKitModule, type TurnView,
} from "./voice";

export type VoicePhase = "off" | "connecting" | "on";

const EMPTY: TurnView = { live: null, plans: [], working: false, caption: null };

/** Loaded once, when voice first becomes possible: most visits never talk. */
let loading: Promise<LiveKitModule> | null = null;
const loadLiveKit = () => (loading ??= import("livekit-client").catch((error) => {
  loading = null;
  throw error;
}));

export interface Voice {
  phase: VoicePhase;
  /** The server has what voice needs. */
  ready: boolean;
  status: VoiceStatus;
  view: TurnView;
  muted: boolean;
  /** Why the last call ended or never started, until dismissed. */
  failure: string | null;
  /** When the server will end this call, on this device's clock. */
  endsAt: number | null;
  open: () => void;
  close: () => void;
  setMuted: (muted: boolean) => void;
  interrupt: () => void;
  dismiss: () => void;
  /** 0 to 1, read every frame by the blob. */
  levels: () => { input: number; output: number };
}

interface Call {
  owner: Conversation;
  recorder: TurnRecorder;
  connection: VoiceConnection | null;
}

/** Fake audio for ?preview, so the blob can be reviewed without LiveKit. */
const previewLevels = () => {
  const t = performance.now() / 1000;
  return {
    input: Math.max(0, 0.3 + 0.35 * Math.sin(t * 5.1) * Math.sin(t * 1.9)),
    output: Math.max(0, 0.35 + 0.4 * Math.sin(t * 6.7) * Math.sin(t * 1.3)),
  };
};

export function useVoice({ conversation, dispatch, browser, health, preview = false }: {
  conversation: Conversation;
  dispatch: Dispatch<ConversationAction>;
  browser: Browser;
  health: Health;
  preview?: boolean;
}): Voice {
  const ready = preview || voiceReady(health);
  const [phase, setPhase] = useState<VoicePhase>("off");
  const [agent, setAgent] = useState<AgentState | null>(null);
  const [view, setView] = useState<TurnView>(EMPTY);
  const [muted, setMutedState] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [endsAt, setEndsAt] = useState<number | null>(null);
  const call = useRef<Call | null>(null);

  useEffect(() => {
    if (ready && !preview) void loadLiveKit().catch(() => {});
  }, [ready, preview]);

  /** The call is over, for whatever reason. Safe to call more than once. */
  const finish = useCallback((entry: Call, reason: string | null) => {
    if (call.current !== entry) return;
    call.current = null;
    entry.recorder.stop();
    if (!preview) void endVoice(entry.owner);
    setPhase("off");
    setAgent(null);
    setMutedState(false);
    setEndsAt(null);
    setFailure(reason);
  }, [preview]);

  const open = useCallback(async () => {
    if (call.current || !ready) return;
    const entry: Call = { owner: conversation, recorder: new TurnRecorder(conversation.id, dispatch, setView), connection: null };
    call.current = entry;
    setFailure(null);
    setView(EMPTY);
    setPhase("connecting");
    if (preview) {
      setPhase("on");
      return;
    }
    if (!window.isSecureContext) {
      finish(entry, "Voice needs a secure page: open VoiceMate over https, or on localhost.");
      return;
    }
    try {
      const [lk, grant] = await Promise.all([loadLiveKit(), requestVoice(entry.owner, browser)]);
      if (call.current !== entry) return;
      if ("error" in grant) throw new Error(grant.error);
      const connection = new VoiceConnection(lk, {
        message: (message) => entry.recorder.take(message),
        agentState: setAgent,
        ended: (reason) => finish(entry, reason),
      });
      entry.connection = connection;
      await connection.start(grant);
      if (call.current !== entry) {
        connection.end();
        return;
      }
      setEndsAt(Date.now() + grant.maxMinutes * 60_000);
      setPhase("on");
    } catch (error) {
      finish(entry, error instanceof Error ? error.message : "Voice couldn't start. Try again.");
    }
  }, [ready, preview, conversation, dispatch, browser, finish]);

  const close = useCallback(() => {
    const entry = call.current;
    if (!entry) return;
    finish(entry, null);
    entry.connection?.end();
  }, [finish]);

  // A call belongs to one conversation: opening or clearing another ends it.
  useEffect(() => {
    if (call.current && call.current.owner.id !== conversation.id) close();
  }, [conversation.id, close]);
  useEffect(() => () => close(), [close]);

  const setMuted = useCallback((next: boolean) => {
    setMutedState(next);
    void call.current?.connection?.setMuted(next);
  }, []);
  const interrupt = useCallback(() => call.current?.connection?.interrupt(), []);
  const dismiss = useCallback(() => setFailure(null), []);
  const levels = useCallback(() => (preview ? previewLevels() : call.current?.connection?.levels() ?? { input: 0, output: 0 }), [preview]);

  return {
    phase, ready, view, muted, failure, endsAt, open: () => void open(), close, setMuted, interrupt, dismiss, levels,
    status: voiceStatus({ agent, turn: view.live !== null, working: view.working }),
  };
}
