// Read how an agent run ended, for the transports (SSE `done`, the
// background JSON reply, logs, the tasks worker).
//
// The engine exposes `result.stopReason` in {completed, partial_budget,
// partial_quota, error} plus `result.partial` and an optional
// `result.continuation` (fateen-fix-engine). Older results only carry
// `task.stopReason` (exhausted | stalled | budget | timeout) and
// `task.fallback` (text-only finish by a fallback provider after tools
// ran); this maps both shapes onto the public one so consumers never
// branch on internals.

export const PUBLIC_STOP_REASONS = Object.freeze(["completed", "partial_budget", "partial_quota", "error"]);

const QUOTA = new Set(["partial_quota", "provider_fallback", "quota", "provider_unavailable"]);

export function normalizeStopReason(raw) {
  const v = String(raw ?? "").trim().toLowerCase();
  if (!v || v === "null" || v === "completed") return "completed";
  if (v === "error") return "error";
  if (QUOTA.has(v)) return "partial_quota";
  return "partial_budget";
}

export function runOutcome(result) {
  if (!result || typeof result !== "object") {
    return { stopReason: "completed", partial: false, detail: null, continuation: null };
  }
  const task = result.task && typeof result.task === "object" ? result.task : {};
  let stopReason;
  let detail = result.stopDetail ?? result.outcome?.detail ?? null;
  const stated = result.stopReason || result.outcome?.stopReason || task.outcome?.stopReason;
  if (!detail && task.outcome?.detail) detail = task.outcome.detail;
  if (typeof stated === "string" && stated) {
    stopReason = normalizeStopReason(stated);
    if (!detail && !PUBLIC_STOP_REASONS.includes(stated)) detail = stated;
  } else if (task.stopReason) {
    stopReason = normalizeStopReason(task.stopReason);
    detail = detail || task.stopReason;
  } else if (task.fallback && (result.toolsUsed || task.toolCalls > 0)) {
    // Tools ran, then a fallback provider wrote the answer from the
    // digest: the task did not finish its own work.
    stopReason = "partial_quota";
    detail = detail || "provider_fallback";
  } else if (result.structuredResult?.status === "partial") {
    stopReason = "partial_budget";
  } else {
    stopReason = "completed";
  }
  if (result.partial === true && stopReason === "completed") stopReason = "partial_budget";
  const rawCont = result.outcome?.continuation ?? result.continuation ?? task.outcome?.continuation;
  const continuation = rawCont && typeof rawCont === "object" ? rawCont : null;
  return {
    stopReason,
    partial: stopReason === "partial_budget" || stopReason === "partial_quota",
    detail: detail ? String(detail).slice(0, 60) : null,
    continuation,
  };
}

// Public fields for a JSON reply / SSE done event. The continuation
// checkpoint itself (contents/ref/meta) never leaves the server;
// only the opaque single-use token the client hands back on «كمّل».
export function publicOutcome(result) {
  const o = runOutcome(result);
  return {
    stopReason: o.stopReason,
    partial: o.partial,
    ...(o.continuation ? { continuable: true } : {}),
    ...(typeof o.continuation?.token === "string" && o.continuation.token
      ? { continuationToken: o.continuation.token } : {}),
  };
}
