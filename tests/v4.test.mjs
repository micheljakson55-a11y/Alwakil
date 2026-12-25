// V4 backend: KV memories/tasks/checkpoints/artifacts (_db.js),
// /api/memories, /api/tasks, and chat.js guestId memory wiring.
// Mock KV only — no Cloudflare, no provisioning, no network (Gemini
// is stubbed via globalThis.fetch like tests/agent.test.mjs).
import test from "node:test";
import assert from "node:assert/strict";

import {
  containsSecret,
  createArtifact,
  createCheckpoint,
  createMemory,
  createTask,
  deleteArtifact,
  deleteCheckpoint,
  deleteMemory,
  deleteTask,
  getArtifact,
  getCheckpoint,
  getMemory,
  getTask,
  isStorageConfigured,
  listArtifacts,
  listCheckpoints,
  listMemories,
  listTasks,
  redactSecrets,
  relevantMemories,
  transitionTask,
  updateMemory,
  updateTask,
} from "../functions/_db.js";
import { onRequest as memoriesRequest } from "../functions/api/memories.js";
import { onRequest as tasksRequest } from "../functions/api/tasks.js";
import { onRequest as chatRequest } from "../functions/api/chat.js";

const GUEST = "guest-12345678-abcd";
const ORIGIN = "https://alwakil.pages.dev";

function mockKv() {
  const store = new Map();
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
  };
}
const envWithKv = () => {
  const kv = mockKv();
  return { env: { FATEEN_KV: kv }, kv };
};

function api(handler, path, { method = "GET", body, env, origin } = {}) {
  return handler({
    request: new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(origin ? { origin } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
  });
}

// ---------------------------------------------------------------- _db.js
test("db: no KV binding is an honest 503, never a silent save", async () => {
  assert.equal(isStorageConfigured({}), false);
  assert.equal(isStorageConfigured({ DB: {} }), false, "D1 alone does not count");
  await assert.rejects(
    () => createMemory({}, GUEST, { text: "User likes coffee" }),
    (e) => e.status === 503 && e.code === "storage_not_configured"
  );
  await assert.rejects(
    () => listTasks({}, GUEST),
    (e) => e.status === 503 && e.code === "storage_not_configured"
  );
});

test("db memories: CRUD, KV key layout and index list", async () => {
  const { env, kv } = envWithKv();
  const { memory, deduped } = await createMemory(env, GUEST, {
    text: "User prefers concise Arabic answers",
    kind: "preference",
    source: "user",
  });
  assert.equal(deduped, false);
  assert.ok(kv.store.has(`mem:${GUEST}:${memory.id}`), "mem:{user}:{id} key");
  assert.deepEqual(JSON.parse(kv.store.get(`mem-index:${GUEST}`)), [memory.id]);

  assert.equal((await getMemory(env, GUEST, memory.id)).text, memory.text);
  assert.equal((await listMemories(env, GUEST)).length, 1);
  assert.equal(await getMemory(env, "guest-other-9999", memory.id), null,
    "records are scoped per guest");

  const updated = await updateMemory(env, GUEST, memory.id, {
    text: "User prefers detailed Arabic answers",
  });
  assert.match(updated.text, /detailed/);

  assert.equal(await deleteMemory(env, GUEST, memory.id), true);
  assert.equal(await deleteMemory(env, GUEST, memory.id), false);
  assert.deepEqual(await listMemories(env, GUEST), []);
  assert.deepEqual(JSON.parse(kv.store.get(`mem-index:${GUEST}`)), []);
});

test("db memories: dedupe (incl. Arabic normalization) and key conflict", async () => {
  const { env } = envWithKv();
  const first = await createMemory(env, GUEST, { text: "المستخدم يحب القهوة" });
  const again = await createMemory(env, GUEST, { text: "المستخدم يحب القهوه!" });
  assert.equal(again.deduped, true);
  assert.equal(again.memory.id, first.memory.id);
  assert.equal((await listMemories(env, GUEST)).length, 1);

  const named = await createMemory(env, GUEST, {
    text: "User's name is Sara", kind: "fact", key: "name",
  });
  const renamed = await createMemory(env, GUEST, {
    text: "User's name is Omar", kind: "fact", key: "name",
  });
  assert.equal(renamed.supersededId, named.memory.id);
  assert.equal(await getMemory(env, GUEST, named.memory.id), null,
    "conflicting old memory is superseded, not kept");
  const texts = (await listMemories(env, GUEST)).map((m) => m.text);
  assert.ok(texts.includes("User's name is Omar"));
  assert.ok(!texts.includes("User's name is Sara"));
});

test("db memories: secrets rejected by default, redacted on request", async () => {
  const { env, kv } = envWithKv();
  const secret = "AIzaSyA1234567890abcdefghijklmnopqrstu";
  assert.equal(containsSecret(`key is ${secret}`), true);
  assert.ok(!redactSecrets(`key is ${secret}`).includes(secret));
  await assert.rejects(
    () => createMemory(env, GUEST, { text: `My api key is ${secret}` }),
    (e) => e.status === 400 && e.code === "secret_detected"
  );
  const { memory } = await createMemory(
    env, GUEST,
    { text: `Task used api_key=${secret} for coffee research` },
    { onSecret: "redact" }
  );
  assert.ok(!memory.text.includes(secret));
  assert.match(memory.text, /\[redacted\]/);
  for (const value of kv.store.values()) assert.ok(!value.includes(secret));
});

test("db memories: relevant ranking prefers overlap, standing context fills", async () => {
  const { env, kv } = envWithKv();
  await createMemory(env, GUEST, { text: "User is learning Spanish verbs", kind: "goal" });
  await createMemory(env, GUEST, { text: "User drinks coffee every morning", kind: "preference" });
  await assert.rejects(
    () => createMemory(env, GUEST, {
      text: "Task summary: asked about taxes — result: filed", kind: "task_summary", source: "agent",
    }), /must be one of|Task summaries/);
  // Legacy junk already in KV is purged on read, never injected.
  kv.store.set(`mem:${GUEST}:legacy-junk`, JSON.stringify({
    id: "legacy-junk", userId: GUEST, kind: "task_summary", source: "agent",
    text: "Task summary: asked \"coffee\" — result: old", createdAt: new Date().toISOString(),
  }));
  const idx = JSON.parse(kv.store.get(`mem-index:${GUEST}`) || "[]");
  kv.store.set(`mem-index:${GUEST}`, JSON.stringify(["legacy-junk", ...idx]));
  const hits = await relevantMemories(env, GUEST, "What coffee should I buy?");
  assert.match(hits[0].text, /coffee/);
  assert.ok(!hits.some((m) => m.kind === "task_summary"),
    "legacy task summaries are purged, never surfaced");
});

test("db tasks: create/list/get/update/delete + key layout", async () => {
  const { env, kv } = envWithKv();
  const task = await createTask(env, GUEST, {
    prompt: "Research coffee prices in Jeddah",
    steps: ["Search prices", "Compare", "Summarize"],
  });
  assert.equal(task.status, "pending");
  assert.equal(task.background, true);
  assert.equal(task.title, "Research coffee prices in Jeddah");
  assert.deepEqual(task.steps.map((s) => s.status), ["pending", "pending", "pending"]);
  assert.ok(kv.store.has(`task:${GUEST}:${task.id}`), "task:{user}:{id} key");
  assert.deepEqual(JSON.parse(kv.store.get(`task-index:${GUEST}`)), [task.id]);

  const defaulted = await createTask(env, GUEST, { title: "Plan a trip" });
  assert.equal(defaulted.steps.length, 4, "default plan steps supplied");

  assert.equal((await listTasks(env, GUEST, { status: "pending" })).length, 2);
  assert.equal((await getTask(env, GUEST, task.id)).id, task.id);
  const updated = await updateTask(env, GUEST, task.id, { result: "Prices compared" });
  assert.equal(updated.result, "Prices compared");

  assert.equal(await deleteTask(env, GUEST, task.id), true);
  assert.equal(await getTask(env, GUEST, task.id), null);
  await assert.rejects(() => createTask(env, GUEST, {}), (e) => e.status === 400);
  await assert.rejects(
    () => createTask(env, "bad:id", { title: "x" }), (e) => e.status === 400);
});

test("db tasks: pause/resume/approve/cancel state machine", async () => {
  const { env } = envWithKv();
  const task = await createTask(env, GUEST, { title: "Background research", status: "awaiting_approval", steps: [{ label: "Send", requiresApproval: true }] });

  let t = await transitionTask(env, GUEST, task.id, "approve");
  assert.equal(t.status, "approved");
  assert.equal(t.approval.decision, "approved");
  t = await transitionTask(env, GUEST, task.id, "pause");
  assert.equal(t.status, "paused");
  assert.equal(t.pausedFrom, "approved");
  t = await transitionTask(env, GUEST, task.id, "resume");
  assert.equal(t.status, "awaiting_approval", "resume requires fresh approval");
  t = await transitionTask(env, GUEST, task.id, "cancel");
  assert.equal(t.status, "cancelled");
  t = await transitionTask(env, GUEST, task.id, "resume");
  assert.equal(t.status, "awaiting_approval", "cancelled gated tasks need fresh approval");

  await updateTask(env, GUEST, task.id, { status: "completed" });
  await assert.rejects(
    () => transitionTask(env, GUEST, task.id, "cancel"),
    (e) => e.status === 409 && e.code === "invalid_transition"
  );
  await assert.rejects(
    () => transitionTask(env, GUEST, task.id, "explode"),
    (e) => e.status === 400
  );
  await assert.rejects(
    () => transitionTask(env, GUEST, "missing-id-1", "pause"),
    (e) => e.status === 404
  );
});

test("db checkpoints + artifacts: CRUD, redaction, token stripping", async () => {
  const { env, kv } = envWithKv();
  const task = await createTask(env, GUEST, {
    title: "Build report", steps: ["Gather", "Write", "Verify"],
  });
  const ckpt = await createCheckpoint(env, GUEST, task.id, {
    label: "Gathered sources",
    stepIndex: 0,
    stepStatus: "completed",
    state: { sources: 3, apiKey: "should-not-store", note: "Bearer abcdefghijklmnop" },
  });
  assert.ok(kv.store.has(`ckpt:${GUEST}:${task.id}:${ckpt.id}`));
  assert.equal(ckpt.state.apiKey, "[redacted]");
  assert.ok(!JSON.stringify(ckpt).includes("abcdefghijklmnop"));
  const after = await getTask(env, GUEST, task.id);
  assert.equal(after.steps[0].status, "completed");
  assert.equal(after.lastCheckpointId, ckpt.id);
  assert.equal((await listCheckpoints(env, GUEST, task.id)).length, 1);
  assert.equal((await getCheckpoint(env, GUEST, task.id, ckpt.id)).id, ckpt.id);
  assert.equal(await deleteCheckpoint(env, GUEST, task.id, ckpt.id), true);
  await assert.rejects(
    () => createCheckpoint(env, GUEST, "missing-task", { label: "x" }),
    (e) => e.status === 404
  );

  const artifact = await createArtifact(env, GUEST, {
    name: "report.md",
    mime: "text/markdown",
    sizeBytes: 123,
    taskId: task.id,
    downloadUrl: `${ORIGIN}/api/files/abc-123?t=signed-secret-token`,
  });
  assert.ok(kv.store.has(`artifact:${GUEST}:${artifact.id}`));
  assert.equal(artifact.downloadPath, "/api/files/abc-123");
  for (const value of kv.store.values()) {
    assert.ok(!value.includes("signed-secret-token"), "signed token never persisted");
    assert.ok(!value.includes("should-not-store"));
  }
  assert.equal((await listArtifacts(env, GUEST, { taskId: task.id })).length, 1);
  assert.equal((await getArtifact(env, GUEST, artifact.id)).name, "report.md");
  assert.equal(await deleteArtifact(env, GUEST, artifact.id), true);
  assert.equal(await getArtifact(env, GUEST, artifact.id), null);
});

// ------------------------------------------------------------- API routes
test("api memories: 503 without KV, cross-origin 403, validation", async () => {
  let res = await api(memoriesRequest, `/api/memories?guestId=${GUEST}`, { env: {} });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "storage_not_configured");

  const { env } = envWithKv();
  res = await api(memoriesRequest, `/api/memories?guestId=${GUEST}`,
    { env, origin: "https://evil.example" });
  assert.equal(res.status, 403);

  res = await api(memoriesRequest, "/api/memories", { env });
  assert.equal(res.status, 400, "guestId required");
  res = await api(memoriesRequest, "/api/memories",
    { env, method: "POST", body: { guestId: GUEST, text: "x" } });
  assert.equal(res.status, 400, "too-short text rejected");
  res = await api(memoriesRequest, "/api/memories",
    { env, method: "POST", body: { guestId: GUEST, text: "password=hunter2secret" } });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "secret_detected");
  res = await api(memoriesRequest, `/api/memories?guestId=${GUEST}`,
    { env, method: "PUT" });
  assert.equal(res.status, 405);
});

test("api memories: POST/GET/PATCH/DELETE round trip", async () => {
  const { env } = envWithKv();
  let res = await api(memoriesRequest, "/api/memories", {
    env, method: "POST",
    body: { guestId: GUEST, text: "User lives in Jeddah", kind: "fact" },
  });
  assert.equal(res.status, 201);
  const { memory } = await res.json();

  res = await api(memoriesRequest, "/api/memories", {
    env, method: "POST",
    body: { guestId: GUEST, text: "User lives in Jeddah", kind: "fact" },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).deduped, true);

  res = await api(memoriesRequest, `/api/memories?guestId=${GUEST}`, { env });
  assert.equal((await res.json()).memories.length, 1);
  res = await api(memoriesRequest,
    `/api/memories?guestId=${GUEST}&q=${encodeURIComponent("where in Jeddah?")}`, { env });
  assert.equal((await res.json()).memories.length, 1);

  res = await api(memoriesRequest, "/api/memories", {
    env, method: "PATCH",
    body: { guestId: GUEST, id: memory.id, text: "User lives in Riyadh" },
  });
  assert.equal(res.status, 200);
  assert.match((await res.json()).memory.text, /Riyadh/);

  res = await api(memoriesRequest,
    `/api/memories?guestId=${GUEST}&id=${memory.id}`, { env, method: "DELETE" });
  assert.deepEqual(await res.json(), { deleted: true, id: memory.id });
  res = await api(memoriesRequest,
    `/api/memories?guestId=${GUEST}&id=${memory.id}`, { env, method: "DELETE" });
  assert.equal(res.status, 404);
});

test("api tasks: create pending with plan, list/get, PATCH actions", async () => {
  const { env } = envWithKv();
  let res = await api(tasksRequest, `/api/tasks?guestId=${GUEST}`, { env: {} });
  assert.equal(res.status, 503);
  res = await api(tasksRequest, `/api/tasks?guestId=${GUEST}`,
    { env, origin: "https://evil.example" });
  assert.equal(res.status, 403);

  res = await api(tasksRequest, "/api/tasks", {
    env, method: "POST",
    body: { guestId: GUEST, prompt: "Compare coffee subscriptions", background: true, status: "awaiting_approval", steps: [{ label: "Send", requiresApproval: true }] },
  });
  assert.equal(res.status, 201);
  const created = await res.json();
  assert.equal(created.task.status, "awaiting_approval");
  assert.equal(created.task.background, true);
  assert.ok(created.task.steps.length >= 1, "plan steps present");
  assert.ok(created.task.steps.every((s) => s.status === "pending"));
  assert.equal(created.execution, "pending");
  assert.match(created.note, /background worker/);
  const id = created.task.id;

  res = await api(tasksRequest, `/api/tasks?guestId=${GUEST}`, { env });
  assert.equal((await res.json()).tasks.length, 1);
  res = await api(tasksRequest, `/api/tasks?guestId=${GUEST}&id=${id}`, { env });
  assert.equal((await res.json()).task.id, id);
  res = await api(tasksRequest, `/api/tasks?guestId=${GUEST}&id=nope-1234`, { env });
  assert.equal(res.status, 404);

  for (const [action, status] of [
    ["approve", "approved"], ["pause", "paused"], ["resume", "awaiting_approval"],
    ["cancel", "cancelled"], ["resume", "awaiting_approval"], ["pause", "paused"],
  ]) {
    res = await api(tasksRequest, "/api/tasks", {
      env, method: "PATCH", body: { guestId: GUEST, id, action },
    });
    assert.equal(res.status, 200, action);
    assert.equal((await res.json()).task.status, status, action);
  }
  res = await api(tasksRequest, "/api/tasks", {
    env, method: "PATCH", body: { guestId: GUEST, id, action: "approve" },
  });
  assert.equal(res.status, 409, "cannot approve a paused task");
  assert.equal((await res.json()).error.code, "invalid_transition");
  res = await api(tasksRequest, "/api/tasks", {
    env, method: "PATCH", body: { guestId: GUEST, id, action: "delete" },
  });
  assert.equal(res.status, 400);
  res = await api(tasksRequest, "/api/tasks", {
    env, method: "POST", body: { guestId: GUEST },
  });
  assert.equal(res.status, 400, "title/prompt required");
});

// ------------------------------------------------------------------- chat
function geminiTextReply(text) {
  return new Response(JSON.stringify({
    candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
  }), { headers: { "content-type": "application/json" } });
}

async function withGemini(replyText, fn) {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    return geminiTextReply(replyText);
  };
  try {
    return await fn(requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function chat(body, env, headers = {}) {
  return chatRequest({
    request: new Request(`${ORIGIN}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    env,
  });
}

test("chat: guestId injects relevant memories and saves task history only", async () => {
  const { env, kv } = envWithKv();
  env.GEMINI_API_KEY = "test-key";
  await createMemory(env, GUEST, {
    text: "User drinks coffee every morning", kind: "preference",
  });

  await withGemini("Try a light roast. api_key=supersecretvalue123", async (requests) => {
    const res = await chat({
      messages: [{ role: "user", content: "Which coffee roast suits me?" }],
      stream: false,
      guestId: GUEST,
    }, env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.memory, { saved: false, reason: "task_history_only" });
    assert.ok(
      JSON.stringify(requests[0].body).includes("User drinks coffee every morning"),
      "saved memory injected into the model request"
    );
  });

  const memories = await listMemories(env, GUEST);
  assert.equal(memories.length, 1, "only the durable preference remains");
  assert.ok(!memories.some((m) => m.kind === "task_summary" || /^Task summary:/i.test(m.text)),
    "agent success never creates task-summary memory");
  for (const value of kv.store.values()) {
    assert.ok(!value.includes("supersecretvalue123"), "secret never reaches KV");
  }
  const tasks = await listTasks(env, GUEST);
  assert.equal(tasks.length, 1, "completed agent task mirrored to KV");
  assert.equal(tasks[0].status, "completed");
  assert.equal((await listCheckpoints(env, GUEST, tasks[0].id)).length, 1);
});

test("chat: background flag skips memory retrieval and saving", async () => {
  const { env, kv } = envWithKv();
  env.GEMINI_API_KEY = "test-key";
  env.FATEEN_BACKGROUND_TOKEN = "bg-token-1234567890";
  await createMemory(env, GUEST, {
    text: "User drinks coffee every morning", kind: "preference",
  });
  // Phase A Step 1: background execution requires the authenticated
  // worker + a verified claimed task/step record.
  const taskId = "bg-memory-task";
  const key = `fateen-task:${taskId}:step:step-1`;
  const now = Date.now();
  kv.store.set(`task:${GUEST}:${taskId}`, JSON.stringify({
    id: taskId, userId: GUEST, guestId: GUEST, status: "running", currentStep: 0,
    plan: [{ id: "step-1", label: "step", status: "running", idempotencyKey: key }],
    lease: { owner: "w1", claimedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 120000).toISOString() },
  }));
  await withGemini("Background answer about coffee.", async (requests) => {
    const res = await chat({
      messages: [{ role: "user", content: "Which coffee roast suits me?" }],
      stream: false,
      guestId: GUEST,
      background: true,
    }, env, { authorization: "Bearer bg-token-1234567890",
      "x-fateen-task-id": taskId, "idempotency-key": key });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.memory, undefined, "no memory report for background runs");
    assert.ok(!JSON.stringify(requests[0].body).includes("drinks coffee"),
      "no memory injected for background runs");
  });
  assert.equal((await listMemories(env, GUEST)).length, 1, "nothing new saved");
});

test("chat: guestId without KV answers honestly; bad guestId rejected", async () => {
  await withGemini("Plain answer.", async () => {
    const res = await chat({
      messages: [{ role: "user", content: "hello" }],
      stream: false,
      guestId: GUEST,
    }, { GEMINI_API_KEY: "test-key" });
    assert.equal(res.status, 200, "chat itself is not blocked by missing KV");
    const data = await res.json();
    assert.deepEqual(data.memory, { saved: false, reason: "storage_not_configured" });
  });
  const res = await chat({
    messages: [{ role: "user", content: "hello" }],
    stream: false,
    guestId: "bad:id",
  }, { GEMINI_API_KEY: "test-key" });
  assert.equal(res.status, 400);
});

test("chat: streaming agent success emits task-history-only memory event", async () => {
  const { env } = envWithKv();
  env.GEMINI_API_KEY = "test-key";
  await withGemini("Streamed answer.", async () => {
    const res = await chat({
      messages: [{ role: "user", content: "summarize my week" }],
      guestId: GUEST,
    }, env);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /Streamed answer\./);
    assert.match(body, /"type":"memory","saved":false,"reason":"task_history_only"/);
    assert.match(body, /\[DONE\]/);
  });
  assert.equal((await listMemories(env, GUEST)).length, 0);
});

test("tasks: retried create with same clientRequestId dedupes, no duplicate", async () => {
  const { env, kv } = envWithKv();
  const body = { guestId: GUEST, prompt: "Research X", clientRequestId: "req-abc123" };
  const first = await (await api(tasksRequest, "/api/tasks", { method: "POST", body, env })).json();
  const second = await (await api(tasksRequest, "/api/tasks", { method: "POST", body, env })).json();
  assert.equal(second.task.id, first.task.id);
  assert.equal(second.deduped, true);
  const tasks = await listTasks(env, GUEST);
  assert.equal(tasks.length, 1);
});
