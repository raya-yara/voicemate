import { useEffect, useState } from "react";
import type { Approval } from "../live";
import type { VoiceStatus } from "../status";
import type { Voice } from "../useVoice";
import { Blob, type Mood } from "./Blob";
import { Icon } from "./Icon";
import { StatusBadge } from "./Voice";

const SAYING: Record<VoiceStatus, string> = {
  Idle: "Listening",
  Listening: "Listening",
  Transcribing: "Listening",
  Thinking: "Thinking",
  "Browser working": "Working in the browser",
  Speaking: "Speaking · tap to interrupt",
  Interrupted: "Listening",
  Error: "Something went wrong",
};

const MOODS: Record<VoiceStatus, Mood> = {
  Idle: "listening",
  Listening: "listening",
  Transcribing: "listening",
  Thinking: "thinking",
  "Browser working": "working",
  Speaking: "speaking",
  Interrupted: "listening",
  Error: "error",
};

/** Same as the approval card: no answer by a click meant for whatever was there before. */
const APPROVE_DELAY_MS = 700;

/** A spoken conversation, filling the chat panel while it lasts. The browser panel stays live beside it. */
export function VoiceMode({ voice, status, approval, onDecide }: {
  voice: Voice;
  status: VoiceStatus;
  approval: Approval | null;
  onDecide: (approvalId: string, approve: boolean) => Promise<string | null>;
}) {
  const connecting = voice.phase === "connecting";
  const quiet = voice.muted && status !== "Speaking";
  const mood: Mood = connecting ? "connecting" : approval ? "approval" : quiet && MOODS[status] === "listening" ? "muted" : MOODS[status];
  const label = connecting ? "Connecting…" : approval ? "Waiting for your OK" : quiet && MOODS[status] === "listening" ? "Muted" : SAYING[status];

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  const minutesLeft = voice.endsAt === null ? null : Math.max(0, Math.ceil((voice.endsAt - now) / 60_000));

  const [armed, setArmed] = useState<string | null>(null);
  const [answering, setAnswering] = useState(false);
  // Kept with the approval it was about, so it never shows against the next one.
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
  const problem = approval && failed?.id === approval.id ? failed.message : null;
  useEffect(() => {
    if (!approval) return;
    const timer = window.setTimeout(() => setArmed(approval.id), APPROVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [approval]);
  const answer = async (approve: boolean) => {
    if (!approval) return;
    setAnswering(true);
    const message = await onDecide(approval.id, approve);
    setFailed(message ? { id: approval.id, message } : null);
    setAnswering(false);
  };

  const caption = voice.view.caption;

  return (
    <section className="voicemode" aria-label="Voice conversation">
      <div className="vm-top">
        <StatusBadge status={connecting ? "Idle" : status} />
        <span className="spacer" />
        {minutesLeft !== null && <span className="vm-left">{minutesLeft} min left</span>}
      </div>

      <button className="vm-stage" onClick={voice.interrupt} disabled={status !== "Speaking"}
        aria-label="Stop VoiceMate speaking" title={status === "Speaking" ? "Tap to stop VoiceMate speaking" : undefined}>
        <Blob mood={mood} levels={voice.levels} />
      </button>

      <p className="vm-label" aria-live="polite">{label}</p>
      <p className="vm-caption" data-who={caption?.who}>
        {caption ? <><span className="sr-only">{caption.who === "you" ? "You: " : "VoiceMate: "}</span>{caption.text}</> : "Say what you'd like VoiceMate to do."}
      </p>

      {approval && (
        <div className="vm-approval" role="group" aria-label="Approval needed">
          <p><strong>{approval.title}</strong>{approval.site && <span className="vm-site"> · {approval.site}</span>}</p>
          <p className="vm-hint">Say yes or no, or choose here.</p>
          <div className="vm-actions">
            <button className="text" onClick={() => void answer(false)} disabled={answering}>Reject</button>
            <button className="text approve" onClick={() => void answer(true)} disabled={answering || armed !== approval.id}>Approve</button>
          </div>
          {problem && <p role="alert">{problem}</p>}
        </div>
      )}

      <div className="vm-controls">
        <button className="vm-round" aria-pressed={voice.muted} onClick={() => voice.setMuted(!voice.muted)} disabled={connecting}
          aria-label={voice.muted ? "Unmute microphone" : "Mute microphone"} title={voice.muted ? "Unmute" : "Mute"}>
          <Icon name={voice.muted ? "mic-off" : "mic"} />
        </button>
        <button className="vm-round end" onClick={voice.close} aria-label="End voice conversation" title="End" autoFocus>
          <Icon name="close" />
        </button>
      </div>
    </section>
  );
}
