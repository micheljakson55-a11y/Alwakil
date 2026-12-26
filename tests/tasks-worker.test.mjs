import test from "node:test";
import assert from "node:assert/strict";
import {
  runTick,
  claimability,
  buildStepMessages,
  idempotencyKeyFor,
  backoffMs,
  parseTaskKey,
  normalizePlan,
  DEFAULT_CONFIG,
  approvalHash,
  chargeScheduledOccurrence,
} from "../tasks-worker/src/index.js";
import { handleBackgroundStep } from "../functions/_security/idempotency.js";

const T0 = Date.parse("2026-12-24T09:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

// Mock KV with the real binding's surface: get/put/list({prefix,cursor}).
function mockKv(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, value);
    },
    async list({ prefix = "", cursor } = {}) {
      const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = names.slice(start, start + 2); // tiny pages: exercise pagination
      const next = start + page.length;
      return {
        keys: page.map((name) => ({ name })),
        list_complete: next >= names.length,
        cursor: next < names.length ? String(next) : undefined,
      };
    },
    task(key) {
      return JSON.parse(store.get(key));
    },
    seedTask(user, task) {
      store.set(`task:${user}:${task.id}`, JSON.stringify(task));
    },
  };
}

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return handler(calls.length, url, init);
  };
  return { calls, fetchImpl };
}
const okJson = (body) => ({ ok: true, status: 200, json: async () => body });
const errJson = (status, code) => ({
  ok: false,
  status,
  json: async () => ({ error: { code } }),
});

const baseTask = (overrides = {}) => ({
  id: "t1",
  guestId: "guest-abc",
  objective: "Research solar panels and write a report",
  status: "pending",
  plan: [
    { id: "s1", label: "Search sources", status: "pending" },
    { id: "s2", label: "Write report", status: "pending" },
  ],
  currentStep: 0,
  createdAt: iso(T0),
  updatedAt: iso(T0),
  ...overrides,
});

test("one step per tick: claim, execute, checkpoint, complete on next tick", async () => {
  const kv = mockKv({ "tasks:index:guest-abc": JSON.stringify(["t1"]), "tasks:all": "[]" });
  kv.seedTask("guest-abc", baseTask());
  const { calls, fetchImpl } = mockFetch((n) =>
    okJson({ text: `result ${n}`, artifacts: n === 2 ? [{ name: "r.md", mime: "text/markdown", content: "# R" }] : [] })
  );

  const s1 = await runTick({ kv, fetchImpl, now: T0, ownerId: "tick-a" });
  assert.equal(s1.executed, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://alwakil.pages.dev/api/chat");
  assert.deepEqual(Object.keys(calls[0].body).sort(), ["background", "guestId", "messages", "specialist", "stream"]);
  assert.equal(calls[0].body.specialist, "general");
  assert.equal(calls[0].body.stream, false);
  assert.equal(calls[0].body.background, true);
  assert.equal(calls[0].body.guestId, "guest-abc");
  assert.match(calls[0].body.messages[0].content, /Research solar panels/);
  assert.match(calls[0].body.messages[0].content, /Current step \(1 of 2\): Search sources/);
  assert.equal(calls[0].init.headers["idempotency-key"], "fateen-task:t1:step:s1");

  let task = kv.task("task:guest-abc:t1");
  assert.equal(task.status, "pending"); // not completed: one step only
  assert.equal(task.currentStep, 1);
  assert.equal(task.lease, null);
  assert.equal(task.plan[0].status, "completed");
  assert.equal(task.plan[0].result, "result 1");
  assert.equal(task.plan[1].status, "pending");
  assert.equal(task.checkpoint.stepIndex, 1);
  assert.match(task.checkpoint.summary, /result 1/);

  const s2 = await runTick({ kv, fetchImpl, now: T0 + 60_000, ownerId: "tick-b" });
  assert.equal(s2.executed, 1);
  assert.match(calls[1].body.messages[0].content, /Checkpoint[\s\S]*result 1/);
  assert.match(calls[1].body.messages[0].content, /Current step \(2 of 2\): Write report/);
  task = kv.task("task:guest-abc:t1");
  assert.equal(task.status, "completed");
  // Final result: labelled sections of the real work, not a blind join.
  assert.equal(task.result, "## Search sources\nresult 1\n\n## Write report\nresult 2");
  assert.equal(task.partial, false);
  assert.equal(task.stopReason, "completed");
  assert.deepEqual(task.checkpoint.artifacts, [{ name: "r.md", mime: "text/markdown", content: "# R" }]);
  assert.ok(task.completedAt);

  // Terminal: further ticks do nothing; indexes untouched.
  const s3 = await runTick({ kv, fetchImpl, now: T0 + 120_000 });
  assert.equal(s3.executed, 0);
  assert.equal(calls.length, 2);
  assert.equal(kv.store.get("tasks:all"), "[]");
});

test("default tick executes one step total across tasks, oldest first", async () => {
  const kv = mockKv();
  kv.seedTask("guest-abc", baseTask({ id: "newer", createdAt: iso(T0 + 1000) }));
  kv.seedTask("guest-abc", baseTask({ id: "older", createdAt: iso(T0) }));
  const { calls, fetchImpl } = mockFetch(() => okJson({ text: "done step" }));
  await runTick({ kv, fetchImpl, now: T0 + 2000 });
  assert.equal(calls.length, 1);
  assert.equal(kv.task("task:guest-abc:older").currentStep, 1);
  assert.equal(kv.task("task:guest-abc:newer").currentStep, 0);
  // Raising the cap parallelises across tasks, still one step each.
  await runTick({ kv, fetchImpl, now: T0 + 3000, config: { maxTasksPerTick: 5 } });
  assert.equal(calls.length, 3);
});

test("lease: unexpired running skipped, expired running resumed with same key", async () => {
  const kv = mockKv();
  const running = baseTask({
    status: "running",
    lease: { owner: "other", claimedAt: iso(T0), expiresAt: iso(T0 + 180_000) },
    plan: [
      { id: "s1", label: "Search sources", status: "running", idempotencyKey: "fateen-task:t1:step:s1" },
      { id: "s2", label: "Write report", status: "pending" },
    ],
  });
  kv.seedTask("guest-abc", running);
  const { calls, fetchImpl } = mockFetch(() => okJson({ text: "resumed result" }));

  const held = await runTick({ kv, fetchImpl, now: T0 + 60_000 });
  assert.equal(held.executed, 0);
  assert.equal(held.skipped.leased, 1);
  assert.equal(calls.length, 0);

  const resumed = await runTick({ kv, fetchImpl, now: T0 + 181_000, ownerId: "tick-c" });
  assert.equal(resumed.executed, 1);
  assert.equal(calls[0].init.headers["idempotency-key"], "fateen-task:t1:step:s1");
  assert.equal(kv.task("task:guest-abc:t1").plan[0].result, "resumed result");
});

test("pause/cancel/approval states are respected, flags persisted", async () => {
  const kv = mockKv();
  kv.seedTask("u", baseTask({ id: "paused", status: "paused" }));
  kv.seedTask("u", baseTask({ id: "cancelled", status: "cancelled" }));
  kv.seedTask("u", baseTask({ id: "cancel-flag", cancelRequested: true }));
  kv.seedTask("u", baseTask({ id: "pause-flag", pauseRequested: true }));
  kv.seedTask("u", baseTask({ id: "awaiting", status: "awaiting_approval" }));
  kv.seedTask("u", baseTask({
    id: "needs-approval",
    plan: [{ id: "s1", label: "Send email", status: "pending", requiresApproval: true }],
  }));
  const { calls, fetchImpl } = mockFetch(() => okJson({ text: "should not run" }));
  const summary = await runTick({ kv, fetchImpl, now: T0 });
  assert.equal(calls.length, 0);
  assert.equal(summary.executed, 0);
  assert.equal(kv.task("task:u:cancel-flag").status, "cancelled");
  assert.equal(kv.task("task:u:pause-flag").status, "paused");
  const gated = kv.task("task:u:needs-approval");
  assert.equal(gated.status, "awaiting_approval");
  assert.equal(gated.currentStep, 0);

  // Backend approves + re-queues: now it runs.
  gated.status = "approved";
  gated.userId = "u"; gated.title = gated.objective || "Task"; gated.steps = gated.plan;
  gated.approval = { decision: "approved", by: "u", stepId: "s1", nonce: "n1",
    hash: await approvalHash(gated), expiresAt: iso(T0 + 3600_000), consumedAt: null };
  kv.seedTask("u", gated);
  const { calls: calls2, fetchImpl: fetch2 } = mockFetch(() => okJson({ text: "sent" }));
  await runTick({ kv, fetchImpl: fetch2, now: T0 + 60_000 });
  assert.equal(calls2.length, 1);
  assert.equal(kv.task("task:u:needs-approval").status, "completed");
});

test("cancel landing mid-step wins; step result still checkpointed", async () => {
  const kv = mockKv();
  kv.seedTask("guest-abc", baseTask());
  const fetchImpl = async () => {
    const task = kv.task("task:guest-abc:t1");
    task.status = "cancelled"; // user cancels while the step runs
    kv.seedTask("guest-abc", task);
    return okJson({ text: "partial result" });
  };
  await runTick({ kv, fetchImpl, now: T0, ownerId: "tick-a" });
  const task = kv.task("task:guest-abc:t1");
  assert.equal(task.status, "cancelled");
  assert.equal(task.plan[0].status, "completed");
  assert.equal(task.plan[0].result, "partial result");
  assert.equal(task.lease, null);
});

test("retry max 3 with backoff, then failed; backoff window skipped", async () => {
  const kv = mockKv();
  kv.seedTask("guest-abc", baseTask());
  const { calls, fetchImpl } = mockFetch(() => errJson(503, "provider_not_configured"));

  await runTick({ kv, fetchImpl, now: T0 });
  let task = kv.task("task:guest-abc:t1");
  assert.equal(task.status, "pending");
  assert.equal(task.attempts, 1);
  assert.equal(task.error, "chat_api_503:provider_not_configured");
  assert.equal(task.nextAttemptAt, iso(T0 + 60_000));
  assert.equal(task.plan[0].status, "pending");
  assert.equal(task.plan[0].idempotencyKey, "fateen-task:t1:step:s1");

  const early = await runTick({ kv, fetchImpl, now: T0 + 30_000 });
  assert.equal(early.executed, 0);
  assert.equal(early.skipped.backoff, 1);

  await runTick({ kv, fetchImpl, now: T0 + 60_000 });
  task = kv.task("task:guest-abc:t1");
  assert.equal(task.attempts, 2);
  assert.equal(task.nextAttemptAt, iso(T0 + 60_000 + 120_000));

  await runTick({ kv, fetchImpl, now: T0 + 180_000 });
  task = kv.task("task:guest-abc:t1");
  assert.equal(task.status, "failed");
  assert.equal(task.attempts, 3);
  assert.equal(task.plan[0].status, "failed");
  assert.equal(calls.length, 3);
  // Same idempotency key on every attempt.
  assert.ok(calls.every((c) => c.init.headers["idempotency-key"] === "fateen-task:t1:step:s1"));

  const after = await runTick({ kv, fetchImpl, now: T0 + 999_000 });
  assert.equal(after.executed, 0);
  assert.equal(calls.length, 3);
});

test("network failure retries; success after retry completes the step", async () => {
  const kv = mockKv();
  kv.seedTask("guest-abc", baseTask({ plan: ["Only step"] })); // string plan entry
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    if (n === 1) throw new Error("boom");
    return okJson({ text: "recovered" });
  };
  await runTick({ kv, fetchImpl, now: T0 });
  assert.equal(kv.task("task:guest-abc:t1").error, "chat_api_unreachable:fetch_failed");
  await runTick({ kv, fetchImpl, now: T0 + 60_000 });
  const task = kv.task("task:guest-abc:t1");
  assert.equal(task.status, "completed");
  assert.equal(task.plan[0].label, "Only step");
  assert.equal(task.error, null);
});

test("no-plan task runs objective as single step; aliases tolerated", async () => {
  const kv = mockKv();
  kv.seedTask("guest-xyz", {
    id: "t9", userId: "guest-xyz", goal: "Summarise this topic",
    status: "queued", createdAt: iso(T0), extraBackendField: { keep: true },
  });
  const { calls, fetchImpl } = mockFetch(() => okJson({ text: "summary" }));
  await runTick({ kv, fetchImpl, now: T0 });
  assert.equal(calls[0].body.guestId, "guest-xyz");
  const task = kv.task("task:guest-xyz:t9");
  assert.equal(task.status, "completed");
  assert.equal(task.objective, "Summarise this topic");
  assert.deepEqual(task.extraBackendField, { keep: true });
});

test("corrupt/foreign keys skipped; scan paginates past index keys", async () => {
  const kv = mockKv({
    "task:u:broken": "{not json",
    "task:malformed": "{}",
    "tasks:index:u": JSON.stringify(["t1"]),
    "other:key": "x",
  });
  kv.seedTask("u", baseTask({ guestId: "u" }));
  const { calls, fetchImpl } = mockFetch(() => okJson({ text: "ok" }));
  const summary = await runTick({ kv, fetchImpl, now: T0 });
  assert.equal(calls.length, 1);
  assert.equal(summary.skipped.invalid, 1);
});

test("pure helpers: keys, claimability, backoff, prompt, idempotency", () => {
  assert.deepEqual(parseTaskKey("task:guest-1:t1"), { user: "guest-1", id: "t1" });
  assert.equal(parseTaskKey("tasks:index:guest-1"), null);
  assert.equal(parseTaskKey("tasks:all"), null);
  assert.equal(claimability(baseTask(), T0).claimable, true);
  assert.equal(claimability(baseTask({ status: "paused" }), T0).reason, "paused");
  assert.equal(claimability(baseTask({ status: "completed" }), T0).claimable, false);
  assert.equal(backoffMs(1), 60_000);
  assert.equal(backoffMs(2), 120_000);
  assert.equal(backoffMs(99), DEFAULT_CONFIG.retryCapMs);
  const plan = normalizePlan(baseTask());
  assert.equal(idempotencyKeyFor({ id: "t1" }, plan[0], 0), "fateen-task:t1:step:s1");
  const [msg] = buildStepMessages(baseTask(), plan, 1);
  assert.equal(msg.role, "user");
  assert.match(msg.content, /Execute ONLY the current step/);
});

test("lease lost to another owner mid-claim: no API call, no overwrite", async () => {
  const kv = mockKv();
  kv.seedTask("guest-abc", baseTask());
  const origPut = kv.put.bind(kv);
  let stolen = false;
  kv.put = async (key, value) => {
    await origPut(key, value);
    if (!stolen) { // another tick's claim lands right after ours
      stolen = true;
      const task = kv.task(key);
      task.lease = { owner: "other-tick", claimedAt: iso(T0), expiresAt: iso(T0 + 180_000) };
      await origPut(key, JSON.stringify(task));
    }
  };
  const { calls, fetchImpl } = mockFetch(() => okJson({ text: "should not run" }));
  const summary = await runTick({ kv, fetchImpl, now: T0, ownerId: "tick-a" });
  assert.equal(calls.length, 0);
  assert.equal(summary.outcomes[0].outcome, "lease_lost");
  assert.equal(kv.task("task:guest-abc:t1").lease.owner, "other-tick");
});

test("worker entry: scheduled runs a tick, /health only over HTTP", async () => {
  const { default: worker } = await import("../tasks-worker/src/index.js");
  const kv = mockKv();
  kv.seedTask("guest-abc", baseTask());
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched += 1; return okJson({ text: "via cron" }); };
  try {
    let waited;
    await worker.scheduled({}, { FATEEN_KV: kv }, { waitUntil: (p) => { waited = p; } });
    await waited;
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(fetched, 1);
  assert.equal(kv.task("task:guest-abc:t1").plan[0].result, "via cron");
  const health = await worker.fetch(new Request("https://fateen-tasks.example/health"));
  assert.deepEqual(await health.json(), { ok: true, service: "fateen-tasks" });
  assert.equal((await worker.fetch(new Request("https://fateen-tasks.example/tasks"))).status, 404);
});

test("integration: execution_outcome_unknown retries same key, side effect once, then failed", async () => {
  // Worker and idempotency path share one KV, exactly as in production:
  // the worker claims/checkpoints the step, then its chat call is routed
  // through the real handleBackgroundStep. The inner execute performs a
  // side effect and then throws, so the outcome is ambiguous.
  const kv = mockKv();
  kv.seedTask("guest-abc", baseTask());
  let tickNow = T0;
  let sideEffects = 0;
  const seen = [];
  const fetchImpl = async (url, init) => {
    const request = new Request(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
    });
    const response = await handleBackgroundStep({
      request,
      env: { FATEEN_KV: kv, FATEEN_BACKGROUND_TOKEN: "test-token" },
      body: JSON.parse(init.body),
      now: tickNow,
      execute: async () => {
        sideEffects += 1; // the potentially consequential action
        throw new Error("crash after side effect");
      },
    });
    const payload = await response.clone().json();
    seen.push({
      status: response.status,
      code: payload?.error?.code,
      key: init.headers["idempotency-key"],
    });
    return response;
  };
  const config = { backgroundToken: "test-token" };

  tickNow = T0;
  await runTick({ kv, fetchImpl, now: tickNow, ownerId: "tick-a", config });
  let task = kv.task("task:guest-abc:t1");
  assert.equal(task.status, "pending");
  assert.equal(task.attempts, 1);
  assert.equal(task.error, "chat_api_503:execution_outcome_unknown");
  assert.equal(sideEffects, 1);

  tickNow = T0 + 60_000; // backoff after attempt 1
  await runTick({ kv, fetchImpl, now: tickNow, ownerId: "tick-b", config });
  task = kv.task("task:guest-abc:t1");
  assert.equal(task.status, "pending");
  assert.equal(task.attempts, 2);
  assert.equal(sideEffects, 1); // recoverable_unknown: never re-executed

  tickNow = T0 + 180_000; // backoff after attempt 2
  await runTick({ kv, fetchImpl, now: tickNow, ownerId: "tick-c", config });
  task = kv.task("task:guest-abc:t1");
  assert.equal(task.status, "failed"); // attempt budget (3) exhausted
  assert.equal(task.attempts, 3);
  assert.equal(task.plan[0].status, "failed");
  assert.equal(task.error, "chat_api_503:execution_outcome_unknown");
  assert.equal(sideEffects, 1);

  // Every attempt reached idempotency with the same key and got the
  // honest 503; no attempt repeated the side effect.
  assert.equal(seen.length, 3);
  assert.ok(seen.every((s) => s.status === 503 && s.code === "execution_outcome_unknown"));
  assert.ok(seen.every((s) => s.key === "fateen-task:t1:step:s1"));
  const idemKeys = [...kv.store.keys()].filter((k) => k.startsWith("idem:bg:"));
  assert.equal(idemKeys.length, 1);
  assert.equal(JSON.parse(kv.store.get(idemKeys[0])).state, "recoverable_unknown");

  // Terminal: further ticks make no call at all.
  tickNow = T0 + 999_000;
  const after = await runTick({ kv, fetchImpl, now: tickNow, config });
  assert.equal(after.executed, 0);
  assert.equal(seen.length, 3);
  assert.equal(sideEffects, 1);
});

test("pointsDisabled: scheduled occurrence allowed with no billing writes", async () => {
  const kv = mockKv();
  const charged = await chargeScheduledOccurrence(
    kv, "guest-abc", "occ-1", T0, { pointsDisabled: true });
  assert.equal(charged, true);
  assert.equal(kv.store.size, 0);
});

// ------------------------------------------- background continuation (#28)

test("partial step token stored on continuation step, sent once, cleared after use", async () => {
  const kv = mockKv();
  kv.seedTask("guest-abc", baseTask({
    plan: [{ id: "s1", label: "Search sources", status: "pending" }],
  }));
  const { calls, fetchImpl } = mockFetch((n) => n === 1
    ? okJson({ text: "partial findings", stopReason: "partial_budget",
        partial: true, continuable: true, continuationToken: "aaa111.bbb222" })
    : okJson({ text: "finished findings", stopReason: "completed" }));

  await runTick({ kv, fetchImpl, now: T0, ownerId: "tick-a" });
  let task = kv.task("task:guest-abc:t1");
  assert.equal(task.plan.length, 2);
  assert.equal(task.plan[1].continuationOf, "s1");
  assert.equal(task.plan[1].continuationToken, "aaa111.bbb222",
    "token server-side on continuation step only");
  assert.equal(task.plan[0].continuationToken, undefined);
  assert.ok(!JSON.stringify(task.checkpoint).includes("aaa111"),
    "token absent from checkpoint results");

  await runTick({ kv, fetchImpl, now: T0 + 60_000, ownerId: "tick-b" });
  assert.equal(calls[1].body.continuationToken, "aaa111.bbb222",
    "continuation step call carries token for exact resume");
  task = kv.task("task:guest-abc:t1");
  assert.equal(task.status, "completed");
  assert.equal(task.partial, false);
  assert.ok(!JSON.stringify(task).includes("aaa111"),
    "token cleared after use");
});

test("expired checkpoint 409 closes continuation honestly partial, no restart", async () => {
  const kv = mockKv();
  kv.seedTask("guest-abc", baseTask({
    plan: [
      { id: "s1", label: "Search sources", status: "completed",
        result: "partial findings", partial: true,
        stopReason: "partial_budget" },
      { id: "s1-cont1", label: "Continue and finish: Search sources",
        status: "pending", dependsOn: ["s1"], continuationOf: "s1",
        continuationRoot: "s1", continuationToken: "aaa111.bbb222" },
    ],
    currentStep: 1,
  }));
  const { calls, fetchImpl } = mockFetch(() =>
    errJson(409, "continuation_expired"));
  await runTick({ kv, fetchImpl, now: T0, ownerId: "tick-a" });
  const task = kv.task("task:guest-abc:t1");
  assert.equal(calls.length, 1, "no silent label-only restart call");
  assert.equal(task.status, "completed");
  assert.equal(task.partial, true, "honestly partial after expiry");
  assert.equal(task.stopReason, "partial_budget");
  assert.match(task.result, /partial findings/);
  assert.match(task.result, /stopped before finishing/);
  assert.ok(!JSON.stringify(task).includes("aaa111"), "token cleared");
});

test("malformed token from chat is not stored on continuation step", async () => {
  const kv = mockKv();
  kv.seedTask("guest-abc", baseTask({
    plan: [{ id: "s1", label: "Search sources", status: "pending" }],
  }));
  const { fetchImpl } = mockFetch(() => okJson({
    text: "partial", stopReason: "partial_budget", partial: true,
    continuationToken: "not a token!!" }));
  await runTick({ kv, fetchImpl, now: T0, ownerId: "tick-a" });
  const task = kv.task("task:guest-abc:t1");
  assert.equal(task.plan[1].continuationToken, undefined);
});
