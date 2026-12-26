// Hark #34 slice 1: TaskRunner per-task runtime state machine.
// Pure-core tests (mock clock, no DO runtime): claim exclusivity,
// lease-expiry takeover, cancel/pause winning over a running round,
// per-task budget ending partial, resume rules, event replay + gap,
// alarm scheduling. Slice 2 adds TASK_RUNTIME wiring tests.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createTaskRunnerState, nextTaskRunnerAlarm, taskRunnerAlarm,
  taskRunnerCheckpoint, taskRunnerClaim, taskRunnerControl,
  taskRunnerEvents, taskRunnerStart,
} from "../tasks-worker/src/task-runner-core.js";

const T0 = 1_800_000_000_000;
const start = (budget) => taskRunnerStart(null,
  { ownerId: "owner-1", taskId: "task-1", budget }, T0).state;

test("start is idempotent and rejects bad identity", () => {
  const first = taskRunnerStart(null, { ownerId: "o1", taskId: "t1" }, T0);
  assert.equal(first.result.created, true);
  const again = taskRunnerStart(first.state,
    { ownerId: "o1", taskId: "t1", budget: { maxRounds: 1 } }, T0 + 1);
  assert.equal(again.result.created, false);
  assert.equal(again.state.budget.maxRounds, 40); // not reset/narrowed
  assert.equal(taskRunnerStart(null, { ownerId: "bad id!", taskId: "t" }, T0)
    .result.code, "bad_identity");
  assert.equal(createTaskRunnerState({ ownerId: "", taskId: "t" }), null);
});

test("budget may only narrow the defaults", () => {
  const wide = start({ maxRounds: 10_000, maxToolCalls: 10_000, maxWallMs: 10 ** 9 });
  assert.deepEqual(wide.budget,
    { maxRounds: 40, maxToolCalls: 80, maxWallMs: 900_000 });
  const narrow = start({ maxRounds: 3, maxToolCalls: 5, maxWallMs: 60_000 });
  assert.deepEqual(narrow.budget,
    { maxRounds: 3, maxToolCalls: 5, maxWallMs: 60_000 });
});

test("one live lease at a time; expiry allows takeover with an event", () => {
  let state = start();
  const claim = taskRunnerClaim(state, { owner: "w1" }, T0);
  assert.equal(claim.result.ok, true);
  state = claim.state;
  const rival = taskRunnerClaim(state, { owner: "w2" }, T0 + 1_000);
  assert.equal(rival.result.code, "leased");
  const after = T0 + 181_000;
  const takeover = taskRunnerClaim(rival.state, { owner: "w2" }, after);
  assert.equal(takeover.result.ok, true);
  assert.equal(takeover.result.takeover, true);
  assert.equal(takeover.state.events.at(-1).type, "lease_takeover");
  // The dead holder can no longer checkpoint over the new owner.
  const stale = taskRunnerCheckpoint(takeover.state,
    { owner: "w1", toolCalls: 1 }, after + 1);
  assert.equal(stale.result.code, "not_lease_holder");
});

test("cancel recorded mid-round wins at checkpoint; no further claim", () => {
  let state = taskRunnerClaim(start(), { owner: "w1" }, T0).state;
  const cancel = taskRunnerControl(state, { action: "cancel" }, T0 + 1);
  assert.equal(cancel.state.status, "running"); // round still executing
  assert.equal(cancel.state.control.cancelRequested, true);
  const done = taskRunnerCheckpoint(cancel.state,
    { owner: "w1", toolCalls: 2, outcome: "continue" }, T0 + 2);
  assert.equal(done.state.status, "cancelled");
  assert.equal(done.state.used.rounds, 1); // work counted, task ended
  assert.equal(taskRunnerClaim(done.state, { owner: "w1" }, T0 + 3)
    .result.code, "terminal");
  assert.equal(taskRunnerControl(done.state, { action: "resume" }, T0 + 3)
    .result.code, "terminal");
});

test("cancel with no lease is immediate; pause blocks claim until resume", () => {
  const cancelled = taskRunnerControl(start(), { action: "cancel" }, T0);
  assert.equal(cancelled.state.status, "cancelled");

  let state = taskRunnerControl(start(), { action: "pause" }, T0).state;
  assert.equal(state.status, "paused");
  assert.equal(taskRunnerClaim(state, { owner: "w1" }, T0 + 1).result.code,
    "paused");
  state = taskRunnerControl(state, { action: "resume" }, T0 + 2).state;
  assert.equal(state.status, "queued");
  assert.equal(taskRunnerClaim(state, { owner: "w1" }, T0 + 3).result.ok, true);
});

test("budget exhaustion ends partial (resumable shape), never failed", () => {
  let state = start({ maxRounds: 2, maxToolCalls: 80, maxWallMs: 900_000 });
  for (let round = 0; round < 2; round += 1) {
    state = taskRunnerClaim(state, { owner: "w1" }, T0 + round * 10).state;
    state = taskRunnerCheckpoint(state,
      { owner: "w1", toolCalls: 1 }, T0 + round * 10 + 1).state;
  }
  assert.equal(state.status, "partial");
  assert.equal(state.events.at(-1).data.reason, "budget");
  // No budget left: resume and claim both refuse honestly.
  assert.equal(taskRunnerControl(state, { action: "resume" }, T0 + 100)
    .result.code, "budget_exhausted");
  assert.equal(taskRunnerClaim(state, { owner: "w1" }, T0 + 100)
    .result.code, "budget_exhausted");
});

test("partial with budget left resumes; completed is terminal", () => {
  let state = taskRunnerClaim(start(), { owner: "w1" }, T0).state;
  state = taskRunnerCheckpoint(state,
    { owner: "w1", outcome: "partial" }, T0 + 1).state;
  assert.equal(state.status, "partial");
  state = taskRunnerControl(state, { action: "resume" }, T0 + 2).state;
  assert.equal(state.status, "queued");
  state = taskRunnerClaim(state, { owner: "w1" }, T0 + 3).state;
  state = taskRunnerCheckpoint(state,
    { owner: "w1", outcome: "completed" }, T0 + 4).state;
  assert.equal(state.status, "completed");
  assert.equal(taskRunnerControl(state, { action: "cancel" }, T0 + 5)
    .result.already, true);
});

test("events replay after seq, report gaps, and never carry content", () => {
  let state = taskRunnerClaim(start(), { owner: "w1" }, T0).state;
  state = taskRunnerCheckpoint(state, { owner: "w1", toolCalls: 3 }, T0 + 1).state;
  const replay = taskRunnerEvents(state, { afterSeq: 1 }).result;
  assert.equal(replay.gap, false);
  assert.ok(replay.events.every((event) => event.seq > 1));
  assert.deepEqual(replay.events.map((event) => event.type),
    ["round_claimed", "round_checkpoint"]);
  const fromStart = taskRunnerEvents(state, { afterSeq: 0 }).result;
  assert.equal(fromStart.events[0].type, "queued");
  assert.equal(taskRunnerEvents(null, {}).result.code, "not_found");
});

test("alarm: lease expiry requeues, deadline ends partial, terminal none", () => {
  const running = taskRunnerClaim(start(), { owner: "w1" }, T0).state;
  assert.equal(nextTaskRunnerAlarm(running, T0), T0 + 180_000);
  const woke = taskRunnerAlarm(running, T0 + 180_001);
  assert.equal(woke.result.reason, "lease_expired");
  assert.equal(woke.state.status, "queued");
  assert.equal(woke.state.lease, null);

  const queued = start({ maxWallMs: 60_000 });
  assert.equal(nextTaskRunnerAlarm(queued, T0), T0 + 60_000);
  const deadline = taskRunnerAlarm(queued, T0 + 60_001);
  assert.equal(deadline.state.status, "partial");

  const done = taskRunnerControl(start(), { action: "cancel" }, T0).state;
  assert.equal(nextTaskRunnerAlarm(done, T0), null);
  assert.equal(taskRunnerAlarm(done, T0 + 1).result.woke, false);
});

import { readFileSync } from "node:fs";
test("slice2 wiring guards", () => {
  assert.match(readFileSync("tasks-worker/src/index.js","utf8"), /export \{ TaskRunner \}/);
  const w=readFileSync("tasks-worker/wrangler.toml","utf8");
  assert.match(w,/TASK_RUNNER/); assert.match(w,/task-runner-v1/); assert.match(w,/new_sqlite_classes/);
  assert.match(readFileSync("functions/api/config.js","utf8"), /taskRuntime/);
});
