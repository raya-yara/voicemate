import type { VoiceStatus } from "../status";

const slug = (status: VoiceStatus) => status.toLowerCase().replace(" ", "-");

/** Colour, shape of the dot and label all differ, so a state never depends on colour alone. */
export function StatusBadge({ status }: { status: VoiceStatus }) {
  return (
    <span className="badge" data-status={slug(status)} role="status">
      <span className="dot" aria-hidden="true" />
      <span className="sr-only">Voice status: </span>
      {status}
    </span>
  );
}

const BARS = Array.from({ length: 36 }, (_, i) => 20 + Math.round(70 * Math.abs(Math.sin(i * 0.9) * Math.cos(i * 0.35))));

/** Placeholder: decorative until real audio levels exist. It moves only in the audio states. */
export function Waveform({ status }: { status: VoiceStatus }) {
  const live = status === "Listening" || status === "Speaking";
  return (
    <div className="waveform" data-live={live} aria-hidden="true">
      {BARS.map((height, i) => (
        <span key={i} style={{ height: `${height}%`, animationDelay: `${(i % 9) * -0.12}s` }} />
      ))}
    </div>
  );
}
