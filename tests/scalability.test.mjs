// Cross-isolate coordinator core + client adapter, task fairness/parallelism.
// Pure/mocked: no network, no Cloudflare account. Real DO/Queue behavior
// still requires staging (see docs/scalability.md).
import test from "node:test";
import assert from "node:assert/strict";
import {
  createCoordinatorState, coordinatorAcquire, coordinatorPoll,
  coordinatorCancel, coordinatorRenew, coordinatorRelease,
  coordinatorReport, coordinatorSnapshot, nextCoordinatorAlarm,
} from "../coordinator-worker/src/core.js";
import { acquireProviderSlot } from "../functions/_providers/slots.js";
import { runTick, selectFairCandidates } from "../tasks-worker/src/index.js";

const T0 = 1_700_000_000_000;
const lim = { maxConcurrent: 2, maxConcurrentPerUser: 1, maxQueue: 4,
  maxQueuePerUser: 2, leaseMs: 10_000, queueTimeoutMs: 8_000 };
const acq = (s, ticketId, bucket, now = T0, extra = {}) =>
  coordinatorAcquire(s, { ticketId, bucket, ...lim, ...extra }, now);

test("coordinator grants up to cap, queues beyond, fair by fewest active", () => {
  let r = acq(createCoordinatorState(), "ticket-a", "u1");
  assert.equal(r.result.status, "granted");
  r = acq(r.state, "ticket-b", "u1");
  assert.equal(r.result.status, "queued"); // per-user concurrent cap 1
  r = acq(r.state, "ticket-c", "u2");
  assert.equal(r.result.status, "granted"); // u2 not blocked by u1 queue head
  r = acq(r.state, "ticket-d", "u3");
  assert.equal(r.result.status, "queued"); // global cap reached
  r = coordinatorRelease(r.state,
    { leaseId: "lease-ticket-a", outcome: { ok: true } }, T0 + 100);
  assert.equal(coordinatorSnapshot(r.state, T0 + 100).result.queue.active, 2);
  const b = coordinatorPoll(r.state, { ticketId: "ticket-b" }, T0 + 101);
  assert.equal(b.result.status, "granted"); // oldest waiter, 0 active
  const d = coordinatorPoll(b.state, { ticketId: "ticket-d" }, T0 + 101);
  assert.equal(d.result.status, "queued");
});

test("coordinator queue caps, duplicate ticket, cancel, expiry, renew", () => {
  const one = { maxConcurrent: 1, maxQueue: 2, maxQueuePerUser: 1 };
  let r = acq(createCoordinatorState(), "ticket-a", "u1", T0, one);
  assert.equal(r.result.status, "granted");
  const dup = acq(r.state, "ticket-a", "u1", T0, one);
  assert.equal(dup.result.status, "granted"); // idempotent re-acquire
  r = acq(dup.state, "ticket-b", "u2", T0, one);
  assert.equal(r.result.status, "queued");
  r = acq(r.state, "ticket-b2", "u2", T0, one);
  assert.equal(r.result.status, "busy"); // per-user queue cap
  r = acq(r.state, "ticket-c", "u3", T0, one);
  assert.equal(r.result.status, "queued");
  r = acq(r.state, "ticket-d", "u4", T0, one);
  assert.equal(r.result.status, "busy"); // queue full
  r = coordinatorCancel(r.state, { ticketId: "ticket-b" }, T0 + 10);
  assert.equal(coordinatorSnapshot(r.state, T0 + 10).result.queue.queued, 1);
  r = coordinatorRenew(r.state,
    { leaseId: "lease-ticket-a", leaseMs: 10_000 }, T0 + 9_000);
  assert.equal(r.result.status, "renewed");
  assert.ok(nextCoordinatorAlarm(r.state, T0 + 9_000) > T0 + 9_000);
  // Ticket c expired while waiting (queue timeout + grace): never granted late.
  const late = coordinatorPoll(r.state, { ticketId: "ticket-c" }, T0 + 25_000);
  assert.equal(late.result.status, "expired");
  assert.equal(coordinatorSnapshot(late.state, T0 + 25_000).result.queue.active, 0);
});

test("coordinator circuit opens on failures and retry-after, then recovers", () => {
  let s = createCoordinatorState();
  for (let i = 0; i < 3; i++) {
    s = coordinatorReport(s,
      { outcome: { ok: false, code: "provider_error" } }, T0 + i).state;
  }
  let r = acq(s, "ticket-x", "u1", T0 + 10);
  assert.equal(r.result.status, "circuit_open");
  assert.ok(r.result.retryAfterSeconds > 0);
  r = acq(r.state, "ticket-x", "u1", T0 + 61_000);
  assert.equal(r.result.status, "granted"); // cooldown elapsed
  r = coordinatorRelease(r.state, { leaseId: "lease-ticket-x",
    outcome: { ok: false, code: "provider_rate_limited",
      retryAfterSeconds: 120 } }, T0 + 62_000);
  r = acq(r.state, "ticket-y", "u2", T0 + 63_000);
  assert.equal(r.result.status, "circuit_open"); // explicit Retry-After wins
});

function mockCoordinatorBinding() {
  let state = createCoordinatorState();
  const stub = {
    async fetch(url, init) {
      const body = JSON.parse(init.body || "{}");
      const path = new URL(url).pathname;
      const now = Date.now();
      let out;
      if (path === "/acquire") out = coordinatorAcquire(state, body, now);
      else if (path === "/poll") out = coordinatorPoll(state, body, now);
      else if (path === "/cancel") out = coordinatorCancel(state, body, now);
      else if (path === "/renew") out = coordinatorRenew(state, body, now);
      else if (path === "/release") out = coordinatorRelease(state, body, now);
      else if (path === "/report") out = coordinatorReport(state, body, now);
      else if (path === "/snapshot") out = coordinatorSnapshot(state, now);
      else return new Response("{}", { status: 404 });
      state = out.state;
      return Response.json(out.result);
    },
  };
  return { idFromName: (n) => n, get: () => stub };
}

test("slots client: coordinated grant, queue wait, release reports outcome", async () => {
  const env = { FTEEN_PROVIDER_COORDINATOR: mockCoordinatorBinding(),
    ALWAKIL_PROVIDER_CONCURRENCY: "1" };
  const first = await acquireProviderSlot("groq", "m", { env, userKey: "u1" });
  assert.equal(first.coordinated, true);
  let secondGranted = false;
  const secondP = acquireProviderSlot("groq", "m", { env, userKey: "u2" })
    .then((rel) => { secondGranted = true; return rel; });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(secondGranted, false); // global cap 1 held across "isolates"
  first.report({ ok: true });
  first();
  const second = await secondP;
  assert.equal(secondGranted, true);
  second();
});

test("slots client: coordinator outage sheds busy unless local fallback opted in", async () => {
  const broken = { idFromName: (n) => n,
    get: () => ({ fetch: async () => { throw new Error("down"); } }) };
  await assert.rejects(
    acquireProviderSlot("groq", "m2",
      { env: { FTEEN_PROVIDER_COORDINATOR: broken } }),
    (e) => e.code === "provider_busy");
  const rel = await acquireProviderSlot("groq", "m3", { env: {
    FTEEN_PROVIDER_COORDINATOR: broken,
    FTEEN_PROVIDER_COORDINATOR_FALLBACK_LOCAL: "1",
  } });
  rel();
});

test("task selection round-robins users and stays work-conserving", () => {
  const mk = (user, id) => ({ key: `task:${user}:${id}` });
  const cands = [mk("a", "t1"), mk("a", "t2"), mk("a", "t3"),
    mk("b", "t4"), mk("c", "t5")];
  assert.deepEqual(
    selectFairCandidates(cands, { maxTasksPerTick: 3 }).map((c) => c.key),
    ["task:a:t1", "task:b:t4", "task:c:t5"]); // one each before a's second
  assert.deepEqual(
    selectFairCandidates(cands.slice(0, 3), { maxTasksPerTick: 3 })
      .map((c) => c.key),
    ["task:a:t1", "task:a:t2", "task:a:t3"]); // no idle slots
});

test("tasks worker runs selected tasks in bounded parallel", async () => {
  const store = new Map();
  const iso = (ms) => new Date(ms).toISOString();
  for (let i = 0; i < 4; i++) {
    store.set(`task:user-${i}:t${i}`, JSON.stringify({
      id: `t${i}`, guestId: `user-${i}`,
      objective: "Research and write", status: "pending",
      plan: [{ id: "s1", label: "Work", status: "pending" }],
      currentStep: 0, createdAt: iso(T0), updatedAt: iso(T0),
    }));
  }
  const kv = {
    async list({ prefix = "", cursor } = {}) {
      const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = names.slice(start, start + 100);
      const next = start + page.length;
      return { keys: page.map((name) => ({ name })),
        list_complete: next >= names.length,
        cursor: next < names.length ? String(next) : undefined };
    },
    async get(k) { return store.get(k) ?? null; },
    async put(k, v) { store.set(k, v); },
    async delete(k) { store.delete(k); },
  };
  let inFlight = 0, maxInFlight = 0;
  const fetchImpl = async () => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 40));
    inFlight--;
    return { ok: true, status: 200,
      json: async () => ({ text: "done step" }) };
  };
  const summary = await runTick({ kv, fetchImpl, now: T0 + 1000,
    config: { maxTasksPerTick: 4, maxConcurrentTasks: 4 } });
  assert.equal(summary.executed, 4);
  assert.ok(maxInFlight > 1, `expected parallelism, saw ${maxInFlight}`);
  assert.ok(maxInFlight <= 4);
});

test("queued ticket is not granted when release opens the circuit", () => {
  const one = { maxConcurrent: 1 };
  let r = acq(createCoordinatorState(), "ticket-a", "u1", T0, one);
  r = acq(r.state, "ticket-b", "u2", T0, one);
  assert.equal(r.result.status, "queued");
  r = coordinatorRelease(r.state, { leaseId: "lease-ticket-a",
    outcome: { ok: false, code: "provider_rate_limited",
      retryAfterSeconds: 120 } }, T0 + 100);
  const b = coordinatorPoll(r.state, { ticketId: "ticket-b" }, T0 + 200);
  assert.notEqual(b.result.status, "granted"); // circuit-aware pump
});

test("half-open grants exactly one probe; stale success cannot close circuit", () => {
  let s = createCoordinatorState();
  let r = acq(s, "ticket-a", "u1", T0); s = r.state;
  r = coordinatorRelease(s, { leaseId: "lease-ticket-a",
    outcome: { ok: false, code: "provider_rate_limited",
      retryAfterSeconds: 60 } }, T0); s = r.state;
  // Stale success (no probe lease) does not clear the open circuit.
  s = coordinatorReport(s, { outcome: { ok: true } }, T0 + 1000).state;
  r = acq(s, "ticket-b", "u2", T0 + 2000);
  assert.equal(r.result.status, "circuit_open");
  // After cooldown: one probe only, second waiter stays queued.
  r = acq(r.state, "ticket-b", "u2", T0 + 61_000);
  assert.equal(r.result.status, "granted");
  r = acq(r.state, "ticket-c", "u3", T0 + 61_000);
  assert.equal(r.result.status, "queued");
  // Probe success closes circuit and pumps the waiter.
  r = coordinatorRelease(r.state, { leaseId: "lease-ticket-b",
    outcome: { ok: true } }, T0 + 62_000);
  const c = coordinatorPoll(r.state, { ticketId: "ticket-c" }, T0 + 62_001);
  assert.equal(c.result.status, "granted");
});

test("caller cannot raise route limits after initialization", () => {
  let r = acq(createCoordinatorState(), "ticket-a", "u1", T0,
    { maxConcurrent: 1 });
  r = acq(r.state, "ticket-b", "u2", T0, { maxConcurrent: 32 });
  assert.equal(r.result.status, "queued"); // cap stays 1
  assert.equal(
    coordinatorSnapshot(r.state, T0).result.queue.maxConcurrent, 1);
});
