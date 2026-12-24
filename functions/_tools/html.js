// Tiny HTML -> text extraction for search results and fetch_page.
// Regex-based on purpose: Workers have HTMLRewriter, but it is not
// available in Node tests and streaming transforms complicate the
// size caps. This handles ordinary article/result markup well and
// degrades to readable text, never to markup: tool output is data
// for the model, and any HTML artifact is a separate, explicit path.

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»",
};

export function decodeEntities(text) {
  return String(text ?? "").replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (m, body) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? safeCodePoint(code, m) : m;
    }
    if (body.startsWith("#")) {
      const code = parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? safeCodePoint(code, m) : m;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? m;
  });
}

function safeCodePoint(code, fallback) {
  try {
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fallback;
  } catch {
    return fallback;
  }
}

export function stripTags(html) {
  return decodeEntities(String(html ?? "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function extractTitle(html) {
  const match = String(html ?? "").match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? stripTags(match[1]).slice(0, 300) : "";
}

const DROP_BLOCKS = /<(script|style|noscript|svg|iframe|form|nav|footer|header|aside)\b[\s\S]*?<\/\1\s*>/gi;
const BLOCK_TAGS =
  /<\/?(p|div|section|article|main|li|ul|ol|tr|table|h[1-6]|blockquote|pre|br|hr|figure|figcaption)\b[^>]*>/gi;

export function htmlToText(html) {
  let text = String(html ?? "");
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<head\b[\s\S]*?<\/head\s*>/gi, " ");
  text = text.replace(DROP_BLOCKS, " ");
  text = text.replace(BLOCK_TAGS, "\n");
  text = text.replace(/<[^>]*>/g, " ");
  text = decodeEntities(text);
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
