export const VOICE_STATUSES = [
  "Idle",
  "Listening",
  "Transcribing",
  "Thinking",
  "Browser working",
  "Speaking",
  "Interrupted",
  "Error",
] as const;

export type VoiceStatus = (typeof VOICE_STATUSES)[number];
