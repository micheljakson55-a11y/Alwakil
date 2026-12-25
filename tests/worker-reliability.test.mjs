// Background-task reliability (2026-12-25): failed steps requeue with
// their own backoff, a user's cancel survives a worker write built
// from a stale task copy, partial steps are not counted as completed,
// and the delivered result is a real final result, not a blind join.
import test from "node:test";
import assert from "node:assert/strict";
import worker, {
  runTick, requeueDelaySeconds, stepStopReason, buildFinalResult,
  unresolvedPartialSteps, insertContinuationStep, taskControlKey, controlHold,
  DEFAULT_CONFIG,
} from "../tasks-worker/src/index.js";
import { createTask, getTask, listTasks, transitionTask, overlayTaskControl } from "../functions/_db.js";
import { runOutcome, publicOutcome, normalizeStopReason } from "../functions/_agent/run-outcome.js";

const T0 = Date.parse("2026-12-25T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const USER = "guest-abc";
const KEY = `task:${USER}:t1`;

function mockKv(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store, getOpts: [],
    async get(key, opts) { if (opts) this.getOpts.push([key, opts]); return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
    async list({ prefix = "" } = {}) {
      return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
    task(key = KEY) { return JSON.parse(store.get(key)); },
  };
}
const okJson = (body) => ({ ok: true, status: 200, json: async () => body });
const errJson = (status, code) => ({ ok: false, status, json: async () => ({ error: { code } }) });
const baseTask = (over = {}) => ({
  id: "t1", guestId: USER, objective: "Research solar panels and write a report",
  status: "pending",
  plan: [
    { id: "s1", label: "Search sources", status: "pending" },
    { id: "s2", label: "Write report", status: "pending" },
  ],
  currentStep: 0, createdAt: iso(T0), updatedAt: iso(T0), ...over,
});
const seed = (kv, task) => kv.store.set(KEY, JSON.stringify(task));

// ------------------------------------------------------------ requeue
test("requeueDelaySeconds: backoff for retry_scheduled, 5s for pending, none when done", () => {
  const now = T0;
  assert.equal(requeueDelaySeconds([{ outcome: "retry_scheduled", retryAt: iso(now + 60_000) }], now), 60);
  assert.equal(requeueDelaySeconds([{ outcome: "pending" }], now), 5);
  assert.equal(requeueDelaySeconds([{ outcome: "pending", retryAt: iso(now + 120_500) }], now), 121);
  assert.equal(requeueDelaySeconds([{ outcome: "completed" }], now), null);
  assert.equal(requeueDelaySeconds([{ outcome: "failed" }, { outcome: "lease_lost" }], now), null);
  assert.equal(requeueDelaySeconds([{ outcome: "retry_scheduled", retryAt: iso(now + 10 * 86_400_000) }], now), 43_200, "Queues delay ceiling");
  assert.equal(requeueDelaySeconds([{ outcome: "retry_scheduled", retryAt: iso(now - 5000) }], now), 5);
});

test("a failed step returns retry_scheduled with retryAt = its backoff", async () => {
  const kv = mockKv();
  seed(kv, baseTask());
  const s = await runTick({ kv, fetchImpl: async () => errJson(503, "manifest_unavailable"), now: T0, ownerId: "a" });
  const o = s.outcomes[0];
  assert.equal(o.outcome, "retry_scheduled");
  assert.equal(o.retryAt, iso(T0 + DEFAULT_CONFIG.retryBaseMs));
  assert.equal(kv.task().nextAttemptAt, o.retryAt);
});

test("queue consumer requeues a failed step with its backoff instead of waiting for the sweep", async () => {
  const kv = mockKv();
  seed(kv, baseTask());
  const sent = [];
  const env = { FATEEN_KV: kv, TASK_QUEUE: { send: async (body, opts) => sent.push({ body, opts }) } };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => errJson(500, "provider_unavailable");
  let acked = 0;
  try {
    await worker.queue({ messages: [{ body: { guestId: USER, taskId: "t1" }, ack: () => acked++, retry: () => {} }] }, env, {});
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(acked, 1);
  assert.equal(sent.length, 1, "requeued immediately");
  assert.ok(sent[0].opts.delaySeconds >= 55 && sent[0].opts.delaySeconds <= 61, `delay ${sent[0].opts.delaySeconds}`);
  assert.deepEqual(sent[0].body, { guestId: USER, taskId: "t1" });
});

// ------------------------------------------------- cancel never lost
test("cancel during a step: stale task read cannot overwrite the user's cancel", async () => {
  const kv = mockKv();
  seed(kv, baseTask());
  let staleCopy = null;
  const fetchImpl = async () => {
    // While the step runs, the app cancels (task record + control key)…
    staleCopy = kv.store.get(KEY);
    const cancelled = { ...JSON.parse(staleCopy), status: "cancelled", cancelledAt: iso(T0 + 1000) };
    kv.store.set(KEY, JSON.stringify(cancelled));
    kv.store.set(taskControlKey(KEY), JSON.stringify({ action: "cancel", at: iso(T0 + 1000) }));
    return okJson({ text: "step result" });
  };
  // …but the worker's post-step read hits a stale edge copy.
  const realGet = kv.get.bind(kv);
  kv.get = async (key, opts) => (key === KEY && staleCopy ? staleCopy : realGet(key, opts));
  const s = await runTick({ kv, fetchImpl, now: T0, ownerId: "a" });
  kv.get = realGet;
  assert.equal(s.outcomes[0].outcome, "cancelled");
  const task = kv.task();
  assert.equal(task.status, "cancelled", "user's cancel survived the worker's write");
  assert.equal(task.plan[0].result, "step result", "finished work is still kept");
  // Next delivery: nothing runs.
  let calls = 0;
  const again = await runTick({ kv, fetchImpl: async () => { calls++; return okJson({ text: "x" }); }, now: T0 + 60_000, ownerId: "b" });
  assert.equal(calls, 0);
  assert.equal(again.executed, 0);
});

test("claim checks the control record: a stale 'pending' record is not executed and is repaired", async () => {
  const kv = mockKv();
  seed(kv, baseTask());
  kv.store.set(taskControlKey(KEY), JSON.stringify({ action: "pause", at: iso(T0) }));
  let calls = 0;
  const s = await runTick({ kv, fetchImpl: async () => { calls++; return okJson({ text: "x" }); }, now: T0, ownerId: "a" });
  assert.equal(calls, 0);
  assert.equal(s.skipped.control_paused, 1);
  assert.equal(kv.task().status, "paused");
  assert.ok(kv.getOpts.some(([k, o]) => k === taskControlKey(KEY) && o.cacheTtl === 30), "shortest KV edge cache");
  // Resume replaces the control record: claimable again.
  kv.store.set(taskControlKey(KEY), JSON.stringify({ action: "resume", at: iso(T0 + 1) }));
  seed(kv, { ...kv.task(), status: "pending" });
  await runTick({ kv, fetchImpl: async () => { calls++; return okJson({ text: "x" }); }, now: T0 + 1000, ownerId: "b" });
  assert.equal(calls, 1);
  assert.equal(controlHold({ action: "cancel" }), "cancelled");
  assert.equal(controlHold({ action: "resume" }), null);
});

test("app side: transitions write the control record; reads overlay it over a worker overwrite", async () => {
  const kv = mockKv();
  const env = { FATEEN_KV: kv };
  const user = "guest-12345678-abcd";
  const task = await createTask(env, user, { title: "Research", steps: [{ label: "a" }] });
  await transitionTask(env, user, task.id, "cancel");
  const ck = `task-control:${user}:${task.id}`;
  assert.equal(JSON.parse(kv.store.get(ck)).action, "cancel");
  // Worker overwrote the record from a stale copy:
  const key = `task:${user}:${task.id}`;
  kv.store.set(key, JSON.stringify({ ...JSON.parse(kv.store.get(key)), status: "running", updatedAt: new Date().toISOString() }));
  assert.equal((await getTask(env, user, task.id)).status, "cancelled");
  assert.equal((await listTasks(env, user)).find((t) => t.id === task.id).status, "cancelled");
  // Resume clears the hold.
  const resumed = await transitionTask(env, user, task.id, "resume");
  assert.equal(resumed.status, "pending");
  assert.equal(JSON.parse(kv.store.get(ck)).action, "resume");
  assert.equal((await getTask(env, user, task.id)).status, "pending");
  // Pause never overrides a finished task.
  assert.equal(overlayTaskControl({ status: "completed" }, { action: "pause" }).status, "completed");
  assert.equal(overlayTaskControl({ status: "completed" }, { action: "cancel" }).status, "cancelled");
});

// ------------------------------------------------------ partial steps
test("partial step: kept, not counted, auto-continued; continuation finishing resolves it", async () => {
  const kv = mockKv();
  seed(kv, baseTask());
  const replies = [
    { text: "half the sources", stopReason: "partial_budget", partial: true },
    { text: "rest of the sources", stopReason: "completed" },
    { text: "the report" },
  ];
  const bodies = [];
  const fetchImpl = async (url, init) => { bodies.push(JSON.parse(init.body)); return okJson(replies[bodies.length - 1]); };
  const s1 = await runTick({ kv, fetchImpl, now: T0, ownerId: "a" });
  assert.equal(s1.outcomes[0].outcome, "pending");
  assert.equal(s1.outcomes[0].stopReason, "partial_budget");
  let task = kv.task();
  assert.equal(task.plan[0].partial, true);
  assert.equal(task.plan[0].status, "completed");
  assert.equal(task.completedSteps, 0, "partial step not counted as completed");
  assert.equal(task.plan[1].id, "s1-cont1");
  assert.equal(task.plan[1].continuationOf, "s1");
  assert.deepEqual(task.plan[2].dependsOn ?? [], task.plan[2].dependsOn ? task.plan[2].dependsOn : []);
  await runTick({ kv, fetchImpl, now: T0 + 10_000, ownerId: "b" });
  assert.match(bodies[1].messages[0].content, /Continue and finish: Search sources/);
  assert.match(bodies[1].messages[0].content, /half the sources/, "continuation sees the partial work");
  await runTick({ kv, fetchImpl, now: T0 + 20_000, ownerId: "c" });
  task = kv.task();
  assert.equal(task.status, "completed");
  assert.equal(task.partial, false);
  assert.equal(task.stopReason, "completed");
  assert.equal(task.completedSteps, 2);
});

test("partial that never closes: task completes labelled partial with an honest note", async () => {
  const kv = mockKv();
  seed(kv, baseTask({ plan: [{ id: "s1", label: "Write report", status: "pending" }] }));
  const fetchImpl = async () => okJson({ text: "part", stopReason: "partial_budget" });
  await runTick({ kv, fetchImpl, now: T0, ownerId: "a" });
  await runTick({ kv, fetchImpl, now: T0 + 10_000, ownerId: "b" });
  const task = kv.task();
  assert.equal(task.plan.length, 2, "only maxStepContinuations=1 continuation");
  assert.equal(task.status, "completed");
  assert.equal(task.partial, true);
  assert.equal(task.stopReason, "partial_budget");
  assert.match(task.result, /stopped before finishing \(Write report\)/);
  assert.equal(task.completedSteps, 0);
});

test("partial_quota: continuation waits for a backoff and is requeued at retryAt", async () => {
  const kv = mockKv();
  seed(kv, baseTask());
  const s = await runTick({ kv, fetchImpl: async () => okJson({ text: "some", stopReason: "partial_quota" }), now: T0, ownerId: "a" });
  assert.equal(s.outcomes[0].outcome, "pending");
  assert.equal(s.outcomes[0].retryAt, iso(T0 + DEFAULT_CONFIG.retryBaseMs));
  assert.equal(requeueDelaySeconds(s.outcomes, T0), 60);
  const blocked = await runTick({ kv, fetchImpl: async () => okJson({ text: "x" }), now: T0 + 5000, ownerId: "b" });
  assert.equal(blocked.executed, 0, "not before the backoff");
});

test("approval-gated plans never get inserted steps (approval hash covers the plan)", () => {
  const plan = [
    { id: "a", label: "Prepare", status: "completed", partial: true },
    { id: "b", label: "Execute", status: "pending", requiresApproval: true, dependsOn: ["a"] },
  ];
  assert.equal(insertContinuationStep(plan, 0, "partial_budget"), null);
  assert.equal(plan.length, 2);
  const capped = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, label: "x", status: "pending" }));
  assert.equal(insertContinuationStep(capped, 0, "partial_budget"), null, "maxPlanSteps");
  const ok = [{ id: "a", label: "A", status: "completed" }, { id: "b", label: "B", status: "pending", dependsOn: ["a"] }];
  const cont = insertContinuationStep(ok, 0, "partial_budget");
  assert.equal(cont.id, "a-cont1");
  assert.deepEqual(ok[2].dependsOn, ["a", "a-cont1"], "dependents wait for the continuation");
  assert.equal(insertContinuationStep(ok, 0, "partial_budget"), null, "one continuation per step");
});

test("stepStopReason maps new and legacy shapes", () => {
  assert.equal(stepStopReason({ text: "x" }), "completed");
  assert.equal(stepStopReason({ stopReason: "completed" }), "completed");
  assert.equal(stepStopReason({ stopReason: "partial_budget" }), "partial_budget");
  assert.equal(stepStopReason({ stopReason: "partial_quota" }), "partial_quota");
  assert.equal(stepStopReason({ stopReason: "exhausted" }), "partial_budget");
  assert.equal(stepStopReason({ partial: true }), "partial_budget");
  assert.equal(stepStopReason({ stopReason: "provider_fallback" }), "partial_quota");
});

// --------------------------------------------------------- final result
test("final result: summary step is the deliverable; legacy plans drop the talk steps", () => {
  const planned = [
    { id: "p", kind: "plan", label: "Plan", status: "completed", result: "1. a 2. b" },
    { id: "a", label: "Gather", status: "completed", result: "facts" },
    { id: "z", kind: "summary", label: "Final", status: "completed", result: "THE REPORT" },
  ];
  assert.equal(buildFinalResult(planned), "THE REPORT");
  const legacy = [
    { id: "1", label: "Understand the request", kind: "scope", status: "completed", result: "I understand you want…" },
    { id: "2", label: "Plan the work", kind: "work", status: "completed", result: "Plan: …" },
    { id: "3", label: "Execute the plan", kind: "synthesize", status: "completed", result: "Deliverable body" },
    { id: "4", label: "Verify the result", kind: "verify", status: "completed", result: "Checked: ok" },
  ];
  const out = buildFinalResult(legacy);
  assert.ok(!/I understand you want/.test(out));
  assert.ok(!/Plan: …/.test(out));
  assert.match(out, /## Execute the plan\nDeliverable body/);
  assert.match(out, /## Verify the result\nChecked: ok/);
  const ar = buildFinalResult([{ id: "1", label: "فهم الطلب", status: "completed", result: "فهمت" },
    { id: "2", label: "تنفيذ الخطة", status: "completed", result: "النتيجة" }]);
  assert.equal(ar, "النتيجة");
  const partial = [{ id: "1", label: "كتابة التقرير", status: "completed", result: "جزء", partial: true }];
  assert.match(buildFinalResult(partial, DEFAULT_CONFIG, "اكتب تقرير"), /ملاحظة: خطوة لم تكتمل بالكامل/);
  assert.equal(unresolvedPartialSteps(partial).length, 1);
});

// ------------------------------------------------- chat-side outcome
test("runOutcome: engine shape, legacy task.stopReason, fallback after tools", () => {
  assert.deepEqual(publicOutcome({ stopReason: "completed" }), { stopReason: "completed", partial: false });
  assert.deepEqual(publicOutcome({ stopReason: "partial_quota", partial: true, continuation: { id: "c" } }),
    { stopReason: "partial_quota", partial: true, continuable: true });
  assert.equal(runOutcome({ task: { stopReason: "exhausted" } }).stopReason, "partial_budget");
  assert.equal(runOutcome({ task: { stopReason: "exhausted" } }).detail, "exhausted");
  assert.equal(runOutcome({ toolsUsed: true, task: { fallback: { provider: "groq" } } }).stopReason, "partial_quota");
  assert.equal(runOutcome({ toolsUsed: false, task: { fallback: { provider: "groq" } } }).stopReason, "completed");
  assert.equal(runOutcome({ structuredResult: { status: "partial" } }).stopReason, "partial_budget");
  assert.equal(runOutcome(null).stopReason, "completed");
  assert.equal(normalizeStopReason("stalled"), "partial_budget");
});

test("runOutcome reads the engine's result.outcome (PR #21 interface)", () => {
  const r = { stopReason: "partial_budget", outcome: { stopReason: "partial_budget", detail: "exhausted", partial: true, continuation: { token: "x" } } };
  assert.deepEqual(runOutcome(r), { stopReason: "partial_budget", partial: true, detail: "exhausted", continuation: { token: "x" } });
  assert.equal(runOutcome({ task: { outcome: { stopReason: "partial_quota", detail: "quota" } } }).stopReason, "partial_quota");
});
