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

import {
  sanitizeChatMessages,
  truncateMiddleText,
} from "../_providers/shared.js";

export { sanitizeChatMessages, truncateMiddleText };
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
  const raw = Array.isArray(messages) ? messages : [];
  // Provider-valid shape first (alternating, starts with user, no
  // empty turns). Already-valid histories pass through by reference.
  const list = sanitizeChatMessages(raw);
  const total = list.reduce((n, m) => n + textOf(m).length, 0);
  if (total <= budgetChars) {
    return { messages: list, dropped: raw.length - list.length };
  }
  if (list.length <= 1) {
    // One huge message (the background-step shape: objective +
    // accumulated checkpoint + current step). Previously returned
    // whole, so the provider rejected it deterministically. Elide
    // the middle; head (objective) and tail (current step) survive.
    return {
      messages: list.map((m) => ({ ...m, content: truncateMiddleText(m.content, budgetChars) })),
      dropped: raw.length - list.length,
    };
  }

  let start = list.length - 1;
  let used = textOf(list[start]).length;
  while (start > 0 && used + textOf(list[start - 1]).length <= budgetChars) {
    start -= 1;
    used += textOf(list[start]).length;
  }
  // Start the window on a user turn.
  while (start < list.length - 1 && list[start].role !== "user") start += 1;

  const dropped = list.slice(0, start);
  const kept = list.slice(start).map((m) => ({ ...m }));
  if (dropped.length > 0) {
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
  }
  // The digest, or one oversized newest turn, can still push the
  // window over budget: elide middles (largest first) until it fits.
  let keptTotal = kept.reduce((n, m) => n + m.content.length, 0);
  while (keptTotal > budgetChars && kept.length > 0) {
    const largest = kept.reduce((a, m) => (m.content.length > a.content.length ? m : a), kept[0]);
    if (largest.content.length <= 200) break;
    const target = Math.max(200, largest.content.length - (keptTotal - budgetChars));
    const before = largest.content.length;
    largest.content = truncateMiddleText(largest.content, target);
    keptTotal -= before - largest.content.length;
    if (largest.content.length >= before) break;
  }
  return { messages: kept, dropped: dropped.length + (raw.length - list.length) };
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

// Make Gemini `contents` provider-valid: alternating user/model
// turns starting with user, no empty turns/parts, every
// functionResponse immediately after a model functionCall turn
// (orphans become plain text), and no trailing unanswered
// functionCall. Model parts are otherwise preserved verbatim —
// thoughtSignature fields on functionCall parts must survive or
// Gemini rejects the history. The forced-final nudge appended after
// a functionResponse turn is the concrete case: two consecutive user
// turns merge into one here.
export function sanitizeContents(contents) {
  const turns = [];
  for (const turn of Array.isArray(contents) ? contents : []) {
    const role = turn?.role === "model" || turn?.role === "assistant" ? "model" : "user";
    const parts = [];
    for (const part of Array.isArray(turn?.parts) ? turn.parts : []) {
      if (!part || typeof part !== "object") continue;
      if (part.functionCall?.name) {
        parts.push({
          ...part,
          functionCall: {
            ...part.functionCall,
            args:
              part.functionCall.args && typeof part.functionCall.args === "object" && !Array.isArray(part.functionCall.args)
                ? part.functionCall.args
                : {},
          },
        });
      } else if (part.functionResponse?.name) {
        const response = part.functionResponse.response;
        parts.push({
          ...part,
          functionResponse: {
            ...part.functionResponse,
            response:
              response && typeof response === "object" && !Array.isArray(response)
                ? response
                : { result: response ?? null },
          },
        });
      } else if (typeof part.text === "string") {
        if (part.text.trim() !== "") parts.push(part);
      } else if (part.inlineData) {
        parts.push(part);
      }
      // Unknown/empty parts are dropped: they are a 400 risk and
      // carry nothing the model needs.
    }
    if (parts.length === 0) continue;
    if (turns.length === 0 && role !== "user") continue; // leading model
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else turns.push({ role, parts });
  }
  // Orphan functionResponses (no matching call in the previous model
  // turn) become text so pairing rules cannot reject the payload.
  for (let i = 0; i < turns.length; i++) {
    if (!turns[i].parts.some((p) => p.functionResponse)) continue;
    const callNames = new Set(
      (turns[i - 1]?.role === "model" ? turns[i - 1].parts : [])
        .filter((p) => p.functionCall?.name)
        .map((p) => p.functionCall.name)
    );
    turns[i] = {
      ...turns[i],
      parts: turns[i].parts.map((p) => {
        if (!p.functionResponse || callNames.has(p.functionResponse.name)) return p;
        const body = JSON.stringify(p.functionResponse.response ?? {});
        return { text: `[Tool result: ${p.functionResponse.name}] ${body.slice(0, 4000)}` };
      }),
    };
  }
  // Trailing unanswered functionCall: answer it with an honest
  // interrupted error so a tools-off final call stays valid.
  const last = turns[turns.length - 1];
  if (last?.role === "model" && last.parts.some((p) => p.functionCall)) {
    turns.push({
      role: "user",
      parts: last.parts
        .filter((p) => p.functionCall?.name)
        .map((p) => ({
          functionResponse: {
            name: p.functionCall.name,
            ...(p.functionCall.id ? { id: p.functionCall.id } : {}),
            response: { error: { code: "interrupted", message: "Tool call was not completed." } },
          },
        })),
    });
  }
  return turns.length ? turns : [{ role: "user", parts: [{ text: "(continue)" }] }];
}

// Shrinks contents until they fit the budget. Older functionResponse
// payloads go first and the newest tool turn stays whole while that
// suffices; if it does not (a create_file call's content lives in the
// functionCall args, which the old compactor never touched, so
// contents could stay far over budget and the provider rejected
// them), older functionCall args and text turns are compacted next,
// then the newest tool result, then anything left. Pairing,
// thoughtSignatures and call/response names+ids are always kept.
// Returns { contents, compacted }. Never mutates the input.
export function compactContents(contents, { budgetChars = CONTENTS_BUDGET_CHARS } = {}) {
  if (!Array.isArray(contents) || contentsSize(contents) <= budgetChars) {
    return { contents, compacted: 0 };
  }
  let lastToolTurn = -1;
  for (let i = contents.length - 1; i >= 0; i--) {
    if (contents[i]?.parts?.some((p) => p?.functionResponse)) {
      lastToolTurn = i;
      break;
    }
  }
  const out = contents.slice();
  let compacted = 0;
  const fits = () => contentsSize(out) <= budgetChars;
  const replaceTurn = (i, parts) => { out[i] = { ...out[i], parts }; };

  // Phase 1: older functionResponses (original behaviour).
  for (let i = 0; i < out.length && !fits(); i++) {
    if (i === lastToolTurn) continue;
    const turn = out[i];
    if (!turn?.parts?.some((p) => p?.functionResponse && !p.functionResponse.response?.compacted)) continue;
    replaceTurn(i, turn.parts.map((p) => {
      if (!p?.functionResponse || p.functionResponse.response?.compacted) return p;
      compacted += 1;
      return {
        ...p,
        functionResponse: {
          ...p.functionResponse,
          response: { compacted: true, ...compactValue(p.functionResponse.response) },
        },
      };
    }));
  }
  // Phase 2: older functionCall args (file bodies!) and text turns,
  // oldest first, newest turn untouched.
  for (let i = 0; i < out.length - 1 && !fits(); i++) {
    const turn = out[i];
    if (!turn?.parts?.length) continue;
    let changed = false;
    const parts = turn.parts.map((p) => {
      if (p?.functionCall?.args && JSON.stringify(p.functionCall.args).length > COMPACT_STRING_CHARS) {
        changed = true;
        compacted += 1;
        return { ...p, functionCall: { ...p.functionCall, args: compactValue(p.functionCall.args) } };
      }
      if (typeof p?.text === "string" && p.text.length > COMPACT_STRING_CHARS && i > 0) {
        changed = true;
        compacted += 1;
        return { ...p, text: truncateMiddleText(p.text, COMPACT_STRING_CHARS) };
      }
      return p;
    });
    if (changed) replaceTurn(i, parts);
  }
  // Phase 3: the newest tool result, if still over budget.
  if (!fits() && lastToolTurn >= 0) {
    const turn = out[lastToolTurn];
    replaceTurn(lastToolTurn, turn.parts.map((p) => {
      if (!p?.functionResponse || p.functionResponse.response?.compacted) return p;
      compacted += 1;
      return {
        ...p,
        functionResponse: {
          ...p.functionResponse,
          response: { compacted: true, ...compactValue(p.functionResponse.response) },
        },
      };
    }));
  }
  // Phase 4: elide the largest remaining text/args/response strings
  // (including the first turn) until the payload fits.
  for (let guard = 0; guard < 64 && !fits(); guard++) {
    let best = null;
    out.forEach((turn, i) => {
      (turn?.parts || []).forEach((p, j) => {
        const size = JSON.stringify(p, (k, v) => (k === "inlineData" ? { omitted: true } : v)).length;
        if (!best || size > best.size) best = { i, j, size, part: p };
      });
    });
    if (!best || best.size <= 600) break;
    const excess = contentsSize(out) - budgetChars;
    const target = Math.max(400, best.size - excess);
    const p = best.part;
    let next;
    if (typeof p.text === "string") next = { ...p, text: truncateMiddleText(p.text, target) };
    else if (p.functionCall) next = { ...p, functionCall: { ...p.functionCall, args: { compacted: true, preview: truncateMiddleText(JSON.stringify(p.functionCall.args || {}), target) } } };
    else if (p.functionResponse) next = { ...p, functionResponse: { ...p.functionResponse, response: { compacted: true, preview: truncateMiddleText(JSON.stringify(p.functionResponse.response ?? {}), target) } } };
    else break;
    const parts = out[best.i].parts.slice();
    parts[best.j] = next;
    replaceTurn(best.i, parts);
    compacted += 1;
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
