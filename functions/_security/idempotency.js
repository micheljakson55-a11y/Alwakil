// Phase A Step 1: scoped, auth-first background idempotency.
//
// Trust order (approved design): authenticate the worker (fail closed
// when FATEEN_BACKGROUND_TOKEN is unset) -> validate formats -> load
// the task record (body guestId is only an untrusted lookup hint, the
// key layout task:{user}:{id} cannot be addressed by taskId alone) ->
// derive the authoritative owner from the record -> bind the
// idempotency key to a step of that task -> scoped store key -> only
// then completed-replay. A completed replay needs no active lease
// (the worker may retry after successful completion) but always needs
// worker auth + record-derived ownership + step binding. Execution
// additionally requires the exact claimed-step verification (running
// status/currentStep/step, stored == header == recomputed key, live
// ISO lease). Every uncertainty is a retryable refusal with NO
// idempotency marker written, so transient KV staleness can never
// poison a step key.
//
// Foreground requests never touch this module: they have no
// cross-request deduplication today and none is claimed (a foreground
// idem:fg: scope is a later Phase A step).
//
// Phase A Step 2: after exact claimed-step verification (and only
// then — never for a replay or an unverified refusal), a trusted
// ProjectContext { ownerId (task record), taskId, stepId, scopeKey
// (the idempotency key), mode: "background" } is constructed here
// and passed to execute(). See project-context.js. The scopeKey is
// not written to the KV marker or returned to any caller.

import {
  envString, errorResponse, jsonResponse, originCheck, SECURITY_HEADERS,
} from "./flags.js";
import { isBackgroundWorker } from "./gate.js";
import { approvalHash, isValidGuestId } from "../_db.js";
import { backgroundProjectContext } from "./project-context.js";

const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const IDEM_KEY_RE = /^[A-Za-z0-9:_-]{8,200}$/;

export const RETRYABLE_ERROR_CODES = new Set([
  "task_context_unverified",
  "idempotency_in_progress",
  "project_busy",
  "project_conflict",
  "operation_in_progress",
  "rate_limited",
  "background_not_configured",
  "kv_unavailable",
]);

const RETRYABLE_STATUSES = new Set([408, 409, 425, 429]);

// A response is retryable (never cached as completed) when its status
// is transient, it carries Retry-After, or its error body says so.
// Everything else the inner handler returns (2xx and deterministic
// 4xx such as 400/401/403/404/422) is terminal for that step key.
export function isRetryableResponse(status, body, headers) {
  if (status >= 500 || RETRYABLE_STATUSES.has(status)) return true;
  if (headers?.get?.("retry-after")) return true;
  const err = body?.error;
  if (err?.retryable === true) return true;
  if (typeof err?.code === "string" && RETRYABLE_ERROR_CODES.has(err.code)) return true;
  return false;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Scoped by verified owner + task; the raw key is hashed so it is
// never trusted as a KV path segment.
export async function scopedBackgroundKey(ownerId, taskId, idempotencyKey) {
  return `idem:bg:${ownerId}:${taskId}:${(await sha256Hex(idempotencyKey)).slice(0, 32)}`;
}

const stepIdOf = (step, index) =>
  typeof step?.id === "string" && step.id ? step.id : `step-${index + 1}`;

// Canonical step key, mirroring tasks-worker idempotencyKeyFor.
export const recomputedStepKey = (taskId, step, index) =>
  `fateen-task:${taskId}:step:${step?.id || index + 1}`;

function parseLeaseMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const ms = Date.parse(value); // worker writes ISO strings
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

const unverified = () =>
  errorResponse(409, "task_context_unverified",
    "The background task context could not be verified yet. Retry.",
    { "Retry-After": "30" });

// The step may already have produced side effects, but no terminal
// outcome was durably recorded. This is never reported as success and
// the step is never automatically re-executed under the same key.
// Today there is no reconciliation of the ambiguous outcome: the
// current worker retries under the same key up to its attempt limit
// (3) and then marks the task failed. A Manifest with per-invocation
// outcome reconciliation is a future Phase A capability and is NOT
// implemented in this step.
const outcomeUnknown = () =>
  errorResponse(503, "execution_outcome_unknown",
    "The step execution outcome is unknown and will not be repeated automatically.",
    { "Retry-After": "30" });

// Basic request checks, mirroring handleChatInner exactly, applied
// before any replay so a completed result cannot bypass them. The
// authenticated worker keeps its existing exemptions: a missing
// Origin is allowed (even under STRICT_ORIGIN) and no session cookie
// is required; a present Origin must still be same-origin.
function basicRequestError(request, env) {
  const originError = request.headers.get("origin")
    ? originCheck(request, env)
    : null;
  if (originError) return originError;
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204, headers: { ...SECURITY_HEADERS, Allow: "POST, OPTIONS" },
    });
  }
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Only POST is supported.", {
      Allow: "POST, OPTIONS",
    });
  }
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return errorResponse(415, "unsupported_media_type",
      'Content-Type must be "application/json".');
  }
  return null;
}

// Runs one background step under scoped idempotency. `execute` is the
// inner chat handler; it is called only after auth, ownership, step
// binding, replay check, and exact claimed-step verification pass,
// with the trusted background ProjectContext as its sole argument.
export async function handleBackgroundStep({ request, env, body, execute, now = Date.now() }) {
  // 1. Authenticate the worker first, fail closed.
  if (!envString(env, "FATEEN_BACKGROUND_TOKEN")) {
    return errorResponse(503, "background_not_configured",
      "Background execution is not configured on the server.",
      { "Retry-After": "30" });
  }
  if (!isBackgroundWorker(request, env)) {
    return errorResponse(401, "worker_unauthorized",
      "Background execution requires worker authentication.");
  }

  // 1b. Basic request checks (Origin/method/Content-Type) before any
  // replay, exactly as the inner handler applied them pre-Step-1.
  const basicError = basicRequestError(request, env);
  if (basicError) return basicError;

  // 2. Validate formats before reading anything.
  const taskId = request.headers.get("x-fateen-task-id") || "";
  const idempotencyKey = request.headers.get("idempotency-key") || "";
  const guestHint = body?.guestId;
  if (!TASK_ID_RE.test(taskId) || !IDEM_KEY_RE.test(idempotencyKey) ||
      !isValidGuestId(guestHint)) {
    return errorResponse(400, "invalid_request",
      "Background execution requires a valid task id, idempotency key, and guestId.");
  }

  const kv = env?.FATEEN_KV;
  if (!kv?.get || !kv?.put) {
    return errorResponse(503, "kv_unavailable",
      "Task storage is unavailable. Retry.", { "Retry-After": "30" });
  }

  // 3-5. Load the task record raw (absent vs corrupt vs unavailable
  // stay distinct) and derive the authoritative owner from it. The
  // body guestId only formed the lookup key; it confers no authority.
  let rawTask;
  try {
    rawTask = await kv.get(`task:${guestHint}:${taskId}`);
  } catch {
    return errorResponse(503, "kv_unavailable",
      "Task storage is unavailable. Retry.", { "Retry-After": "30" });
  }
  if (rawTask == null) return unverified();
  let task;
  try {
    task = typeof rawTask === "object" ? rawTask : JSON.parse(rawTask);
  } catch {
    return unverified();
  }
  if (!task || typeof task !== "object" || Array.isArray(task)) return unverified();
  const ownerId = task.userId || task.guestId;
  if (task.id !== taskId || !isValidGuestId(ownerId) || ownerId !== guestHint) {
    return unverified();
  }

  // 6. Bind the idempotency key to a step of this task.
  const steps = Array.isArray(task.plan) ? task.plan
    : Array.isArray(task.steps) ? task.steps : [];
  let boundIndex = -1;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]?.idempotencyKey === idempotencyKey ||
        recomputedStepKey(taskId, steps[i], i) === idempotencyKey) {
      boundIndex = i;
      break;
    }
  }
  if (boundIndex < 0) return unverified();
  const stepId = stepIdOf(steps[boundIndex], boundIndex);

  // 7-8. Scoped completed-replay. No lease/status requirement: the
  // step may already have finished. Authorization is worker token +
  // record-derived owner + step binding + scoped key + record context.
  const storeKey = await scopedBackgroundKey(ownerId, taskId, idempotencyKey);
  let existing = null;
  try {
    const raw = await kv.get(storeKey);
    if (raw != null) existing = typeof raw === "object" ? raw : JSON.parse(raw);
  } catch {
    return errorResponse(503, "kv_unavailable",
      "Task storage is unavailable. Retry.", { "Retry-After": "30" });
  }
  if (existing !== null &&
      (typeof existing !== "object" || Array.isArray(existing))) {
    return unverified();
  }
  if (existing?.state === "completed" && existing.body) {
    if (existing.ownerId !== ownerId || existing.taskId !== taskId ||
        existing.stepId !== stepId) {
      return unverified(); // planted/colliding record: never replay
    }
    return jsonResponse(existing.body, existing.status || 200,
      { "Idempotency-Replayed": "true" });
  }
  if (existing?.state === "recoverable_unknown") {
    if (existing.ownerId !== ownerId || existing.taskId !== taskId ||
        existing.stepId !== stepId) {
      return unverified(); // planted/colliding record: never act on it
    }
    return outcomeUnknown(); // never re-execute an ambiguous outcome
  }
  if (existing?.state === "running") {
    if (typeof existing.at === "number" && now - existing.at < 180000) {
      return errorResponse(409, "idempotency_in_progress",
        "This step is already executing.", { "Retry-After": "30" });
    }
    // Stale running marker: the previous execution died (or is still
    // running past the window) without recording a terminal outcome.
    // Its side effects are ambiguous, so do not reclaim-and-repeat:
    // convert to recoverable_unknown. If that execution is in fact
    // still alive and later records a terminal outcome, that write
    // supersedes this marker and replay works from then on.
    try {
      await kv.put(storeKey, JSON.stringify({
        state: "recoverable_unknown", at: Date.now(),
        code: "stale_running_marker", ownerId, taskId, stepId,
      }), { expirationTtl: 86400 });
    } catch { /* marker stays running; a later retry retries this */ }
    return outcomeUnknown();
  }

  // 9. Exact claimed-step verification before executing. Any failure
  // is retryable and writes no marker.
  const currentStep = task.currentStep;
  const step = Number.isInteger(currentStep) ? steps[currentStep] : null;
  const lease = task.lease && typeof task.lease === "object" ? task.lease : {};
  const expiresAt = parseLeaseMs(lease.expiresAt ?? task.leaseExpiresAt);
  const claimedAt = parseLeaseMs(lease.claimedAt);
  const verified =
    boundIndex === currentStep &&
    task.status === "running" &&
    Number.isInteger(currentStep) && currentStep >= 0 && currentStep < steps.length &&
    step?.status === "running" &&
    step.idempotencyKey === idempotencyKey &&
    recomputedStepKey(taskId, step, currentStep) === idempotencyKey &&
    typeof lease.owner === "string" && lease.owner.length > 0 &&
    expiresAt !== null && expiresAt > now &&
    (claimedAt === null || claimedAt <= now + 60000);
  if (!verified) return unverified();

  // Step 2: trusted context, constructed only now that verification
  // is exact. ownerId is the record-derived owner, stepId the
  // verified current step, scopeKey this step's idempotency key.
  // Body fields (guestId hint, or any owner/task/context fields a
  // caller adds) play no part. A context that cannot be formed
  // exactly is unverified: no marker, no execution.
  // Sensitive connector writes need the user's approval of THIS
  // gated step: verify decision, hash (binds objective+plan),
  // expiry, and single-use step binding before flagging it.
  let taskApproved = false;
  if (step.requiresApproval || step.approvalRequired) {
    const a = task.approval;
    taskApproved = Boolean(a && a.decision === "approved" && a.nonce &&
      a.stepId === stepId && a.expiresAt &&
      Date.parse(a.expiresAt) > now &&
      (!a.consumedAt || a.consumedStepId === stepId) &&
      a.hash === await approvalHash(task));
    if (!taskApproved) return unverified();
  }
  const projectContext = backgroundProjectContext({
    ownerId, taskId, stepId, scopeKey: idempotencyKey, taskApproved,
  });
  if (!projectContext) return unverified();

  // 10. Running marker, execute, classify. Retryable outcomes release
  // the marker to a short-lived `retryable` state (overwrite, not
  // delete, so a concurrent duplicate cannot delete another claim);
  // terminal outcomes are cached as completed for 24h.
  const context = { ownerId, taskId, stepId };
  try {
    await kv.put(storeKey,
      JSON.stringify({ state: "running", at: now, ...context }),
      { expirationTtl: 86400 });
  } catch {
    return errorResponse(503, "kv_unavailable",
      "Task storage is unavailable. Retry.", { "Retry-After": "30" });
  }

  let response;
  try {
    response = await execute(projectContext);
    if (!response || typeof response.clone !== "function" ||
        typeof response.status !== "number") {
      throw new Error("execute() did not return a Response");
    }
  } catch {
    // Explicit exception policy: the outcome is ambiguous (side
    // effects may already have happened), so this is not success,
    // not a retryable release, and not a stuck `running` marker.
    // Record recoverable_unknown (24h, matching completed retention);
    // worker retries under the same key get outcomeUnknown() above
    // without re-executing, until its attempt budget (3) marks the
    // task failed. No Manifest reconciliation exists yet; that is a
    // future Phase A capability, not implemented in this step.
    // If this write fails, the running marker remains and the
    // stale-running conversion above applies on a later retry.
    try {
      await kv.put(storeKey, JSON.stringify({
        state: "recoverable_unknown", at: Date.now(),
        code: "execute_exception", ...context,
      }), { expirationTtl: 86400 });
    } catch { /* stale-running conversion is the fallback */ }
    return outcomeUnknown();
  }
  let responseBody = null;
  let parsed = true;
  try {
    responseBody = await response.clone().json();
  } catch {
    parsed = false;
  }
  if (!parsed || isRetryableResponse(response.status, responseBody, response.headers)) {
    try {
      await kv.put(storeKey, JSON.stringify({
        state: "retryable", at: Date.now(),
        code: parsed ? (responseBody?.error?.code || `http_${response.status}`)
          : "non_json_response",
        ...context,
      }), { expirationTtl: 120 });
    } catch { /* stale running marker expires via the 180s window */ }
    return response;
  }
  try {
    await kv.put(storeKey, JSON.stringify({
      state: "completed", at: Date.now(),
      status: response.status, body: responseBody, ...context,
    }), { expirationTtl: 86400 });
  } catch {
    // The terminal response exists but was not durably recorded. If
    // it were returned and then lost, a worker retry could repeat
    // side effects, so this is execution_outcome_unknown, not
    // success. Record recoverable_unknown under the same verified
    // owner/task/step context; retries then return the honest
    // unknown without re-executing. If that write also fails, the
    // `running` marker remains and the stale-running conversion
    // above is the fallback on a later retry.
    try {
      await kv.put(storeKey, JSON.stringify({
        state: "recoverable_unknown", at: Date.now(),
        code: "completed_write_failed", ...context,
      }), { expirationTtl: 86400 });
    } catch { /* stale-running conversion is the fallback */ }
    return outcomeUnknown();
  }
  return response;
}
