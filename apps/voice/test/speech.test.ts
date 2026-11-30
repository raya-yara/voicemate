import { describe, expect, it } from "vitest";
import { languageOf } from "../src/phrases.js";
import { OPENROUTER_DEFAULTS, speechChoice } from "../src/speech.js";

describe("speechChoice", () => {
  it("is off without a speech key", () => {
    expect(speechChoice({})).toBeNull();
    expect(speechChoice({ SARVAM_API_KEY: "  ", OPENROUTER_API_KEY: "" })).toBeNull();
    // The chat's key is only borrowed when the chat already goes through OpenRouter.
    expect(speechChoice({ ADRAL_API_KEY: "sk-adral", ADRAL_API_BASE_URL: "https://adral.ai/api/v1" })).toBeNull();
    expect(speechChoice({ ADRAL_API_KEY: "sk-or", ADRAL_API_BASE_URL: "https://openrouter.ai.evil.example/api/v1" })).toBeNull();
    expect(speechChoice({ ADRAL_API_KEY: "sk-or", ADRAL_API_BASE_URL: "not a url" })).toBeNull();
  });

  it("uses OpenRouter's speech with the chat's key when the chat goes through OpenRouter", () => {
    expect(speechChoice({ ADRAL_API_KEY: " sk-or-v1-abc ", ADRAL_API_BASE_URL: "https://openrouter.ai/api/v1" })).toEqual({
      provider: "openrouter", apiKey: "sk-or-v1-abc", baseURL: "https://openrouter.ai/api/v1", ...OPENROUTER_DEFAULTS,
    });
  });

  it("prefers a key of its own, and lets the models and voice be changed", () => {
    expect(speechChoice({
      OPENROUTER_API_KEY: "sk-or-voice", ADRAL_API_KEY: "sk-or-chat", ADRAL_API_BASE_URL: "https://openrouter.ai/api/v1",
      VOICE_STT_MODEL: "openai/whisper-large-v3", VOICE_TTS_MODEL: "google/gemini-3.8-flash-lite-tts", VOICE_SPEAKER: "Kore",
    })).toEqual({
      provider: "openrouter", apiKey: "sk-or-voice", baseURL: "https://openrouter.ai/api/v1",
      hearing: "openai/whisper-large-v3", speaking: "google/gemini-3.8-flash-lite-tts", voice: "Kore",
    });
  });

  it("uses Sarvam whenever its key is set", () => {
    expect(speechChoice({ SARVAM_API_KEY: "sk-sarvam", OPENROUTER_API_KEY: "sk-or" })).toEqual({ provider: "sarvam", apiKey: "sk-sarvam" });
    expect(speechChoice({ SARVAM_API_KEY: "sk-sarvam", VOICE_SPEAKER: "priya" })).toEqual({ provider: "sarvam", apiKey: "sk-sarvam", voice: "priya" });
  });
});

describe("languageOf", () => {
  it("goes by the script the words were written in", () => {
    expect(languageOf(null, "சென்னை பத்தி சொல்லு")).toBe("ta-IN");
    expect(languageOf("", "चेन्नई के बारे में बताओ")).toBe("hi-IN");
    expect(languageOf(undefined, "చెన్నై గురించి చెప్పు")).toBe("te-IN");
    // Mixed: Scribe and Sarvam's codemix both keep English words in English.
    expect(languageOf(null, "Okay, நான் Wikipedia open பண்றேன்")).toBe("ta-IN");
    expect(languageOf(null, "Hello నేను voice mate")).toBe("te-IN");
    // The script wins over a reported language, which is often only the main one.
    expect(languageOf("en-IN", "Okay, நான் Wikipedia open பண்றேன்")).toBe("ta-IN");
  });

  it("falls back to the reported language, then Indian English", () => {
    expect(languageOf("hi-IN", "haan kar do")).toBe("hi-IN");
    expect(languageOf(null, "Open Wikipedia please")).toBe("en-IN");
    expect(languageOf("unknown", "")).toBe("en-IN");
  });
});
