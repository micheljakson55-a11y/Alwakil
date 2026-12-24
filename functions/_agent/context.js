// Context management for the agent loop: keep the request to the model
// inside a predictable size so long chats and large tool outputs do
// not push it past token limits (or make every step slow and costly).
//
// Everything here is deterministic and model-free (no extra API calls):
//   - prepareHistory: keeps the newest messages within a char budget and
//     condenses the dropped older ones into a short digest that is
//     prepended to the first kept user message.
//   - compactContents: once the running Gemini `contents` grows past a
//     budget, older tool results are shrunk in place (oldest first). The
//     functionCall/functionResponse pairing and the newest tool turn are
//     never touched, so the model always sees its latest results whole.
//   - toolDigest: a plain-text summary of the tool calls and results so
//     far, used when a text-only fallback provider has to finish a run.
//
// Sizes are measured in characters (roughly 3-4 chars per token).

export const HISTORY_BUDGET_CHARS = 48_000;
export const HISTORY_DIGEST_MAX_CHARS = 4_000;
export const CONTENTS_BUDGET_CHARS = 120_000;
const DIGEST_SNIPPET_CHARS = 160;
const COMPACT_STRING_CHARS = 1_500;
const COMPACT_ARRAY_ITEMS = 5;

function textOf(message) {
  return typeof message?.content === "string" ? message.content : "";
}

function oneLine(text, max) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

// Returns a new messages array that fits the budget. The last message
// is always kept whole (it is the request being answered); the kept
// window always starts on a user turn so role order stays valid.
export function prepareHistory(messages, { budgetChars = HISTORY_BUDGET_CHARS } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const total = list.reduce((n, m) => n + textOf(m).length, 0);
  if (total <= budgetChars || list.length <= 1) {
    return { messages: list, dropped: 0 };
  }

  let start = list.length - 1;
  let used = textOf(list[start]).length;
  while (start > 0 && used + textOf(list[start - 1]).length <= budgetChars) {
    start -= 1;
    used += textOf(list[start]).length;
  }
  // Start the window on a user turn.
  while (start < list.length - 1 && list[start].role !== "user") start += 1;
  if (start === 0) return { messages: list, dropped: 0 };

  const dropped = list.slice(0, start);
  const kept = list.slice(start).map((m) => ({ ...m }));
  const lines = [];
  let digestChars = 0;
  // Newest dropped turns are the most relevant: walk backwards, then
  // restore chronological order.
  for (let i = dropped.length - 1; i >= 0; i--) {
    const who = dropped[i].role === "assistant" ? "Assistant" : "User";
    const line = `- ${who}: ${oneLine(textOf(dropped[i]), DIGEST_SNIPPET_CHARS)}`;
    if (digestChars + line.length > HISTORY_DIGEST_MAX_CHARS) break;
    lines.unshift(line);
    digestChars += line.length + 1;
  }
  const omitted = dropped.length - lines.length;
  const digest =
    `[Earlier conversation, condensed to save space (${dropped.length} older message(s)` +
    `${omitted > 0 ? `, ${omitted} not shown` : ""}). Background only:]\n` +
    `${lines.join("\n")}\n[End of condensed history]\n\n`;
  kept[0] = { ...kept[0], content: `${digest}${textOf(kept[0])}` };
  return { messages: kept, dropped: dropped.length };
}

// Size of contents as sent, ignoring inline attachment bytes (those
// are bounded separately by chat.js and are not tokenised as text).
export function contentsSize(contents) {
  return JSON.stringify(contents, (key, value) =>
    key === "inlineData" ? { omitted: true } : value
  ).length;
}

function compactValue(value, depth = 0) {
  if (typeof value === "string") {
    return value.length > COMPACT_STRING_CHARS
      ? `${value.slice(0, COMPACT_STRING_CHARS)}…[compacted]`
      : value;
  }
  if (Array.isArray(value)) {
    const head = value.slice(0, COMPACT_ARRAY_ITEMS).map((v) => compactValue(v, depth + 1));
    if (value.length > COMPACT_ARRAY_ITEMS) head.push(`…[${value.length - COMPACT_ARRAY_ITEMS} more compacted]`);
    return head;
  }
  if (value && typeof value === "object") {
    if (depth >= 4) return "[compacted]";
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = compactValue(v, depth + 1);
    return out;
  }
  return value;
}

// Shrinks older functionResponse payloads until contents fit the
// budget. Returns { contents, compacted } where compacted is the
// number of tool results shrunk. Never mutates the input.
export function compactContents(contents, { budgetChars = CONTENTS_BUDGET_CHARS } = {}) {
  if (!Array.isArray(contents) || contentsSize(contents) <= budgetChars) {
    return { contents, compacted: 0 };
  }
  // Index of the newest tool-result turn: it stays whole.
  let lastToolTurn = -1;
  for (let i = contents.length - 1; i >= 0; i--) {
    if (contents[i]?.parts?.some((p) => p?.functionResponse)) {
      lastToolTurn = i;
      break;
    }
  }
  const out = contents.slice();
  let compacted = 0;
  for (let i = 0; i < out.length; i++) {
    if (i === lastToolTurn) continue;
    const turn = out[i];
    if (!turn?.parts?.some((p) => p?.functionResponse && !p.functionResponse.response?.compacted)) {
      continue;
    }
    out[i] = {
      ...turn,
      parts: turn.parts.map((p) => {
        if (!p?.functionResponse || p.functionResponse.response?.compacted) return p;
        compacted += 1;
        return {
          ...p,
          functionResponse: {
            ...p.functionResponse,
            response: { compacted: true, ...compactValue(p.functionResponse.response) },
          },
        };
      }),
    };
    if (contentsSize(out) <= budgetChars) break;
  }
  return { contents: out, compacted };
}

// Plain-text record of the tool work in `contents` for a text-only
// provider: "tool(args) -> result" lines, newest last, size-capped.
export function toolDigest(contents, { maxChars = 24_000, perResultChars = 3_000 } = {}) {
  const calls = [];
  const results = [];
  for (const turn of Array.isArray(contents) ? contents : []) {
    for (const part of turn?.parts || []) {
      if (part?.functionCall) calls.push(part.functionCall);
      if (part?.functionResponse) results.push(part.functionResponse);
    }
  }
  const entries = results.map((res, i) => {
    const call = calls[i] && calls[i].name === res.name ? calls[i] : null;
    const args = call ? oneLine(JSON.stringify(call.args || {}), 300) : "";
    const body = oneLine(JSON.stringify(res.response ?? {}), perResultChars);
    return `### ${res.name}(${args})\n${body}`;
  });
  // Keep the newest entries when over budget.
  const kept = [];
  let size = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (size + entries[i].length > maxChars) break;
    kept.unshift(entries[i]);
    size += entries[i].length + 2;
  }
  return kept.join("\n\n");
}
