// Model-planned background tasks (Hark #35): task-specific plan
// steps replace the fixed generic plan, planning failure falls back
// instead of failing the task, one replan follows terminal failure,
// and the summary step is the deliverable.
import test from "node:test";
import assert from "node:assert/strict";
import {
  runTick, parsePlannerSteps, applyPlannerSteps, insertReplanStep,
  buildStepMessages, DEFAULT_CONFIG,
} from "../tasks-worker/src/index.js";
import { classifyRequest, planSteps } from "../functions/_agent/unified.js";

const T0 = Date.parse("2026-12-26T00:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const USER = "guest-abc";
const KEY = `task:${USER}:t1`;

function mockKv() {
  const store = new Map();
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
    async list({ prefix = "" } = {}) {
      return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
    task() { return JSON.parse(store.get(KEY)); },
  };
}
const okJson = (body) => ({ ok: true, status: 200, json: async () => body });
const errJson = (status, code) => ({ ok: false, status, json: async () => ({ error: { code } }) });

const plannerTask = (over = {}) => ({
  id: "t1", guestId: USER,
  objective: "ابحث عن أفضل 5 شركات طاقة شمسية في السعودية وقارن أسعارها واكتب تقرير",
  status: "pending",
  plan: planSteps("research", "ar"),
  currentStep: 0, createdAt: iso(T0), updatedAt: iso(T0), ...over,
});
const seed = (kv, task) => kv.store.set(KEY, JSON.stringify(task));

test("plan shape: model planner by default, fixed on request, approval fixed+summary", () => {
  const c = classifyRequest("Research the best laptops, compare prices from several sources, and create a detailed report");
  assert.deepEqual(c.plan.map((s) => s.kind), ["plan", "work", "synthesize", "summary"]);
  assert.equal(c.planDag.valid, true);
  const fixed = classifyRequest({ text: "Research the best laptops, compare prices from several sources, and create a detailed report", planner: "fixed" });
  assert.deepEqual(fixed.plan.map((s) => s.kind), ["scope", "work", "synthesize", "verify"]);
  const gated = classifyRequest("Send an email to Sara about the meeting");
  assert.equal(gated.plan.at(-1).kind, "summary");
  assert.ok(gated.plan.some((s) => s.requiresApproval));
  assert.equal(gated.planDag.valid, true);
});

test("parsePlannerSteps: strict, bounded, deduped; junk returns null", () => {
  assert.equal(parsePlannerSteps("no json here"), null);
  assert.equal(parsePlannerSteps('{"steps":[]}'), null);
  assert.equal(parsePlannerSteps('{"steps":[{"label":""}]}'), null);
  const steps = parsePlannerSteps(
    'Here: {"steps":[{"label":"Gather prices","specialist":"research"},' +
    '{"label":"Gather prices"},{"label":"Compare","specialist":"bogus"}]} done');
  assert.deepEqual(steps, [
    { label: "Gather prices", specialist: "research" },
    { label: "Compare", specialist: "general" },
  ]);
  const many = parsePlannerSteps(JSON.stringify({
    steps: Array.from({ length: 9 }, (_, i) => ({ label: `step ${i}` })),
  }));
  assert.equal(many.length, 6, "capped at 6");
});

test("applyPlannerSteps replaces fallback, summary depends on last derived step", () => {
  const plan = planSteps("research", "en");
  plan[0].status = "completed";
  const inserted = applyPlannerSteps(plan, 0, [
    { label: "Find 5 solar companies", specialist: "research" },
    { label: "Compare their prices", specialist: "analysis" },
  ]);
  assert.deepEqual(plan.map((s) => s.id), ["step-1", "p1", "p2", "step-4"]);
  assert.deepEqual(plan[1].dependsOn, ["step-1"]);
  assert.deepEqual(plan[2].dependsOn, ["p1"]);
  assert.deepEqual(plan[3].dependsOn, ["p2"], "summary waits for derived work");
  assert.equal(inserted.length, 2);
  // Approval plans are never rewritten.
  const gated = planSteps("general", "en", { requiresApproval: true });
  assert.equal(applyPlannerSteps(gated, 0, [{ label: "x", specialist: "general" }]), null);
});

test("plan step runs agent:false and its JSON becomes the plan", async () => {
  const kv = mockKv();
  seed(kv, plannerTask());
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return okJson({ text: '{"steps":[{"label":"جمع شركات الطاقة الشمسية","specialist":"research"},{"label":"مقارنة الأسعار","specialist":"analysis"}]}' });
  };
  const s = await runTick({ kv, fetchImpl, now: T0, ownerId: "a" });
  assert.equal(bodies[0].agent, false, "planning is one cheap no-tool call");
  assert.match(bodies[0].messages[0].content, /ONLY a JSON object/);
  assert.equal(s.outcomes[0].plannedSteps, 2);
  const task = kv.task();
  assert.deepEqual(task.plan.map((x) => x.id), ["step-1", "p1", "p2", "step-4"]);
  assert.equal(task.plan[1].label, "جمع شركات الطاقة الشمسية");
  assert.ok(!task.plan[0].result.includes("{"), "raw planning JSON not checkpointed as work");
});

test("bad planning JSON and planning 5xx both keep the fallback, task continues", async () => {
  for (const fetchImpl of [
    async () => okJson({ text: "I would research things first." }),
    async () => errJson(503, "provider_unavailable"),
  ]) {
    const kv = mockKv();
    seed(kv, plannerTask());
    const s = await runTick({ kv, fetchImpl, now: T0, ownerId: "a" });
    const task = kv.task();
    assert.equal(task.status, "pending", "task not failed by planning");
    assert.equal(task.plan.length, 4, "fallback steps kept");
    assert.equal(task.plan[1].label, "جمع الأدلة من المصادر");
    assert.equal(task.plan[0].plannerFallback, true);
    assert.ok(["pending", "planner_fallback"].includes(s.outcomes[0].outcome));
  }
});

test("terminal step failure inserts one replan; its steps replace the remainder", async () => {
  const kv = mockKv();
  const task = plannerTask();
  task.plan[0].status = "completed";
  task.plan[1].attempts = DEFAULT_CONFIG.maxAttempts - 1;
  seed(kv, task);
  const s1 = await runTick({
    kv, fetchImpl: async () => errJson(500, "boom"), now: T0, ownerId: "a",
  });
  assert.equal(s1.outcomes[0].outcome, "replan_scheduled");
  let stored = kv.task();
  assert.equal(stored.status, "pending");
  assert.equal(stored.plan[1].status, "skipped");
  assert.equal(stored.plan[1].failed, true);
  assert.equal(stored.plan[2].kind, "replan");
  // Replan answers with revised remaining steps.
  const s2 = await runTick({
    kv, now: T0 + 10_000, ownerId: "b",
    fetchImpl: async () => okJson({ text: '{"steps":[{"label":"Retry with other sources","specialist":"research"}]}' }),
  });
  assert.equal(s2.outcomes[0].plannedSteps, 1);
  stored = kv.task();
  assert.ok(stored.plan.some((x) => x.id === "r1" && x.label === "Retry with other sources"));
  assert.deepEqual(stored.plan.at(-1).dependsOn, ["r1"], "summary after replanned work");
  // Only one replan ever.
  assert.equal(insertReplanStep(stored.plan, 3, "again"), null);
});

test("summary step prompt: deliverable from results, cite only present URLs", () => {
  const task = plannerTask();
  const plan = task.plan;
  plan[1].status = "completed";
  plan[1].result = "Facts from https://example.com/a";
  const [msg] = buildStepMessages(task, plan, 3);
  assert.match(msg.content, /final deliverable/);
  assert.match(msg.content, /cite only URLs that appear in the step results/);
  assert.match(msg.content, /example\.com\/a/);
});
