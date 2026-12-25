// V6 core slice A/C: objective/plan DAG, step state machine,
// checkpoints/recovery/verification, parallel-safe tool batches,
// usage/cost limits, structured specialist results. No network.
import test from "node:test";
import assert from "node:assert/strict";

import {
  checkpointFromPlan,
  createUsageLedger,
  estimatePlanBudget,
  normalizeObjective,
  normalizePlanSteps,
  parallelToolBatches,
  readySteps,
  recoverPlan,
  transitionStep,
  validatePlanDag,
  verifyPlan,
} from "../functions/_agent/plan.js";
import { classifyRequest, planSteps } from "../functions/_agent/unified.js";
import { structuredSpecialistResult } from "../functions/_agent/specialists.js";
import { parseGeminiAgentResponse } from "../functions/_agent/gemini.js";
import { runAgent } from "../functions/_agent/index.js";
import { createToolRegistry } from "../functions/_tools/index.js";

// ------------------------------------------------------------------ DAG
test("DAG: legacy linear plan normalizes to a chain", () => {
  const steps = normalizePlanSteps(["Scope", "Work", "Verify"]);
  assert.deepEqual(steps.map((s) => s.dependsOn), [[], ["step-1"], ["step-2"]]);
  const dag = validatePlanDag(steps);
  assert.equal(dag.ok, true);
  const kept = normalizePlanSteps([{
    id: "s1", label: "S", status: "completed", parallelSafe: true,
    idempotencyKey: "fateen-task:t:step:s1", completedAt: "2026-12-25T00:00:00Z",
    approved: true,
  }])[0];
  assert.equal(kept.idempotencyKey, "fateen-task:t:step:s1");
  assert.equal(kept.completedAt, "2026-12-25T00:00:00Z");
  assert.equal(kept.parallelSafe, true);
  assert.equal(kept.approved, undefined, "client approval flag dropped");
  assert.deepEqual(dag.order, ["step-1", "step-2", "step-3"]);
  assert.deepEqual(dag.layers, [["step-1"], ["step-2"], ["step-3"]]);
  assert.equal(dag.criticalPath, 3);
  assert.equal(dag.parallelWidth, 1);
});

test("DAG: independent branches form parallel layers", () => {
  const dag = validatePlanDag([
    { id: "scope", label: "Scope", dependsOn: [] },
    { id: "prices", label: "Prices", dependsOn: ["scope"] },
    { id: "reviews", label: "Reviews", dependsOn: ["scope"] },
    { id: "report", label: "Report", dependsOn: ["prices", "reviews"] },
  ]);
  assert.equal(dag.ok, true);
  assert.deepEqual(dag.layers, [["scope"], ["prices", "reviews"], ["report"]]);
  assert.equal(dag.parallelWidth, 2);
  assert.equal(dag.criticalPath, 3);
  const { ready, blocked } = readySteps([
    { id: "scope", label: "Scope", dependsOn: [], status: "completed" },
    { id: "prices", label: "Prices", dependsOn: ["scope"] },
    { id: "reviews", label: "Reviews", dependsOn: ["scope"] },
    { id: "report", label: "Report", dependsOn: ["prices", "reviews"] },
  ]);
  assert.deepEqual(ready, ["prices", "reviews"]);
  assert.deepEqual(blocked, [
    { id: "report", reason: "waiting_dependency", waitingOn: ["prices", "reviews"] },
  ]);
});

test("DAG: cycle, unknown dep, duplicate id, gated root are errors", () => {
  const cycle = validatePlanDag([
    { id: "a", label: "A", dependsOn: ["b"] },
    { id: "b", label: "B", dependsOn: ["a"] },
  ]);
  assert.equal(cycle.ok, false);
  assert.ok(cycle.errors.some((e) => e.code === "dependency_cycle"));

  const bad = validatePlanDag([
    { id: "a", label: "A", dependsOn: ["ghost"] },
    { id: "a", label: "A2", dependsOn: [] },
    { id: "send", label: "Send", dependsOn: [], requiresApproval: true },
  ]);
  const codes = bad.errors.map((e) => e.code);
  assert.ok(codes.includes("unknown_dependency"), codes.join());
  assert.ok(codes.includes("duplicate_step_id"), codes.join());
  assert.ok(codes.includes("approval_without_dependency"), codes.join());
});

// --------------------------------------------------------- state machine
test("state machine: legal flow, gated start, terminal lock, immutability", () => {
  const plan = [
    { id: "prepare", label: "Prepare", dependsOn: [] },
    { id: "send", label: "Send", dependsOn: ["prepare"], requiresApproval: true },
    { id: "verify", label: "Verify", dependsOn: ["send"] },
  ];
  assert.throws(() => transitionStep(plan, "send", "start", { approved: true }),
    (e) => e.code === "dependencies_not_met");
  let next = transitionStep(plan, "prepare", "start");
  assert.equal(plan[0].status, undefined, "input plan untouched");
  next = transitionStep(next, "prepare", "complete", { result: "draft ready" });
  assert.equal(next[0].result, "draft ready");
  assert.throws(() => transitionStep(next, "send", "start"),
    (e) => e.code === "approval_required");
  // A client-supplied approved flag on the step never opens the gate.
  const forged = next.map((s) => ({ ...s, approved: true }));
  assert.throws(() => transitionStep(forged, "send", "start"),
    (e) => e.code === "approval_required");
  next = transitionStep(next, "send", "start", { approved: true });
  next = transitionStep(next, "send", "complete");
  assert.throws(() => transitionStep(next, "send", "start", { approved: true }),
    (e) => e.code === "invalid_transition");
  assert.throws(() => transitionStep(next, "verify", "complete"),
    (e) => e.code === "invalid_transition");
});

test("state machine: fail counts attempts, retry caps, failed dep blocks", () => {
  let plan = [
    { id: "a", label: "A", dependsOn: [] },
    { id: "b", label: "B", dependsOn: ["a"] },
  ];
  plan = transitionStep(plan, "a", "start");
  plan = transitionStep(plan, "a", "fail", { error: { code: "boom", message: "x" } });
  assert.equal(plan[0].attempts, 1);
  assert.deepEqual(readySteps(plan).blocked,
    [{ id: "b", reason: "dependency_failed", waitingOn: ["a"] }]);
  plan = transitionStep(plan, "a", "retry", { maxAttempts: 2 });
  plan = transitionStep(plan, "a", "start");
  plan = transitionStep(plan, "a", "fail");
  assert.throws(() => transitionStep(plan, "a", "retry", { maxAttempts: 2 }),
    (e) => e.code === "attempts_exhausted");
  // Explicit skip is the decision that unblocks dependents.
  plan = transitionStep(plan, "a", "skip");
  assert.deepEqual(readySteps(plan).ready, ["b"]);
});

test("recovery + checkpoint + verification", () => {
  const crashed = [
    { id: "a", label: "A", dependsOn: [], status: "completed", result: "done a" },
    { id: "b", label: "B", dependsOn: ["a"], status: "running" },
    { id: "c", label: "C", dependsOn: ["b"], status: "failed", attempts: 1 },
    { id: "d", label: "D", dependsOn: ["c"], status: "failed", attempts: 3 },
  ];
  const recovered = recoverPlan(crashed);
  assert.deepEqual(recovered.actions.map((a) => a.action),
    ["requeued", "retry_pending", "left_failed"]);
  assert.deepEqual(recovered.ready, ["b"]);

  const checkpoint = checkpointFromPlan(crashed, {
    objective: "Research laptops", specialist: "research",
  });
  assert.equal(checkpoint.version, 2);
  assert.equal(checkpoint.stepIndex, 1, "legacy first-open index");
  assert.equal(checkpoint.counts.completed, 1);
  assert.equal(checkpoint.objectiveFingerprint,
    normalizeObjective("Research laptops").fingerprint);
  assert.match(checkpoint.summary, /done a/);

  assert.equal(verifyPlan(crashed).status, "failed");
  assert.equal(verifyPlan([
    { id: "a", label: "A", dependsOn: [], status: "completed" },
  ], { result: "answer" }).status, "verified");
  assert.equal(verifyPlan([
    { id: "a", label: "A", dependsOn: [], status: "pending" },
  ]).status, "incomplete");
  assert.equal(verifyPlan([
    { id: "a", label: "A", dependsOn: [], status: "completed" },
  ], { result: "  " }).status, "incomplete");
});

// ------------------------------------------------------------- classify
test("classify: V6 objective/DAG/budget metadata, routing unchanged", () => {
  const c = classifyRequest(
    "Research the best laptops, compare prices from several sources, and create a detailed report");
  assert.equal(c.background, true);
  assert.equal(c.planDag.valid, true);
  assert.equal(c.planDag.criticalPath, c.plan.length);
  assert.equal(c.objective.specialist, "research");
  assert.ok(c.objective.fingerprint.length >= 8);
  assert.equal(c.budget.planSteps, c.plan.length);
  assert.equal(c.budget.basis, "upper_bound_not_prediction");
  assert.ok(c.budget.worstCaseModelCalls > c.plan.length);
  assert.deepEqual(c.plan.map((s) => s.id),
    c.plan.map((_, i) => `step-${i + 1}`));
  assert.deepEqual(c.plan[1].dependsOn, ["step-1"]);
  assert.equal(c.plan.at(-1).kind, "summary", "model-planned shape ends in summary (#35)");

  const gated = classifyRequest("Send an email to Sara about the meeting");
  const gate = gated.plan.find((s) => s.requiresApproval);
  assert.equal(gate.kind, "execute");
  assert.deepEqual(gate.dependsOn, [`step-${gated.plan.indexOf(gate)}`],
    "gated step depends on prepare");
  assert.equal(gated.planDag.valid, true);

  const simple = classifyRequest("What is 2+2?");
  assert.equal(simple.mode, "direct");
  assert.equal(simple.background, false);

  const ar = planSteps("research", "ar");
  assert.ok(ar.every((s) => /[\u0600-\u06FF]/.test(s.label)));
  assert.equal(estimatePlanBudget(ar).criticalPath, 4);
});

// -------------------------------------------------------- parallel/limits
test("parallelToolBatches: barriers, duplicates, host key, cap", () => {
  const read = (name, extra = {}) => ({ name, risk: "read", signature: name + Math.random(), ...extra });
  const items = [
    read("web_search"), read("web_search"), read("web_search"), read("web_search"),
    { name: "create_file", risk: "artifact", signature: "cf" },
    read("fetch_page", { parallelKey: "host:a.example", signature: "f1" }),
    read("fetch_page", { parallelKey: "host:a.example", signature: "f2" }),
    read("fetch_page", { parallelKey: "host:b.example", signature: "f3" }),
    { name: "browser_open", risk: "read", signature: "bo" },
  ];
  const batches = parallelToolBatches(items, { maxParallel: 3 });
  assert.deepEqual(batches, [[0, 1, 2], [3], [4], [5], [6, 7], [8]]);

  const dup = parallelToolBatches([
    { name: "web_search", risk: "read", signature: "same" },
    { name: "web_search", risk: "read", signature: "same" },
    { name: "web_search", risk: "read", signature: "other" },
  ]);
  assert.deepEqual(dup, [[0], [1, 2]], "duplicate waits for first result");
  assert.deepEqual(parallelToolBatches(items, { maxParallel: 1 }).length, items.length);
});

test("usage ledger: reported vs estimated, cost only with rates, restore", () => {
  const ledger = createUsageLedger({ limits: { maxTokens: 1_000 } });
  ledger.recordModel({ usage: { inputTokens: 100, outputTokens: 50 } });
  ledger.recordModel({ inputChars: 400, outputChars: 40 });
  ledger.recordTool({ name: "web_search", ok: true, durationMs: 12 });
  ledger.recordTool({ name: "fetch_page", ok: false, durationMs: 3 });
  const snap = ledger.snapshot();
  assert.equal(snap.tokenSource, "mixed");
  assert.equal(snap.inputTokens, 200);
  assert.equal(snap.outputTokens, 60);
  assert.equal(snap.costUsd, null, "no rates -> no invented price");
  assert.equal(snap.toolCallsFailed, 1);
  assert.deepEqual(snap.exceeded, []);

  const priced = createUsageLedger({
    limits: { maxCostUsd: 0.001 },
    rates: { inputPer1kUsd: 0.1, outputPer1kUsd: 0.4 },
  });
  priced.recordModel({ usage: { inputTokens: 10_000, outputTokens: 1_000 } });
  assert.equal(priced.snapshot().costUsd, 1.4);
  assert.deepEqual(priced.exceeded(), ["cost"]);

  const resumed = createUsageLedger({});
  resumed.restore(snap);
  resumed.setLimits({ maxTokens: 100 });
  assert.equal(resumed.snapshot().totalTokens, 260);
  assert.deepEqual(resumed.exceeded(), ["tokens"]);
});

test("structured specialist result: strips bodies/URLs, derives evidence", () => {
  const result = structuredSpecialistResult({
    specialist: "research",
    status: "completed",
    text: "Summary line.\n\nDetails follow.",
    sources: [
      { url: "https://example.com/a", title: "A", verified: true, kind: "fetched_page" },
      { url: "sandbox:/etc/passwd", title: "fake", verified: true },
    ],
    artifacts: [{
      id: "f1", filename: "report.md", content: "SECRET BODY",
      downloadUrl: "https://example.com/dl?token=secret", verified: true, sizeBytes: 10,
    }],
    checks: [{ name: "answer_non_empty", ok: true }],
    usage: { totalTokens: 42 },
  });
  assert.equal(result.evidenceLevel, "verified");
  assert.equal(result.sources.total, 1, "non-http source dropped");
  assert.equal(result.summary, "Summary line.");
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /SECRET BODY|token=secret|sandbox:/);
  assert.equal(structuredSpecialistResult({ specialist: "nope", text: "hi" }).specialist, "general");
  assert.equal(structuredSpecialistResult({ text: "hi" }).evidenceLevel, "unverified");
});

test("gemini parse: usageMetadata normalized, absent -> null", () => {
  const withUsage = parseGeminiAgentResponse({
    candidates: [{ content: { parts: [{ text: "hi" }] } }],
    usageMetadata: {
      promptTokenCount: 120, candidatesTokenCount: 30,
      thoughtsTokenCount: 10, totalTokenCount: 160, cachedContentTokenCount: 20,
    },
  });
  assert.deepEqual(withUsage.usage, {
    inputTokens: 120, outputTokens: 40, totalTokens: 160, cachedInputTokens: 20,
  });
  assert.equal(parseGeminiAgentResponse({
    candidates: [{ content: { parts: [{ text: "hi" }] } }],
  }).usage, null);
});

// ----------------------------------------------------------- orchestrator
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function toolDef(name, handler, over = {}) {
  return {
    name, description: name, risk: "read",
    permission: { level: "read", requiresApproval: false },
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: { q: { type: "string" } },
    },
    isConfigured: () => true,
    handler,
    ...over,
  };
}
function modelFetch(replies, requests = []) {
  let i = 0;
  return async (url, init) => {
    requests.push(JSON.parse(init.body));
    const reply = replies[Math.min(i++, replies.length - 1)];
    return new Response(JSON.stringify(reply), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
}
const callReply = (calls, usage) => ({
  candidates: [{
    content: {
      role: "model",
      parts: calls.map((c) => ({
        functionCall: { name: c.name, args: c.args || {} },
        thoughtSignature: "sig",
      })),
    },
    finishReason: "STOP",
  }],
  ...(usage ? { usageMetadata: usage } : {}),
});
const textReply = (text, usage) => ({
  candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
  ...(usage ? { usageMetadata: usage } : {}),
});
const baseOpts = (over) => ({
  env: { GEMINI_API_KEY: "test-key" },
  model: "gemini-test",
  systemPrompt: "sys",
  messages: [{ role: "user", content: "research this" }],
  ...over,
});

test("orchestrator: independent reads run in parallel, order preserved", async () => {
  let active = 0;
  let maxActive = 0;
  const probe = toolDef("probe_read", async (args) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(40);
    active -= 1;
    return { q: args.q };
  });
  const requests = [];
  const result = await runAgent(baseOpts({
    registry: createToolRegistry([probe]),
    fetchImpl: modelFetch([
      callReply([
        { name: "probe_read", args: { q: "a" } },
        { name: "probe_read", args: { q: "b" } },
        { name: "probe_read", args: { q: "c" } },
      ], { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 }),
      textReply("done", { promptTokenCount: 150, candidatesTokenCount: 10, totalTokenCount: 160 }),
    ], requests),
  }));
  assert.equal(result.text, "done");
  assert.ok(maxActive >= 2, `expected concurrency, saw ${maxActive}`);
  const toolTurn = requests[1].contents.at(-1);
  assert.deepEqual(
    toolTurn.parts.map((p) => p.functionResponse.response.result.q),
    ["a", "b", "c"], "response order = invocation order");
  assert.deepEqual(
    result.task.steps[0].tools.map((t) => t.argsPreview),
    ["q: a", "q: b", "q: c"], "record order = invocation order");
  // Usage + structured result + checkpoint ride the task.
  assert.equal(result.usage.tokenSource, "reported");
  assert.equal(result.usage.totalTokens, 280);
  assert.equal(result.usage.toolCalls, 3);
  assert.equal(result.structuredResult.version, 1);
  assert.equal(result.structuredResult.usage.totalTokens, 280);
  assert.equal(result.task.checkpoint.version, 2);
  assert.equal(result.task.limits.maxParallelTools, 3);
});

test("orchestrator: write is a barrier; duplicates execute once", async () => {
  const events = [];
  const read = toolDef("probe_read", async (args) => {
    events.push(`read-start:${args.q}`);
    await sleep(20);
    events.push(`read-end:${args.q}`);
    return { q: args.q };
  });
  // artifact risk = allowed side effect (like create_file); a
  // "write" level tool would be approval-gated before its handler.
  const write = toolDef("probe_write", async () => {
    events.push("write-start");
    await sleep(5);
    events.push("write-end");
    return { written: true };
  }, { risk: "artifact", permission: { level: "artifact", requiresApproval: false } });
  const result = await runAgent(baseOpts({
    registry: createToolRegistry([read, write]),
    fetchImpl: modelFetch([
      callReply([
        { name: "probe_read", args: { q: "a" } },
        { name: "probe_write", args: {} },
        { name: "probe_read", args: { q: "b" } },
      ]),
      textReply("done"),
    ]),
  }));
  assert.equal(result.text, "done");
  assert.ok(events.indexOf("read-end:a") < events.indexOf("write-start"), events.join());
  assert.ok(events.indexOf("write-end") < events.indexOf("read-start:b"), events.join());

  let executions = 0;
  const dup = toolDef("probe_read", async (args) => {
    executions += 1;
    await sleep(10);
    return { q: args.q, executions };
  });
  const dupResult = await runAgent(baseOpts({
    registry: createToolRegistry([dup]),
    fetchImpl: modelFetch([
      callReply([
        { name: "probe_read", args: { q: "same" } },
        { name: "probe_read", args: { q: "same" } },
        { name: "probe_read", args: { q: "other" } },
      ]),
      textReply("done"),
    ]),
  }));
  assert.equal(dupResult.text, "done");
  assert.equal(executions, 2, "identical read executed once, result reused");
  assert.equal(dupResult.task.loopGuard.duplicateCalls, 1);
});

test("orchestrator: token cap stops tools, honest forced final", async () => {
  let executions = 0;
  const probe = toolDef("probe_read", async () => {
    executions += 1;
    return { ok: true };
  });
  const requests = [];
  const result = await runAgent(baseOpts({
    registry: createToolRegistry([probe]),
    maxTokens: 50,
    fetchImpl: modelFetch([
      callReply([{ name: "probe_read", args: { q: "a" } }],
        { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 }),
      textReply("Partial answer within budget."),
    ], requests),
  }));
  assert.equal(executions, 0, "no tool runs after the cap");
  assert.equal(result.task.stopReason, "budget");
  assert.deepEqual(result.task.budgetExceeded, ["tokens"]);
  assert.equal(requests[1].toolConfig.functionCallingConfig.mode, "NONE");
  assert.equal(result.structuredResult.status, "partial");
  assert.equal(result.structuredResult.stopReason, "budget");
});

test("orchestrator: parallel reads under manifest, sealed recovery keeps usage", async () => {
  const store = new Map();
  const kv = {
    async get(k) { return store.get(k) ?? null; },
    async put(k, v) { store.set(k, String(v)); },
    async delete(k) { store.delete(k); },
  };
  let active = 0;
  let maxActive = 0;
  const probe = toolDef("probe_read", async (args) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(90);
    active -= 1;
    return { q: args.q };
  });
  const projectContext = {
    ownerId: "guest-12345678-abcd", taskId: "task-v6", stepId: "step-1",
    scopeKey: "fateen-task:task-v6:step:step-1", mode: "background",
  };
  const opts = baseOpts({
    env: { GEMINI_API_KEY: "test-key", FATEEN_KV: kv },
    registry: createToolRegistry([probe]),
    projectContext,
    specialist: "research",
    fetchImpl: modelFetch([
      callReply([
        { name: "probe_read", args: { q: "a" } },
        { name: "probe_read", args: { q: "b" } },
      ], { promptTokenCount: 80, candidatesTokenCount: 20, totalTokenCount: 100 }),
      textReply("sealed answer", { promptTokenCount: 90, candidatesTokenCount: 10, totalTokenCount: 100 }),
    ]),
  });
  const first = await runAgent(opts);
  assert.equal(first.text, "sealed answer");
  assert.ok(maxActive >= 2, `manifest mode concurrency ${maxActive}`);
  assert.equal(first.usage.totalTokens, 200);
  assert.equal(first.structuredResult.specialist, "research");

  // Sealed recovery: no model/tool call, usage + specialist restored.
  const recovered = await runAgent({
    ...opts,
    fetchImpl: async () => { throw new Error("must not call model"); },
  });
  assert.equal(recovered.text, "sealed answer");
  assert.equal(recovered.usage.totalTokens, 200);
  assert.equal(recovered.structuredResult.specialist, "research");
  assert.equal(recovered.task.manifest.recovered, "sealed");
});
