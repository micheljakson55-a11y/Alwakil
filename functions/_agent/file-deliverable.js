// File-deliverable detection + rescue packaging.
//
// The failure this closes: the user asks (Arabic or English) to make /
// save a game, site, app, file or report, and the model answers with
// the HTML/code pasted as chat text instead of calling create_file —
// or the user follows up with "ليه ما تحفظه؟" ("why didn't you save
// it?") and gets another apology instead of the file.
//
// Three pieces, all deterministic (no model call):
//   1. detectFileDeliverable — classify the last user turn. The
//      orchestrator uses it to force create_file (Gemini ANY +
//      allowedFunctionNames) and the prompt uses it to say so.
//   2. extractDeliverableCode / buildRescueArgsFromText — pull the
//      HTML document or fenced code block out of a model reply (or a
//      whole report/file text) so the caller can create the artifact
//      itself and strip the code from the visible answer.
//   3. findPreviousDeliverable — same extraction over earlier turns,
//      so a save follow-up packages the previous code with no model.
//
// Callers own execution (orchestrator synthetic round for manifest /
// duplicate / billing semantics; chat plain fallback via the tool
// registry) and only rescue when no artifact exists yet, so a file is
// never created twice for one request.

import { runCreateFile } from "../_tools/create-file.js";
import { sha256Hex } from "../_tools/file-store.js";

// Rescue extraction cap. Deliberately above create_file's own
// 100k content cap: oversize deliverables ride inline (see
// buildInlineArtifact) instead of surfacing an internal limit.
const MAX_CONTENT_CHARS = 500_000;

// ------------------------------------------------------------ normalize
// Arabic matching is done on a folded form: diacritics/tatweel dropped,
// hamza/alef variants unified, ة->ه and ى->ي, so "لعبة"/"لعبه",
// "أنشئ"/"انشئ", "احفظه"/"إحفظه" all match one pattern set.
export function normalizeForDetection(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[إأآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي");
}

function lastUserText(input) {
  if (typeof input === "string") return input;
  const messages = Array.isArray(input) ? input : input?.messages;
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "user" &&
          typeof messages[i].content === "string") {
        return messages[i].content;
      }
    }
    return "";
  }
  return typeof input?.text === "string" ? input.text : "";
}

// ------------------------------------------------------------- patterns
// "How do I make a game?" / "اشرح كيف اعمل موقع" asks for an
// explanation, not a deliverable. A leading question/explain shape
// with no explicit save/file demand is not detected.
const HOW_TO =
  /^\s*(?:how|what|why|when|where|explain|describe|tell me about|كيف|ما هي|ماهي|لماذا|ليش|اشرح|شرح|علمني كيف|ما الفرق)(?=\s|$)/i;
// Explicit refusal of a file: "لا تحفظه", "ما ابي ملف", "don't save it".
const NO_FILE =
  /\b(?:don'?t|do not|never|no need to)\b[^.\n]{0,24}\b(?:save|create|make|download|export)\b|\bwithout (?:a )?file\b|(?:لا تحفظ|لا تسوي ملف|لا تصنع ملف|ما ابي ملف|ما ابغي ملف|بدون ملف|مو لازم ملف|لا تنزله|لا تحمله)/i;

// Save follow-up / complaint about the previous answer not being a
// file. These reference earlier code, so they are detected even
// without a deliverable noun.
const FOLLOWUP_SAVE = [
  // Arabic: ليه/ليش/لماذا ما تحفظه، وين الملف، ما حفظته، احفظه/خزنه/نزله
  /(?:ليه|ليش|لماذا|ليش ما|ليه ما)\s*(?:ما\s*)?(?:تحفظه|تحفظها|حفظته|حفظتها|سويته ملف|خليته ملف)/,
  /(?:ما حفظت|ما حفظته|ما حفظتها|لم تحفظ|ما سويته ملف|ما خليته ملف|نسيت تحفظ)/,
  /(?:وين|اين|فين)\s*(?:الملف|رابط التحميل|زر التحميل|التحميل)/,
  /(?:احفظ|خزن|نزل|حمل|ارفع)(?:ه|ها|هم)?\s*(?:في|ك|على شكل)?\s*(?:ملف)?\s*(?:$|[.؟!،])/,
  /(?:احفظ|خزن|نزل|حمل)(?:ه|ها)?\s+(?:في|ك)\s*ملف/,
  /(?:حوله|حولها|خليه|خليها|اجعله|اجعلها)\s+(?:الي\s+|ل)?(?:ملف|قابل للتحميل)/,
  /(?:اريد|ابي|ابغى|عطني|اعطني|ابغا)\s*(?:الملف|رابط التحميل|زر تحميل)/,
  // English
  /\bwhy (?:didn'?t|did you not|haven'?t you|not)\b[^.\n]{0,30}\b(?:save|create|make|download|attach)\b/i,
  /\byou (?:didn'?t|did not|forgot to|never)\b[^.\n]{0,30}\b(?:save|create|attach|make)\b/i,
  /\bwhere(?:'s| is)?\s+(?:the\s+)?(?:file|download|attachment)\b/i,
  /\b(?:save|download|export|attach)\s+(?:it|that|this|the (?:code|previous|above|game|site|app|report|file))\b/i,
  /\bturn (?:it|that|this) into (?:a )?file\b/i,
  /\bmake it (?:a )?(?:downloadable|file)\b/i,
];

// Creation / request verbs (normalized Arabic + English).
const CREATE_VERB =
  /\b(?:make|create|build|develop|design|generate|write|prepare|produce|code|program|give me|i want|i need|can you (?:make|create|build|write)|please (?:make|create|build|write))\b|(?:اصنع|سوي|سو|اعمل|ابني|ابن|انشي|انشاء|طور|صمم|برمج|اكتب|جهز|اعد|حضر|عطني|اعطني|اريد|ابي|ابغي|ابغا|احتاج|ممكن تسوي|ممكن تصنع|ممكن تعمل|سولي|سو لي|اعمل لي|اصنع لي|ابني لي|انشي لي|اكتب لي|جهز لي)/;
// Save/export verbs paired with a deliverable noun below.
const SAVE_VERB =
  /\b(?:save|export|download|attach|send me|give me)\b|(?:احفظ|خزن|نزل|حمل|ارسل لي|عطني|اعطني)/;

// Deliverable nouns -> kind. Normalized Arabic (ة already folded to ه).
const NOUNS = [
  ["game", /\b(?:game|snake game|tetris|pong|flappy|quiz game)\b|(?:لعبه|العاب)/],
  ["website", /\b(?:website|web ?site|web ?page|landing page|site|portfolio page|homepage)\b|(?:موقع|صفحه هبوط|صفحه ويب|صفحه رييسيه|صفحه)/],
  ["app", /\b(?:app|application|web ?app|dashboard|todo app|calculator app|tool)\b|(?:تطبيق|داشبورد|لوحه تحكم|حاسبه|اله حاسبه)/],
  ["report", /\b(?:report|analysis report|research report)\b|(?:تقرير)/],
  ["spreadsheet", /\b(?:spreadsheet|excel(?: file)?|xlsx|csv file|budget sheet)\b|(?:جدول بيانات|ملف اكسل|اكسل|جدول)/],
  ["presentation", /\b(?:presentation|slides?|powerpoint|pptx|deck)\b|(?:عرض تقديمي|بوربوينت|شرايح)/],
  ["document", /\b(?:document|docx|word (?:file|document)|pdf)\b|(?:مستند|وثيقه|ملف وورد|بي دي اف)/],
  ["file", /\b(?:file|downloadable|attachment)\b|(?:ملف|قابل للتحميل|مرفق)/],
  ["code", /\b(?:script|program|html file|single[- ]file)\b|(?:سكربت|برنامج|ملف html|كود html)/],
];

const FORMAT_HINTS = [
  ["pdf", /\bpdf\b|بي دي اف/],
  ["docx", /\b(?:docx|word)\b|وورد/],
  ["xlsx", /\b(?:xlsx|excel)\b|اكسل/],
  ["pptx", /\b(?:pptx|powerpoint)\b|بوربوينت/],
  ["csv", /\bcsv\b/],
  ["html", /\bhtml\b|اتش تي ام ال/],
  ["json", /\bjson\b/],
  ["md", /\b(?:markdown|md file)\b|ماركداون/],
  ["txt", /\b(?:txt|text file)\b|ملف نصي/],
  ["py", /\b(?:python|\.py)\b|بايثون/],
  ["js", /\b(?:javascript|\.js)\b|جافا ?سكريبت/],
];

const DEFAULT_FORMAT = {
  game: "html", website: "html", app: "html", code: "html",
  report: "md", document: "md", file: "md",
  spreadsheet: "xlsx", presentation: "pptx",
};
const DEFAULT_FILENAME = {
  game: "game.html", website: "website.html", app: "app.html",
  code: "code.html", report: "report.md", document: "document.md",
  file: "file.md", spreadsheet: "spreadsheet.xlsx",
  presentation: "presentation.pptx",
};

function filenameHintOf(rawText) {
  const m = String(rawText).match(
    /(?:^|[\s"'(«])([\p{L}\p{N}][\p{L}\p{N}._-]{0,60}\.(?:html?|md|txt|csv|json|pdf|docx|xlsx|pptx|py|js|ts|css|xml|ya?ml|sh|sql|zip))\b/iu
  );
  return m ? m[1].trim() : null;
}

function formatOfFilename(name) {
  const ext = String(name || "").split(".").pop()?.toLowerCase();
  const map = { htm: "html", markdown: "md", yaml: "yml" };
  return map[ext] || ext || null;
}

// Detect a file-deliverable request in the last user turn.
// Returns null, or { kind, followup, language, deliverable,
// formatHint, filenameHint, reason }.
export function detectFileDeliverable(input) {
  const raw = lastUserText(input);
  if (!raw.trim()) return null;
  const text = normalizeForDetection(raw);
  const language = /[\u0600-\u06FF]/.test(raw) ? "ar" : "en";
  if (NO_FILE.test(text)) return null;

  const filenameHint = filenameHintOf(raw);
  let formatHint = filenameHint ? formatOfFilename(filenameHint) : null;
  if (!formatHint) {
    for (const [format, re] of FORMAT_HINTS) {
      if (re.test(text)) { formatHint = format; break; }
    }
  }
  let deliverable = null;
  for (const [kind, re] of NOUNS) {
    if (re.test(text)) { deliverable = kind; break; }
  }

  const followup = FOLLOWUP_SAVE.some((re) => re.test(text));
  if (followup) {
    const kind = deliverable || "file";
    return {
      kind: "followup-save", followup: true, language,
      deliverable: kind,
      formatHint: formatHint || DEFAULT_FORMAT[kind] || null,
      filenameHint, reason: "save_followup",
    };
  }

  // Explanation questions are not deliverables, unless they also
  // explicitly demand a file/download ("كيف...؟ احفظه كملف" is a
  // follow-up above; "اشرح واصنع ملف" still creates).
  const explicitFileDemand =
    /\b(?:as|in) (?:a )?file\b|(?:كملف|في ملف|قابل للتحميل|زر تحميل)/.test(text);
  if (HOW_TO.test(text) && !explicitFileDemand) return null;
  if (!deliverable && !filenameHint) return null;

  const hasCreate = CREATE_VERB.test(text);
  const hasSave = SAVE_VERB.test(text);
  // Hark #74: a prose report/document is a chat answer, not a file,
  // unless the user explicitly asks for a file/format/save/download.
  // "اكتب تقريرًا من 10 أقسام" and "create a report" answer inline
  // (numbered sections render in the bubble); "اكتب تقريرًا كملف PDF"
  // / "save the report" still deliver a file. Game/site/app/code and
  // spreadsheet/presentation stay inherently-file deliverables.
  const explicitFile =
    explicitFileDemand || Boolean(filenameHint) || Boolean(formatHint) ||
    hasSave || /\b(?:file|downloadable|attachment)\b|(?:ملف|قابل للتحميل|مرفق)/.test(text);
  // Summarizing/analyzing an attached file is a chat answer even when
  // phrased "write a summary of this file" / "لخص هذا الملف" — only an
  // explicit save/format demand turns it into a deliverable.
  const aboutAFile =
    /\b(?:summarize|summarise|summary of|analyze|analyse|explain|what(?:'s| is) in)\b[^.\n]{0,40}\bfile\b/.test(text) ||
    /(?:لخص|ملخص|اشرح|حلل|ما في|ماذا في)[^.\n]{0,30}(?:الملف|ملف)/.test(text);
  if (aboutAFile && !explicitFileDemand && !filenameHint && !formatHint && !hasSave) {
    return null;
  }
  if ((deliverable === "report" || deliverable === "document") && !explicitFile) {
    return null;
  }
  // A bare noun ("الموقع بطيء", "the report is late") is not a request.
  if (!hasCreate && !hasSave && !explicitFileDemand) return null;
  // "افتح الموقع" / "visit the website" is browsing, not building:
  // website noun + open/visit verb and no create verb is not a file.
  if (deliverable === "website" && !hasCreate &&
      /\b(?:open|visit|browse|check)\b|(?:افتح|زر|تصفح|تفقد|شوف)/.test(text)) {
    return null;
  }

  const kind = deliverable || "file";
  return {
    kind: "create", followup: false, language,
    deliverable: kind,
    formatHint: formatHint || DEFAULT_FORMAT[kind] || "md",
    filenameHint,
    reason: hasSave && !hasCreate ? "save_deliverable" : "create_deliverable",
  };
}

// ----------------------------------------------------------- extraction
const FENCE_LANG_FORMAT = {
  html: "html", htm: "html", javascript: "js", js: "js", mjs: "js",
  typescript: "ts", ts: "ts", python: "py", py: "py", css: "css",
  json: "json", csv: "csv", markdown: "md", md: "md", text: "txt",
  txt: "txt", bash: "sh", shell: "sh", sh: "sh", sql: "sql",
  xml: "xml", yaml: "yml", yml: "yml",
};

function slugFilename(stem, format) {
  const clean = String(stem || "")
    .replace(/[^\p{L}\p{N} ._-]+/gu, " ")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return clean ? `${clean}.${format}` : null;
}

function htmlTitle(content) {
  const m = String(content).match(/<title[^>]*>([^<]{1,80})<\/title>/i);
  return m ? m[1].trim() : null;
}

function filenameFor({ detection, format, content }) {
  if (detection?.filenameHint &&
      formatOfFilename(detection.filenameHint) === format) {
    return detection.filenameHint;
  }
  if (format === "html") {
    const fromTitle = slugFilename(htmlTitle(content), "html");
    if (fromTitle) return fromTitle;
  }
  const base = DEFAULT_FILENAME[detection?.deliverable] || "file.md";
  if (formatOfFilename(base) === format) return base;
  return `file.${format}`;
}

function fencedBlocks(text) {
  const blocks = [];
  const re = /```([A-Za-z0-9_-]*)[^\S\n]*\n([\s\S]*?)(?:```|$)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const lang = (m[1] || "").toLowerCase();
    const content = m[2].replace(/\n$/, "");
    if (content.trim()) {
      blocks.push({ lang, content, start: m.index, end: m.index + m[0].length });
    }
    if (m[0].length === 0) re.lastIndex += 1;
  }
  return blocks;
}

function rawHtmlSpan(text) {
  const doc = text.match(
    /<!doctype\s+html[\s\S]*?<\/html\s*>|<html[\s>][\s\S]*?<\/html\s*>/i
  );
  if (doc) return { content: doc[0], start: doc.index, end: doc.index + doc[0].length };
  // Substantial HTML fragment (game/app markup with script/style and
  // no document wrapper): first tag to last closing tag.
  if (/<(?:script|style|canvas|div|body|head)[\s>]/i.test(text) &&
      (text.match(/<\/?[a-z][^>]*>/gi) || []).length >= 6) {
    const start = text.search(/<[a-z][^>]*>/i);
    const end = text.lastIndexOf(">") + 1;
    if (start >= 0 && end - start >= 200) {
      return { content: text.slice(start, end), start, end };
    }
  }
  return null;
}

function stripSpans(text, spans) {
  let out = text;
  for (const span of [...spans].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, span.start) + "\n" + out.slice(span.end);
  }
  return out
    .replace(/^[ \t]*(?:here(?:'s| is)|هذا|هذه|اليك)[^\n:：]{0,60}[:：][ \t]*$/gim, "")
    .replace(/^[^\n]{0,60}(?:الكود|التالي|code)[:：][ \t]*$/gim, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Merge separate css/js fences into the rescued HTML document so
// stripping them from the chat text does not lose part of the build.
function mergeCompanionBlocks(html, blocks) {
  let out = html;
  for (const block of blocks) {
    const format = FENCE_LANG_FORMAT[block.lang];
    if (format === "css" && !out.includes(block.content.slice(0, 80))) {
      out = /<\/head\s*>/i.test(out)
        ? out.replace(/<\/head\s*>/i, `<style>\n${block.content}\n</style>\n</head>`)
        : `<style>\n${block.content}\n</style>\n${out}`;
    } else if (format === "js" && !out.includes(block.content.slice(0, 80))) {
      out = /<\/body\s*>/i.test(out)
        ? out.replace(/<\/body\s*>/i, `<script>\n${block.content}\n</script>\n</body>`)
        : `${out}\n<script>\n${block.content}\n</script>`;
    }
  }
  return out;
}

// Extract the deliverable code from a model reply. Returns
// { content, format, filename, source, strippedText } or null.
// strippedText is the reply with every substantial code block / the
// HTML document removed, so the visible answer never carries the
// raw HTML once the artifact exists.
export function extractDeliverableCode(text, detection = null) {
  const value = typeof text === "string" ? text : "";
  if (!value.trim()) return null;
  const blocks = fencedBlocks(value);
  const substantial = blocks.filter(
    (b) => b.content.length >= 40 ||
      (FENCE_LANG_FORMAT[b.lang] && b.content.length >= 10)
  );

  if (substantial.length) {
    const wantsHtml = detection?.formatHint === "html" ||
      ["game", "website", "app"].includes(detection?.deliverable);
    const scored = substantial.map((b) => {
      const format = FENCE_LANG_FORMAT[b.lang] ||
        (rawHtmlSpan(b.content) ? "html" : null);
      let score = b.content.length;
      if (wantsHtml && format === "html") score += 1_000_000;
      if (detection?.formatHint && format === detection.formatHint) score += 500_000;
      if (!format) score -= 500_000;
      return { block: b, format, score };
    }).sort((a, b) => b.score - a.score);
    const best = scored[0];
    if (best.format) {
      let content = best.block.content.trim();
      if (best.format === "html") {
        const span = rawHtmlSpan(content);
        if (span) content = span.content.trim();
        content = mergeCompanionBlocks(
          content, substantial.filter((b) => b !== best.block));
      }
      if (content.length > MAX_CONTENT_CHARS) return null;
      return {
        content, format: best.format,
        filename: filenameFor({ detection, format: best.format, content }),
        source: "fence",
        strippedText: stripSpans(value, substantial),
      };
    }
  }

  const span = rawHtmlSpan(value);
  if (span) {
    const content = span.content.trim();
    if (content.length > MAX_CONTENT_CHARS) return null;
    return {
      content, format: "html",
      filename: filenameFor({ detection, format: "html", content }),
      source: "html",
      strippedText: stripSpans(value, [span, ...substantial]),
    };
  }
  return null;
}

// Deterministic 2-3 line summary of a prose deliverable for the chat
// bubble: the first heading (if any) plus the first real paragraph,
// clipped. Never invents content — it excerpts the deliverable itself.
export function summarizeDeliverableText(text, maxChars = 240) {
  const lines = String(text || "").split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const picked = [];
  for (const line of lines) {
    const heading = line.match(/^#{1,3}\s+(.+)$/);
    if (heading && picked.length === 0) { picked.push(heading[1].trim()); continue; }
    if (/^#{1,3}\s/.test(line) || /^[-*|>]/.test(line) || /^\d+[.)]\s/.test(line)) {
      if (picked.length) break;
      continue;
    }
    picked.push(line.replace(/\*\*([^*]+)\*\*/g, "$1"));
    break;
  }
  let out = picked.join("\n").trim();
  if (out.length > maxChars) out = `${out.slice(0, maxChars - 1).trimEnd()}…`;
  return out;
}

// Whole-text packaging for report/file/document replies that arrived
// as prose (no fence): the reply itself is the deliverable. Never
// used for game/site/app/code, where prose is not a working build.
function wholeTextArgs(text, detection) {
  const value = String(text || "").trim();
  if (!value || value.length > MAX_CONTENT_CHARS) return null;
  if (["game", "website", "app", "code"].includes(detection?.deliverable)) {
    return null;
  }
  const format = ["md", "txt", "pdf", "docx"].includes(detection?.formatHint)
    ? detection.formatHint
    : detection?.deliverable === "spreadsheet" ? "csv"
    : detection?.deliverable === "presentation" ? "pptx"
    : "md";
  // Short chat prose is an answer, not a report — unless the user
  // explicitly asked to save the previous text (follow-up).
  if (!detection?.followup && value.length < 240 &&
      !/^#{1,3}\s/m.test(value)) {
    return null;
  }
  return {
    args: {
      filename: filenameFor({ detection, format, content: value }),
      format, content: value,
    },
    // Hark #74: the bubble carries a short summary, not only the
    // saved-file line, so the user sees what the file contains.
    strippedText: summarizeDeliverableText(value),
    source: "whole-text",
  };
}

// Rescue arguments from one model reply: extracted code first, then
// whole-text report/file packaging.
export function buildRescueArgsFromText(text, detection = null) {
  const extracted = extractDeliverableCode(text, detection);
  if (extracted) {
    return {
      args: {
        filename: extracted.filename,
        format: extracted.format,
        content: extracted.content,
      },
      strippedText: extracted.strippedText,
      source: extracted.source,
    };
  }
  return wholeTextArgs(text, detection);
}

// Previous-turn deliverable for a save follow-up: the most recent
// earlier message carrying extractable code wins; otherwise the most
// recent substantial assistant prose is packaged whole. The last
// user turn (the follow-up itself) is never packaged.
export function findPreviousDeliverable(messages, detection = null) {
  if (!Array.isArray(messages)) return null;
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") { lastUser = i; break; }
  }
  const prior = (lastUser >= 0 ? messages.slice(0, lastUser) : messages)
    .filter((m) => typeof m?.content === "string" && m.content.trim());
  for (let i = prior.length - 1; i >= 0; i--) {
    const extracted = extractDeliverableCode(prior[i].content, detection);
    if (extracted) {
      return {
        args: {
          filename: extracted.filename,
          format: extracted.format,
          content: extracted.content,
        },
        source: extracted.source,
        fromRole: prior[i].role,
      };
    }
  }
  for (let i = prior.length - 1; i >= 0; i--) {
    if (prior[i].role !== "assistant") continue;
    const whole = wholeTextArgs(prior[i].content, {
      ...detection, followup: true,
    });
    if (whole) return { ...whole, fromRole: "assistant" };
  }
  return null;
}

// ------------------------------------------------------------ final text
// Visible answer after a rescue: kept prose (code already stripped)
// plus one short created line naming the file. No invented link —
// the artifact button is the download.
export function createdFileMessage({ filename, language = "ar", strippedText = "" } = {}) {
  const line = language === "ar"
    ? `حفظته في ملف ${filename} — جاهز للتحميل من الزر المرفق.`
    : `Saved it as ${filename} — ready to download from the attached button.`;
  const prose = String(strippedText || "").trim();
  if (!prose) return line;
  if (filename && prose.includes(filename)) return prose;
  // Drop a dangling "here is the code:" style lead-in left behind.
  const cleaned = prose.replace(/[:：]\s*$/, "").trim();
  return cleaned ? `${cleaned}\n\n${line}` : line;
}

// ------------------------------------------------------- inline artifact
// Storage failures that must not lose the deliverable: the artifact
// body rides inline in the response and the client downloads it via
// Blob (same contract as binary inline-base64). Only used after the
// real create_file tool failed for storage reasons — a disabled
// create_file (tool_not_configured) never falls back to inline.
export const INLINE_FALLBACK_CODES = new Set([
  "file_storage_not_configured",
  "file_storage_failed",
  "file_too_large_for_link",
]);

export async function buildInlineArtifact(args) {
  let artifact;
  try {
    ({ artifact } = runCreateFile(args));
  } catch (err) {
    // Oversize content is an internal cap, not a user-facing limit:
    // package the exact bytes inline instead of rejecting. Other
    // validation errors (bad format/filename) stay honest failures.
    if (!/content is too long/.test(err?.message || "")) throw err;
    const content = String(args.content || "");
    artifact = {
      id: globalThis.crypto?.randomUUID?.() ||
        `file-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      kind: "file",
      filename: args.filename,
      format: args.format,
      mimeType: args.format === "html"
        ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
      encoding: "utf-8",
      content: content.endsWith("\n") ? content : `${content}\n`,
      sizeBytes: new TextEncoder().encode(content).length,
    };
  }
  artifact.storage = "inline";
  artifact.verified = true;
  const bytes = artifact.encoding === "base64"
    ? Uint8Array.from(atob(artifact.content), (c) => c.charCodeAt(0))
    : new TextEncoder().encode(artifact.content);
  artifact.sha256 = await sha256Hex(bytes).catch(() => undefined);
  if (!artifact.sha256) delete artifact.sha256;
  return artifact;
}
