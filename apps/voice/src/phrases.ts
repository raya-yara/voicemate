// What VoiceMate says on its own, outside a reply, in the language the user last spoke. Replies
// themselves come from the model, which is told to answer in the user's language.

/** Languages Sarvam's Bulbul v3 voices. Anything else is spoken in Indian English. */
const SPOKEN = ["en-IN", "hi-IN", "ta-IN", "te-IN", "bn-IN", "gu-IN", "kn-IN", "ml-IN", "mr-IN", "od-IN", "pa-IN"];

/** The text-to-speech language for what speech-to-text detected (e.g. "ta-IN", "ta", "unknown"). */
export function spokenLanguage(detected: string | null | undefined): string {
  const code = (detected ?? "").trim().toLowerCase();
  const base = code.split(/[-_]/)[0] ?? "";
  return SPOKEN.find((lang) => lang.toLowerCase() === code || lang.slice(0, 2) === base) ?? "en-IN";
}

/** Unicode blocks of the scripts Indian languages are written in, and the voice for each. */
const SCRIPTS: [RegExp, string][] = [
  [/[஀-௿]/gu, "ta-IN"],
  [/[ऀ-ॿ]/gu, "hi-IN"],
  [/[ఀ-౿]/gu, "te-IN"],
  [/[ঀ-৿]/gu, "bn-IN"],
  [/[઀-૿]/gu, "gu-IN"],
  [/[ಀ-೿]/gu, "kn-IN"],
  [/[ഀ-ൿ]/gu, "ml-IN"],
  [/[਀-੿]/gu, "pa-IN"],
  [/[଀-୿]/gu, "od-IN"],
];

/**
 * The language of what the user said. The transcript's own script decides first: both speech
 * services write Tamil, Hindi and Telugu words in their scripts, including inside mixed sentences,
 * while the language they report (if any) is often just the dominant one, or missing.
 */
export function languageOf(detected: string | null | undefined, transcript: string): string {
  let best: string | null = null;
  let most = 0;
  for (const [pattern, language] of SCRIPTS) {
    const count = transcript.match(pattern)?.length ?? 0;
    if (count > most) {
      most = count;
      best = language;
    }
  }
  return best ?? spokenLanguage(detected);
}

type Lines = {
  ask: (site: string) => string;
  again: string;
  approved: string;
  rejected: string;
  working: string[];
  timeUp: string;
};

const EN: Lines = {
  ask: (site) => `I need your OK to continue${site ? ` on ${site}` : ""}. Say yes or no.`,
  again: "Sorry, was that a yes or a no?",
  approved: "Okay, going ahead.",
  rejected: "Okay, I won't.",
  working: ["Still working on it.", "Almost there.", "Still on it."],
  timeUp: "That's the time limit for this voice session. Goodbye.",
};

const LINES: Record<string, Lines> = {
  en: EN,
  ta: {
    ask: (site) => `${site ? `${site}-ல ` : ""}தொடர உங்க அனுமதி வேணும். ஆமா இல்லன்னா வேண்டாம்னு சொல்லுங்க.`,
    again: "மன்னிக்கவும், ஆமாவா வேண்டாமா?",
    approved: "சரி, தொடர்கிறேன்.",
    rejected: "சரி, செய்யமாட்டேன்.",
    working: ["இன்னும் பண்ணிட்டு இருக்கேன்.", "கொஞ்சம் பொறுங்க, முடிஞ்சிடும்."],
    timeUp: "இந்த voice session நேரம் முடிஞ்சது. நன்றி.",
  },
  hi: {
    ask: (site) => `${site ? `${site} पर ` : ""}आगे बढ़ने के लिए आपकी मंज़ूरी चाहिए। हाँ या ना बोलिए।`,
    again: "माफ़ कीजिए, हाँ या ना?",
    approved: "ठीक है, आगे बढ़ते हैं।",
    rejected: "ठीक है, रहने देते हैं।",
    working: ["अभी काम चल रहा है।", "बस थोड़ा और।"],
    timeUp: "इस वॉइस सेशन का समय पूरा हो गया। धन्यवाद।",
  },
  te: {
    ask: (site) => `${site ? `${site}లో ` : ""}కొనసాగడానికి మీ అనుమతి కావాలి. అవును లేదా వద్దు అని చెప్పండి.`,
    again: "క్షమించండి, అవునా వద్దా?",
    approved: "సరే, కొనసాగిస్తున్నాను.",
    rejected: "సరే, చేయను.",
    working: ["ఇంకా పని చేస్తున్నాను.", "కొంచెం ఆగండి."],
    timeUp: "ఈ వాయిస్ సెషన్ సమయం ముగిసింది. ధన్యవాదాలు.",
  },
};

/** Lines for a text-to-speech language; English for languages they aren't written in yet. */
export const lines = (language: string): Lines => LINES[language.slice(0, 2)] ?? EN;
