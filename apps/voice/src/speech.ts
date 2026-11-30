// Which service hears and speaks for VoiceMate, chosen from the environment. Sarvam when its key is
// set (made for Indian languages, and streams); otherwise OpenRouter's speech APIs with the same key
// the chat uses, so voice needs no account of its own.

const OPENROUTER = "https://openrouter.ai/api/v1";

export type SpeechChoice =
  | { provider: "sarvam"; apiKey: string; voice?: string }
  | { provider: "openrouter"; apiKey: string; baseURL: string; hearing: string; speaking: string; voice: string };

/** Checked against two speech round trips in Tamil, Telugu, Hindi, English and Tanglish (2026-11-30). */
export const OPENROUTER_DEFAULTS = {
  /** Detects the language of each utterance and writes each in its own script, English words in English. */
  hearing: "elevenlabs/scribe-v2",
  /** About a second per sentence, and reads romanised Tamil with Tamil pronunciation. */
  speaking: "elevenlabs/eleven-v4-turbo",
  voice: "sarah",
};

const isOpenRouter = (url: string | undefined): boolean => {
  try {
    return new URL(url ?? "").hostname === "openrouter.ai";
  } catch {
    return false;
  }
};

/** Null when no speech service is set up. Values are trimmed; blanks count as unset. */
export function speechChoice(env: NodeJS.ProcessEnv): SpeechChoice | null {
  const get = (name: string) => env[name]?.trim() || undefined;
  const voice = get("VOICE_SPEAKER");
  const sarvam = get("SARVAM_API_KEY");
  if (sarvam) return { provider: "sarvam", apiKey: sarvam, ...(voice ? { voice } : {}) };
  // The chat's key works too when the chat already goes through OpenRouter.
  const apiKey = get("OPENROUTER_API_KEY") ?? (isOpenRouter(get("ADRAL_API_BASE_URL")) ? get("ADRAL_API_KEY") : undefined);
  if (!apiKey) return null;
  return {
    provider: "openrouter",
    apiKey,
    baseURL: OPENROUTER,
    hearing: get("VOICE_STT_MODEL") ?? OPENROUTER_DEFAULTS.hearing,
    speaking: get("VOICE_TTS_MODEL") ?? OPENROUTER_DEFAULTS.speaking,
    voice: voice ?? OPENROUTER_DEFAULTS.voice,
  };
}

/** Names only, never values: what to set for voice to work. */
export const SPEECH_HINT = "SARVAM_API_KEY, or OPENROUTER_API_KEY (or ADRAL_API_KEY with ADRAL_API_BASE_URL on OpenRouter)";
