// Spoken answers to an approval. Only a clear yes or a clear no counts; anything else is asked again.
// The model never sees these and never decides: the decision goes straight to POST /approvals/:id.

export type Decision = "approve" | "reject";

// Whole words or phrases, in English, Tamil, Hindi and Telugu, in their own script and as people type
// them in Latin letters (Tanglish, Hinglish).
const YES = [
  "yes", "yeah", "yep", "yup", "ok", "okay", "sure", "approve", "approved", "confirm", "go ahead", "do it", "proceed",
  "ஆமா", "ஆமாம்", "சரி", "ஓகே", "பண்ணு", "பண்ணுங்க", "செய்", "செய்யுங்க", "aama", "aamaa", "amam", "aamam", "sari", "seri", "pannu", "pannunga",
  "हाँ", "हां", "हा", "जी हाँ", "जी", "ठीक है", "ठीक", "कर दो", "करो", "haan", "haa", "haanji", "ji haan", "theek hai", "thik hai", "kar do", "karo",
  "అవును", "సరే", "ఓకే", "చేయి", "చేయండి", "avunu", "sare", "cheyyi", "cheyyandi",
];
const NO = [
  "no", "nope", "nah", "don't", "dont", "do not", "stop", "cancel", "reject", "wait", "not now",
  "don't do it", "dont do it", "do not do it", "don't proceed", "do not proceed",
  "இல்லை", "இல்ல", "வேண்டாம்", "வேணாம்", "நிறுத்து", "நிறுத்துங்க", "செய்யாதே", "பண்ணாதே", "பண்ணாதீங்க",
  "illa", "illai", "vendam", "vendaam", "venam", "venaam", "niruthu", "pannadhe", "pannathe", "pannatheenga",
  "नहीं", "नही", "ना", "मत", "मत करो", "मत कीजिए", "रुको", "रहने दो", "nahi", "nahin", "na", "mat", "mat karo", "ruko", "rehne do",
  "లేదు", "వద్దు", "ఆపు", "ఆపండి", "చేయకు", "చేయకండి", "ledu", "vaddu", "aapu", "aapandi", "cheyaku",
];

/** Lower case, NFC, and only letters, marks and digits: Indian scripts keep their vowel signs. */
const words = (text: string): string[] =>
  text.normalize("NFC").toLowerCase().replace(/’/g, "'").replace(/[^\p{L}\p{M}\p{N}'\s]/gu, " ").split(/\s+/).filter(Boolean);

type Span = [start: number, end: number];

/** Where each phrase occurs in what was said, as word positions. */
const spans = (said: string[], phrases: string[]): Span[] =>
  phrases.flatMap((phrase) => {
    const want = words(phrase);
    const found: Span[] = [];
    for (let i = 0; i + want.length <= said.length; i++) {
      if (want.every((word, j) => said[i + j] === word)) found.push([i, i + want.length]);
    }
    return found;
  });

/** approve, reject, or null when it wasn't a clear answer (including both at once: "yes, no, wait"). */
export function matchDecision(text: string): Decision | null {
  const said = words(text);
  // A long reply is a new request, not an answer.
  if (!said.length || said.length > 8) return null;
  const no = spans(said, NO);
  // "do it" inside "don't do it" is part of a no.
  const yes = spans(said, YES).filter(([start, end]) => !no.some(([s, e]) => s <= start && end <= e));
  if (!yes.length === !no.length) return null;
  return yes.length ? "approve" : "reject";
}
