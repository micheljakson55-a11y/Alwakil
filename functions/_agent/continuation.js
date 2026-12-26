// Fteen agent continuation primitives (Hark #28) — pure, dependency-free.
//
// A foreground run that exhausts its per-request budget (rounds, tool
// calls, or wall clock) currently ends partial with no resumable state:
// pressing «كمّل» starts over and repeats tool calls. This module holds
// the decision logic for resumable continuations so the orchestrator,
// chat API, and background worker can share one definition:
//
//   - owner-configurable per-request caps that may RAISE the defaults up
//     to hard ceilings (today env/plan limits can only lower them);
//   - a per-task total budget that a resumed run can never reset, so
//     continuation cannot become an unbounded loop;
//   - the checkpoint metadata shape stored server-side (owner-scoped,
//     TTL-bound, hash-verified) — the client only ever holds an opaque
//     token, never the checkpoint contents;
//   - a stable dedupe key per completed tool call so a resumed run does
//     not re-execute work that already finished.
//
// This module performs no I/O and grants no permissions. Wiring (KV/D1
// checkpoint store, signed token issue/verify, orchestrator resumeFrom)
// is tracked in docs/continuation-design-28.md. Until that wiring lands
// and is verified live, nothing here changes runtime behaviour.

export const CONTINUATION_VERSION = 1;

// Per-request defaults match the orchestrator's current caps.
export const DEFAULT_MAX_STEPS = 8;
export const DEFAULT_MAX_TOOL_CALLS = 16;

// Hard ceilings for owner configuration. Raising a cap is an explicit
// owner choice (env), never something a plan, client, or model can do.
export const CEILING_MAX_STEPS = 24;
export const CEILING_MAX_TOOL_CALLS = 48;

// Per-task totals across every continuation of one task. A task that
// reaches these ends partial for good; the user starts a new request.
export const TASK_MAX_ROUNDS = 40;
export const TASK_MAX_TOOL_CALLS = 80;
export const TASK_MAX_WALL_MS = 15 * 60 * 1000;

// Checkpoints are short-lived: long enough to tap «كمّل» or for the
// worker to pick the task up, short enough that stale approvals, prices,
// and connector state are re-read instead of trusted.
export const CHECKPOINT_TTL_MS = 60 * 60 * 1000;
// Background checkpoints wait on queue/sweep pickup, so they live
// longer — still bounded and owner-scoped (Hark #28 background slice).
export const BACKGROUND_CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000;

const PARTIAL_REASONS = new Set(["exhausted", "stalled", "timeout", "budget"]);

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// Resolve per-request caps. `env` values (owner-set) may raise the
// defaults up to the ceilings; `requested` values (plan/client) may only
// lower the result, never raise it past the owner's setting.
export function resolveCaps({ env = {}, requested = {} } = {}) {
  const ownerSteps = clampInt(
    env.FATEEN_AGENT_MAX_STEPS, DEFAULT_MAX_STEPS, 1, CEILING_MAX_STEPS);
  const ownerTools = clampInt(
    env.FATEEN_AGENT_MAX_TOOL_CALLS, DEFAULT_MAX_TOOL_CALLS, 1, CEILING_MAX_TOOL_CALLS);
  return {
    maxSteps: clampInt(requested.maxSteps, ownerSteps, 1, ownerSteps),
    maxToolCalls: clampInt(requested.maxToolCalls, ownerTools, 1, ownerTools),
  };
}

// Remaining per-task budget after `used` work. Never negative; a resumed
// run inherits the same totals instead of receiving a fresh budget.
export function remainingTaskBudget(used = {}) {
  const rounds = clampInt(used.rounds, 0, 0, TASK_MAX_ROUNDS);
  const toolCalls = clampInt(used.toolCalls, 0, 0, TASK_MAX_TOOL_CALLS);
  const wallMs = clampInt(used.wallMs, 0, 0, TASK_MAX_WALL_MS);
  return {
    rounds: TASK_MAX_ROUNDS - rounds,
    toolCalls: TASK_MAX_TOOL_CALLS - toolCalls,
    wallMs: TASK_MAX_WALL_MS - wallMs,
  };
}

// Decide whether a finished run may offer a continuation. Only partial
// budget outcomes qualify, and only while per-task budget remains.
// Completed, refused, approval-blocked, and errored runs never do:
// resuming those would repeat side effects or bypass a decision card.
export function continuationEligibility({ status, stopReason, used } = {}) {
  if (status !== "partial") return { resumable: false, reason: "not_partial" };
  if (!PARTIAL_REASONS.has(stopReason)) {
    return { resumable: false, reason: "unknown_stop_reason" };
  }
  const remaining = remainingTaskBudget(used);
  if (remaining.rounds <= 0 || remaining.toolCalls <= 0 || remaining.wallMs <= 0) {
    return { resumable: false, reason: "task_budget_exhausted", remaining };
  }
  return { resumable: true, reason: stopReason, remaining };
}

// Stable identity for one completed tool call inside one task. The
// resumed run restores these keys into its duplicate guard; read-only
// calls may repeat, writes with the same key must not.
export function toolCallDedupeKey(taskId, callId) {
  const task = String(taskId || "").trim();
  const call = String(callId || "").trim();
  if (!task || !call) return null;
  return `${task}:${call}`;
}

// Build the server-side checkpoint metadata record. `contentsRef` points
// at the stored (compacted) model contents; `contentsSha256` lets the
// resume path refuse a corrupted or swapped checkpoint. Owner identity
// is server-verified at issue and at resume — never taken from a body.
export function buildCheckpointMeta({
  taskId, ownerId, stopReason, used, contentsRef, contentsSha256, nowMs,
  ttlMs,
} = {}) {
  if (!taskId || !ownerId || !contentsRef || !contentsSha256) return null;
  if (!PARTIAL_REASONS.has(stopReason)) return null;
  const now = clampInt(nowMs, Date.now(), 0, Number.MAX_SAFE_INTEGER);
  const eligibility = continuationEligibility({ status: "partial", stopReason, used });
  if (!eligibility.resumable) return null;
  return {
    v: CONTINUATION_VERSION,
    taskId: String(taskId),
    ownerId: String(ownerId),
    stopReason,
    used: {
      rounds: clampInt(used?.rounds, 0, 0, TASK_MAX_ROUNDS),
      toolCalls: clampInt(used?.toolCalls, 0, 0, TASK_MAX_TOOL_CALLS),
      wallMs: clampInt(used?.wallMs, 0, 0, TASK_MAX_WALL_MS),
    },
    remaining: eligibility.remaining,
    contentsRef: String(contentsRef),
    contentsSha256: String(contentsSha256),
    createdAtMs: now,
    expiresAtMs: now + clampInt(ttlMs, CHECKPOINT_TTL_MS, 60_000,
      BACKGROUND_CHECKPOINT_TTL_MS),
  };
}

// Validate checkpoint metadata at resume time. Returns a refusal reason
// instead of throwing so callers can answer honestly («انتهت صلاحية
// الاستئناف») rather than silently restarting from scratch.
export function validateCheckpointMeta(meta, { ownerId, nowMs } = {}) {
  if (!meta || typeof meta !== "object") return { ok: false, reason: "missing" };
  if (meta.v !== CONTINUATION_VERSION) return { ok: false, reason: "version" };
  if (!ownerId || meta.ownerId !== String(ownerId)) {
    return { ok: false, reason: "owner_mismatch" };
  }
  const now = clampInt(nowMs, Date.now(), 0, Number.MAX_SAFE_INTEGER);
  if (!Number.isFinite(meta.expiresAtMs) || now > meta.expiresAtMs) {
    return { ok: false, reason: "expired" };
  }
  if (!meta.contentsRef || !meta.contentsSha256) {
    return { ok: false, reason: "incomplete" };
  }
  const eligibility = continuationEligibility({
    status: "partial", stopReason: meta.stopReason, used: meta.used,
  });
  if (!eligibility.resumable) return { ok: false, reason: eligibility.reason };
  return { ok: true, remaining: eligibility.remaining };
}
