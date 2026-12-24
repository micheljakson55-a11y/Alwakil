// Foreground chat idempotency: opt-in via Idempotency-Key header,
// scoped to the verified bound signed session gid. No header = no
// cross-request deduplication claim. JSON terminal responses replay;
// streaming responses are never cached (marker released retryable).
import { errorResponse, jsonResponse, originCheck } from "./flags.js";
import { sessionFromRequest } from "./session.js";
import { isRetryableResponse, sha256Hex } from "./idempotency.js";

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
export async function handleForegroundIdempotent({ request, env, execute, now = Date.now() }) {
  const key = request.headers.get("idempotency-key");
  if (!key) return execute();
  if (!KEY_RE.test(key)) return errorResponse(400, "invalid_idempotency_key", "Invalid Idempotency-Key.");
  const originError = originCheck(request, env);
  if (originError) return originError;
  if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "Only POST is supported.");
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json"))
    return errorResponse(415, "unsupported_media_type", 'Content-Type must be "application/json".');
  const session = await sessionFromRequest(request, env);
  if (!session?.gid) return errorResponse(401, "session_required", "A bound signed session is required for idempotent replay.");
  const kv = env?.FATEEN_KV;
  if (!kv) return errorResponse(503, "kv_unavailable", "Idempotency storage is unavailable. Retry.", { "Retry-After": "30" });
  const storeKey = `idem:fg:${session.gid}:${(await sha256Hex(key)).slice(0, 32)}`;
  let existing = null;
  try { const raw = await kv.get(storeKey); existing = raw ? JSON.parse(raw) : null; }
  catch { return errorResponse(503, "kv_unavailable", "Idempotency storage is unavailable. Retry.", { "Retry-After": "30" }); }
  if (existing?.state === "completed" && existing.gid === session.gid)
    return jsonResponse(existing.body, existing.status || 200, { "Idempotency-Replayed": "true" });
  if (existing?.state === "recoverable_unknown" && existing.gid === session.gid)
    return errorResponse(503, "execution_outcome_unknown", "The previous execution outcome is unknown and will not be repeated automatically.");
  if (existing?.state === "running" && now - (existing.at || 0) < 180_000)
    return errorResponse(409, "idempotency_in_progress", "This request is already running.", { "Retry-After": "30" });
  if (existing?.state === "running") {
    try { await kv.put(storeKey, JSON.stringify({ state: "recoverable_unknown", code: "stale_running_marker", gid: session.gid, at: now }), { expirationTtl: 86400 }); } catch {}
    return errorResponse(503, "execution_outcome_unknown", "The previous execution outcome is unknown and will not be repeated automatically.");
  }
  try { await kv.put(storeKey, JSON.stringify({ state: "running", gid: session.gid, at: now }), { expirationTtl: 86400 }); }
  catch { return errorResponse(503, "kv_unavailable", "Idempotency storage is unavailable. Retry.", { "Retry-After": "30" }); }
  let response;
  try { response = await execute(); }
  catch {
    try { await kv.put(storeKey, JSON.stringify({ state: "recoverable_unknown", code: "execute_exception", gid: session.gid, at: now }), { expirationTtl: 86400 }); } catch {}
    return errorResponse(503, "execution_outcome_unknown", "The execution outcome is unknown and will not be repeated automatically.");
  }
  const ct = response.headers.get("content-type") || "";
  if (!ct.includes("application/json")) {
    try { await kv.put(storeKey, JSON.stringify({ state: "retryable", code: "streaming_not_cached", gid: session.gid, at: now }), { expirationTtl: 120 }); } catch {}
    return response;
  }
  let body = null;
  try { body = await response.clone().json(); } catch {}
  if (body === null || isRetryableResponse(response.status, body, response.headers)) {
    try { await kv.put(storeKey, JSON.stringify({ state: "retryable", code: body?.error?.code || "retryable", gid: session.gid, at: now }), { expirationTtl: 120 }); } catch {}
    return response;
  }
  try {
    await kv.put(storeKey, JSON.stringify({ state: "completed", gid: session.gid, status: response.status, body, at: now }), { expirationTtl: 86400 });
  } catch {
    try { await kv.put(storeKey, JSON.stringify({ state: "recoverable_unknown", code: "completed_write_failed", gid: session.gid, at: now }), { expirationTtl: 86400 }); } catch {}
    return errorResponse(503, "execution_outcome_unknown", "The execution outcome is unknown and will not be repeated automatically.");
  }
  return response;
}
