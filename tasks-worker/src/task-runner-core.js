// Pure per-task runtime state machine for the Durable Object task
// runtime (Hark #34, slice 1). One TaskRunner DO instance owns one
// task (idFromName(`${ownerId}:${taskId}`)), so claim / cancel / pause /
// budget / event-append are serialized by the object instead of racing
// on eventually-consistent KV (no CAS, 1 write/s/key, 1,000 writes/day
// on Free). This module is deliberately storage- and transport-free:
// the DO wrapper (task-runner.js) persists the returned state and the
// caller executes rounds; slice 2 wires TASK_RUNTIME=do behind a flag
// whose default keeps the KV path byte-identical.
//
// Invariants:
// - terminal states (completed/failed/cancelled) never transition out;
//   resume is only paused|partial -> queued, and only with budget left.
// - a live lease blocks a second claim; an expired lease may be taken
//   over (crash recovery) and the takeover is an event, never silent.
// - cancel/pause are control writes that win over a running round: the
//   round's checkpoint is refused once cancel is recorded, so a worker
//   can never overwrite a user's cancel (the KV lost-cancel class).
// - budget is per task (rounds/tool calls/wall-clock), checked before
//   a round starts and after it checkpoints; exhaustion ends partial,
//   never failed, so «كمّل» continuation (#28) can resume it.
// - events are append-only with a monotonic seq for replay
//   (GET .../stream?after=<seq> in slice 2); capped, oldest dropped
//   only past the cap and the drop is visible via firstSeq.
// - no prompts, message text, secrets, or raw owner ids are stored:
//   ownerId here is the already server-verified opaque id used for the
//   DO name; event data is limited to small scalar counters/codes.

export const TASK_RUNNER_DEFAULT_BUDGET = Object.freeze({
  maxRounds: 40,
  maxToolCalls: 80,
  maxWallMs: 15 * 60_000,
});
export const TASK_RUNNER_EVENT_CAP = 200;
export const TASK_RUNNER_LEASE_MS = 180_000;

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const clampInt = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n)
    ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
};
const cleanId = (value) => typeof value === "string" &&
  /^[A-Za-z0-9:_-]{1,160}$/.test(value) ? value : null;

// Only small scalar facts may ride an event; anything else is dropped
// so the log can never become a copy of user content.
function cleanEventData(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const out = {};
  for (const [key, value] of Object.entries(data).slice(0, 8)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "string" && /^[A-Za-z0-9:_-]{1,64}$/.test(value)) {
      out[key] = value;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export function createTaskRunnerState({ ownerId, taskId, budget, now } = {}) {
  const at = Number.isFinite(now) ? now : Date.now();
  const cleanOwner = cleanId(ownerId);
  const cleanTask = cleanId(taskId);
  if (!cleanOwner || !cleanTask) return null;
  const limits = {
    // A caller may only narrow the defaults, never widen past them:
    // per-task budget is a safety ceiling, not a plan feature.
    maxRounds: clampInt(budget?.maxRounds,
      TASK_RUNNER_DEFAULT_BUDGET.maxRounds, 1,
      TASK_RUNNER_DEFAULT_BUDGET.maxRounds),
    maxToolCalls: clampInt(budget?.maxToolCalls,
      TASK_RUNNER_DEFAULT_BUDGET.maxToolCalls, 0,
      TASK_RUNNER_DEFAULT_BUDGET.maxToolCalls),
    maxWallMs: clampInt(budget?.maxWallMs,
      TASK_RUNNER_DEFAULT_BUDGET.maxWallMs, 1_000,
      TASK_RUNNER_DEFAULT_BUDGET.maxWallMs),
  };
  return {
    version: 1,
    ownerId: cleanOwner,
    taskId: cleanTask,
    status: "queued",
    seq: 0,
    firstSeq: 1,
    events: [],
    budget: limits,
    used: { rounds: 0, toolCalls: 0 },
    lease: null, // { owner, expiresAt } while a round executes
    control: { cancelRequested: false, pauseRequested: false },
    createdAt: at,
    updatedAt: at,
    deadlineAt: at + limits.maxWallMs,
  };
}

function normalize(raw) {
  if (!raw || typeof raw !== "object") return null;
  const base = createTaskRunnerState({
    ownerId: raw.ownerId, taskId: raw.taskId, budget: raw.budget,
    now: raw.createdAt,
  });
  if (!base) return null;
  return {
    ...base,
    ...raw,
    budget: base.budget,
    used: {
      rounds: clampInt(raw.used?.rounds, 0, 0, 10_000),
      toolCalls: clampInt(raw.used?.toolCalls, 0, 0, 100_000),
    },
    events: Array.isArray(raw.events) ? raw.events : [],
    control: {
      cancelRequested: raw.control?.cancelRequested === true,
      pauseRequested: raw.control?.pauseRequested === true,
    },
    lease: raw.lease && cleanId(raw.lease.owner) &&
      Number.isFinite(raw.lease.expiresAt)
      ? { owner: raw.lease.owner, expiresAt: raw.lease.expiresAt } : null,
  };
}

function appendEvent(state, type, now, data) {
  state.seq += 1;
  const event = { seq: state.seq, type, at: now };
  const clean = cleanEventData(data);
  if (clean) event.data = clean;
  state.events.push(event);
  if (state.events.length > TASK_RUNNER_EVENT_CAP) {
    state.events.splice(0, state.events.length - TASK_RUNNER_EVENT_CAP);
  }
  state.firstSeq = state.events.length ? state.events[0].seq : state.seq + 1;
  state.updatedAt = now;
  return event;
}

function budgetExhausted(state, now) {
  return state.used.rounds >= state.budget.maxRounds ||
    state.used.toolCalls >= state.budget.maxToolCalls ||
    now >= state.deadlineAt;
}

const refuse = (state, code) => ({ state, result: { ok: false, code } });
const accept = (state, extra = {}) => ({
  state, result: { ok: true, status: state.status, seq: state.seq, ...extra },
});

// Start is idempotent: a duplicate start (queue redelivery, double
// tap) returns the existing state untouched instead of resetting a
// running task — the DO name already guarantees one object per task.
export function taskRunnerStart(rawState, input = {}, now = Date.now()) {
  const existing = normalize(rawState);
  if (existing) return accept(existing, { created: false });
  const state = createTaskRunnerState({ ...input, now });
  if (!state) return { state: null, result: { ok: false, code: "bad_identity" } };
  appendEvent(state, "queued", now);
  return accept(state, { created: true });
}

// Claim one round. Exactly one lease holder at a time; expiry allows
// crash takeover. Budget/control are re-checked here so a round never
// starts after cancel/pause/exhaustion was recorded.
export function taskRunnerClaim(rawState, { owner, leaseMs } = {}, now = Date.now()) {
  const state = normalize(rawState);
  if (!state) return { state: null, result: { ok: false, code: "not_found" } };
  const claimer = cleanId(owner);
  if (!claimer) return refuse(state, "bad_owner");
  if (TERMINAL.has(state.status)) return refuse(state, "terminal");
  if (state.control.cancelRequested) {
    state.status = "cancelled";
    state.lease = null;
    appendEvent(state, "cancelled", now);
    return refuse(state, "cancelled");
  }
  if (state.control.pauseRequested || state.status === "paused") {
    state.status = "paused";
    return refuse(state, "paused");
  }
  if (state.lease && state.lease.expiresAt > now &&
      state.lease.owner !== claimer) {
    return refuse(state, "leased");
  }
  if (budgetExhausted(state, now)) {
    state.status = "partial";
    state.lease = null;
    appendEvent(state, "partial", now, { reason: "budget" });
    return refuse(state, "budget_exhausted");
  }
  const takeover = Boolean(state.lease && state.lease.owner !== claimer);
  state.lease = {
    owner: claimer,
    expiresAt: now + clampInt(leaseMs, TASK_RUNNER_LEASE_MS, 1_000, 600_000),
  };
  state.status = "running";
  appendEvent(state, takeover ? "lease_takeover" : "round_claimed", now,
    { round: state.used.rounds + 1 });
  return accept(state, { leaseExpiresAt: state.lease.expiresAt, takeover });
}

// Checkpoint a finished round. Only the lease holder may checkpoint,
// and a cancel/pause recorded mid-round wins: the round's counters are
// still recorded (work happened) but the task ends cancelled/paused
// instead of continuing — no lost cancel, no silent extra round.
export function taskRunnerCheckpoint(rawState,
  { owner, toolCalls = 0, outcome = "continue" } = {}, now = Date.now()) {
  const state = normalize(rawState);
  if (!state) return { state: null, result: { ok: false, code: "not_found" } };
  if (TERMINAL.has(state.status)) return refuse(state, "terminal");
  if (!state.lease || state.lease.owner !== cleanId(owner)) {
    return refuse(state, "not_lease_holder");
  }
  state.used.rounds += 1;
  state.used.toolCalls += clampInt(toolCalls, 0, 0, 1_000);
  state.lease = null;
  appendEvent(state, "round_checkpoint", now, {
    round: state.used.rounds, toolCalls: state.used.toolCalls,
  });
  if (state.control.cancelRequested) {
    state.status = "cancelled";
    appendEvent(state, "cancelled", now);
  } else if (state.control.pauseRequested) {
    state.status = "paused";
    appendEvent(state, "paused", now);
  } else if (outcome === "completed") {
    state.status = "completed";
    appendEvent(state, "completed", now);
  } else if (outcome === "failed") {
    state.status = "failed";
    appendEvent(state, "failed", now);
  } else if (outcome === "partial" || budgetExhausted(state, now)) {
    state.status = "partial";
    appendEvent(state, "partial", now, {
      reason: outcome === "partial" ? "run_partial" : "budget",
    });
  } else {
    state.status = "queued";
  }
  return accept(state, { used: { ...state.used } });
}

// Control writes (cancel/pause/resume). They apply immediately even
// while a round holds the lease; the checkpoint path above is where
// they take effect on the running round, and claim refuses new rounds.
export function taskRunnerControl(rawState, { action } = {}, now = Date.now()) {
  const state = normalize(rawState);
  if (!state) return { state: null, result: { ok: false, code: "not_found" } };
  if (action === "cancel") {
    if (TERMINAL.has(state.status)) return accept(state, { already: true });
    state.control.cancelRequested = true;
    if (!state.lease) {
      state.status = "cancelled";
      appendEvent(state, "cancelled", now);
    } else {
      appendEvent(state, "cancel_requested", now);
    }
    return accept(state);
  }
  if (action === "pause") {
    if (TERMINAL.has(state.status)) return refuse(state, "terminal");
    state.control.pauseRequested = true;
    if (!state.lease) {
      state.status = "paused";
      appendEvent(state, "paused", now);
    } else {
      appendEvent(state, "pause_requested", now);
    }
    return accept(state);
  }
  if (action === "resume") {
    if (TERMINAL.has(state.status)) return refuse(state, "terminal");
    if (state.control.cancelRequested) return refuse(state, "cancelled");
    if (state.status !== "paused" && state.status !== "partial") {
      return refuse(state, "not_resumable");
    }
    if (budgetExhausted(state, now)) return refuse(state, "budget_exhausted");
    state.control.pauseRequested = false;
    state.status = "queued";
    appendEvent(state, "resumed", now);
    return accept(state);
  }
  return refuse(state, "bad_action");
}

// Replay for reconnecting clients: events after `afterSeq`, plus
// whether the requested point already fell out of the capped log
// (client must refetch the task record instead of trusting a gap).
export function taskRunnerEvents(rawState, { afterSeq = 0 } = {}) {
  const state = normalize(rawState);
  if (!state) return { state: null, result: { ok: false, code: "not_found" } };
  const after = clampInt(afterSeq, 0, 0, Number.MAX_SAFE_INTEGER);
  return {
    state,
    result: {
      ok: true,
      status: state.status,
      seq: state.seq,
      firstSeq: state.firstSeq,
      gap: after > 0 && after < state.firstSeq - 1,
      events: state.events.filter((event) => event.seq > after),
    },
  };
}

// Next alarm the DO should hold: lease expiry while running (crash
// recovery wake), deadline while queued (budget stop), none when
// terminal/paused/partial (nothing may run until a control write).
export function nextTaskRunnerAlarm(rawState, now = Date.now()) {
  const state = normalize(rawState);
  if (!state || TERMINAL.has(state.status) ||
      state.status === "paused" || state.status === "partial") return null;
  if (state.lease) return Math.max(now + 1_000, state.lease.expiresAt);
  return Math.max(now + 1_000, state.deadlineAt);
}

// Alarm wake: an expired lease means the round's executor died; the
// task returns to queued for takeover (same unknown-outcome policy as
// the KV manifest: the step idempotency key, owned by the caller,
// decides whether re-execution is safe). Deadline wake ends partial.
export function taskRunnerAlarm(rawState, now = Date.now()) {
  const state = normalize(rawState);
  if (!state) return { state: null, result: { ok: false, code: "not_found" } };
  if (TERMINAL.has(state.status) || state.status === "paused" ||
      state.status === "partial") {
    return accept(state, { woke: false });
  }
  if (state.lease && state.lease.expiresAt <= now) {
    state.lease = null;
    state.status = "queued";
    appendEvent(state, "lease_expired", now);
    return accept(state, { woke: true, reason: "lease_expired" });
  }
  if (!state.lease && now >= state.deadlineAt) {
    state.status = "partial";
    appendEvent(state, "partial", now, { reason: "budget" });
    return accept(state, { woke: true, reason: "budget" });
  }
  return accept(state, { woke: false });
}
