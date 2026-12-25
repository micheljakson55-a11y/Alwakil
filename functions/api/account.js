// /api/account — guest server-data deletion + feedback.
//
//   POST { action: "delete", confirm: "DELETE", guestId? }
//     -> { deleted, complete, counts, total, failed }
//        Deletes every KV record owned by the signed session's bound
//        guest id (gid): tasks, memories, checkpoints, artifacts,
//        projects, manifests, associations, idempotency keys and
//        feedback, found by prefix scan (indexes included). Counts
//        are the keys actually deleted; a category that could not be
//        scanned/deleted is reported in `failed` with complete:false
//        instead of being claimed gone. The session cookie is
//        cleared. Device-local data (chats/preferences in the
//        browser), model-provider copies and already-issued signed
//        file links are NOT reachable from here and are not claimed
//        deleted (see privacy.html).
//   POST { action: "feedback", message, category?, lang?, guestId? }
//     -> 201 { received: true, id }
//        Stores one feedback record in KV (180-day TTL) under the
//        bound gid. No IP, user-agent or other identifiers are
//        stored in the record; credential-shaped text is refused.
//        Daily quota per guest and per (hashed) IP, fail-closed on
//        KV errors.
//
// Auth: ALWAYS a signed guest session cookie bound to a gid
// (issued by POST /api/session after the Turnstile check when
// configured), regardless of REQUIRE_SESSION — deletion and
// feedback must never be reachable with a bare guestId from the
// request body. A body guestId, when present, must match the bound
// gid. Same-origin only, and an Origin header is required (browsers
// always send one on POST). Without the FATEEN_KV binding (with
// list/delete) every action answers an honest 503 and nothing is
// claimed deleted or received.

import {
  checkRateLimit, containsSecret, DbError, errorResponse, isCrossOrigin,
  isValidGuestId, jsonResponse, readJsonBody, SECURITY_HEADERS,
} from "../_db.js";
import { clientIp, envInt } from "../_security/flags.js";
import { withApiLog } from "../_security/gate.js";
import { quotaDay } from "../_security/quota.js";
import { SESSION_COOKIE, sessionFromRequest } from "../_security/session.js";

const FEEDBACK_CATEGORIES = new Set(["general", "bug", "idea", "other"]);
const FEEDBACK_TTL_SECONDS = 180 * 24 * 60 * 60;
const RATE_TTL_SECONDS = 2 * 24 * 60 * 60;
const LIST_PAGE = 1000;
const MAX_SCAN_ROUNDS = 100; // per prefix; 100k keys is far beyond guest caps

// Owned-record key layout. Prefixes end with ":" + gid + ":" (or an
// exact index key) so one guest's scan can never match another
// guest whose id merely starts with the same characters. Project /
// manifest / association prefixes are scanned even though no writer
// uses them yet, so deletion stays complete as those land.
function ownedKeyGroups(gid) {
  return [
    ["tasks", [`task:${gid}:`], [`task-index:${gid}`]],
    ["memories", [`mem:${gid}:`], [`mem-index:${gid}`]],
    ["checkpoints", [`ckpt:${gid}:`, `ckpt-index:${gid}:`], []],
    ["artifacts", [`artifact:${gid}:`], [`artifact-index:${gid}`]],
    ["projects", [`project:${gid}:`, `projects:${gid}:`, `proj:${gid}:`],
      [`project-index:${gid}`]],
    ["manifests", [`manifest:${gid}:`, `project-manifest:${gid}:`],
      [`manifest-index:${gid}`]],
    ["associations", [`assoc:${gid}:`, `association:${gid}:`,
      `associations:${gid}:`, `task-project:${gid}:`, `project-task:${gid}:`], []],
    ["idempotency", [`idem:bg:${gid}:`, `idem:fg:${gid}:`, `idem:${gid}:`], []],
    ["feedback", [`feedback:${gid}:`, `feedback-rate:${gid}:`], []],
    ["schedules", [`schedule:${gid}:`], [`schedule-index:${gid}`]],
    ["notifications", [`notification:${gid}:`], [`notification-index:${gid}`]],
    ["history", [`history:${gid}:`], []],
    ["decisions", [`decision-card:${gid}:`], []],
  ];
}

function accountKv(env) {
  const kv = env?.FATEEN_KV;
  return kv && typeof kv.get === "function" && typeof kv.put === "function" &&
    typeof kv.delete === "function" && typeof kv.list === "function" ? kv : null;
}

// Delete every key under one prefix. Re-lists after each page
// (deleted keys disappear), tracking seen keys so KV eventual
// consistency re-listing a just-deleted key cannot loop forever or
// double-count. Returns { deleted, failed }.
async function deleteByPrefix(kv, prefix) {
  const seen = new Set();
  let deleted = 0, failed = 0;
  for (let round = 0; round < MAX_SCAN_ROUNDS; round++) {
    const page = await kv.list({ prefix, limit: LIST_PAGE });
    const keys = (Array.isArray(page?.keys) ? page.keys : [])
      .map((k) => (typeof k === "string" ? k : k?.name))
      .filter((k) => typeof k === "string" && k.startsWith(prefix) && !seen.has(k));
    if (keys.length === 0) break;
    for (const key of keys) {
      seen.add(key);
      try { await kv.delete(key); deleted++; }
      catch { failed++; }
    }
    if (!page?.list_complete && keys.length < LIST_PAGE && failed === 0) {
      // A short non-final page with everything deleted: one more
      // list confirms emptiness (handled by the next round).
      continue;
    }
  }
  return { deleted, failed };
}

async function deleteExactKey(kv, key) {
  const existing = await kv.get(key);
  if (existing == null) return { deleted: 0, failed: 0 };
  await kv.delete(key);
  return { deleted: 1, failed: 0 };
}

async function deleteGuestData(kv, gid) {
  const counts = {};
  const failedCategories = [];
  let total = 0, failed = 0;
  for (const [category, prefixes, exactKeys] of ownedKeyGroups(gid)) {
    let catDeleted = 0, catFailed = 0;
    try {
      for (const prefix of prefixes) {
        const r = await deleteByPrefix(kv, prefix);
        catDeleted += r.deleted; catFailed += r.failed;
      }
      for (const key of exactKeys) {
        const r = await deleteExactKey(kv, key);
        catDeleted += r.deleted; catFailed += r.failed;
      }
    } catch {
      catFailed += 1; // scan itself failed: category not proven gone
    }
    counts[category] = catDeleted;
    total += catDeleted;
    failed += catFailed;
    if (catFailed > 0) failedCategories.push(category);
  }
  return { counts, total, failed, failedCategories };
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// One daily counter bucket. Throws on KV error/corruption so the
// caller fails closed instead of accepting unbounded feedback.
async function chargeCounter(kv, key, limit) {
  const raw = await kv.get(key);
  const count = raw == null || raw === "" ? 0 : Number(raw);
  if (!Number.isInteger(count) || count < 0) throw new Error("counter corrupt");
  if (count >= limit) return { allowed: false, limit };
  await kv.put(key, String(count + 1), { expirationTtl: RATE_TTL_SECONDS });
  return { allowed: true, limit, count: count + 1 };
}

async function refundCounter(kv, key) {
  try {
    const count = Number(await kv.get(key));
    if (Number.isInteger(count) && count > 0) {
      await kv.put(key, String(count - 1), { expirationTtl: RATE_TTL_SECONDS });
    }
  } catch { /* best effort */ }
}

async function handleFeedback(request, env, kv, gid, body) {
  const message = typeof body.message === "string"
    ? body.message.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
    : "";
  if (message.length < 3 || message.length > 2000) {
    return errorResponse(400, "invalid_request",
      '"message" must be 3-2000 characters.');
  }
  if (containsSecret(message)) {
    return errorResponse(400, "secret_detected",
      "That looks like it contains a credential (API key, password or token). Secrets are never stored; remove it and try again.");
  }
  const category = FEEDBACK_CATEGORIES.has(body.category) ? body.category : "general";
  const lang = body.lang === "en" ? "en" : "ar";
  const day = quotaDay();
  const guestKey = `feedback-rate:${gid}:${day}`;
  const ip = clientIp(request);
  const ipKey = ip && ip !== "unknown"
    ? `feedback-rate-ip:${(await sha256Hex(ip)).slice(0, 32)}:${day}` : null;
  const guestLimit = envInt(env, "FEEDBACK_DAILY_LIMIT", 5, 1, 1000);
  const ipLimit = envInt(env, "FEEDBACK_IP_DAILY_LIMIT", 20, 1, 10000);
  try {
    const guestCharge = await chargeCounter(kv, guestKey, guestLimit);
    if (!guestCharge.allowed) {
      return errorResponse(429, "feedback_limit_reached",
        "Daily feedback limit reached. Please try again tomorrow.",
        { "Retry-After": "3600" });
    }
    if (ipKey) {
      const ipCharge = await chargeCounter(kv, ipKey, ipLimit);
      if (!ipCharge.allowed) {
        await refundCounter(kv, guestKey);
        return errorResponse(429, "feedback_limit_reached",
          "Daily feedback limit reached. Please try again tomorrow.",
          { "Retry-After": "3600" });
      }
    }
  } catch {
    return errorResponse(503, "kv_unavailable",
      "Feedback storage is unavailable right now. Nothing was received; please retry.",
      { "Retry-After": "60" });
  }
  const id = crypto.randomUUID ? crypto.randomUUID()
    : `fb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  try {
    await kv.put(`feedback:${gid}:${id}`, JSON.stringify({
      id, category, lang, message, createdAt: new Date().toISOString(),
    }), { expirationTtl: FEEDBACK_TTL_SECONDS });
  } catch {
    await refundCounter(kv, guestKey);
    if (ipKey) await refundCounter(kv, ipKey);
    return errorResponse(503, "kv_unavailable",
      "Feedback storage is unavailable right now. Nothing was received; please retry.",
      { "Retry-After": "60" });
  }
  return jsonResponse({ received: true, id }, 201);
}

function clearedCookieHeader(request) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=; Path=/api; Max-Age=0; HttpOnly; SameSite=Strict${secure}`;
}

export const onRequest = withApiLog("account", handleAccount);

async function handleAccount(context, meta = {}) {
  const { request, env } = context;
  if (isCrossOrigin(request)) {
    return errorResponse(403, "cross_origin_forbidden", "Cross-origin requests are not allowed.");
  }
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204, headers: { ...SECURITY_HEADERS, Allow: "POST, OPTIONS" },
    });
  }
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Only POST is supported.",
      { Allow: "POST, OPTIONS" });
  }
  if (!request.headers.get("origin")) {
    return errorResponse(403, "origin_required", "Requests must come from the Fteen app.");
  }
  const rate = checkRateLimit(request, "account", { max: 30, windowMs: 60_000 });
  if (!rate.allowed) {
    return errorResponse(429, "rate_limited",
      "Too many requests. Please wait a moment and try again.",
      { "Retry-After": String(rate.retryAfterSeconds) });
  }
  const kv = accountKv(env);
  if (!kv) {
    return errorResponse(503, "storage_not_configured",
      "Storage is not configured on the server (missing FATEEN_KV binding). Nothing was deleted or received.");
  }
  // Bound signed session is mandatory here, flag or no flag.
  const session = await sessionFromRequest(request, env);
  meta.session = Boolean(session);
  if (!session?.gid || !isValidGuestId(session.gid)) {
    return errorResponse(401, "session_required",
      "Please refresh the page to start a new session.",
      { "WWW-Authenticate": 'Cookie realm="fateen"' });
  }
  let body;
  try {
    body = await readJsonBody(request);
  } catch (err) {
    if (err instanceof DbError) return errorResponse(err.status, err.code, err.message);
    return errorResponse(400, "invalid_request", "Request body must be valid JSON.");
  }
  if (body.guestId !== undefined && body.guestId !== session.gid) {
    return errorResponse(403, "guest_mismatch",
      "This session does not belong to the requested guest.");
  }
  meta.action = typeof body.action === "string" ? body.action.slice(0, 32) : null;

  if (body.action === "feedback") {
    return handleFeedback(request, env, kv, session.gid, body);
  }
  if (body.action === "delete") {
    if (body.confirm !== "DELETE") {
      return errorResponse(400, "confirmation_required",
        'Deletion requires explicit confirmation: send confirm: "DELETE". Nothing was deleted.');
    }
    const { counts, total, failed, failedCategories } =
      await deleteGuestData(kv, session.gid);
    const complete = failed === 0;
    return jsonResponse({
      deleted: complete,
      complete,
      counts,
      total,
      failed,
      ...(failedCategories.length ? { failedCategories } : {}),
      note: "Server records for this guest were deleted as counted. " +
        "Data stored only on your device, copies held by model providers, " +
        "and already-issued signed file links are not deleted by this endpoint.",
    }, complete ? 200 : 207, { "Set-Cookie": clearedCookieHeader(request) });
  }
  return errorResponse(400, "invalid_request",
    '"action" must be "delete" or "feedback".');
}
