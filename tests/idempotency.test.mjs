// Phase A Step 1: scoped, auth-first background idempotency +
// retryable response classification. Mock KV + scripted execute only;
// this proves handler behavior, not production deployment.
import test from "node:test";
import assert from "node:assert/strict";
import {
  handleBackgroundStep, isRetryableResponse, scopedBackgroundKey,
} from "../functions/_security/idempotency.js";

const G = "guest-12345678-abcd";
const G2 = "guest-87654321-wxyz";
const TOKEN = "bg-token-1234567890";
const TASK = "task-1";
const KEY = `fateen-task:${TASK}:step:step-1`;

function kvMock() {
  const store = new Map();
  return { store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, String(v)); },
    async delete(k) { store.delete(k); } };
}
function claimedTask(over = {}) {
  const now = Date.now();
  return {
    id: TASK, userId: G, guestId: G, status: "running", currentStep: 0,
    plan: [{ id: "step-1", label: "Work", status: "running", idempotencyKey: KEY }],
    lease: { owner: "worker-1", claimedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 120000).toISOString() },
    ...over,
  };
}
function req({ auth = `Bearer ${TOKEN}`, taskId = TASK, key = KEY,
  method = "POST", headers: extra = {} } = {}) {
  const headers = { "content-type": "application/json", ...extra };
  if (auth) headers.authorization = auth;
  if (taskId) headers["x-fateen-task-id"] = taskId;
  if (key) headers["idempotency-key"] = key;
  const init = { method, headers };
  if (method !== "GET" && method !== "HEAD") init.body = "{}";
  return new Request("https://alwakil.pages.dev/api/chat", init);
}
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body),
    { status, headers: { "content-type": "application/json", ...headers } });
async function run({ env, request = req(), body = { background: true, guestId: G },
  execute = async () => json({ text: "done" }) }) {
  return handleBackgroundStep({ request, env, body, execute });
}
function envWith(task = claimedTask()) {
  const kv = kvMock();
  if (task) kv.store.set(`task:${G}:${TASK}`, JSON.stringify(task));
  return { FATEEN_KV: kv, FATEEN_BACKGROUND_TOKEN: TOKEN };
}
const idemRecords = (env) =>
  [...env.FATEEN_KV.store.keys()].filter((k) => k.startsWith("idem:"));

test("classification: retryable vs terminal", () => {
  const h = new Headers();
  for (const s of [408, 409, 425, 429, 500, 503]) {
    assert.equal(isRetryableResponse(s, {}, h), true, String(s));
  }
  assert.equal(isRetryableResponse(200, { error: { code: "task_context_unverified" } }, h), true);
  assert.equal(isRetryableResponse(400, { error: { retryable: true } }, h), true);
  assert.equal(isRetryableResponse(200, {}, new Headers({ "retry-after": "5" })), true);
  for (const s of [200, 400, 401, 403, 404, 422]) {
    assert.equal(isRetryableResponse(s, { error: { code: "invalid_request" } }, h), false, String(s));
  }
});

test("auth first, fail closed: no token 503, wrong token 401, execute never runs", async () => {
  let ran = 0;
  const execute = async () => { ran++; return json({ text: "x" }); };
  let env = envWith(); delete env.FATEEN_BACKGROUND_TOKEN;
  let res = await run({ env, execute });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "background_not_configured");
  env = envWith();
  res = await run({ env, request: req({ auth: "Bearer wrong-token-000" }), execute });
  assert.equal(res.status, 401);
  res = await run({ env, request: req({ auth: null }), execute });
  assert.equal(res.status, 401);
  assert.equal(ran, 0);
  assert.deepEqual(idemRecords(env), [], "auth failures write no marker");
});

test("unauthorized/cross-task replay: stored body never returned without auth+owner+step", async () => {
  const env = envWith(claimedTask({ status: "completed", lease: null }));
  const storeKey = await scopedBackgroundKey(G, TASK, KEY);
  env.FATEEN_KV.store.set(storeKey, JSON.stringify({
    state: "completed", status: 200, body: { text: "secret result" },
    ownerId: G, taskId: TASK, stepId: "step-1" }));
  // No auth -> 401, no body.
  let res = await run({ env, request: req({ auth: null }) });
  assert.equal(res.status, 401);
  assert.ok(!(await res.text()).includes("secret result"));
  // Valid token but another guest hint -> record not found under that
  // owner -> 409, no body. Body guestId confers no authority.
  res = await run({ env, body: { background: true, guestId: G2 } });
  assert.equal(res.status, 409);
  assert.ok(!(await res.text()).includes("secret result"));
  // Valid token, correct owner, wrong task id -> 409, no body.
  res = await run({ env, request: req({ taskId: "task-2" }) });
  assert.equal(res.status, 409);
  assert.ok(!(await res.text()).includes("secret result"));
  // Legacy global key is never read.
  env.FATEEN_KV.store.set(`idem:${KEY}`, JSON.stringify(
    { state: "completed", status: 200, body: { text: "legacy" } }));
  const env2 = envWith(claimedTask({ status: "completed", lease: null }));
  env2.FATEEN_KV.store.set(`idem:${KEY}`, JSON.stringify(
    { state: "completed", status: 200, body: { text: "legacy" } }));
  let ran = 0;
  res = await run({ env: env2, execute: async () => { ran++; return json({ text: "fresh" }); } });
  assert.equal(res.status, 409, "completed task, no scoped record, lease gone: unverified, not legacy replay");
  assert.equal(ran, 0);
});

test("valid completed replay after lease release, execute not re-run", async () => {
  const env = envWith(claimedTask({ status: "completed", lease: null,
    plan: [{ id: "step-1", label: "Work", status: "completed", idempotencyKey: KEY }] }));
  const storeKey = await scopedBackgroundKey(G, TASK, KEY);
  env.FATEEN_KV.store.set(storeKey, JSON.stringify({
    state: "completed", status: 200, body: { text: "done earlier" },
    ownerId: G, taskId: TASK, stepId: "step-1" }));
  let ran = 0;
  const res = await run({ env, execute: async () => { ran++; return json({ text: "new" }); } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("idempotency-replayed"), "true");
  assert.equal((await res.json()).text, "done earlier");
  assert.equal(ran, 0);
});

test("owner mismatch in record vs hint -> 409, no marker, no execute", async () => {
  const env = envWith(claimedTask({ userId: G2, guestId: G2 }));
  let ran = 0;
  const res = await run({ env, execute: async () => { ran++; return json({}); } });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.code, "task_context_unverified");
  assert.equal(ran, 0);
  assert.deepEqual(idemRecords(env), []);
});

test("verification failures are retryable 409 with no marker; retry then succeeds", async () => {
  const cases = [
    ["absent task", null],
    ["corrupt task", "corrupt"],
    ["pending (pre-claim stale)", claimedTask({ status: "pending" })],
    ["step not running", claimedTask({ plan: [{ id: "step-1", status: "pending", idempotencyKey: KEY }] })],
    ["stored key mismatch", claimedTask({ plan: [{ id: "step-1", status: "running", idempotencyKey: "fateen-task:task-1:step:other" }] })],
    ["lease expired", claimedTask({ lease: { owner: "w", claimedAt: new Date(Date.now() - 200000).toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString() } })],
    ["lease garbage", claimedTask({ lease: { owner: "w", expiresAt: "not-a-date" } })],
    ["currentStep out of range", claimedTask({ currentStep: 5 })],
  ];
  for (const [name, task] of cases) {
    const env = envWith(task === "corrupt" ? null : task);
    if (task === "corrupt") env.FATEEN_KV.store.set(`task:${G}:${TASK}`, "{not json");
    let ran = 0;
    const res = await run({ env, execute: async () => { ran++; return json({ text: "x" }); } });
    assert.equal(res.status, 409, name);
    assert.equal(ran, 0, name);
    assert.deepEqual(idemRecords(env), [], `${name}: no marker written`);
  }
  // Same key succeeds once the claim becomes visible.
  const env = envWith(null);
  let res = await run({ env });
  assert.equal(res.status, 409);
  env.FATEEN_KV.store.set(`task:${G}:${TASK}`, JSON.stringify(claimedTask()));
  res = await run({ env });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).text, "done");
});

test("KV unavailable -> 503 retryable, no execute", async () => {
  const env = { FATEEN_BACKGROUND_TOKEN: TOKEN,
    FATEEN_KV: { async get() { throw new Error("down"); }, async put() {} } };
  let ran = 0;
  const res = await run({ env, execute: async () => { ran++; return json({}); } });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "kv_unavailable");
  assert.equal(ran, 0);
  const noKv = await run({ env: { FATEEN_BACKGROUND_TOKEN: TOKEN } });
  assert.equal(noKv.status, 503);
});

test("terminal response cached scoped; retry replays without re-executing", async () => {
  const env = envWith();
  let ran = 0;
  const execute = async () => { ran++; return json({ text: `run-${ran}` }); };
  let res = await run({ env, execute });
  assert.equal((await res.json()).text, "run-1");
  const keys = idemRecords(env);
  assert.equal(keys.length, 1);
  assert.ok(keys[0].startsWith(`idem:bg:${G}:${TASK}:`), keys[0]);
  assert.ok(!keys[0].includes(KEY), "raw key hashed, not a path segment");
  res = await run({ env, execute });
  assert.equal(res.headers.get("idempotency-replayed"), "true");
  assert.equal((await res.json()).text, "run-1");
  assert.equal(ran, 1);
});

test("retryable inner responses released, never cached; retry re-executes", async () => {
  for (const [name, first] of [
    ["409 unverified", json({ error: { code: "task_context_unverified", message: "x" } }, 409)],
    ["429", json({ error: { code: "rate_limited", message: "x" } }, 429)],
    ["503", json({ error: { code: "provider_unavailable", message: "x" } }, 503)],
    ["non-json", new Response("oops", { status: 200 })],
  ]) {
    const env = envWith();
    let ran = 0;
    const execute = async () => (++ran === 1 ? first : json({ text: "recovered" }));
    let res = await run({ env, execute });
    assert.equal(res.status, first.status, name);
    const record = JSON.parse(env.FATEEN_KV.store.get(idemRecords(env)[0]));
    assert.equal(record.state, "retryable", name);
    res = await run({ env, execute });
    assert.equal(res.status, 200, name);
    assert.equal((await res.json()).text, "recovered", name);
    assert.equal(ran, 2, name);
  }
});

test("deterministic 4xx cached as completed (terminal for the step key)", async () => {
  const env = envWith();
  let ran = 0;
  const execute = async () => { ran++; return json({ error: { code: "invalid_request", message: "bad" } }, 400); };
  let res = await run({ env, execute });
  assert.equal(res.status, 400);
  res = await run({ env, execute });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("idempotency-replayed"), "true");
  assert.equal(ran, 1);
});

test("fresh running marker -> 409 in_progress, not overwritten", async () => {
  const env = envWith();
  const storeKey = await scopedBackgroundKey(G, TASK, KEY);
  const marker = JSON.stringify({ state: "running", at: Date.now(),
    ownerId: G, taskId: TASK, stepId: "step-1" });
  env.FATEEN_KV.store.set(storeKey, marker);
  let ran = 0;
  const res = await run({ env, execute: async () => { ran++; return json({}); } });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.code, "idempotency_in_progress");
  assert.equal(ran, 0);
  assert.equal(env.FATEEN_KV.store.get(storeKey), marker);
});

test("malformed headers -> 400 before any KV read", async () => {
  const env = envWith();
  let reads = 0;
  const orig = env.FATEEN_KV.get.bind(env.FATEEN_KV);
  env.FATEEN_KV.get = async (k) => { reads++; return orig(k); };
  for (const request of [req({ taskId: null }), req({ key: null }),
    req({ taskId: "bad:id" }), req({ key: "short" })]) {
    const res = await run({ env, request });
    assert.equal(res.status, 400);
  }
  const res = await run({ env, body: { background: true, guestId: "x" } });
  assert.equal(res.status, 400);
  assert.equal(reads, 0);
});

test("basic checks before replay: cross-origin/method/content-type cannot replay", async () => {
  const env = envWith(claimedTask({ status: "completed", lease: null,
    plan: [{ id: "step-1", status: "completed", idempotencyKey: KEY }] }));
  const storeKey = await scopedBackgroundKey(G, TASK, KEY);
  env.FATEEN_KV.store.set(storeKey, JSON.stringify({
    state: "completed", status: 200, body: { text: "stored result" },
    ownerId: G, taskId: TASK, stepId: "step-1" }));
  let ran = 0;
  const execute = async () => { ran++; return json({ text: "new" }); };
  // Present cross-origin Origin -> 403, stored body not returned.
  let res = await run({ env, execute,
    request: req({ headers: { origin: "https://evil.example" } }) });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, "cross_origin_forbidden");
  // Wrong method -> 405, no replay.
  res = await run({ env, execute, request: req({ method: "GET" }) });
  assert.equal(res.status, 405);
  assert.equal((await res.json()).error.code, "method_not_allowed");
  // Wrong Content-Type -> 415, no replay.
  res = await run({ env, execute,
    request: req({ headers: { "content-type": "text/plain" } }) });
  assert.equal(res.status, 415);
  assert.equal((await res.json()).error.code, "unsupported_media_type");
  // OPTIONS answered as before, no replay body.
  res = await run({ env, execute, request: req({ method: "OPTIONS" }) });
  assert.equal(res.status, 204);
  assert.equal(await res.text(), "");
  assert.equal(ran, 0, "execute never runs for basic-check failures");
  // Authenticated worker exemption preserved: missing Origin under
  // STRICT_ORIGIN (and no session cookie) still replays.
  env.STRICT_ORIGIN = "1";
  env.REQUIRE_SESSION = "1";
  res = await run({ env, execute });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).text, "stored result");
  // Same-origin Origin also replays.
  res = await run({ env, execute,
    request: req({ headers: { origin: "https://alwakil.pages.dev" } }) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).text, "stored result");
  assert.equal(ran, 0);
});

test("execute() exception -> recoverable_unknown, never success, never re-executed", async () => {
  const env = envWith();
  let ran = 0;
  const execute = async () => { ran++; throw new Error("boom after side effect"); };
  let res = await run({ env, execute });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "execution_outcome_unknown");
  assert.equal(ran, 1);
  const record = JSON.parse(env.FATEEN_KV.store.get(idemRecords(env)[0]));
  assert.equal(record.state, "recoverable_unknown");
  assert.equal(record.code, "execute_exception");
  // Worker retries under the same key: honest unknown each time,
  // execute is NOT repeated (attempt budget then fails the step).
  for (let i = 0; i < 2; i++) {
    res = await run({ env, execute: async () => { ran++; return json({ text: "retry" }); } });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, "execution_outcome_unknown");
  }
  assert.equal(ran, 1, "ambiguous side effect never repeated");
});

test("stale running marker -> recoverable_unknown, no reclaim-and-repeat", async () => {
  const env = envWith();
  const storeKey = await scopedBackgroundKey(G, TASK, KEY);
  env.FATEEN_KV.store.set(storeKey, JSON.stringify({
    state: "running", at: Date.now() - 181000,
    ownerId: G, taskId: TASK, stepId: "step-1" }));
  let ran = 0;
  const res = await run({ env, execute: async () => { ran++; return json({ text: "x" }); } });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "execution_outcome_unknown");
  assert.equal(ran, 0);
  const record = JSON.parse(env.FATEEN_KV.store.get(storeKey));
  assert.equal(record.state, "recoverable_unknown");
  assert.equal(record.code, "stale_running_marker");
});

test("completed write failure -> recoverable_unknown, 503 not success, never re-executed", async () => {
  const env = envWith();
  const originalPut = env.FATEEN_KV.put.bind(env.FATEEN_KV);
  env.FATEEN_KV.put = async (k, v, opts) => {
    if (JSON.parse(v).state === "completed") throw new Error("kv write failed");
    return originalPut(k, v, opts);
  };
  let ran = 0;
  const execute = async () => { ran++; return json({ text: "done" }); };
  let res = await run({ env, execute });
  assert.equal(res.status, 503, "terminal success is not returned when it was not durably recorded");
  assert.equal((await res.json()).error.code, "execution_outcome_unknown");
  assert.equal(ran, 1);
  const record = JSON.parse(env.FATEEN_KV.store.get(idemRecords(env)[0]));
  assert.equal(record.state, "recoverable_unknown");
  assert.equal(record.code, "completed_write_failed");
  assert.equal(record.ownerId, G);
  assert.equal(record.taskId, TASK);
  assert.equal(record.stepId, "step-1");
  for (let i = 0; i < 2; i++) {
    res = await run({ env, execute });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, "execution_outcome_unknown");
  }
  assert.equal(ran, 1, "ambiguous completed outcome never repeated under same key");
});

test("completed + recoverable_unknown writes fail -> stale-running fallback, never re-executed", async () => {
  const env = envWith();
  const originalPut = env.FATEEN_KV.put.bind(env.FATEEN_KV);
  let failTerminalWrites = true;
  env.FATEEN_KV.put = async (k, v, opts) => {
    const state = JSON.parse(v).state;
    if (failTerminalWrites && (state === "completed" || state === "recoverable_unknown")) {
      throw new Error("kv write failed");
    }
    return originalPut(k, v, opts);
  };
  let ran = 0;
  const execute = async () => { ran++; return json({ text: "done" }); };
  let res = await run({ env, execute });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "execution_outcome_unknown");
  assert.equal(ran, 1);
  const storeKey = idemRecords(env)[0];
  let record = JSON.parse(env.FATEEN_KV.store.get(storeKey));
  assert.equal(record.state, "running", "fallback marker remains when unknown write also fails");
  // Immediate retry sees the fresh running marker and does not repeat.
  res = await run({ env, execute });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.code, "idempotency_in_progress");
  assert.equal(ran, 1);
  // Once stale, the existing conversion records recoverable_unknown
  // and still refuses automatic re-execution.
  record.at = Date.now() - 181000;
  env.FATEEN_KV.store.set(storeKey, JSON.stringify(record));
  failTerminalWrites = false;
  res = await run({ env, execute });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "execution_outcome_unknown");
  record = JSON.parse(env.FATEEN_KV.store.get(storeKey));
  assert.equal(record.state, "recoverable_unknown");
  assert.equal(record.code, "stale_running_marker");
  assert.equal(ran, 1, "execute never repeated across fallback retries");
});
