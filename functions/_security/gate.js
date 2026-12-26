// Shared Phase 1 access gate for the V4 storage endpoints (/api/tasks,
// /api/memories) and the background-worker exemption on /api/chat.
//
// Everything here is OFF unless the owner sets the same env flags that
// gate /api/chat (see flags.js):
//   STRICT_ORIGIN=1    refuse non-GET requests with no Origin header
//   REQUIRE_SESSION=1  require the signed guest session cookie
//   RATE_LIMIT (KV)    daily quota, charged when a background task is
//                      created/resumed/approved (each one spends model calls)
//   DEBUG_TASKS=1      keep worker internals in /api/tasks responses
//
// The fateen-tasks worker calls /api/chat server-to-server, with no
// Origin and no cookie. When FATEEN_BACKGROUND_TOKEN is set (Pages AND
// the worker, as a secret), a request carrying
// "Authorization: Bearer <token>" is recognised as the worker and is
// exempt from STRICT_ORIGIN's missing-Origin rule, REQUIRE_SESSION and
// the daily quota (the quota was charged when the task was created).
// Set the token BEFORE turning on STRICT_ORIGIN / REQUIRE_SESSION, or
// background tasks will fail with 403/401.

import { envString, errorResponse, flagOff, flagOn } from "./flags.js";
import { sessionFromRequest } from "./session.js";

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// True only when FATEEN_BACKGROUND_TOKEN is configured and the request
// presents exactly that bearer token.
export function isBackgroundWorker(request, env) {
  const token = envString(env, "FATEEN_BACKGROUND_TOKEN");
  if (!token) return false;
  const auth = (request.headers.get("authorization") || "").trim();
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  return Boolean(m) && timingSafeEqual(m[1], token);
}

// STRICT_ORIGIN missing-Origin rule (cross-origin is refused separately
// by each endpoint). Returns an error Response or null.
export function strictOriginError(request, env, { worker = false } = {}) {
  if (worker) return null;
  if (!flagOn(env, "STRICT_ORIGIN")) return null;
  if (request.headers.get("origin")) return null;
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return null;
  return errorResponse(403, "origin_required", "Requests must come from the Fteen app.");
}

// REQUIRE_SESSION rule, same responses as /api/chat. Returns
// { error: Response|null, session }.
export async function sessionGate(request, env, { worker = false } = {}) {
  const session = await sessionFromRequest(request, env);
  if (worker || session || !flagOn(env, "REQUIRE_SESSION")) return { error: null, session };
  if (!env?.SESSION_SECRET) {
    return {
      error: errorResponse(503, "session_not_configured",
        "Guest sessions are required but not configured on the server."),
      session,
    };
  }
  return {
    error: errorResponse(401, "session_required",
      "Please refresh the page to start a new session.",
      { "WWW-Authenticate": 'Cookie realm="fateen"' }),
    session,
  };
}

// When sessions are required, the signed cookie must be bound to the
// exact guestId being accessed. A legacy unbound cookie is treated as
// missing (the app re-issues a bound one and retries once); a bound
// cookie for another guest is a hard 403. Worker calls are exempt:
// they authenticate with the background token, not a guest cookie.
export function guestBindingError(env, session, guestId, { worker = false } = {}) {
  if (worker || !flagOn(env, "REQUIRE_SESSION") || !guestId) return null;
  if (!session?.gid) {
    return errorResponse(401, "session_required",
      "Please refresh the page to start a new session.",
      { "WWW-Authenticate": 'Cookie realm="fateen"' });
  }
  if (guestId && session.gid !== guestId) {
    return errorResponse(403, "guest_mismatch",
      "This session does not belong to the requested guest.");
  }
  return null;
}

// Both rules for a storage endpoint. Returns { error, session, worker }.
export async function storageGate(request, env) {
  const worker = isBackgroundWorker(request, env);
  const originErr = strictOriginError(request, env, { worker });
  if (originErr) return { error: originErr, session: null, worker };
  const { error, session } = await sessionGate(request, env, { worker });
  return { error, session, worker };
}

// ------------------------------------------------ /api/tasks responses
// Worker bookkeeping that the app never reads: claim leases, per-step
// idempotency keys and raw upstream failure strings. Stripped unless
// DEBUG_TASKS=1; everything the task center renders is kept.
const TASK_INTERNAL_KEYS = ["lease", "leaseExpiresAt", "userId", "guestId",
  "continuationToken"];
// continuationToken is a server-side resume credential for the worker
// (Hark #28 background slice): it must never reach the browser, not
// even under DEBUG_TASKS.
const STEP_INTERNAL_KEYS = ["idempotencyKey", "lastError", "continuationToken"];

function stripStep(step) {
  if (!step || typeof step !== "object" || Array.isArray(step)) return step;
  const out = { ...step };
  for (const k of STEP_INTERNAL_KEYS) delete out[k];
  return out;
}

// The stored background-task prompt wraps the worker context
// ("Conversation context: … Current request: …", whitespace-collapsed
// on store). Browsers must only ever see the user's own request
// (Hark #73): prefer the explicit requestText recorded at creation,
// else strip the wrapper, else "" (title fallback) rather than leak
// replayed chat when truncation cut the marker off.
export function publicTaskPrompt(task) {
  if (typeof task?.requestText === "string" && task.requestText.trim()) {
    return task.requestText;
  }
  const prompt = typeof task?.prompt === "string" ? task.prompt : "";
  if (!prompt.startsWith("Conversation context:")) return prompt;
  const marker = "Current request:";
  const i = prompt.lastIndexOf(marker);
  return i >= 0 ? prompt.slice(i + marker.length).trim() : "";
}

export function toPublicStoredTask(task, env) {
  if (!task || typeof task !== "object" || Array.isArray(task)) {
    return task;
  }
  if (flagOn(env, "DEBUG_TASKS")) {
    const hasToken = "continuationToken" in task ||
      [...(Array.isArray(task.steps) ? task.steps : []),
       ...(Array.isArray(task.plan) ? task.plan : []),
       ...(Array.isArray(task.checkpoint?.results)
         ? task.checkpoint.results : [])]
        .some((st) => st && typeof st === "object" &&
          "continuationToken" in st);
    if (!hasToken) return task;
    const dbg = { ...task };
    delete dbg.continuationToken;
    if (Array.isArray(dbg.steps)) dbg.steps = dbg.steps.map(stripStep);
    if (Array.isArray(dbg.plan)) dbg.plan = dbg.plan.map(stripStep);
    if (dbg.checkpoint && typeof dbg.checkpoint === "object" &&
        !Array.isArray(dbg.checkpoint)) {
      dbg.checkpoint = { ...dbg.checkpoint };
      if (Array.isArray(dbg.checkpoint.results)) {
        dbg.checkpoint.results = dbg.checkpoint.results.map(stripStep);
      }
    }
    return dbg;
  }
  const out = { ...task };
  for (const k of TASK_INTERNAL_KEYS) delete out[k];
  if ("prompt" in out || "requestText" in out) out.prompt = publicTaskPrompt(task);
  delete out.requestText;
  if (Array.isArray(out.steps)) out.steps = out.steps.map(stripStep);
  if (Array.isArray(out.plan)) out.plan = out.plan.map(stripStep);
  if (out.checkpoint && typeof out.checkpoint === "object" && !Array.isArray(out.checkpoint)) {
    out.checkpoint = { ...out.checkpoint };
    if (Array.isArray(out.checkpoint.results)) {
      out.checkpoint.results = out.checkpoint.results.map(stripStep);
    }
  }
  return out;
}

// ------------------------------------------------ structured API log
// One JSON line per storage request: route, method, status, latency,
// error code, session/worker flags. Never the guestId, memory text,
// task prompts/results, IPs, cookies or keys. LOG_CHAT=0 silences it,
// like the /api/chat line.
export function withApiLog(evt, handler, { now = Date.now, sink } = {}) {
  return async function onRequest(context) {
    const startedAt = now();
    const meta = { session: false, worker: false };
    const response = await handler(context, meta);
    if (!flagOff(context.env, "LOG_CHAT")) {
      let errorCode = null;
      if (response.status >= 400) {
        try { errorCode = (await response.clone().json())?.error?.code || null; } catch { /* ignore */ }
      }
      const line = {
        evt,
        method: context.request.method,
        action: meta.action || null,
        status: response.status,
        latency_ms: Math.max(0, now() - startedAt),
        outcome: response.status >= 400 ? "error" : "ok",
        error_code: typeof errorCode === "string" ? errorCode.slice(0, 80) : null,
        session: Boolean(meta.session),
        worker: Boolean(meta.worker),
      };
      try { (sink || ((l) => console.log(l)))(JSON.stringify(line)); } catch { /* never break a request */ }
    }
    return response;
  };
}
