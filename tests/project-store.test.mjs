// Phase A Step 3: persistent project store in FATEEN_KV.
// Trusted ctx.projectContext (Step 2 shapes) + KV -> persisted
// projects with backup/checksum/lease/fence/operation machine/
// counters/association recovery. No KV or no context -> in-memory
// fallback with persisted:false disclosed. Mock KV is strongly
// consistent; hooks simulate put failures, corruption, and a
// concurrent writer. Provided opId/invocationId are exercised via
// direct handler calls (executeTool does not thread them yet).
import test from "node:test";
import assert from "node:assert/strict";
import { executeTool, toolRegistry, createProjectStore } from "../functions/_tools/index.js";
import {
  PROJECT_LIMITS, projectKey, projectBackupKey, projectLeaseKey,
  taskProjectKey, projectActiveKey, sealRecord, verifySealedRecord,
  sha256Hex, commitProjectRecord, reserveExecutionScope,
  containsSecretShapedContent,
} from "../functions/_db.js";

const OWNER = "guest-12345678-abcd";
const OTHER = "guest-87654321-wxyz";
const TASK = "task-1";
const BG = { ownerId: OWNER, taskId: TASK, stepId: "step-1",
  scopeKey: `fateen-task:${TASK}:step:step-1`, mode: "background" };
const BG2 = { ...BG, stepId: "step-2", scopeKey: `fateen-task:${TASK}:step:step-2` };
const FG = { ownerId: OWNER, mode: "foreground" };

function kvMock() {
  const store = new Map();
  const kv = { store, failWhen: null, onPut: null,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) {
      if (kv.failWhen?.(k)) throw new Error(`injected put failure ${k}`);
      store.set(k, String(v));
      kv.onPut?.(k, String(v));
    },
    async delete(k) { store.delete(k); } };
  return kv;
}
function wandbox(counter, result = {}) {
  return async () => {
    counter.count += 1;
    return Response.json({ status: "0", program_output: "5\n",
      program_error: "", compiler_error: "", ...result });
  };
}
function runner(env, projectContext, fetchImpl, projectStore = createProjectStore()) {
  return (name, args) => executeTool(toolRegistry,
    { name, args, env, fetchImpl, projectStore, projectContext });
}
function direct(name, args, ctx) {
  return toolRegistry.get(name).handler(args,
    { projectStore: createProjectStore(), ...ctx });
}
const parse = (kv, key) => JSON.parse(kv.store.get(key));

test("background persisted flow: keys, checksum, exact sha/bytes, association, recovery, export", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv }, counter = { count: 0 };
  const run = runner(env, BG, wandbox(counter));
  const p = await run("create_project", { name: "calc", language: "python" });
  assert.equal(p.persisted, true);
  assert.equal(p.activeProjectId, p.projectId);
  assert.equal(p.operation.state, "completed");
  assert.ok(kv.store.has(projectKey(OWNER, p.projectId)));
  assert.ok(kv.store.has(projectBackupKey(OWNER, p.projectId)));
  const assoc = parse(kv, taskProjectKey(OWNER, TASK));
  assert.equal(assoc.activeProjectId, p.projectId);
  assert.ok(await verifySealedRecord(assoc));

  const content = "print('héllo 🌍')  \n# trailing space kept \n";
  const w = await run("write_code", { path: "main.py", content }); // omitted id
  assert.equal(w.projectId, p.projectId);
  assert.equal(w.files[0].sha256, await sha256Hex(content));
  assert.equal(w.files[0].sizeBytes, new TextEncoder().encode(content).length);
  const record = parse(kv, projectKey(OWNER, p.projectId));
  assert.ok(await verifySealedRecord(record));
  assert.equal(record.files[0].content, content, "exact content, never normalized");
  assert.equal(record.files[0].sha256, await sha256Hex(content));

  const ex = await run("execute_code", {});
  assert.equal(ex.persisted, true);
  assert.equal(ex.execution.ok, true);
  assert.equal(ex.operation.state, "completed");
  assert.deepEqual(ex.executionCounters,
    { scope: 1, scopeCap: 8, lifetime: 1, lifetimeCap: 40 });

  // Fresh run, next step of same task: association recovers the project.
  const run2 = runner(env, BG2, wandbox(counter));
  const out = await run2("read_execution_output", {});
  assert.equal(out.project.projectId, p.projectId);
  assert.equal(out.history.length, 1);
  assert.equal(out.history[0].stdout, "5\n");
  const exp = await run2("export_project", {});
  const zip = Buffer.from(exp.artifact.content, "base64");
  assert.equal(exp.artifact.sha256, await sha256Hex(zip));
  assert.equal(exp.artifact.sizeBytes, zip.length);
  assert.ok(zip.includes(Buffer.from(content)), "zip carries exact file bytes");
  assert.equal(exp.artifact.storage, "inline-base64");
  assert.ok(!JSON.stringify([...kv.store.entries()]).includes(BG.scopeKey),
    "scopeKey itself is never persisted (counter key is its hash)");
});

test("foreground persisted: active pointer recovery; cross-owner is not-found", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv }, counter = { count: 0 };
  const run = runner(env, FG, wandbox(counter));
  const p = await run("create_project", { name: "site", language: "html" });
  assert.equal(parse(kv, projectActiveKey(OWNER)).activeProjectId, p.projectId);
  await run("write_code", { path: "index.html", content: "<html>hi</html>" });
  const ex = await run("execute_code", {});
  assert.equal(ex.execution.status, "not_server_executed");
  assert.equal(ex.executionCounters.lifetime, 0, "HTML consumes no execution quota");
  assert.equal(counter.count, 0);

  const fresh = runner(env, FG, wandbox(counter));
  assert.equal((await fresh("inspect_errors", {})).project.projectId, p.projectId);

  const otherFg = runner(env, { ownerId: OTHER, mode: "foreground" }, wandbox(counter));
  await assert.rejects(() => otherFg("read_execution_output", { projectId: p.projectId }),
    (e) => e.status === 404 && e.code === "project_not_found");
  await assert.rejects(() => otherFg("read_execution_output", {}),
    (e) => e.status === 404);
  const otherBg = runner(env, { ...BG, ownerId: OTHER }, wandbox(counter));
  await assert.rejects(() => otherBg("write_code", { path: "x.py", content: "x" }),
    (e) => e.status === 404, "another owner's task association does not resolve");
  await assert.rejects(() => run("read_execution_output", { projectId: "proj-nope" }),
    (e) => e.status === 404);
});

test("fallback: no KV or no/malformed context -> in-memory, persisted:false, KV untouched", async () => {
  const counter = { count: 0 };
  const noKv = runner({ CODE_SANDBOX_PUBLIC: "1" }, BG, wandbox(counter));
  const p1 = await noKv("create_project", { name: "a", language: "python" });
  assert.equal(p1.persisted, false);
  assert.match(p1.note, /in-memory only \(FATEEN_KV is not configured\)/);
  await noKv("write_code", { path: "main.py", content: "print(5)" });
  assert.equal((await noKv("execute_code", {})).execution.ok, true);

  const kv = kvMock();
  const noCtx = runner({ FATEEN_KV: kv }, null, wandbox(counter));
  const p2 = await noCtx("create_project", { name: "b", language: "python" });
  assert.equal(p2.persisted, false);
  assert.match(p2.note, /no trusted project context/);
  assert.equal(kv.store.size, 0, "nothing persisted without a trusted owner");

  const malformed = runner({ FATEEN_KV: kv },
    { ownerId: OTHER, mode: "background" }, wandbox(counter));
  assert.equal((await malformed("create_project",
    { name: "c", language: "python" })).persisted, false);
  assert.equal(kv.store.size, 0);
});

test("deterministic create: scope retry dedupes, provided invocation/op ids, conflicts", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv };
  const run = runner(env, BG, wandbox({ count: 0 }));
  const a = await run("create_project", { name: "calc", language: "python" });
  const b = await runner(env, BG, wandbox({ count: 0 }))
    ("create_project", { name: "calc", language: "python" });
  assert.equal(b.projectId, a.projectId);
  assert.equal(b.operation.deduplicated, true);
  const c = await run("create_project", { name: "other", language: "python" });
  assert.notEqual(c.projectId, a.projectId, "same step, different project");

  const fg = { env, projectContext: FG };
  const i1 = await direct("create_project", { name: "x", language: "python" },
    { ...fg, invocationId: "inv-1" });
  const i2 = await direct("create_project", { name: "x", language: "python" },
    { ...fg, invocationId: "inv-1" });
  assert.equal(i2.projectId, i1.projectId);
  const i3 = await direct("create_project", { name: "y", language: "python" },
    { ...fg, invocationId: "inv-1" });
  assert.notEqual(i3.projectId, i1.projectId);
  const o1 = await direct("create_project", { name: "x", language: "python" },
    { ...fg, opId: "op-create-1" });
  await assert.rejects(() => direct("create_project",
    { name: "different", language: "python" }, { ...fg, opId: "op-create-1" }),
    (e) => e.status === 409 && e.code === "operation_conflict");
  assert.ok(o1.projectId);
  // Foreground without invocation: intentional new projects.
  const f1 = await runner(env, FG, null)("create_project", { name: "x", language: "python" });
  const f2 = await runner(env, FG, null)("create_project", { name: "x", language: "python" });
  assert.notEqual(f1.projectId, f2.projectId);
});

test("association failure: retryable, no success, retry registers same project", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv };
  let fail = true;
  kv.failWhen = (k) => fail && k.startsWith("task-project:");
  const run = runner(env, BG, wandbox({ count: 0 }));
  await assert.rejects(() => run("create_project", { name: "calc", language: "python" }),
    (e) => e.status === 503 && e.code === "task_project_association_failed" &&
      e.retryable === true);
  const projectKeys = [...kv.store.keys()].filter((k) => k.startsWith("project:"));
  assert.equal(projectKeys.length, 1, "project commit itself landed");
  assert.ok(![...kv.store.keys()].some((k) => k.startsWith("task-project:")));
  fail = false;
  const retry = await runner(env, BG, wandbox({ count: 0 }))
    ("create_project", { name: "calc", language: "python" });
  assert.equal(retry.operation.deduplicated, true);
  assert.equal(parse(kv, taskProjectKey(OWNER, TASK)).activeProjectId, retry.projectId);
  assert.equal(parse(kv, projectKey(OWNER, retry.projectId))
    .operations[retry.operation.id].state, "completed");
});

test("secret-shaped content: 422, no partial write; env-var reads allowed; stdin checked", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv }, counter = { count: 0 };
  const run = runner(env, BG, wandbox(counter));
  await run("create_project", { name: "calc", language: "python" });
  await run("write_code", { path: "main.py", content: "print(5)\n" });
  const snapshot = JSON.stringify([...kv.store.entries()].sort());
  const secrets = [
    'KEY = "sk-1234567890abcdefghij"\n',
    'password = "hunter2hunter"\n',
    "-----BEGIN PRIVATE KEY-----\nabc\n",
    "API_KEY=supersecretvalue123\n",
    'url = "https://user:passw0rd@example.com/"\n',
  ];
  for (const content of secrets) {
    await assert.rejects(() => run("write_code", { path: "main.py", content }),
      (e) => e.status === 422 && e.code === "secret_detected", content);
  }
  assert.equal(JSON.stringify([...kv.store.entries()].sort()), snapshot,
    "rejected writes leave KV byte-identical");
  assert.equal(containsSecretShapedContent('api_key = os.environ["API_KEY"]'), false);
  await run("write_code", { path: "cfg.py",
    content: 'import os\napi_key = os.environ["API_KEY"]\n' });
  await assert.rejects(() => run("execute_code",
    { stdin: "sk-1234567890abcdefghij" }),
    (e) => e.status === 422 && e.code === "secret_detected");
  assert.equal(counter.count, 0, "secret stdin never reaches the sandbox");
});

test("limits: 20 files, 50k/file, 150k total, serialized cap, no partial", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv };
  const run = runner(env, FG, wandbox({ count: 0 }));
  const p = await run("create_project", { name: "big", language: "python" });
  for (let i = 0; i < 20; i++) {
    await run("write_code", { projectId: p.projectId, path: `f${i}.py`, content: "x" });
  }
  await assert.rejects(() => run("write_code",
    { projectId: p.projectId, path: "f20.py", content: "x" }), /file limit \(20\)/);
  assert.equal(parse(kv, projectKey(OWNER, p.projectId)).files.length, 20);

  const p2 = await run("create_project", { name: "big2", language: "python" });
  await assert.rejects(() => direct("write_code",
    { projectId: p2.projectId, path: "a.py", content: "a".repeat(50_001) },
    { env, projectContext: FG }), /50.?000|too large/i);
  for (const f of ["a.py", "b.py", "c.py"]) {
    await run("write_code", { projectId: p2.projectId, path: f, content: "a".repeat(50_000) });
  }
  await assert.rejects(() => run("write_code",
    { projectId: p2.projectId, path: "d.py", content: "b" }), /too large/);
  assert.equal(parse(kv, projectKey(OWNER, p2.projectId)).files.length, 3);

  await assert.rejects(() => commitProjectRecord(env, OWNER,
    { id: "proj-huge", ownerId: OWNER, fence: 1, fenceToken: "t",
      blob: "x".repeat(PROJECT_LIMITS.maxSerializedBytes + 1) },
    { expectedFence: null }),
    (e) => e.status === 413 && e.code === "project_too_large");
  assert.ok(!kv.store.has(projectKey(OWNER, "proj-huge")));
});

test("backup recovery: corrupt/tampered primary restored; both corrupt is explicit", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv };
  const run = runner(env, FG, wandbox({ count: 0 }));
  const p = await run("create_project", { name: "calc", language: "python" });
  await run("write_code", { path: "main.py", content: "print(5)\n" });
  const key = projectKey(OWNER, p.projectId);

  kv.store.set(key, "not json{{{");
  let out = await runner(env, FG, null)("read_execution_output", { projectId: p.projectId });
  assert.equal(out.project.recoveredFromBackup, true);
  assert.ok(await verifySealedRecord(parse(kv, key)), "primary restored from backup");

  const tampered = parse(kv, key);
  tampered.files[0].content = "print('evil')\n"; // checksum now invalid
  kv.store.set(key, JSON.stringify(tampered));
  out = await runner(env, FG, null)("read_execution_output", { projectId: p.projectId });
  assert.equal(out.project.recoveredFromBackup, true);
  assert.equal(parse(kv, key).files[0].content, "print(5)\n");

  const resealed = await sealRecord({ ...parse(kv, key),
    files: [{ path: "main.py", content: "print('evil')\n",
      sha256: "0".repeat(64), sizeBytes: 14 }] });
  kv.store.set(key, JSON.stringify(resealed)); // checksum ok, file sha wrong
  out = await runner(env, FG, null)("read_execution_output", { projectId: p.projectId });
  assert.equal(out.project.recoveredFromBackup, true);
  assert.equal(parse(kv, key).files[0].content, "print(5)\n");

  kv.store.set(key, "junk");
  kv.store.set(projectBackupKey(OWNER, p.projectId), "junk");
  await assert.rejects(() => runner(env, FG, null)
    ("read_execution_output", { projectId: p.projectId }),
    (e) => e.status === 503 && e.code === "project_corrupt");
});

test("writer lease: live holder blocks (task and foreground), expiry and same-op reclaim", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv };
  const run = runner(env, FG, wandbox({ count: 0 }));
  const p = await run("create_project", { name: "calc", language: "python" });
  await run("write_code", { path: "main.py", content: "print(1)\n" });
  const leaseKey = projectLeaseKey(OWNER, p.projectId);
  const plant = async (over) => kv.store.set(leaseKey, JSON.stringify(await sealRecord({
    ownerId: OWNER, projectId: p.projectId, opId: "other-op", mode: "background",
    taskId: TASK, stepId: "step-9", token: "tok-other",
    acquiredAt: new Date().toISOString(),
    expiresAtMs: Date.now() + 60_000, ...over })));

  await plant({});
  await assert.rejects(() => run("write_code",
    { projectId: p.projectId, path: "main.py", content: "print(2)\n" }),
    (e) => e.status === 409 && e.code === "project_writer_lease_held" && e.retryable);
  assert.equal(parse(kv, projectKey(OWNER, p.projectId)).files[0].content, "print(1)\n");

  await plant({ expiresAtMs: Date.now() - 1000 });
  await run("write_code", { projectId: p.projectId, path: "main.py", content: "print(2)\n" });
  assert.ok(!kv.store.has(leaseKey), "lease released after the write");

  await plant({ opId: "op-mine" });
  await direct("write_code",
    { projectId: p.projectId, path: "main.py", content: "print(3)\n" },
    { env, projectContext: FG, opId: "op-mine" });
  assert.equal(parse(kv, projectKey(OWNER, p.projectId)).files[0].content, "print(3)\n");
});

test("fence conflict: stale expected fence rejected; concurrent writer merged on execute", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv };
  const run = runner(env, FG, wandbox({ count: 0 }));
  const p = await run("create_project", { name: "calc", language: "python" });
  await run("write_code", { path: "main.py", content: "print(5)\n" });
  const key = projectKey(OWNER, p.projectId);
  const before = parse(kv, key);
  await assert.rejects(() => commitProjectRecord(env, OWNER,
    { ...before, fence: before.fence + 1, fenceToken: "stale" },
    { expectedFence: before.fence - 1 }),
    (e) => e.status === 409 && e.code === "project_version_conflict");
  assert.equal(parse(kv, key).fence, before.fence, "nothing overwritten");

  // Another writer commits while the sandbox runs (lease expired).
  const fetchImpl = async () => {
    const current = parse(kv, key);
    const renamed = await sealRecord({ ...current, name: "renamed",
      fence: current.fence + 1, fenceToken: "other-writer" });
    kv.store.set(projectBackupKey(OWNER, p.projectId), JSON.stringify(renamed));
    kv.store.set(key, JSON.stringify(renamed));
    return Response.json({ status: "0", program_output: "5\n", program_error: "" });
  };
  const ex = await runner(env, FG, fetchImpl)("execute_code", { projectId: p.projectId });
  assert.equal(ex.execution.ok, true);
  assert.equal(ex.execution.persistenceMergedAfterConflict, true);
  const after = parse(kv, key);
  assert.equal(after.name, "renamed", "concurrent change preserved");
  assert.equal(after.history.at(-1).stdout, "5\n", "real execution history merged");
});

test("operation machine: reserved->running->completed observed; replay dedupes; write replay rules", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv }, counter = { count: 0 };
  const states = [];
  kv.onPut = (k, v) => {
    if (!k.startsWith("project:")) return;
    const rec = JSON.parse(v);
    states.push(Object.values(rec.operations).map((o) => `${o.kind}:${o.state}`).join(","));
  };
  const run = runner(env, BG, wandbox(counter));
  const p = await run("create_project", { name: "calc", language: "python" });
  assert.ok(states.some((s) => s.includes("create_project:reserved")));
  assert.ok(states.some((s) => s.includes("create_project:running")));
  assert.ok(states.at(-1).includes("create_project:completed"));

  await run("write_code", { path: "main.py", content: "print(5)\n" });
  const v1 = parse(kv, projectKey(OWNER, p.projectId)).version;
  const replayWrite = await run("write_code", { path: "main.py", content: "print(5)\n" });
  assert.equal(replayWrite.operation.deduplicated, true);
  assert.equal(parse(kv, projectKey(OWNER, p.projectId)).version, v1,
    "identical write replay does not bump version");
  await run("write_code", { path: "main.py", content: "print(6)\n" });
  const rewrite = await run("write_code", { path: "main.py", content: "print(5)\n" });
  assert.notEqual(rewrite.operation.deduplicated, true,
    "same content after an overwrite is a real new write");
  assert.equal(parse(kv, projectKey(OWNER, p.projectId)).files[0].content, "print(5)\n");

  states.length = 0;
  const ex = await run("execute_code", {});
  assert.ok(states.some((s) => s.includes("run:reserved")));
  assert.ok(states.some((s) => s.includes("run:running")));
  assert.ok(states.at(-1).includes("run:completed"));
  const replay = await run("execute_code", {});
  assert.equal(replay.execution.deduplicated, true);
  assert.equal(counter.count, 1, "replay does not re-run the sandbox");
  assert.equal(replay.executionCounters.lifetime, 1, "replay does not recount");
});

test("operation failures: provider failure -> recoverable_unknown + new attempt; quota -> failed; stale running", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv };
  let fail = true, calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return fail ? new Response("502", { status: 502 })
      : Response.json({ status: "0", program_output: "5\n", program_error: "" });
  };
  const run = runner(env, BG, fetchImpl);
  const p = await run("create_project", { name: "calc", language: "python" });
  await run("write_code", { path: "main.py", content: "print(5)\n" });
  await assert.rejects(() => run("execute_code", {}),
    (e) => e.code === "code_provider_error");
  let record = parse(kv, projectKey(OWNER, p.projectId));
  assert.ok(Object.values(record.operations)
    .some((o) => o.kind === "run" && o.state === "recoverable_unknown"));
  fail = false;
  const retry = await run("execute_code", {});
  assert.equal(retry.execution.ok, true, "deterministic retry is a new attempt");
  record = parse(kv, projectKey(OWNER, p.projectId));
  assert.equal(record.executionsLifetime, 2);

  // Stale running op (crashed attempt): surfaced, not silently re-run.
  const key = projectKey(OWNER, p.projectId);
  record = parse(kv, key);
  const completed = Object.values(record.operations)
    .find((o) => o.kind === "run" && o.state === "completed");
  for (const o of Object.values(record.operations)) {
    if (o.id !== completed.id) o.updatedAt = new Date(Date.now() - 20 * 60_000).toISOString();
  }
  record.operations[completed.id] = { ...completed, state: "running",
    updatedAt: new Date(Date.now() - 10 * 60_000).toISOString() };
  const sealed = await sealRecord(record);
  kv.store.set(key, JSON.stringify(sealed));
  kv.store.set(projectBackupKey(OWNER, p.projectId), JSON.stringify(sealed));
  const callsBefore = calls;
  await assert.rejects(() => run("execute_code", {}),
    (e) => e.status === 409 && e.code === "operation_recoverable_unknown");
  assert.equal(calls, callsBefore, "unknown outcome is not blindly re-run");
  assert.equal(parse(kv, key).operations[completed.id].state, "recoverable_unknown");
  assert.equal((await run("execute_code", {})).execution.ok, true);

  // Quota is a definitive failure; same provided opId replays the error.
  const quotaFetch = async () => new Response("429", { status: 429 });
  const ctx = { env, projectContext: FG, fetchImpl: quotaFetch, opId: "op-quota-1" };
  await assert.rejects(() => direct("execute_code", { projectId: p.projectId }, ctx),
    (e) => e.code === "code_quota_exhausted");
  assert.equal(parse(kv, key).operations["op-quota-1"].state, "failed");
  await assert.rejects(() => direct("execute_code", { projectId: p.projectId }, ctx),
    (e) => e.code === "code_quota_exhausted");
});

test("execution counters: scope cap 8, next scope allowed, lifetime cap 40, opId dedupe", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv }, counter = { count: 0 };
  const run = runner(env, BG, wandbox(counter));
  const p = await run("create_project", { name: "calc", language: "python" });
  for (let i = 0; i < 8; i++) {
    await run("write_code", { path: "main.py", content: `print(${i})\n` });
    assert.equal((await run("execute_code", {})).execution.ok, true);
  }
  assert.equal(counter.count, 8);
  await run("write_code", { path: "main.py", content: "print(99)\n" });
  await assert.rejects(() => run("execute_code", {}),
    (e) => e.status === 429 && e.code === "code_quota_exhausted" && /scope/.test(e.message));
  assert.equal(counter.count, 8, "cap blocks before the sandbox");
  const scopeKeys = [...kv.store.keys()].filter((k) => k.startsWith("project-exec-scope:"));
  assert.equal(scopeKeys.length, 1);
  assert.equal(parse(kv, scopeKeys[0]).count, 8);
  assert.ok(await verifySealedRecord(parse(kv, scopeKeys[0])));

  const nextStep = runner(env, BG2, wandbox(counter));
  const ex = await nextStep("execute_code", {});
  assert.equal(ex.execution.ok, true, "new scope has its own counter");
  assert.equal(ex.executionCounters.lifetime, 9);

  const key = projectKey(OWNER, p.projectId);
  const record = parse(kv, key);
  const sealed = await sealRecord({ ...record, executionsLifetime: 40 });
  kv.store.set(key, JSON.stringify(sealed));
  kv.store.set(projectBackupKey(OWNER, p.projectId), JSON.stringify(sealed));
  await nextStep("write_code", { path: "main.py", content: "print(100)\n" });
  await assert.rejects(() => nextStep("execute_code", {}),
    (e) => e.status === 429 && /lifetime/.test(e.message));

  const kv2 = kvMock(), env2 = { FATEEN_KV: kv2 };
  assert.equal((await reserveExecutionScope(env2, OWNER, "scope-x", "op-1")).count, 1);
  const again = await reserveExecutionScope(env2, OWNER, "scope-x", "op-1");
  assert.deepEqual([again.count, again.alreadyCounted], [1, true]);
});

test("KV put failure mid-write: old primary intact, retry applies exactly once", async () => {
  const kv = kvMock(), env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv };
  const run = runner(env, FG, wandbox({ count: 0 }));
  const p = await run("create_project", { name: "calc", language: "python" });
  await run("write_code", { path: "main.py", content: "print(1)\n" });
  const key = projectKey(OWNER, p.projectId);
  const versionBefore = parse(kv, key).version;
  let fail = true;
  kv.failWhen = (k) => fail && k === key;
  await assert.rejects(() => run("write_code",
    { projectId: p.projectId, path: "main.py", content: "print(2)\n" }),
    (e) => e.retryable === true);
  fail = false;
  assert.equal(parse(kv, key).files[0].content, "print(1)\n",
    "primary still holds the old exact content");
  const retry = await run("write_code",
    { projectId: p.projectId, path: "main.py", content: "print(2)\n" });
  assert.equal(retry.operation.state, "completed");
  const after = parse(kv, key);
  assert.equal(after.files[0].content, "print(2)\n");
  assert.equal(after.version, versionBefore + 1, "applied once, not twice");
});

test("export with signing secret: download link, zip sha stays exact", async () => {
  const kv = kvMock();
  const env = { CODE_SANDBOX_PUBLIC: "1", FATEEN_KV: kv, FILE_SIGNING_SECRET: "test-signing-secret" };
  const run = runner(env, FG, wandbox({ count: 0 }));
  await run("create_project", { name: "calc", language: "python" });
  await run("write_code", { path: "main.py", content: "print(5)\n" });
  const exp = await run("export_project", {});
  assert.equal(exp.persisted, true);
  assert.ok(exp.artifact.downloadUrl?.includes("/api/files/"));
  const zip = Buffer.from(exp.artifact.content, "base64");
  assert.equal(exp.artifact.sha256, await sha256Hex(zip));
  // Binary-aware store signs exact zip bytes: no wrapper payload hash.
  assert.equal(exp.artifact.payloadSha256, undefined);
  assert.equal(exp.artifact.storage, "signed");
});
