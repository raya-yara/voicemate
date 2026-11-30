// What the voice worker and the web app say to each other in the LiveKit room. The audio goes as
// audio; this is everything else. apps/web/src/voice.ts reads the same shapes.

/** As POST /chat streams them (apps/server/src/llm/turn.ts). Relayed unchanged. */
export type TurnEvent =
  | { type: "start"; model: string }
  | { type: "text"; delta: string }
  | { type: "tool"; id: string; name: string; state: string; summary?: string; reason?: string; detail?: string }
  | { type: "done"; reason: string }
  | { type: "error"; code: string; message: string };

/** Worker → web app. */
export type VoiceMessage =
  /** The user finished saying something, and it is now a chat turn. */
  | { type: "turn_start"; text: string; language: string | null }
  /** One event of that turn, in order. Every turn ends with done or error. */
  | { type: "turn_event"; event: TurnEvent }
  /** Something the user said that answered a question instead (yes or no to an approval). */
  | { type: "heard"; text: string }
  /** Something VoiceMate said that isn't part of a reply: an approval question, a progress line. */
  | { type: "said"; text: string };

/** Web app → worker. */
export type ControlMessage = { type: "interrupt" };

export const TOPIC_TURN = "voicemate.turn";
export const TOPIC_CONTROL = "voicemate.control";

/** Reliable data packets must stay under about 15 KB. */
export const MAX_MESSAGE_BYTES = 14_000;
