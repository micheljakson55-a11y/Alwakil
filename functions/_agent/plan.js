// V6 core: objective/plan DAG, step state machine, checkpoints,
// recovery, verification, parallel-safe tool batches, and a
// usage/cost ledger. Pure and dependency-free so the foreground
// orchestrator, the unified classifier, and (once their slices
// adopt it) the task store / background worker share one contract.
//
// Compatibility rules (one chat, V4/V5 records):
//   - A legacy linear plan (steps with no dependsOn) normalizes to
//     a chain: each step depends on the previous one, exactly the
//     order the V5 worker already executes.
//   - An explicit dependsOn: [] marks a root step; several roots /
//     independent branches are what make a plan parallel-safe.
//   - Step statuses stay the V4 set (pending/running/completed/
//     failed/skipped); "blocked" is derived, never stored.
//   - Approval is never read from step data: a requiresApproval
//     step is ready only when the caller passes approved:true from
//     the backend approval record.
//   - Cost is reported only when the caller supplies real rates;
//     without rates costUsd is null, never an invented price.

export class PlanError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PlanError";
    this.code = code;
  }
}

export const STEP_STATUSES = Object.freeze([
  "pending", "running", "completed", "failed", "skipped",
]);
const TERMINAL = new Set(["completed", "skipped"]);
const STATUS_ALIASES = {
  done: "completed", complete: "completed", success: "completed",
  error: "failed", queued: "pending", resume: "pending",
  retry: "pending", awaiting_approval: "pending",
};

export const DEFAULT_PLAN_LIMITS = Object.freeze({
  maxPlanSteps: 20, // mirrors _db LIMITS.maxPlanSteps
  maxAttemptsPerStep: 3, // mirrors tasks-worker maxAttempts cap
  maxParallelTools: 3,
  maxModelStepsPerRun: 8, // orchestrator MAX_STEPS
  maxToolCallsPerRun: 16, // orchestrator MAX_TOOL_CALLS
});

const clip = (value, max) =>
  String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const clampInt = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n)
    ? Math.min(max, Math.max(min, Math.floor(n)))
    : fallback;
};

// ------------------------------------------------------------ objective
// cyrb53 fingerprint: stable identity for "same objective?" checks
// and checkpoint binding. NOT a security hash and never used as an
// approval/idempotency key (those stay SHA-256 in _db/worker).
export function objectiveFingerprint(text) {
  const value = String(text ?? "");
  let h1 = 0xdeadbeef ^ value.length;
  let h2 = 0x41c6ce57 ^ value.length;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") +
    (h1 >>> 0).toString(16).padStart(8, "0");
}

export function normalizeObjective(input, { maxChars = 4_000 } = {}) {
  const raw = typeof input === "string"
    ? input
    : String(input?.text ?? input?.objective ?? input?.prompt ?? "");
  const text = raw.replace(/\s+/g, " ").trim();
  const cap = clampInt(maxChars, 4_000, 100, 20_000);
  return {
    text: text.slice(0, cap),
    chars: text.length,
    truncated: text.length > cap,
    fingerprint: objectiveFingerprint(text),
  };
}

// ----------------------------------------------------------------- plan
// Normalize raw steps (strings or objects, V4/V5 shapes) into DAG
// steps. Unknown extra fields are dropped on purpose: the stored
// record stays small and no client-supplied approval flag survives.
export function normalizePlanSteps(raw, { maxSteps } = {}) {
  const cap = clampInt(maxSteps, DEFAULT_PLAN_LIMITS.maxPlanSteps, 1, 100);
  const list = Array.isArray(raw) ? raw.slice(0, cap) : [];
  const steps = list.map((step, i) => {
    const obj = step && typeof step === "object" ? step : {};
    const id = typeof obj.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(obj.id)
      ? obj.id
      : `step-${i + 1}`;
    const rawStatus = String(obj.status || "pending").toLowerCase();
    const status = STEP_STATUSES.includes(rawStatus)
      ? rawStatus
      : STATUS_ALIASES[rawStatus] || "pending";
    return {
      id,
      label: clip(typeof step === "string" ? step : obj.label ?? obj.title ?? obj.text, 500) ||
        `Step ${i + 1}`,
      status,
      // Explicit array (even empty) is authoritative; absent means
      // legacy linear order.
      dependsOn: Array.isArray(obj.dependsOn)
        ? [...new Set(obj.dependsOn.filter((d) => typeof d === "string" && d))]
        : i === 0 ? [] : [null], // placeholder, resolved below
      ...(typeof obj.kind === "string" && obj.kind ? { kind: clip(obj.kind, 40) } : {}),
      ...(typeof obj.specialist === "string" && obj.specialist
        ? { specialist: clip(obj.specialist, 40) } : {}),
      ...(obj.requiresApproval === true || obj.approvalRequired === true
        ? { requiresApproval: true } : {}),
      attempts: clampInt(obj.attempts, 0, 0, 99),
      ...(obj.parallelSafe === true ? { parallelSafe: true } : {}),
      // Worker bookkeeping must survive normalization so adopting
      // this module never loses idempotency/completion records.
      ...(typeof obj.idempotencyKey === "string" && obj.idempotencyKey
        ? { idempotencyKey: obj.idempotencyKey.slice(0, 200) } : {}),
      ...(typeof obj.completedAt === "string" && obj.completedAt
        ? { completedAt: obj.completedAt.slice(0, 64) } : {}),
      ...(typeof obj.result === "string" && obj.result
        ? { result: obj.result.slice(0, 20_000) } : {}),
      ...(Array.isArray(obj.artifacts) && obj.artifacts.length
        ? { artifacts: obj.artifacts.slice(0, 10) } : {}),
      ...(obj.error && typeof obj.error === "object"
        ? { error: { code: clip(obj.error.code || "step_failed", 80),
                     message: clip(obj.error.message || "", 500) } }
        : {}),
    };
  });
  steps.forEach((step, i) => {
    if (step.dependsOn.includes(null)) {
      step.dependsOn = i === 0 ? [] : [steps[i - 1].id];
    }
  });
  return steps;
}

// Validate the DAG and derive a deterministic execution order plus
// parallel layers (steps in one layer have no dependency path
// between them). Errors are data, not throws, so callers can show
// or log them without losing the plan.
export function validatePlanDag(rawSteps) {
  const steps = normalizePlanSteps(rawSteps);
  const errors = [];
  const byId = new Map();
  for (const step of steps) {
    if (byId.has(step.id)) {
      errors.push({ code: "duplicate_step_id", stepId: step.id });
    } else byId.set(step.id, step);
  }
  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (dep === step.id) {
        errors.push({ code: "self_dependency", stepId: step.id });
      } else if (!byId.has(dep)) {
        errors.push({ code: "unknown_dependency", stepId: step.id, dependency: dep });
      }
    }
    // A gated step with no dependency could run before anything is
    // prepared; the V5 shape always prepares first.
    if (step.requiresApproval && step.dependsOn.length === 0 && steps.length > 1) {
      errors.push({ code: "approval_without_dependency", stepId: step.id });
    }
  }
  // Kahn topological sort, stable in declared order.
  const indegree = new Map(steps.map((s) => [s.id, 0]));
  const dependents = new Map(steps.map((s) => [s.id, []]));
  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (byId.has(dep) && dep !== step.id) {
        indegree.set(step.id, indegree.get(step.id) + 1);
        dependents.get(dep).push(step.id);
      }
    }
  }
  const order = [];
  const layers = [];
  let frontier = steps.filter((s) => indegree.get(s.id) === 0).map((s) => s.id);
  const depth = new Map(frontier.map((id) => [id, 1]));
  while (frontier.length) {
    layers.push([...frontier]);
    const next = [];
    for (const id of frontier) {
      order.push(id);
      for (const child of dependents.get(id)) {
        depth.set(child, Math.max(depth.get(child) || 1, depth.get(id) + 1));
        indegree.set(child, indegree.get(child) - 1);
        if (indegree.get(child) === 0) next.push(child);
      }
    }
    // Keep declared order inside the next layer for determinism.
    frontier = steps.map((s) => s.id).filter((id) => next.includes(id));
  }
  if (order.length < byId.size) {
    errors.push({
      code: "dependency_cycle",
      stepIds: steps.map((s) => s.id).filter((id) => !order.includes(id)),
    });
  }
  return {
    ok: errors.length === 0,
    errors,
    steps,
    order,
    layers,
    criticalPath: depth.size ? Math.max(...depth.values()) : 0,
    parallelWidth: layers.reduce((n, l) => Math.max(n, l.length), 0),
  };
}

// Which pending steps may start now, and why the rest may not.
// A failed dependency blocks (it does not silently skip): recovery
// or an explicit skip is a decision, not an accident.
export function readySteps(rawSteps, { approved = false } = {}) {
  const steps = normalizePlanSteps(rawSteps);
  const byId = new Map(steps.map((s) => [s.id, s]));
  const ready = [];
  const blocked = [];
  for (const step of steps) {
    if (step.status !== "pending") continue;
    const waitingOn = step.dependsOn.filter(
      (dep) => !TERMINAL.has(byId.get(dep)?.status)
    );
    const failedDeps = step.dependsOn.filter(
      (dep) => byId.get(dep)?.status === "failed"
    );
    if (failedDeps.length) {
      blocked.push({ id: step.id, reason: "dependency_failed", waitingOn: failedDeps });
    } else if (waitingOn.length) {
      blocked.push({ id: step.id, reason: "waiting_dependency", waitingOn });
    } else if (step.requiresApproval && !approved) {
      blocked.push({ id: step.id, reason: "awaiting_approval", waitingOn: [] });
    } else {
      ready.push(step.id);
    }
  }
  return { ready, blocked };
}

// ---------------------------------------------------------- state machine
const TRANSITIONS = {
  start: { from: ["pending"], to: "running" },
  complete: { from: ["running"], to: "completed" },
  fail: { from: ["running"], to: "failed" },
  retry: { from: ["failed"], to: "pending" },
  requeue: { from: ["running"], to: "pending" }, // lease lost / recovery
  skip: { from: ["pending", "failed"], to: "skipped" },
};

// Immutable transition. Throws PlanError(invalid_transition) for
// illegal moves — terminal steps never move again, a step never
// starts before its dependencies, and a gated step never starts
// without caller-supplied approval.
export function transitionStep(rawSteps, stepId, event, {
  approved = false,
  maxAttempts = DEFAULT_PLAN_LIMITS.maxAttemptsPerStep,
  result,
  error,
} = {}) {
  const steps = normalizePlanSteps(rawSteps);
  const rule = TRANSITIONS[event];
  const index = steps.findIndex((s) => s.id === stepId);
  if (!rule || index === -1) {
    throw new PlanError(
      "invalid_transition",
      `Unknown step "${stepId}" or event "${event}".`
    );
  }
  const step = steps[index];
  if (!rule.from.includes(step.status)) {
    throw new PlanError(
      "invalid_transition",
      `Cannot ${event} step "${stepId}" while it is "${step.status}".`
    );
  }
  if (event === "start") {
    const { ready, blocked } = readySteps(steps, { approved });
    if (!ready.includes(stepId)) {
      const why = blocked.find((b) => b.id === stepId);
      throw new PlanError(
        why?.reason === "awaiting_approval"
          ? "approval_required" : "dependencies_not_met",
        `Step "${stepId}" cannot start: ${why?.reason || "not ready"}.`
      );
    }
  }
  if (event === "retry" && step.attempts >= clampInt(maxAttempts, 3, 1, 99)) {
    throw new PlanError(
      "attempts_exhausted",
      `Step "${stepId}" already used ${step.attempts} attempts.`
    );
  }
  const next = steps.map((s, i) => {
    if (i !== index) return s;
    const updated = { ...s, status: rule.to };
    if (event === "fail") {
      updated.attempts = s.attempts + 1;
      if (error) {
        updated.error = {
          code: clip(error.code || "step_failed", 80),
          message: clip(error.message || "", 500),
        };
      }
    }
    if (event === "complete" && typeof result === "string") {
      updated.result = result.slice(0, 20_000);
      delete updated.error;
    }
    if (event === "retry" || event === "requeue") delete updated.error;
    return updated;
  });
  return next;
}

// Recovery after a crash/lease expiry: running steps go back to
// pending (their outcome is unknown; the manifest/idempotency
// layer decides whether re-execution is safe), failed steps with
// attempts left become retryable, exhausted failures stay failed
// and keep blocking dependents until a human skips/resumes.
export function recoverPlan(rawSteps, {
  maxAttempts = DEFAULT_PLAN_LIMITS.maxAttemptsPerStep,
  staleRunning = true,
} = {}) {
  let steps = normalizePlanSteps(rawSteps);
  const actions = [];
  const cap = clampInt(maxAttempts, 3, 1, 99);
  for (const step of [...steps]) {
    if (step.status === "running" && staleRunning) {
      steps = transitionStep(steps, step.id, "requeue");
      actions.push({ id: step.id, action: "requeued", reason: "was_running" });
    } else if (step.status === "failed" && step.attempts < cap) {
      steps = transitionStep(steps, step.id, "retry", { maxAttempts: cap });
      actions.push({ id: step.id, action: "retry_pending", reason: "attempts_remaining" });
    } else if (step.status === "failed") {
      actions.push({ id: step.id, action: "left_failed", reason: "attempts_exhausted" });
    }
  }
  const { ready, blocked } = readySteps(steps);
  return { steps, actions, ready, blocked };
}

// ------------------------------------------------------------- checkpoint
// Structured, bounded checkpoint. `stepIndex` keeps the legacy
// worker meaning (first non-terminal step index) so existing
// checkpoint consumers keep working; ready/blocked carry the DAG.
export function checkpointFromPlan(rawSteps, {
  objective,
  specialist,
  now = new Date(),
  maxSummaryChars = 12_000,
  approved = false,
} = {}) {
  const steps = normalizePlanSteps(rawSteps);
  const dag = validatePlanDag(steps);
  const { ready, blocked } = readySteps(steps, { approved });
  const counts = { pending: 0, running: 0, completed: 0, failed: 0, skipped: 0 };
  for (const step of steps) counts[step.status] += 1;
  const results = steps
    .filter((s) => s.result || s.artifacts?.length)
    .map((s) => ({
      stepId: s.id,
      label: s.label,
      status: s.status,
      resultPreview: clip(s.result || "", 2_000),
      artifactNames: (s.artifacts || [])
        .map((a) => clip(a?.name || a?.filename || "artifact", 200)).slice(0, 10),
    }));
  const summaryCap = clampInt(maxSummaryChars, 12_000, 200, 50_000);
  const firstOpen = steps.findIndex((s) => !TERMINAL.has(s.status));
  return {
    version: 2,
    ...(objective !== undefined
      ? { objectiveFingerprint: normalizeObjective(objective).fingerprint }
      : {}),
    ...(specialist ? { specialist: clip(specialist, 40) } : {}),
    stepIndex: firstOpen === -1 ? steps.length : firstOpen,
    counts,
    total: steps.length,
    dagValid: dag.ok,
    ready,
    blocked,
    resumable: ready.length > 0,
    complete: steps.length > 0 && counts.completed + counts.skipped === steps.length,
    summary: results.map((r) => r.resultPreview).filter(Boolean)
      .join("\n\n").slice(0, summaryCap),
    results,
    updatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
  };
}

// Deterministic completion verification: a plan is "verified" only
// when every step is terminal, none failed, the DAG is sound, and
// (when a result is supplied) the result is non-empty. Anything
// else is labelled incomplete/failed, never upgraded.
export function verifyPlan(rawSteps, { result } = {}) {
  const steps = normalizePlanSteps(rawSteps);
  const dag = validatePlanDag(steps);
  const failed = steps.filter((s) => s.status === "failed");
  const open = steps.filter((s) => !TERMINAL.has(s.status) && s.status !== "failed");
  const checks = [
    { name: "dag_valid", ok: dag.ok,
      ...(dag.ok ? {} : { detail: dag.errors.map((e) => e.code).join(", ") }) },
    { name: "all_steps_terminal", ok: steps.length > 0 && open.length === 0 && failed.length === 0,
      detail: `${steps.length - open.length - failed.length}/${steps.length} terminal` },
    { name: "no_failed_steps", ok: failed.length === 0,
      ...(failed.length ? { detail: failed.map((s) => s.id).join(", ") } : {}) },
    ...(result !== undefined
      ? [{ name: "result_non_empty", ok: Boolean(String(result).trim()) }]
      : []),
  ];
  const status = checks.every((c) => c.ok)
    ? "verified"
    : failed.length ? "failed" : "incomplete";
  return { status, checkedAt: new Date().toISOString(), checks,
           failedStepIds: failed.map((s) => s.id),
           openStepIds: open.map((s) => s.id) };
}

// Honest worst-case budget for a background plan: every step may
// be attempted maxAttempts times and each attempt is one agent run
// of up to maxModelStepsPerRun tool rounds + 1 final call. This is
// an upper bound for display/limit decisions, not a prediction.
export function estimatePlanBudget(rawSteps, { limits = {} } = {}) {
  const steps = normalizePlanSteps(rawSteps);
  const dag = validatePlanDag(steps);
  const maxAttempts = clampInt(
    limits.maxAttemptsPerStep, DEFAULT_PLAN_LIMITS.maxAttemptsPerStep, 1, 99);
  const modelSteps = clampInt(
    limits.maxModelStepsPerRun, DEFAULT_PLAN_LIMITS.maxModelStepsPerRun, 1, 64);
  return {
    planSteps: steps.length,
    layers: dag.layers.length,
    criticalPath: dag.criticalPath,
    parallelWidth: dag.parallelWidth,
    maxAttemptsPerStep: maxAttempts,
    worstCaseStepExecutions: steps.length * maxAttempts,
    worstCaseModelCalls: steps.length * maxAttempts * (modelSteps + 1),
    basis: "upper_bound_not_prediction",
  };
}

// ------------------------------------------------------- parallel batches
// Partition one tool round into execution batches preserving order
// semantics: only explicitly read-only, non-browser calls may share
// a batch; anything else is a singleton barrier (reads before a
// write finish before it, reads after it start after it). Within a
// batch, identical signatures never repeat (the duplicate guard
// must see the first result) and a shared parallelKey (e.g. same
// fetch host) serializes. Returns arrays of item indices.
export function parallelToolBatches(items, { maxParallel } = {}) {
  const cap = clampInt(maxParallel, DEFAULT_PLAN_LIMITS.maxParallelTools, 1, 8);
  const list = Array.isArray(items) ? items : [];
  const batches = [];
  let current = [];
  let signatures = new Set();
  let keys = new Set();
  const flush = () => {
    if (current.length) batches.push(current);
    current = [];
    signatures = new Set();
    keys = new Set();
  };
  list.forEach((item, index) => {
    const eligible = item?.eligible !== undefined
      ? item.eligible === true
      : item?.risk === "read" && !String(item?.name || "").startsWith("browser_");
    if (!eligible || cap === 1) {
      flush();
      batches.push([index]);
      return;
    }
    const signature = item.signature || `${item.name}:${index}`;
    const key = item.parallelKey || null;
    if (current.length >= cap || signatures.has(signature) ||
        (key && keys.has(key))) {
      flush();
    }
    current.push(index);
    signatures.add(signature);
    if (key) keys.add(key);
  });
  flush();
  return batches;
}

// ------------------------------------------------------------ usage/cost
const nonNeg = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

// Ledger for one run. Reported provider tokens win; when a call
// has no usage metadata its tokens are estimated from payload
// chars (~4 chars/token) and labelled estimated — the two are
// never silently mixed in the snapshot. Cost exists only with
// caller-supplied rates.
export function createUsageLedger({ limits = {}, rates = null } = {}) {
  const state = {
    modelCalls: 0,
    modelCallsWithReportedUsage: 0,
    inputTokensReported: 0,
    outputTokensReported: 0,
    inputTokensEstimated: 0,
    outputTokensEstimated: 0,
    toolCalls: 0,
    toolCallsFailed: 0,
    toolDurationMs: 0,
    byTool: {},
  };
  const lim = {
    maxTokens: nonNeg(limits.maxTokens) || null,
    maxCostUsd: nonNeg(limits.maxCostUsd) || null,
    maxModelCalls: nonNeg(limits.maxModelCalls) || null,
    maxToolCalls: nonNeg(limits.maxToolCalls) || null,
  };
  const rateIn = nonNeg(rates?.inputPer1kUsd);
  const rateOut = nonNeg(rates?.outputPer1kUsd);
  const hasRates = rateIn > 0 || rateOut > 0;

  function totals() {
    const input = state.inputTokensReported + state.inputTokensEstimated;
    const output = state.outputTokensReported + state.outputTokensEstimated;
    return { input, output, total: input + output };
  }
  function costUsd() {
    if (!hasRates) return null;
    const { input, output } = totals();
    return Math.round(((input / 1000) * rateIn + (output / 1000) * rateOut) * 1e6) / 1e6;
  }
  function exceeded() {
    const out = [];
    const { total } = totals();
    if (lim.maxTokens && total > lim.maxTokens) out.push("tokens");
    const cost = costUsd();
    if (lim.maxCostUsd && cost !== null && cost > lim.maxCostUsd) out.push("cost");
    if (lim.maxModelCalls && state.modelCalls > lim.maxModelCalls) out.push("model_calls");
    if (lim.maxToolCalls && state.toolCalls > lim.maxToolCalls) out.push("tool_calls");
    return out;
  }
  return {
    recordModel({ usage, inputChars = 0, outputChars = 0 } = {}) {
      state.modelCalls += 1;
      const input = nonNeg(usage?.inputTokens);
      const output = nonNeg(usage?.outputTokens);
      if (input || output) {
        state.modelCallsWithReportedUsage += 1;
        state.inputTokensReported += input;
        state.outputTokensReported += output;
      } else {
        state.inputTokensEstimated += Math.ceil(nonNeg(inputChars) / 4);
        state.outputTokensEstimated += Math.ceil(nonNeg(outputChars) / 4);
      }
      return exceeded();
    },
    recordTool({ name, ok = true, durationMs = 0 } = {}) {
      state.toolCalls += 1;
      if (!ok) state.toolCallsFailed += 1;
      state.toolDurationMs += nonNeg(durationMs);
      const key = clip(name || "tool", 64);
      state.byTool[key] = (state.byTool[key] || 0) + 1;
      return exceeded();
    },
    exceeded,
    // Genesis budgets win on manifest recovery; limits may be
    // re-bound after construction without losing counted usage.
    setLimits(next = {}) {
      if ("maxTokens" in next) lim.maxTokens = nonNeg(next.maxTokens) || null;
      if ("maxCostUsd" in next) lim.maxCostUsd = nonNeg(next.maxCostUsd) || null;
      if ("maxModelCalls" in next) lim.maxModelCalls = nonNeg(next.maxModelCalls) || null;
      if ("maxToolCalls" in next) lim.maxToolCalls = nonNeg(next.maxToolCalls) || null;
    },
    // Restore a persisted snapshot (manifest recovery) so a resumed
    // run keeps counting against the same budget.
    restore(snapshot) {
      if (!snapshot || typeof snapshot !== "object") return;
      for (const key of Object.keys(state)) {
        if (key === "byTool") {
          if (snapshot.byTool && typeof snapshot.byTool === "object") {
            state.byTool = { ...snapshot.byTool };
          }
        } else if (Number.isFinite(snapshot[key])) {
          state[key] = Math.max(0, snapshot[key]);
        }
      }
    },
    snapshot() {
      const { input, output, total } = totals();
      return {
        ...state,
        byTool: { ...state.byTool },
        inputTokens: input,
        outputTokens: output,
        totalTokens: total,
        tokenSource: state.modelCallsWithReportedUsage === 0
          ? "estimated"
          : state.modelCallsWithReportedUsage === state.modelCalls
            ? "reported" : "mixed",
        costUsd: costUsd(),
        limits: { ...lim },
        exceeded: exceeded(),
      };
    },
  };
}
