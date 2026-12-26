// Reply language + one-name identity (Hark #76).
//
// Root cause of #76: every prompt only said "answer in the user's
// language" while the system prompt, the client memory hint and the
// replayed Arabic history all pulled the other way, and both prompts
// told the model to "introduce yourself" with two names on offer
// (Fteen + the chosen companion name). Background tasks stored
// metadata.language but the worker never read it, and the objective
// it quoted mixed Arabic conversation context with the English
// request, so results came back Arabic starting «أنا فطين.».
//
// Fix: compute the reply language deterministically from the user's
// latest message (explicit "answer in English/بالعربية" wins, then
// letter balance, then a fallback), inject it as an explicit
// THIS-turn instruction on every route, give the model exactly one
// name, and forbid opening with a self-introduction unless asked.
// stripSelfIntroduction is the deterministic backstop for final
// text the server assembles (agent/plain finals, task results).

const ARABIC_RE = /[\u0600-\u06FF]/g;
const LATIN_RE = /[A-Za-z]/g;

export function detectReplyLanguage(text, fallback = "ar") {
  const value = typeof text === "string" ? text : "";
  // Worker step wrapper carries the stored request language.
  const marker = value.match(/Reply language:\s*(ar|en)\b/i);
  if (marker) return marker[1].toLowerCase();
  if (/(?:answer|reply|respond|write|speak|translate|explain|tell|say)[^.\n]{0,30}\bin english\b|بالإنجليزية|بالانجليزية|بالإنجليزي/i.test(value)) return "en";
  if (/(?:answer|reply|respond|write|speak|translate|explain|tell|say)[^.\n]{0,30}\bin arabic\b|بالعربية|بالعربي(?!ة)/i.test(value)) return "ar";
  const arabic = (value.match(ARABIC_RE) || []).length;
  const latin = (value.match(LATIN_RE) || []).length;
  if (arabic === 0 && latin === 0) return fallback === "en" ? "en" : "ar";
  if (arabic === 0) return "en";
  if (latin === 0) return "ar";
  // Mixed text: the dominant script wins; Arabic needs only a third
  // of the Latin count because Arabic requests routinely embed long
  // English product names, while an English request quoting a short
  // Arabic name stays English.
  return arabic >= latin / 3 ? "ar" : "en";
}

// The client memory hint names the chosen companion; the worker
// wrapper names it explicitly. Anything else -> no chosen name.
export function extractCompanionName(memory, text = "") {
  const fromText = String(text || "").match(/Assistant name:\s*([^\n]{1,40})/);
  const fromMemory = String(memory || "").match(
    /companion name chosen by the user is ([^;.\n]{1,40})/i);
  const raw = (fromText?.[1] || fromMemory?.[1] || "")
    .replace(/[\u0000-\u001f<>]/g, " ").trim();
  return raw.slice(0, 40);
}

export function replyLanguageBlock(language) {
  return language === "en"
    ? "- Reply language for THIS turn: English. The user's latest message is in English, so write the entire reply in English — even if earlier messages, memory, or the interface are in Arabic. Keep only proper names, code, URLs and quoted text as they are."
    : "- Reply language for THIS turn: Arabic. The user's latest message is in Arabic, so write the entire reply in Arabic (match their dialect if they use one, otherwise clear Modern Standard Arabic) — even if earlier messages, memory, or the interface are in English. Arabic past negation uses لم + jussive («لم يُنفَّذ أي حجز»), never «لا تم …». Keep only proper names, code, URLs and quoted text as they are.";
}

export function identityBlock(companionName, language) {
  const name = companionName || (language === "en" ? "Fteen" : "فطين");
  return `- Identity: your one name in this conversation is ${name}. Never call yourself by any other name${companionName ? " (not Fteen, not فطين, not any other companion name)" : ""}, and never present two names. Do not introduce yourself and do not open a reply with «أنا ${name}» or "I am ${name}" — start with the answer itself. Only if the user explicitly asks who you are may you state your name, once, in one short line.`;
}

// Combined block appended to the system prompt on every route
// (agent, plain fallback, stripped rescue, background step).
export function languageIdentityBlock({ text = "", memory = "", fallback = "ar" } = {}) {
  const language = detectReplyLanguage(text, fallback);
  const companion = extractCompanionName(memory, text);
  return `${replyLanguageBlock(language)}\n${identityBlock(companion, language)}`;
}

const AR_NON_NAMES = new Set([
  "آسف", "اسف", "هنا", "جاهز", "جاهزة", "متأكد", "متأكدة", "سعيد",
  "سعيدة", "أقدر", "اقدر", "أستطيع", "استطيع", "موافق", "موافقة",
  "معك", "أفهم", "افهم", "أعرف", "اعرف", "أظن", "اظن",
]);
const EN_NON_NAMES = new Set([
  "sorry", "here", "ready", "happy", "glad", "not", "unable", "able",
  "sure", "afraid", "going", "looking", "working", "an", "a", "the",
]);

// Deterministic backstop: drop a leading self-introduction sentence
// («أنا فطين. إليك…», "I am Teu, your AI companion and assistant
// Fteen. …") or a «، أنا <name>» clause inside a greeting, when real
// content follows. A reply that IS only the introduction (the user
// asked who it is) is left untouched, as are «أنا آسف…» / "I am
// sorry…" openings.
export function stripSelfIntroduction(text) {
  if (typeof text !== "string" || !text.trim()) return text ?? "";
  let out = text;
  // Greeting clause: «أهلاً بك يا فلان، أنا إيلان. تذكّرت…»
  out = out.replace(
    /^([^.\n]{0,80}?)[،,]\s*أنا\s+([^\s.،,]{2,30})\s*[.。]\s+(?=\S)/,
    (m, head, name) => (AR_NON_NAMES.has(name) ? m : `${head.trim()}. `));
  // Leading Arabic intro sentence.
  out = out.replace(
    /^\s*أنا\s+([^\s.،,]{2,30})(?:[،,]\s*[^.\n]{0,80})?\s*[.。!]\s+(?=\S)/,
    (m, name) => (AR_NON_NAMES.has(name) ? m : ""));
  // Leading English intro sentence.
  out = out.replace(
    /^\s*I(?:'m| am)\s+([A-Za-z][A-Za-z'-]{1,29})(?:,\s*[^.\n]{0,100})?\.\s+(?=\S)/,
    (m, name) => (EN_NON_NAMES.has(name.toLowerCase()) ? m : ""));
  return out === text ? text : out.replace(/^\s+/, "");
}
