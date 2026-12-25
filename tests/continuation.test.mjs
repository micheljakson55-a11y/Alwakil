// Continuation primitives (Hark #28): caps, per-task budget, checkpoint
// metadata. Pure-module tests; wiring tests land with the orchestrator
// resume path (docs/continuation-design-28.md).
import test from "node:test";
import assert from "node:assert/strict";
import {
  CEILING_MAX_STEPS,
  CEILING_MAX_TOOL_CALLS,
  CHECKPOINT_TTL_MS,
  TASK_MAX_ROUNDS,
  buildCheckpointMeta,
  continuationEligibility,
  remainingTaskBudget,
  resolveCaps,
  toolCallDedupeKey,
  validateCheckpointMeta,
} from "../functions/_agent/continuation.js";

test("caps default to the current orchestrator limits", () => {
  assert.deepEqual(resolveCaps(), { maxSteps: 8, maxToolCalls: 16 });
  assert.deepEqual(resolveCaps({ env: {}, requested: {} }),
    { maxSteps: 8, maxToolCalls: 16 });
});

test("owner env may raise caps, but only to the hard ceilings", () => {
  assert.deepEqual(
    resolveCaps({ env: { FATEEN_AGENT_MAX_STEPS: "12", FATEEN_AGENT_MAX_TOOL_CALLS: 32 } }),
    { maxSteps: 12, maxToolCalls: 32 });
  assert.deepEqual(
    resolveCaps({ env: { FATEEN_AGENT_MAX_STEPS: 999, FATEEN_AGENT_MAX_TOOL_CALLS: 999 } }),
    { maxSteps: CEILING_MAX_STEPS, maxToolCalls: CEILING_MAX_TOOL_CALLS });
});

test("requested caps may lower but never raise past the owner setting", () => {
  assert.deepEqual(
    resolveCaps({ env: { FATEEN_AGENT_MAX_STEPS: 12 }, requested: { maxSteps: 4 } }),
    { maxSteps: 4, maxToolCalls: 16 });
  assert.deepEqual(
    resolveCaps({ requested: { maxSteps: 64, maxToolCalls: 64 } }),
    { maxSteps: 8, maxToolCalls: 16 });
  assert.deepEqual(
    resolveCaps({ env: { FATEEN_AGENT_MAX_STEPS: "junk" }, requested: { maxSteps: -3 } }),
    { maxSteps: 1, maxToolCalls: 16 });
});

test("remaining task budget never goes negative and never resets", () => {
  assert.deepEqual(remainingTaskBudget({ rounds: 8, toolCalls: 16, wallMs: 90_000 }),
    { rounds: 32, toolCalls: 64, wallMs: 15 * 60 * 1000 - 90_000 });
  assert.deepEqual(remainingTaskBudget({ rounds: 999, toolCalls: 999, wallMs: 999_999_999 }),
    { rounds: 0, toolCalls: 0, wallMs: 0 });
  assert.deepEqual(remainingTaskBudget(),
    { rounds: TASK_MAX_ROUNDS, toolCalls: 80, wallMs: 15 * 60 * 1000 });
});

test("only partial budget outcomes are resumable", () => {
  const used = { rounds: 8, toolCalls: 16, wallMs: 90_000 };
  for (const stopReason of ["exhausted", "stalled", "timeout", "budget"]) {
    assert.equal(
      continuationEligibility({ status: "partial", stopReason, used }).resumable, true);
  }
  assert.equal(continuationEligibility(
    { status: "completed", stopReason: "exhausted", used }).resumable, false);
  assert.equal(continuationEligibility(
    { status: "partial", stopReason: "approval_required", used }).resumable, false);
  assert.equal(continuationEligibility(
    { status: "partial", stopReason: "exhausted", used: { rounds: TASK_MAX_ROUNDS } })
    .reason, "task_budget_exhausted");
});

test("dedupe keys are stable and require both ids", () => {
  assert.equal(toolCallDedupeKey("task-1", "call-9"), "task-1:call-9");
  assert.equal(toolCallDedupeKey("", "call-9"), null);
  assert.equal(toolCallDedupeKey("task-1", ""), null);
  assert.equal(toolCallDedupeKey(null, null), null);
});

const NOW = 1_800_000_000_000;
function meta(overrides = {}) {
  return buildCheckpointMeta({
    taskId: "task-1",
    ownerId: "owner-1",
    stopReason: "exhausted",
    used: { rounds: 8, toolCalls: 16, wallMs: 90_000 },
    contentsRef: "ckpt:owner-1:task-1",
    contentsSha256: "abc123",
    nowMs: NOW,
    ...overrides,
  });
}

test("checkpoint meta carries budget, owner, hash, and TTL", () => {
  const m = meta();
  assert.equal(m.v, 1);
  assert.equal(m.ownerId, "owner-1");
  assert.equal(m.expiresAtMs, NOW + CHECKPOINT_TTL_MS);
  assert.equal(m.remaining.rounds, 32);
  assert.equal(meta({ contentsSha256: "" }), null);
  assert.equal(meta({ stopReason: "completed" }), null);
  assert.equal(meta({ used: { rounds: TASK_MAX_ROUNDS } }), null);
});

test("resume validation refuses other owners, expiry, and tampering", () => {
  const m = meta();
  assert.equal(validateCheckpointMeta(m, { ownerId: "owner-1", nowMs: NOW + 1 }).ok, true);
  assert.equal(validateCheckpointMeta(m, { ownerId: "owner-2", nowMs: NOW }).reason,
    "owner_mismatch");
  assert.equal(validateCheckpointMeta(m,
    { ownerId: "owner-1", nowMs: NOW + CHECKPOINT_TTL_MS + 1 }).reason, "expired");
  assert.equal(validateCheckpointMeta({ ...m, v: 2 },
    { ownerId: "owner-1", nowMs: NOW }).reason, "version");
  assert.equal(validateCheckpointMeta(null, { ownerId: "owner-1" }).reason, "missing");
  assert.equal(validateCheckpointMeta({ ...m, contentsRef: "" },
    { ownerId: "owner-1", nowMs: NOW }).reason, "incomplete");
});
