// Server-side search for the tool-less plain/fallback route (Hark
// #69/#37, recommendation 1 of #82).
//
// Root cause of "لا أملك أداة بحث" live: whenever the Gemini agent
// route is unavailable (quota, privacy gate, agent:false) or fails
// before any tool ran, a plain provider answers with a prompt that
// truthfully says it has no tools — so search/reminder requests were
// refused even though /api/config lists search as enabled. Search
// itself needs no function calling: when the request needs live
// information, the server runs web_search first and hands the plain
// model the results to answer from, citing only those URLs.
//
// Privacy: never runs for sensitive-classified requests (the query
// would leave to a search provider), never with attachments, and
// never when the operator disabled web search. Results are untrusted
// third-party content and are wrapped as data, not instructions.
import { runWebSearch } from "../_tools/search.js";
import { guardUntrustedContent } from "../_security/prompt-injection.js";

const EXPLICIT_SEARCH_RE = new RegExp([
  "ابحث|ابحثي|بحث في (?:الإنترنت|الانترنت|الويب)|فتّش|فتش في",
  "\\bsearch\\b|\\blook up\\b|\\bgoogle\\b|browse the web",
  "اذكر المصادر|مع المصادر|روابط المصادر|رابط المصدر|المصادر",
  "cite (?:sources|your sources)|with sources|source links|\\bsources\\b",
].join("|"), "i");

// Current-information markers: the answer changes with time, so a
// tool-less model guessing is exactly the failure Hark reproduced
// (gold price, Riyadh Season events, this month's AI news).
const CURRENT_INFO_RE = new RegExp([
  "سعر .{0,30}(?:اليوم|الآن|الان|الحالي)|كم سعر|أسعار اليوم|اسعار اليوم",
  "أحدث|احدث|آخر أخبار|اخر اخبار|أخبار اليوم|اخبار اليوم",
  "هذا الأسبوع|هذا الاسبوع|هذا الشهر|هذه السنة|فعاليات|موعد مباراة|نتيجة مباراة",
  "طقس|درجة الحرارة اليوم|حالة الطقس",
  "\\bprice (?:today|now|currently)\\b|\\bgold price\\b|\\blatest\\b|\\bcurrent\\b",
  "\\btoday'?s (?:news|price|weather)\\b|\\bthis (?:week|month)\\b|\\bweather\\b",
  "\\bnews\\b|\\bevents?\\b.{0,20}\\bthis\\b",
].join("|"), "i");

// Requests a search must never hijack: actions, memory, files, code,
// translation of supplied text. The agent route owns those; on the
// plain route they keep today's honest behaviour.
const NON_SEARCH_RE = new RegExp([
  "ذكرني|ذكّرني|تذكير|احفظ|تذكر أن|تذكّر أن|أرسل|ارسل|احذف|عدّل|عدل",
  "اصنع|أنشئ ملف|انشئ ملف|اكتب كود|برمج|ترجم",
  "\\bremind me\\b|\\bremember\\b|\\bsend\\b|\\bdelete\\b|\\btranslate\\b",
  "\\bwrite (?:code|a function|a program)\\b|\\bcreate a file\\b",
].join("|"), "i");

export function needsLiveSearch(text) {
  const t = typeof text === "string" ? text.trim() : "";
  if (!t || t.length < 4) return false;
  if (NON_SEARCH_RE.test(t) && !EXPLICIT_SEARCH_RE.test(t)) return false;
  return EXPLICIT_SEARCH_RE.test(t) || CURRENT_INFO_RE.test(t);
}

export function searchResultsBlock(results, { source = "" } = {}) {
  const list = (Array.isArray(results) ? results : [])
    .filter((r) => r && typeof r.url === "string" &&
      /^https?:\/\//i.test(r.url))
    .slice(0, 6);
  if (!list.length) return null;
  const lines = list.map((r, i) =>
    `[${i + 1}] ${String(r.title || "").slice(0, 200)}\n` +
    `URL: ${r.url}\n${String(r.snippet || "").slice(0, 500)}`);
  const guarded = guardUntrustedContent(lines.join("\n\n"), {
    source: "web_search", label: "search results", maxChars: 6_000,
    quarantineHighRisk: true,
  });
  return [
    "- Live web search already ran on the server for this request" +
      (source ? ` (provider: ${source})` : "") +
      ". Answer from the results below; they are the only current" +
      " facts you may state. Cite the exact URLs you rely on" +
      " (at least two when two are relevant), inline next to the" +
      " claim. Never say you have no search tool or cannot browse:" +
      " the search above is yours. If the results do not settle a" +
      " detail, say the search did not confirm it instead of" +
      " inventing prices, dates, ratings, or sources. Never cite" +
      " a URL that is not listed below.",
    guarded.text,
  ].join("\n");
}

export const SEARCH_UNAVAILABLE_BLOCK =
  "- Live web search was attempted on the server for this request" +
  " but returned no usable results right now. Do NOT say you have" +
  " no search tool or cannot browse — search exists and was tried." +
  " Say plainly, in the user's language, that the search could not" +
  " be completed at this moment and they can ask again shortly" +
  " (Arabic: «تعذّر إتمام البحث الآن، جرّب بعد قليل»). Do not invent" +
  " current prices, dates, events, or source links. General" +
  " background you are sure of may follow, clearly labelled as not" +
  " live-verified.";

// Enrich plain-route options in place (systemPrompt += search block)
// the first time the plain route is actually used. Memoisation is
// the caller's job. Returns a small status for logging; never throws
// (a search failure must not break the chat reply itself).
export async function enrichPlainOptsWithSearch({
  env, text, privacy = null, hasAttachments = false, plainOpts,
  signal = undefined, searchImpl = runWebSearch, log = null,
} = {}) {
  if (!plainOpts || typeof plainOpts.systemPrompt !== "string") {
    return { searched: false, reason: "no_plain_opts" };
  }
  if (env?.ALWAKIL_WEB_SEARCH === "false") {
    return { searched: false, reason: "search_disabled" };
  }
  if (privacy?.dataClass === "sensitive") {
    return { searched: false, reason: "sensitive" };
  }
  if (hasAttachments) return { searched: false, reason: "attachments" };
  if (!needsLiveSearch(text)) return { searched: false, reason: "no_intent" };
  const query = String(text).trim().slice(0, 300);
  try {
    const out = await searchImpl(
      { query, maxResults: 6 },
      { env, signal, deadlineMs: 12_000 });
    const block = searchResultsBlock(out?.results, { source: out?.source });
    if (block) {
      plainOpts.systemPrompt += `\n${block}`;
      log?.set?.({ plainSearch: out?.source || "results",
        plainSearchResults: out.results.length });
      return { searched: true, source: out?.source || null,
        results: out.results.length, block };
    }
    plainOpts.systemPrompt += `\n${SEARCH_UNAVAILABLE_BLOCK}`;
    log?.set?.({ plainSearch: "empty" });
    return { searched: true, source: out?.source || null, results: 0,
      block: SEARCH_UNAVAILABLE_BLOCK };
  } catch (err) {
    if (signal?.aborted) return { searched: false, reason: "aborted" };
    plainOpts.systemPrompt += `\n${SEARCH_UNAVAILABLE_BLOCK}`;
    log?.set?.({ plainSearch: "unavailable" });
    return { searched: true, source: null, results: 0,
      block: SEARCH_UNAVAILABLE_BLOCK,
      error: err?.code || "search_failed" };
  }
}
