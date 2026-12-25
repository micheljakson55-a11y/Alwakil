// KV list-op budget (Dec 25 2026 incident: free plan 1,000 list ops/day
// exceeded). Covers the tasks-worker cron sweep plan and the PWA's
// /api/tasks poll backoff.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { runTick, sweepPlan } from "../tasks-worker/src/index.js";

function countingKv() {
  const store = new Map();
  const kv = {
    lists: 0, gets: 0,
    async get(k) { kv.gets += 1; return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, v); },
    async delete(k) { store.delete(k); },
    async list({ prefix = "" } = {}) {
      kv.lists += 1;
      return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true };
    },
  };
  return kv;
}

test("sweepPlan: with TASK_QUEUE the task scan runs every 15 min, schedules every 10", () => {
  const env = { TASK_QUEUE: {} };
  let tasks = 0, schedules = 0;
  for (let m = 0; m < 1440; m += 1) {
    const p = sweepPlan(env, m * 60_000);
    if (p.scanTasks) tasks += 1;
    if (p.scanSchedules) schedules += 1;
  }
  assert.equal(tasks, 96);
  assert.equal(schedules, 144);
  // Old behaviour was 2 lists per minute = 2,880/day; new is < 10%.
  assert.ok(tasks + schedules < 288, `${tasks + schedules} lists/day`);
});

test("sweepPlan: without a queue binding the cron still drives tasks every minute", () => {
  assert.equal(sweepPlan({}, 7 * 60_000).scanTasks, true);
  assert.equal(sweepPlan({}, 7 * 60_000).scanSchedules, false);
  assert.equal(sweepPlan({}, 10 * 60_000).scanSchedules, true);
});

test("sweepPlan: env overrides are clamped and validated", () => {
  const p = sweepPlan({ TASK_QUEUE: {}, TASK_SWEEP_MINUTES: "1", SCHEDULE_SWEEP_MINUTES: "abc" }, 3 * 60_000);
  assert.equal(p.taskEvery, 1);
  assert.equal(p.scheduleEvery, 10);
  assert.equal(sweepPlan({ TASK_SWEEP_MINUTES: "0" }).taskEvery, 1);
  assert.equal(sweepPlan({ TASK_SWEEP_MINUTES: "99999" }).taskEvery, 1440);
});

test("runTick: scanTasks/scanSchedules=false skip the KV list calls", async () => {
  const kv = countingKv();
  const s = await runTick({ kv, now: 1, config: { scanTasks: false, scanSchedules: false } });
  assert.equal(kv.lists, 0);
  assert.equal(s.skipped.sweep, 1);
  await runTick({ kv, now: 2, config: { scanTasks: true, scanSchedules: false } });
  assert.equal(kv.lists, 1);
  await runTick({ kv, now: 3 });
  assert.equal(kv.lists, 3); // default: both scans
});

test("scheduled(): an off-minute with a queue binding does no KV work at all", async () => {
  const kv = countingKv();
  let waited = null;
  await worker.scheduled({ scheduledTime: 7 * 60_000 }, { FATEEN_KV: kv, TASK_QUEUE: { send() {} } },
    { waitUntil: (p) => { waited = p; } });
  assert.equal(waited, null);
  assert.equal(kv.lists, 0);
  assert.equal(kv.gets, 0);
  await worker.scheduled({ scheduledTime: 30 * 60_000 }, { FATEEN_KV: kv, TASK_QUEUE: { send() {} } },
    { waitUntil: (p) => { waited = p; } });
  await waited;
  assert.equal(kv.lists, 2); // minute 30: both sweeps
});

test("app.js: /api/tasks polling backs off 5s→30s and pauses while hidden", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(app, /SERVER_TASK_POLL_MIN_MS = 5000, SERVER_TASK_POLL_MAX_MS = 30000/);
  const body = app.slice(app.indexOf("function ensureServerTaskPolling()"),
    app.indexOf("function startServerTaskPolling()"));
  assert.doesNotMatch(body, /setInterval/);
  assert.match(body, /setTimeout\(/);
  assert.match(body, /if \(document\.hidden\) \{ ensureServerTaskPolling\(\); return; \}/);
  assert.match(body, /Math\.min\(SERVER_TASK_POLL_MAX_MS, Math\.round\(serverTaskPollDelay \* 1\.5\)\)/);
  // user actions and fresh tasks snap back to the fast interval
  assert.match(app, /resetServerTaskPollDelay\(\); \/\* refresh after absence \*\//);
  assert.match(app, /if \(!isTerminalTask\(task\.status\)\) resetServerTaskPollDelay\(\);/);
});

test("app.js: backoff reaches the 30s cap in a handful of unchanged polls", () => {
  let d = 5000, n = 0;
  while (d < 30000) { d = Math.min(30000, Math.round(d * 1.5)); n += 1; }
  assert.ok(n <= 5);
});
