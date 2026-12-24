// Phase A Step 2: trusted ProjectContext, constructed server-side only.
//
// Two construction sites, both after verification that already exists:
//   - background: handleBackgroundStep (idempotency.js), after worker
//     auth + task-record ownership + exact claimed-step verification.
//     Shape: { ownerId, taskId, stepId, scopeKey, mode: "background" }
//     where ownerId comes from the task record (never the body hint)
//     and scopeKey is the step's idempotency key.
//   - foreground: chat.js, from the verified signed session's bound
//     gid only. Shape: { ownerId, mode: "foreground" }. No verified
//     bound gid (no cookie, bad signature, expired, or a legacy
//     unbound sid-only cookie) means null — never a context derived
//     from the request body, a guestId field, or model arguments.
//
// The context is threaded execute -> handleChatInner -> runAgent opts
// -> orchestrator -> executeTool ctx.projectContext. It is NOT put in
// task state, events, logs, KV markers, or any client/model-visible
// payload, and tool schemas stay additionalProperties:false, so the
// model cannot supply or override any of these fields as tool args.
//
// Step 2 is threading only: no project persistence, manifest,
// association load, or invocation ids yet, and projectStore behavior
// is unchanged. Handlers may read ctx.projectContext; none depend on
// it yet. Contexts are frozen, and normalizeProjectContext re-checks
// the exact shape at the orchestrator/tool boundary so a malformed or
// over-broad object can never reach a handler as trusted context.

import { isValidGuestId } from "../_db.js";

const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const STEP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// Same format handleBackgroundStep requires of the Idempotency-Key.
const SCOPE_KEY_RE = /^[A-Za-z0-9:_-]{8,200}$/;

// Call ONLY after exact claimed-step verification (idempotency.js).
// This constructor checks shape; it does not verify the task itself.
export function backgroundProjectContext({ ownerId, taskId, stepId, scopeKey, taskApproved } = {}) {
  if (!isValidGuestId(ownerId) ||
      typeof taskId !== "string" || !TASK_ID_RE.test(taskId) ||
      typeof stepId !== "string" || !STEP_ID_RE.test(stepId) ||
      typeof scopeKey !== "string" || !SCOPE_KEY_RE.test(scopeKey)) {
    return null;
  }
  // taskApproved is set ONLY by idempotency.js after verifying the
  // approval record (decision/hash/expiry/gated step) for this step.
  return Object.freeze({ ownerId, taskId, stepId, scopeKey,
    taskApproved: taskApproved === true, mode: "background" });
}

// Call ONLY with the payload sessionFromRequest returned (signature
// and expiry already verified). Anything else — null, sid-only, or a
// malformed gid — yields no context.
export function foregroundProjectContext(session) {
  if (!session || typeof session !== "object" || !isValidGuestId(session.gid)) {
    return null;
  }
  return Object.freeze({ ownerId: session.gid, mode: "foreground" });
}

// Canonicalize a context arriving at a server-side boundary
// (runAgent opts / executeTool): exact known fields only, frozen,
// anything malformed becomes null rather than partial trust. This is
// shape hygiene, not authentication — trust comes from the two
// construction sites above, never from body or model input, which
// have no path to these parameters.
export function normalizeProjectContext(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.mode === "background") return backgroundProjectContext(value);
  if (value.mode === "foreground") {
    return isValidGuestId(value.ownerId)
      ? Object.freeze({ ownerId: value.ownerId, mode: "foreground" })
      : null;
  }
  return null;
}
