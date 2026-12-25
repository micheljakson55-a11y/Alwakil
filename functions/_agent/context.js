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
import {
  guardUntrustedContent,
  inspectUntrustedText,
} from "../_security/prompt-injection.js";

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

// ------------------------------------------------------------------
// V6 memory intelligence (pure, deterministic, model-free).
//
// The durable record shape is the one _db.js already stores:
//   { id, text, kind: fact|preference|goal|note,
//     source: user|chat|agent|system, key?, createdAt, updatedAt }
// plus optional forward-compatible fields honoured when present:
//   confidence: 0..1, status: confirmed|assumption|unverified,
//   confirmedAt, expiresAt.
//
// Rules that must never be violated by ranking/summarisation:
//   - An assumption is never silently promoted to a confirmed fact.
//   - Near-duplicates collapse, but a same-key conflict is reported,
//     not hidden, and the loser is named in the result.
//   - Instruction-like memory text is quarantined from the prompt
//     block (memory is data; see _security/prompt-injection.js).
// ------------------------------------------------------------------

const MEMORY_KIND_WEIGHT = { fact: 1, preference: 0.95, goal: 0.9, note: 0.55 };
const STOP_TOKENS = new Set([
  "the", "a", "an", "and", "or", "to", "of", "in", "on", "for", "is",
  "are", "my", "me", "i", "you", "what", "how", "when", "where",
  "في", "من", "الى", "إلى", "على", "ما", "ماذا", "كيف", "متى", "أين",
  "اين", "هل", "انا", "أنا", "هو", "هي", "مع", "عن", "أن", "ان",
]);
const HEDGE_RE =
  /\b(maybe|probably|possibly|perhaps|likely|seems?|appears?|i think|guess|unsure|not sure)\b|ربما|أعتقد|اعتقد|يبدو|محتمل|غالبا|غالبًا|لست متأكد|غير متأكد/i;

// Same normal form as _db.js normalizeMemoryText (Arabic diacritics,
// alef/taa/yaa variants, punctuation) so dedupe here agrees with the
// store. Kept local to avoid a context -> _db import cycle.
export function normalizeMemoryText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[إأآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function memoryTokens(text) {
  return new Set(
    normalizeMemoryText(text).split(" ")
      .filter((t) => t.length >= 2 && !STOP_TOKENS.has(t))
  );
}

function memoryTime(memory) {
  const t = Date.parse(memory?.updatedAt || memory?.createdAt || "");
  return Number.isFinite(t) ? t : 0;
}

// confirmed: the user stated/confirmed it (or it was explicitly
// marked confirmed). assumption: inferred by chat/agent or hedged.
// unverified: everything else. Explicit fields win over inference,
// except hedging language always caps a record at "assumption"
// unless it carries confirmedAt (a later explicit confirmation).
export function classifyMemoryConfidence(memory) {
  const reasons = [];
  const explicit = ["confirmed", "assumption", "unverified"]
    .includes(memory?.status) ? memory.status : null;
  const numeric = Number.isFinite(memory?.confidence)
    ? Math.min(1, Math.max(0, memory.confidence)) : null;
  const hedged = HEDGE_RE.test(String(memory?.text || ""));
  let level;
  if (memory?.confirmedAt || explicit === "confirmed") {
    level = "confirmed"; reasons.push("explicitly_confirmed");
  } else if (explicit) {
    level = explicit; reasons.push("explicit_status");
  } else if (memory?.source === "user" &&
      ["fact", "preference", "goal"].includes(memory?.kind)) {
    level = "confirmed"; reasons.push("user_stated");
  } else if (memory?.source === "agent" || memory?.source === "chat" ||
      memory?.source === "system") {
    level = "assumption"; reasons.push(`inferred_by_${memory.source}`);
  } else {
    level = "unverified"; reasons.push("no_provenance");
  }
  if (hedged && level === "confirmed" && !memory?.confirmedAt) {
    level = "assumption"; reasons.push("hedged_language");
  }
  if (numeric !== null && numeric < 0.5 && level === "confirmed" &&
      !memory?.confirmedAt) {
    level = "assumption"; reasons.push("low_confidence_score");
  }
  const score = numeric ?? (level === "confirmed" ? 0.95
    : level === "assumption" ? 0.5 : 0.3);
  return { level, score, reasons };
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const t of a) if (b.has(t)) hit += 1;
  return hit / (a.size + b.size - hit);
}

function keeperRank(memory) {
  const conf = classifyMemoryConfidence(memory);
  return (conf.level === "confirmed" ? 2 : conf.level === "assumption" ? 1 : 0) * 1e15
    + memoryTime(memory);
}

// Collapse exact + near duplicates (token Jaccard >= threshold) and
// same-key conflicts. The keeper is the most trustworthy, then
// newest, record; every dropped record is reported with its reason
// so callers can delete/audit it instead of losing it silently.
export function dedupeMemories(memories, { similarityThreshold = 0.86 } = {}) {
  const list = (Array.isArray(memories) ? memories : [])
    .filter((m) => m && typeof m.text === "string" && m.text.trim());
  const kept = [];
  const duplicates = [];
  const conflicts = [];
  for (const memory of list) {
    const normalized = normalizeMemoryText(memory.text);
    const tokens = memoryTokens(memory.text);
    let match = null;
    for (const entry of kept) {
      if (entry.normalized === normalized) {
        match = { entry, reason: "exact_duplicate", similarity: 1 };
        break;
      }
      if (memory.key && entry.memory.key === memory.key) {
        match = { entry, reason: "same_key_conflict",
          similarity: jaccard(tokens, entry.tokens) };
        break;
      }
      const similarity = jaccard(tokens, entry.tokens);
      if (similarity >= similarityThreshold &&
          (!match || similarity > match.similarity)) {
        match = { entry, reason: "near_duplicate", similarity };
      }
    }
    if (!match) {
      kept.push({ memory: { ...memory }, normalized, tokens });
      continue;
    }
    const incumbent = match.entry.memory;
    const challengerWins = keeperRank(memory) > keeperRank(incumbent);
    const winner = challengerWins ? memory : incumbent;
    const loser = challengerWins ? incumbent : memory;
    if (challengerWins) {
      match.entry.memory = {
        ...memory,
        duplicateCount: (incumbent.duplicateCount || 0) + 1,
        mergedIds: [...(incumbent.mergedIds || []), incumbent.id].filter(Boolean),
      };
      match.entry.normalized = normalized;
      match.entry.tokens = tokens;
    } else {
      incumbent.duplicateCount = (incumbent.duplicateCount || 0) + 1;
      incumbent.mergedIds = [...(incumbent.mergedIds || []), memory.id].filter(Boolean);
    }
    const record = {
      keptId: winner.id || null, droppedId: loser.id || null,
      reason: match.reason,
      similarity: Math.round(match.similarity * 1000) / 1000,
      ...(memory.key ? { key: memory.key } : {}),
    };
    duplicates.push(record);
    if (match.reason === "same_key_conflict") conflicts.push(record);
  }
  return { memories: kept.map((e) => e.memory), duplicates, conflicts };
}

// Relevance of one memory to a query: token overlap (recall-weighted),
// exact-phrase bonus, kind/confidence weights, recency decay with a
// 180-day half-life, and expiry. Returns the score plus the reasons,
// so selection is explainable in evals/logs without the text.
export function scoreMemoryRelevance(memory, query, { now = Date.now() } = {}) {
  const reasons = [];
  if (memory?.expiresAt && Date.parse(memory.expiresAt) <= now) {
    return { score: 0, expired: true, reasons: ["expired"],
      confidence: classifyMemoryConfidence(memory) };
  }
  const queryTokens = memoryTokens(query || "");
  const tokens = memoryTokens(memory?.text || "");
  let overlap = 0;
  for (const t of tokens) if (queryTokens.has(t)) overlap += 1;
  const recall = queryTokens.size ? overlap / queryTokens.size : 0;
  const precision = tokens.size ? overlap / tokens.size : 0;
  let score = queryTokens.size
    ? 0.65 * recall + 0.2 * precision : 0;
  if (overlap) reasons.push(`token_overlap:${overlap}`);
  const phrase = normalizeMemoryText(query || "");
  if (phrase.length >= 8 &&
      normalizeMemoryText(memory?.text || "").includes(phrase)) {
    score += 0.25; reasons.push("exact_phrase");
  }
  if (memory?.key && queryTokens.has(normalizeMemoryText(memory.key))) {
    score += 0.15; reasons.push("key_match");
  }
  const confidence = classifyMemoryConfidence(memory);
  const kindWeight = MEMORY_KIND_WEIGHT[memory?.kind] ?? 0.5;
  const ageDays = Math.max(0, (now - memoryTime(memory)) / 86_400_000);
  const recency = memoryTime(memory) ? 0.5 ** (ageDays / 180) : 0.5;
  // Standing value keeps confirmed facts/preferences/goals available
  // even with no query overlap; assumptions get almost none.
  const standing = confidence.level === "confirmed"
    ? 0.12 * kindWeight : confidence.level === "assumption" ? 0.02 : 0.04;
  score = score * (0.7 + 0.3 * kindWeight) *
    (0.75 + 0.25 * confidence.score) * (0.85 + 0.15 * recency) + standing;
  reasons.push(`confidence:${confidence.level}`, `kind:${memory?.kind || "note"}`);
  return {
    score: Math.round(score * 10000) / 10000,
    overlap, expired: false, reasons, confidence,
  };
}

// Rank + budget memories for prompt injection. Relevant hits first;
// if fewer than `standingLimit` hit, confirmed fact/preference/goal
// records fill in as standing context (assumptions never fill).
// Instruction-like records are excluded and reported, not injected.
export function selectRelevantMemories(memories, query, {
  limit = 8, budgetChars = 4000, standingLimit = 3,
  minScore = 0.05, now = Date.now(), includeAssumptions = true,
} = {}) {
  const { memories: deduped, duplicates, conflicts } = dedupeMemories(memories);
  const quarantined = [];
  const scored = [];
  for (const memory of deduped) {
    const inspection = inspectUntrustedText(memory.text, { source: "memory" });
    if (inspection.risk === "high") {
      quarantined.push({ id: memory.id || null,
        findings: inspection.findings.map((f) => f.code) });
      continue;
    }
    const relevance = scoreMemoryRelevance(memory, query, { now });
    if (relevance.expired) continue;
    if (!includeAssumptions && relevance.confidence.level !== "confirmed") continue;
    scored.push({ memory, relevance });
  }
  scored.sort((a, b) => b.relevance.score - a.relevance.score ||
    memoryTime(b.memory) - memoryTime(a.memory));
  const cap = Math.max(0, Math.min(20, limit));
  const hits = scored.filter((s) => s.relevance.overlap > 0 &&
    s.relevance.score >= minScore);
  const selected = hits.slice(0, cap);
  if (selected.length < Math.min(standingLimit, cap)) {
    for (const entry of scored) {
      if (selected.length >= Math.min(standingLimit, cap)) break;
      if (selected.includes(entry)) continue;
      if (entry.relevance.confidence.level === "confirmed" &&
          ["fact", "preference", "goal"].includes(entry.memory.kind)) {
        selected.push(entry);
      }
    }
  }
  const withinBudget = [];
  let used = 0;
  let overBudget = 0;
  for (const entry of selected) {
    const cost = entry.memory.text.length + 24;
    if (withinBudget.length && used + cost > budgetChars) {
      overBudget += 1; continue;
    }
    withinBudget.push(entry); used += cost;
  }
  return {
    memories: withinBudget.map(({ memory, relevance }) => ({
      ...memory,
      relevanceScore: relevance.score,
      confidenceLevel: relevance.confidence.level,
      relevanceReasons: relevance.reasons,
    })),
    dropped: {
      duplicates: duplicates.length,
      conflicts: conflicts.length,
      quarantined: quarantined.length,
      overBudget,
      lowRelevance: scored.length - selected.length,
    },
    duplicates, conflicts, quarantined,
    metric: {
      category: "memory", name: "selection",
      outcome: quarantined.length ? "flagged" : "ok",
      labels: { selected: String(withinBudget.length) },
      value: withinBudget.length,
    },
  };
}

// Deterministic extractive summary, grouped so confirmed facts and
// assumptions can never blur together. Budget-capped; truncation is
// reported, and every line keeps its kind for auditability.
export function summarizeMemories(memories, {
  maxChars = 2000, query = "", now = Date.now(),
} = {}) {
  const { memories: deduped, duplicates } = dedupeMemories(memories);
  const groups = { confirmed: [], assumption: [], unverified: [] };
  for (const memory of deduped) {
    if (inspectUntrustedText(memory.text, { source: "memory" }).risk === "high") {
      continue;
    }
    const level = classifyMemoryConfidence(memory).level;
    const relevance = query
      ? scoreMemoryRelevance(memory, query, { now }).score : 0;
    groups[level].push({ memory, relevance });
  }
  for (const group of Object.values(groups)) {
    group.sort((a, b) => b.relevance - a.relevance ||
      memoryTime(b.memory) - memoryTime(a.memory));
  }
  const headings = {
    confirmed: "Confirmed (user-stated):",
    assumption: "Assumptions (inferred — verify before relying):",
    unverified: "Unverified:",
  };
  const lines = [];
  const counts = { confirmed: 0, assumption: 0, unverified: 0 };
  let used = 0;
  let truncated = false;
  for (const level of ["confirmed", "assumption", "unverified"]) {
    if (!groups[level].length) continue;
    if (used + headings[level].length + 1 > maxChars) { truncated = true; break; }
    lines.push(headings[level]); used += headings[level].length + 1;
    for (const { memory } of groups[level]) {
      const line = `- [${memory.kind || "note"}] ${oneLine(memory.text, 240)}`;
      if (used + line.length + 1 > maxChars) { truncated = true; break; }
      lines.push(line); used += line.length + 1; counts[level] += 1;
    }
    if (truncated) break;
  }
  return {
    text: lines.join("\n"),
    counts,
    total: deduped.length,
    duplicatesRemoved: duplicates.length,
    truncated,
  };
}

// Prompt-ready memory block: selected, deduped, confidence-labelled
// and wrapped as untrusted data with high-risk bodies quarantined.
// This is the integration point chat.js should use instead of
// interpolating raw memory text into the system prompt.
export function buildMemoryContextBlock(memories, query, options = {}) {
  const selection = selectRelevantMemories(memories, query, options);
  if (!selection.memories.length) {
    return { text: "", selection };
  }
  const body = selection.memories.map((m) => {
    const label = m.confidenceLevel === "confirmed"
      ? "confirmed" : `${m.confidenceLevel} — verify before relying`;
    return `- (${label}; ${m.kind || "note"}) ${oneLine(m.text, 500)}`;
  }).join("\n");
  const guarded = guardUntrustedContent(body, {
    source: "memory", label: "saved memories about the user",
    maxChars: options.budgetChars || 4000, quarantineHighRisk: true,
  });
  return { text: guarded.text, selection, inspection: guarded.inspection };
}

// Extractive history summary: decisions, preferences/goals and open
// questions are pulled out verbatim (attributed), everything else is
// counted, not paraphrased — a model-free summary must not invent
// facts the conversation never stated.
const HISTORY_SIGNALS = [
  ["decision", /\b(decided|decision|we will|i will|agreed|chosen|final)\b|قررنا|قررت|اتفقنا|سنقوم|سوف|اخترنا/i],
  ["preference", /\b(prefer|like|love|hate|want|goal|always|never)\b|أفضل|افضل|أحب|احب|أريد|اريد|هدفي|دائما|دائمًا|أبدا|أبدًا/i],
  ["open_question", /\?\s*$|؟\s*$/],
];
export function summarizeHistory(messages, { maxChars = 3000 } = {}) {
  const list = (Array.isArray(messages) ? messages : [])
    .filter((m) => typeof m?.content === "string" && m.content.trim());
  const buckets = { decision: [], preference: [], open_question: [], other: 0 };
  for (const message of list) {
    const text = oneLine(message.content, 220);
    const hit = HISTORY_SIGNALS.find(([, re]) => re.test(message.content));
    if (hit && buckets[hit[0]].length < 12) {
      buckets[hit[0]].push(
        `- ${message.role === "assistant" ? "Assistant" : "User"}: ${text}`);
    } else if (hit) buckets.other += 1;
    else buckets.other += 1;
  }
  const headings = {
    decision: "Decisions/commitments stated:",
    preference: "Preferences/goals stated:",
    open_question: "Open questions:",
  };
  const lines = [];
  let used = 0;
  let truncated = false;
  for (const key of Object.keys(headings)) {
    if (!buckets[key].length) continue;
    for (const line of [headings[key], ...buckets[key]]) {
      if (used + line.length + 1 > maxChars) { truncated = true; break; }
      lines.push(line); used += line.length + 1;
    }
    if (truncated) break;
  }
  if (buckets.other && !truncated) {
    lines.push(`(${buckets.other} other message(s) not summarised.)`);
  }
  return {
    text: lines.join("\n"),
    counts: {
      decision: buckets.decision.length,
      preference: buckets.preference.length,
      open_question: buckets.open_question.length,
      other: buckets.other,
      total: list.length,
    },
    truncated,
  };
}
