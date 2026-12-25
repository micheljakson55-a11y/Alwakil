// Server-side conversation history (2026-12-25, OFF by default).
//
// Problem: /api/chat trusted the whole `messages` array the browser
// sent, so a caller could forge earlier "assistant" turns (prompt
// injection by fake history) or replay someone else's text as context.
//
// With SERVER_HISTORY=1, the FATEEN_KV binding and a verified bound
// signed session (session.gid), a foreground chat keeps ONLY the
// client's newest user message; every earlier turn is loaded from KV
// at history:{gid}:{conversationId|main}, written by the server after
// a successful reply. Client history is used as before when the flag
// is off, when there is no bound session, for background worker steps
// (which build their own server-side messages), or when the history
// read fails (fail-open to the old behaviour, logged as a fallback).
//
// Resets: a request whose client history is a single user message is
// a new conversation (the app starts fresh after "new chat"/clear),
// so stored history for that conversation starts over. A regenerate
// (same clientRequestId as the last stored turn) replaces that turn.
//
// Cost: one KV read per chat and one KV write per successful reply
// (free plan: 1,000 writes/day), which is why it is opt-in.

const HISTORY_MAX_MESSAGES = 40;
const HISTORY_MAX_CHARS = 60_000;
const HISTORY_TTL_SECONDS = 30 * 24 * 60 * 60;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function serverHistoryEnabled(env) {
  const v = String(env?.SERVER_HISTORY ?? "").trim().toLowerCase();
  return (v === "1" || v === "true") && !!env?.FATEEN_KV &&
    typeof env.FATEEN_KV.get === "function" && typeof env.FATEEN_KV.put === "function";
}

export function historyKey(gid, conversationId) {
  const conv = typeof conversationId === "string" && ID_RE.test(conversationId)
    ? conversationId : "main";
  return `history:${gid}:${conv}`;
}

function cleanTurns(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((m) => m && (m.role === "user" || m.role === "assistant") &&
    typeof m.content === "string" && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content,
      ...(typeof m.rid === "string" && m.rid ? { rid: m.rid } : {}) }));
}

// Keep the newest turns within the caps, starting on a user turn.
export function trimHistory(turns, { maxMessages = HISTORY_MAX_MESSAGES, maxChars = HISTORY_MAX_CHARS } = {}) {
  const out = [];
  let chars = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (out.length >= maxMessages || chars + t.content.length > maxChars) break;
    out.unshift(t);
    chars += t.content.length;
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

async function readTurns(kv, key) {
  const raw = await kv.get(key);
  if (!raw) return [];
  try { return cleanTurns(JSON.parse(raw)?.turns); } catch { return []; }
}

// Decide the messages for this request. Returns
//   { messages, plan }   plan = null when server history is not used,
// otherwise the data saveServerHistory needs after a successful reply.
// `limits` = { maxMessages, maxTotalMessageChars } of /api/chat.
export async function applyServerHistory({ env, session, parsed, worker = false, limits = {} }) {
  if (!serverHistoryEnabled(env) || worker || parsed?.background || !session?.gid) {
    return { messages: parsed.messages, plan: null, mode: "client" };
  }
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const last = messages[messages.length - 1];
  if (!last || last.role !== "user") {
    return { messages, plan: null, mode: "client" };
  }
  const key = historyKey(session.gid, parsed.conversationId);
  const rid = typeof parsed.clientRequestId === "string" ? parsed.clientRequestId : "";
  let stored;
  try {
    stored = messages.length === 1 ? [] : await readTurns(env.FATEEN_KV, key);
  } catch {
    return { messages, plan: null, mode: "client_fallback" };
  }
  // Regenerate of the newest stored turn: drop it and answer again.
  if (rid && stored.length >= 2 && stored[stored.length - 1].role === "assistant" &&
      stored[stored.length - 2].rid === rid) {
    stored = stored.slice(0, -2);
  }
  const userTurn = { role: "user", content: last.content, ...(rid ? { rid } : {}) };
  const budget = {
    maxMessages: Math.max(1, (limits.maxMessages || 50) - 1),
    maxChars: Math.max(0, (limits.maxTotalMessageChars || 100_000) - last.content.length),
  };
  const prior = trimHistory(stored, {
    maxMessages: Math.min(HISTORY_MAX_MESSAGES, budget.maxMessages),
    maxChars: Math.min(HISTORY_MAX_CHARS, budget.maxChars),
  });
  return {
    messages: [...prior.map(({ role, content }) => ({ role, content })), { role: "user", content: last.content }],
    plan: { key, prior, userTurn },
    mode: "server",
  };
}

export async function saveServerHistory(env, plan, assistantText) {
  if (!plan || typeof assistantText !== "string" || !assistantText.trim()) return false;
  const turns = trimHistory([...plan.prior, plan.userTurn,
    { role: "assistant", content: assistantText.slice(0, 20_000) }]);
  await env.FATEEN_KV.put(plan.key, JSON.stringify({ v: 1, turns, updatedAt: new Date().toISOString() }),
    { expirationTtl: HISTORY_TTL_SECONDS });
  return true;
}

// Collect the assistant text from a /api/chat response without
// changing what the client receives. JSON: {text}. SSE: concatenated
// {"text"} deltas; any {"error"} event means the turn is not saved.
// onText(text | null) is called exactly once when the reply settles
// (null = nothing to save), except when the client disconnects mid-stream.
export function captureAssistantText(response, onText) {
  if (!response || response.status !== 200 || !response.body) { onText(null); return response; }
  const type = (response.headers.get("content-type") || "").toLowerCase();
  if (type.includes("application/json")) {
    response.clone().json()
      .then((data) => onText(typeof data?.text === "string" && data.text.trim() ? data.text : null))
      .catch(() => onText(null));
    return response;
  }
  if (!type.includes("text/event-stream")) { onText(null); return response; }
  const decoder = new TextDecoder();
  let buffer = "", text = "", failed = false;
  const consume = (line) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const obj = JSON.parse(payload);
      if (obj && obj.error) failed = true;
      else if (obj && typeof obj.text === "string" && !obj.type) text += obj.text;
    } catch { /* not JSON: ignore */ }
  };
  const transform = new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      buffer += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        consume(buffer.slice(0, idx).trimEnd());
        buffer = buffer.slice(idx + 1);
      }
    },
    flush() {
      buffer += decoder.decode();
      if (buffer) consume(buffer.trimEnd());
      onText(!failed && text.trim() ? text : null);
    },
  });
  return new Response(response.body.pipeThrough(transform), {
    status: response.status, statusText: response.statusText, headers: response.headers,
  });
}
