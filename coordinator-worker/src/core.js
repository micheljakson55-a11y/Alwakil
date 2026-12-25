// Pure provider-coordination state machine. One Durable Object instance
// owns one provider+model route, so every Pages isolate contends on the
// same leases, queue, fairness buckets, circuit, and outcome counters.
// State is JSON-serializable and contains no prompts, secrets, or raw
// user ids (callers send an already-hashed fairness bucket).

const clamp = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n)
    ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
};
const cleanId = (value) => typeof value === "string" &&
  /^[A-Za-z0-9_-]{8,128}$/.test(value) ? value : null;
const cleanBucket = (value) => typeof value === "string" &&
  /^[A-Za-z0-9:_-]{1,80}$/.test(value) ? value : "anon:shared";

export function createCoordinatorState() {
  return {
    version: 1,
    seq: 0,
    limits: { maxConcurrent: 2, maxConcurrentPerUser: 1, maxQueue: 16, maxQueuePerUser: 4 },
    leases: {},       // leaseId -> {bucket, expiresAt, grantedAt}
    tickets: {},      // ticketId -> {bucket, seq, createdAt, lastSeenAt, expiresAt, leaseId?}
    circuit: { failures: 0, openUntil: 0, code: null, limitKind: null,
      halfOpen: false, probeLeaseId: null },
    limitsVersion: 0,
    outcomes: {
      attempts: 0, successes: 0, failures: 0, quotaFailures: 0,
      busySheds: 0, circuitSkips: 0, lastSuccessAt: null,
      lastFailureAt: null, lastRetryAfterSeconds: null,
    },
  };
}

function normalize(state) {
  const base = createCoordinatorState();
  if (!state || typeof state !== "object") return base;
  return {
    ...base, ...state,
    limits: { ...base.limits, ...(state.limits || {}) },
    leases: state.leases && typeof state.leases === "object" ? state.leases : {},
    tickets: state.tickets && typeof state.tickets === "object" ? state.tickets : {},
    circuit: { ...base.circuit, ...(state.circuit || {}) },
    outcomes: { ...base.outcomes, ...(state.outcomes || {}) },
  };
}

function activeByBucket(state) {
  const counts = new Map();
  for (const lease of Object.values(state.leases)) {
    counts.set(lease.bucket, (counts.get(lease.bucket) || 0) + 1);
  }
  return counts;
}

export function pruneCoordinatorState(rawState, now = Date.now()) {
  const state = normalize(rawState);
  let changed = false;
  for (const [id, lease] of Object.entries(state.leases)) {
    if (!lease || lease.expiresAt <= now) { delete state.leases[id]; changed = true; }
  }
  for (const [id, ticket] of Object.entries(state.tickets)) {
    const leaseAlive = ticket?.leaseId && state.leases[ticket.leaseId];
    if (!ticket || (!leaseAlive &&
        (ticket.expiresAt <= now || ticket.lastSeenAt < now - 20_000))) {
      delete state.tickets[id]; changed = true;
    }
  }
  if (state.circuit.openUntil && state.circuit.openUntil <= now) {
    // Cooldown elapsed: half-open. Exactly one probe lease may test
    // the provider; full concurrency resumes only on probe success.
    state.circuit.openUntil = 0;
    state.circuit.halfOpen = true;
    state.circuit.probeLeaseId = null;
    changed = true;
  }
  if (state.circuit.halfOpen && state.circuit.probeLeaseId &&
      !state.leases[state.circuit.probeLeaseId]) {
    state.circuit.probeLeaseId = null; changed = true;
  }
  return { state, changed };
}

function pump(state, now, leaseMs) {
  const granted = [];
  // Open circuit grants nothing — including tickets queued before it
  // opened. Half-open grants exactly one probe.
  if (state.circuit.openUntil > now) return granted;
  if (state.circuit.halfOpen && state.circuit.probeLeaseId &&
      state.leases[state.circuit.probeLeaseId]) return granted;
  while (Object.keys(state.leases).length < state.limits.maxConcurrent) {
    const active = activeByBucket(state);
    const waiting = Object.entries(state.tickets)
      .filter(([, t]) => !t.leaseId)
      .sort((a, b) => {
        const byActive = (active.get(a[1].bucket) || 0) -
          (active.get(b[1].bucket) || 0);
        return byActive || a[1].seq - b[1].seq;
      });
    const next = waiting.find(([, t]) =>
      (active.get(t.bucket) || 0) < state.limits.maxConcurrentPerUser);
    if (!next) break;
    const [ticketId, ticket] = next;
    const leaseId = `lease-${ticketId}`;
    state.leases[leaseId] = {
      bucket: ticket.bucket, grantedAt: now, expiresAt: now + leaseMs,
    };
    ticket.leaseId = leaseId;
    ticket.lastSeenAt = now;
    granted.push(ticketId);
    if (state.circuit.halfOpen) {
      state.circuit.probeLeaseId = leaseId;
      break;
    }
  }
  return granted;
}

function ticketView(state, ticketId, now) {
  const ticket = state.tickets[ticketId];
  if (!ticket) return { status: "expired" };
  if (ticket.leaseId && state.leases[ticket.leaseId]) {
    return {
      status: "granted", ticketId, leaseId: ticket.leaseId,
      leaseExpiresAt: state.leases[ticket.leaseId].expiresAt,
    };
  }
  const waiting = Object.values(state.tickets)
    .filter((t) => !t.leaseId).sort((a, b) => a.seq - b.seq);
  return {
    status: "queued", ticketId,
    position: waiting.findIndex((t) => t.seq === ticket.seq) + 1,
    queued: waiting.length,
    expiresAt: ticket.expiresAt,
    retryAfterMs: 200,
    now,
  };
}

export function coordinatorAcquire(rawState, input = {}, now = Date.now()) {
  const { state } = pruneCoordinatorState(rawState, now);
  // Limits are authoritative route config, not caller input: the
  // first acquire initializes them; afterwards only a higher
  // limitsVersion (deploy/admin config) may change them. A paid
  // caller can never raise a free route's cap, or vice versa.
  const version = clamp(input.limitsVersion, 0, 0, 1_000_000);
  if (state.seq === 0 && !Object.keys(state.tickets).length ||
      version > (state.limitsVersion || 0)) {
    state.limits = {
      maxConcurrent: clamp(input.maxConcurrent, state.limits.maxConcurrent, 1, 32),
      maxConcurrentPerUser: clamp(input.maxConcurrentPerUser,
        state.limits.maxConcurrentPerUser, 1, 8),
      maxQueue: clamp(input.maxQueue, state.limits.maxQueue, 0, 256),
      maxQueuePerUser: clamp(input.maxQueuePerUser,
        state.limits.maxQueuePerUser, 0, 32),
    };
    if (version > 0) state.limitsVersion = version;
  }
  const ticketId = cleanId(input.ticketId);
  if (!ticketId) return { state, changed: true, result: { status: "invalid" } };
  const existing = state.tickets[ticketId];
  if (existing) {
    existing.lastSeenAt = now;
    pump(state, now, clamp(input.leaseMs, 120_000, 5_000, 600_000));
    return { state, changed: true, result: ticketView(state, ticketId, now) };
  }
  if (state.circuit.openUntil > now) {
    state.outcomes.circuitSkips += 1;
    return { state, changed: true, result: {
      status: "circuit_open",
      retryAfterSeconds: Math.ceil((state.circuit.openUntil - now) / 1000),
      code: state.circuit.code, limitKind: state.circuit.limitKind,
    } };
  }
  const bucket = cleanBucket(input.bucket);
  const waiting = Object.values(state.tickets).filter((t) => !t.leaseId);
  const active = activeByBucket(state);
  const canGrantNow = Object.keys(state.leases).length < state.limits.maxConcurrent &&
    (active.get(bucket) || 0) < state.limits.maxConcurrentPerUser &&
    waiting.length === 0;
  if (!canGrantNow &&
      (waiting.length >= state.limits.maxQueue ||
       waiting.filter((t) => t.bucket === bucket).length >=
         state.limits.maxQueuePerUser)) {
    state.outcomes.busySheds += 1;
    return { state, changed: true, result: { status: "busy" } };
  }
  const queueTimeoutMs = clamp(input.queueTimeoutMs, 8_000, 0, 60_000);
  state.tickets[ticketId] = {
    bucket, seq: state.seq++, createdAt: now, lastSeenAt: now,
    expiresAt: now + Math.max(queueTimeoutMs, 1_000) + 5_000,
  };
  state.outcomes.attempts += 1;
  pump(state, now, clamp(input.leaseMs, 120_000, 5_000, 600_000));
  return { state, changed: true, result: ticketView(state, ticketId, now) };
}

export function coordinatorPoll(rawState, input = {}, now = Date.now()) {
  const { state } = pruneCoordinatorState(rawState, now);
  const ticketId = cleanId(input.ticketId);
  if (!ticketId || !state.tickets[ticketId]) {
    return { state, changed: true, result: { status: "expired" } };
  }
  state.tickets[ticketId].lastSeenAt = now;
  pump(state, now, clamp(input.leaseMs, 120_000, 5_000, 600_000));
  return { state, changed: true, result: ticketView(state, ticketId, now) };
}

export function coordinatorCancel(rawState, input = {}, now = Date.now()) {
  const { state } = pruneCoordinatorState(rawState, now);
  const ticketId = cleanId(input.ticketId);
  const ticket = ticketId && state.tickets[ticketId];
  if (ticket) {
    // Cancel also releases a granted-but-not-started lease, so an
    // abort racing the grant does not orphan the slot for leaseMs.
    if (ticket.leaseId) delete state.leases[ticket.leaseId];
    delete state.tickets[ticketId];
  }
  pump(state, now, 120_000);
  return { state, changed: true, result: { status: "cancelled" } };
}

export function coordinatorRenew(rawState, input = {}, now = Date.now()) {
  const { state } = pruneCoordinatorState(rawState, now);
  const lease = state.leases[input.leaseId];
  if (!lease) return { state, changed: true, result: { status: "expired" } };
  lease.expiresAt = now + clamp(input.leaseMs, 120_000, 5_000, 600_000);
  return { state, changed: true, result: {
    status: "renewed", leaseExpiresAt: lease.expiresAt } };
}

export function coordinatorReport(rawState, input = {}, now = Date.now()) {
  const { state } = pruneCoordinatorState(rawState, now);
  const outcome = input.outcome || {};
  if (outcome.ok === true) {
    state.outcomes.successes += 1;
    state.outcomes.lastSuccessAt = now;
    // A stale success from a lease granted before the circuit opened
    // must not close it; only the half-open probe's success does.
    const isProbe = state.circuit.halfOpen &&
      input.leaseId && input.leaseId === state.circuit.probeLeaseId;
    if (isProbe || (!state.circuit.halfOpen &&
        state.circuit.openUntil <= now)) {
      state.circuit = { failures: 0, openUntil: 0, code: null,
        limitKind: null, halfOpen: false, probeLeaseId: null };
    }
  } else if (outcome.ok === false) {
    state.outcomes.failures += 1;
    state.outcomes.lastFailureAt = now;
    if (outcome.code === "provider_quota_exceeded") {
      state.outcomes.quotaFailures += 1;
    }
    const retry = clamp(outcome.retryAfterSeconds, 0, 0, 86_400);
    if (retry > 0) {
      state.outcomes.lastRetryAfterSeconds = retry;
      state.circuit.openUntil = Math.max(state.circuit.openUntil,
        now + Math.min(retry, 6 * 3600) * 1000);
      state.circuit.failures = 0;
    } else if (state.circuit.halfOpen || ++state.circuit.failures >= 3) {
      // Probe failure reopens immediately.
      state.circuit.openUntil = Math.max(state.circuit.openUntil, now + 60_000);
      state.circuit.failures = 0;
    }
    if (state.circuit.openUntil > now) {
      state.circuit.halfOpen = false;
      state.circuit.probeLeaseId = null;
    }
    state.circuit.code = typeof outcome.code === "string"
      ? outcome.code.slice(0, 80) : null;
    state.circuit.limitKind = typeof outcome.limitKind === "string"
      ? outcome.limitKind.slice(0, 40) : null;
  }
  return { state, changed: true, result: { status: "reported" } };
}

export function coordinatorRelease(rawState, input = {}, now = Date.now()) {
  let { state } = pruneCoordinatorState(rawState, now);
  if (input.outcome) {
    ({ state } = coordinatorReport(state, input, now));
  }
  if (input.leaseId) delete state.leases[input.leaseId];
  for (const [ticketId, ticket] of Object.entries(state.tickets)) {
    if (ticket.leaseId === input.leaseId) delete state.tickets[ticketId];
  }
  pump(state, now, 120_000);
  return { state, changed: true, result: { status: "released" } };
}

export function coordinatorSnapshot(rawState, now = Date.now()) {
  const { state } = pruneCoordinatorState(rawState, now);
  const queued = Object.values(state.tickets).filter((t) => !t.leaseId);
  const users = new Set([
    ...Object.values(state.leases).map((l) => l.bucket),
    ...queued.map((t) => t.bucket),
  ]);
  const circuitOpen = state.circuit.openUntil > now;
  return {
    state,
    result: {
      coordinated: true,
      circuitOpen,
      retryAfterSeconds: circuitOpen
        ? Math.ceil((state.circuit.openUntil - now) / 1000) : null,
      queue: {
        active: Object.keys(state.leases).length,
        queued: queued.length,
        users: users.size,
        maxConcurrent: state.limits.maxConcurrent,
      },
      outcomes: { ...state.outcomes },
      headroom: circuitOpen ? "circuit_open"
        : queued.length && Object.keys(state.leases).length >=
            state.limits.maxConcurrent ? "saturated"
        : queued.length ? "queued" : "available",
    },
  };
}

export function nextCoordinatorAlarm(rawState, now = Date.now()) {
  const { state } = pruneCoordinatorState(rawState, now);
  const times = [
    ...Object.values(state.leases).map((l) => l.expiresAt),
    ...Object.values(state.tickets).filter((t) => !t.leaseId)
      .map((t) => Math.min(t.expiresAt, t.lastSeenAt + 20_000)),
    state.circuit.openUntil,
  ].filter((t) => Number.isFinite(t) && t > now);
  return times.length ? Math.min(...times) : null;
}
