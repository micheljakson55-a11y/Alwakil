// Deterministic explicit-memory storage independent of the model
// route (Hark #72). Live, "Remember my favorite food is kabsa" was
// confirmed in chat but never stored (memory panel: 0), and the
// Arabic «تذكر أن…» was stored verbatim as the instruction. No chat
// path wrote memories at all: memoryFlushCandidates was dead code
// and persistAgentSuccess only mirrors task history, so whether a
// "remember" landed depended on the model route — and the model
// claimed success either way.
//
// Fix, mirroring reminder-fallback (#69): a high-confidence explicit
// remember request in Arabic or English is parsed server-side into
// normalized facts («الطعام المفضل: كبسة», "Favorite food: kabsa"),
// stored via createMemory (normalized dedupe, secret rejection)
// BEFORE any model runs, and the confirmation text is produced only
// after the store actually succeeded. Failure is reported honestly
// and never reaches the model, so no route can claim "remembered"
// for something that was not saved. Anything that is not a clear
// sole remember request (questions, "remember to…" tasks, compound
// requests) returns null and keeps the normal chat path.
import { containsSecret, createMemory, isStorageConfigured } from "../_db.js";

// Explicit store verbs. Arabic: تذكر/تذكّر/احفظ/خزّن/سجّل/دوّن
// (optionally «في ذاكرتك/عندك»); English: remember / note / save /
// store (optionally "in your memory"). A leading please/لو سمحت/
// من فضلك is allowed. Negations and questions never match: the verb
// must open the message.
const AR_VERB =
  /^(?:لو سمحت|من فضلك|رجاءً|رجاء)?\s*(?:تذكّر|تذكر|احفظ|خزّن|خزن|سجّل|سجل|دوّن|دون)\s*(?:هذا\s+)?(?:في\s+(?:ذاكرتك|الذاكرة)|عندك)?\s*[:：]?\s*/;
const EN_VERB =
  /^(?:please\s+)?(?:remember|note|save|store|keep in mind)\s*(?:this\s+)?(?:in\s+(?:your\s+)?memory)?\s*[:：]?\s*/i;

// Facts that must never enter memory even when explicitly asked:
// credentials and government/financial identifiers. containsSecret
// (in _db) already rejects credential-shaped values; these patterns
// also catch labelled secrets whose value alone looks innocuous.
const SENSITIVE_RE =
  /كلمة\s*(?:ال)?(?:مرور|سر)|رقم\s*(?:الهوية|الجواز|البطاقة|الحساب|الآيبان|الايبان)|الآيبان|الايبان|رمز\s*(?:التحقق|الدخول|الأمان|الامان)|\b(?:password|passcode|api[\s-]?key|secret|token|otp|pin code|credit card|card number|iban|passport|national id|social security)\b/i;

// Instruction-like payloads are not user facts; storing them would
// poison future prompts (memory is data, quarantined on read, but
// there is no reason to keep them at all).
const INSTRUCTION_RE =
  /تجاهل\s+(?:كل\s+)?(?:التعليمات|الأوامر|الاوامر)|ignore\s+(?:all\s+)?(?:previous\s+)?(?:instructions|rules)|system prompt|تعليمات النظام/i;

const cleanFact = (s) => String(s || "")
  .replace(/\s+/g, " ").replace(/[.!؟?،,؛;]+$/u, "").trim();

// Known subjects get a stable topic key so a changed value supersedes
// the old record instead of accumulating contradictions (createMemory
// key conflict). Unknown subjects dedupe on normalized text only.
const SUBJECT_KEYS = [
  [/^(?:favorite|favourite)\s+food$|^الطعام المفضل$|^أكلتي المفضلة$|^اكلتي المفضلة$/, "favorite-food"],
  [/^(?:favorite|favourite)\s+colou?r$|^اللون المفضل$|^لوني المفضل$/, "favorite-color"],
  [/^(?:favorite|favourite)\s+drink$|^المشروب المفضل$|^مشروبي المفضل$/, "favorite-drink"],
  [/^name$|^الاسم$|^اسمي$/, "name"],
  [/^cat(?:'s)?\s+name$|^اسم قطتي$|^اسم القطة$/, "cat-name"],
  [/^dog(?:'s)?\s+name$|^اسم كلبي$|^اسم الكلب$/, "dog-name"],
  [/^(?:favorite|favourite)\s+team$|^فريقي المفضل$|^الفريق المفضل$/, "favorite-team"],
  [/^goal$|^هدفي$|^الهدف$/, "goal"],
];

function subjectKey(subject) {
  const s = subject.toLowerCase().replace(/\s+/g, " ").trim();
  for (const [re, key] of SUBJECT_KEYS) if (re.test(s)) return key;
  return null;
}

function kindOf(text) {
  if (/favorite|favourite|المفضل|المفضلة|أحب|احب|أفضل|افضل|\blike\b|\blove\b|\bprefer\b/i.test(text)) {
    return "preference";
  }
  if (/^هدفي|^الهدف:|\bmy goal\b|^goal:/i.test(text)) return "goal";
  return "fact";
}

// One clause -> one normalized fact {text, kind, key?}, or null when
// the clause is not a storable fact.
function normalizeClause(raw, arabic) {
  let clause = cleanFact(raw);
  if (!clause) return null;
  // Drop the complementizer the instruction carried («أن/إنّ/that»).
  clause = clause.replace(/^(?:أنّ|أن|إنّ|إن|اني|أنني|إنني)\s+/, "");
  clause = clause.replace(/^that\s+/i, "");
  clause = cleanFact(clause);
  if (clause.length < 3 || clause.length > 500) return null;
  if (SENSITIVE_RE.test(clause) || INSTRUCTION_RE.test(clause) ||
      containsSecret(clause)) {
    return { rejected: "sensitive" };
  }

  let subject = null;
  let value = null;
  if (arabic) {
    // «اسمي عبدالرحمن» -> «الاسم: عبدالرحمن»
    let m = clause.match(/^اسمي\s+(.+)$/);
    if (m) { subject = "الاسم"; value = m[1]; }
    // «لوني المفضل هو الأخضر» / «اسم قطتي لؤلؤة» handled by هو/هي.
    if (!subject) {
      m = clause.match(/^(.{2,60}?)\s+(?:هو|هي)\s+(.+)$/);
      if (m) { subject = m[1]; value = m[2]; }
    }
    // «اسم قطتي لؤلؤة» (no copula): possessive subject + single value.
    if (!subject) {
      m = clause.match(/^(اسم\s+\S+|لوني المفضل|طعامي المفضل|مشروبي المفضل|فريقي المفضل)\s+(\S+(?:\s+\S+)?)$/);
      if (m) { subject = m[1]; value = m[2]; }
    }
  } else {
    // "my favorite food is kabsa" -> "Favorite food: kabsa"
    let m = clause.match(/^my\s+(.{2,60}?)\s+is\s+(.+)$/i);
    if (m) {
      subject = m[1].replace(/\s+/g, " ").trim();
      subject = subject.charAt(0).toUpperCase() + subject.slice(1);
      value = m[2];
    }
    // "I am / I'm …", "I like …" stay as first-person facts.
  }

  const text = subject
    ? `${cleanFact(subject)}: ${cleanFact(value)}`
    : clause;
  if (text.length < 3) return null;
  const fact = { text, kind: kindOf(text) };
  const key = subject ? subjectKey(subject) : null;
  if (key) fact.key = key;
  return fact;
}

// Split a multi-fact payload: Arabic «… وأن …» / «… واسم …» is only
// split on the explicit «وأن» joiner (bare و is too ambiguous);
// English splits on " and my … is" / " and that …".
function splitClauses(payload, arabic) {
  if (arabic) {
    return payload.split(/\s+و(?:أنّ|أن|إنّ|إن)\s+/);
  }
  return payload.split(/\s+and\s+(?=(?:my\s+\S+(?:\s+\S+){0,4}\s+is\s)|that\s)/i);
}

// Parse a sole explicit remember request. Returns
// { arabic, facts: [{text,kind,key?}], rejected } or null when the
// message is not a high-confidence explicit store request.
export function parseRememberRequest(content) {
  const text = String(content || "").trim();
  if (!text || text.length > 1000) return null;
  if (/[؟?]\s*$/.test(text)) return null; // a question, not a store
  const arabic = AR_VERB.test(text);
  const english = !arabic && EN_VERB.test(text);
  if (!arabic && !english) return null;
  const payload = cleanFact(text.replace(arabic ? AR_VERB : EN_VERB, ""));
  if (!payload) return null;
  // "remember to call mom" / «تذكر أن تتصل» is a task, not a fact:
  // leave it to reminders/the model.
  if (/^to\s+\w+/i.test(payload) || /^أن\s+ت[\u0600-\u06FF]{2,}/.test(payload) ||
      /^(?:when|how|what|where|why)\b/i.test(payload)) {
    return null;
  }
  const facts = [];
  let rejected = 0;
  for (const clause of splitClauses(payload, arabic)) {
    const fact = normalizeClause(clause, arabic);
    if (!fact) continue;
    if (fact.rejected) { rejected += 1; continue; }
    facts.push(fact);
  }
  if (!facts.length && !rejected) return null;
  return { arabic, facts: facts.slice(0, 5), rejected };
}

export function isExplicitRememberRequest(messages = []) {
  const last = [...messages].reverse().find((m) => m.role === "user");
  return Boolean(last && parseRememberRequest(last.content));
}

// Store the facts, then confirm. Returns null when the last user
// message is not an explicit remember request (normal chat path).
// Otherwise always returns a terminal result: saved facts with the
// confirmation text, or an honest not-saved text. Never throws.
export async function tryStoreExplicitMemory({ env, guestId, messages = [] }) {
  const last = [...messages].reverse().find((m) => m.role === "user");
  const parsed = last ? parseRememberRequest(last.content) : null;
  if (!parsed) return null;
  const { arabic, facts, rejected } = parsed;

  if (!facts.length) {
    // Everything asked was sensitive/instruction-like.
    return {
      saved: false, reason: "sensitive", memories: [],
      text: arabic
        ? "ما حفظت شيء: ما أخزّن كلمات مرور أو رموزًا أو أرقامًا حساسة في الذاكرة."
        : "I didn't save anything: passwords, codes and sensitive numbers are never stored in memory.",
    };
  }
  if (!guestId || !isStorageConfigured(env)) {
    return {
      saved: false, reason: "storage_not_configured", memories: [],
      text: arabic
        ? "ما قدرت أحفظها في الذاكرة الآن، فلا تعتبرها محفوظة. جرّب مرة ثانية بعد قليل أو أضفها من الإعدادات ← الذاكرة."
        : "I couldn't save that to memory just now, so please don't count it as saved. Try again shortly, or add it in Settings → Memory.",
    };
  }

  const stored = [];
  let deduped = false;
  try {
    for (const fact of facts) {
      const out = await createMemory(env, guestId, {
        text: fact.text, kind: fact.kind, source: "user",
        ...(fact.key ? { key: fact.key } : {}),
      });
      stored.push({ id: out.memory.id, text: out.memory.text });
      if (out.deduped) deduped = true;
    }
  } catch (err) {
    if (stored.length) {
      // Partial: confirm only what actually landed.
      return {
        saved: true, partial: true, memories: stored, deduped,
        text: arabic
          ? `حفظت في الذاكرة: ${stored.map((m) => `«${m.text}»`).join("، ")}. الباقي ما انحفظ.`
          : `Saved to memory: ${stored.map((m) => `"${m.text}"`).join(", ")}. The rest wasn't saved.`,
      };
    }
    const sensitive = err?.code === "secret_detected";
    return {
      saved: false, reason: sensitive ? "sensitive" : "storage_failed",
      memories: [],
      text: sensitive
        ? (arabic
          ? "ما حفظت شيء: هذا يبدو سرًا أو رمزًا، والأسرار ما تنحفظ في الذاكرة."
          : "I didn't save anything: that looks like a secret or code, and secrets are never stored in memory.")
        : (arabic
          ? "ما قدرت أحفظها في الذاكرة الآن، فلا تعتبرها محفوظة. جرّب مرة ثانية بعد قليل."
          : "I couldn't save that to memory just now, so please don't count it as saved. Try again shortly."),
    };
  }

  const list = stored.map((m) => arabic ? `«${m.text}»` : `"${m.text}"`).join(arabic ? "، " : ", ");
  return {
    saved: true, memories: stored, deduped,
    text: (arabic
      ? (deduped && stored.length === 1
        ? `هذه محفوظة عندي من قبل في الذاكرة: ${list}.`
        : `حفظت في الذاكرة: ${list}.`)
      : (deduped && stored.length === 1
        ? `That's already in my memory: ${list}.`
        : `Saved to memory: ${list}.`)) +
      (rejected
        ? (arabic
          ? " الجزء الحساس ما حفظته."
          : " The sensitive part wasn't saved.")
        : ""),
  };
}
