// V5 backend: unified classification, specialists, consequential
// approval gating, chat auto-background tasks, clarify, and worker
// approval/artifact handling. Mock KV/queue/fetch only — no network.
import test from "node:test";
import assert from "node:assert/strict";

import { classifyRequest, detectConsequentialActions } from "../functions/_agent/unified.js";
import { detectSpecialist, specialistPrompt, SPECIALIST_IDS } from "../functions/_agent/specialists.js";
import { createTask, getTask, listTasks, transitionTask, clarifyTask } from "../functions/_db.js";
import { onRequest as chatRequest } from "../functions/api/chat.js";
import { onRequest as tasksRequest } from "../functions/api/tasks.js";
import { runTick, claimability, stepNeedsApproval, buildStepMessages, normalizePlan, approvalHash } from "../tasks-worker/src/index.js";

const GUEST = "guest-12345678-abcd";
const ORIGIN = "https://alwakil.pages.dev";
const T0 = Date.parse("2026-12-24T09:00:00Z");

function mockKv(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
    async list({ prefix = "", cursor } = {}) {
      const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = names.slice(start, start + 50);
      const next = start + page.length;
      return {
        keys: page.map((name) => ({ name })),
        list_complete: next >= names.length,
        cursor: next < names.length ? String(next) : undefined,
      };
    },
    task(key) { return JSON.parse(store.get(key)); },
    seedTask(user, task) { store.set(`task:${user}:${task.id}`, JSON.stringify(task)); },
  };
}
function mockQueue() {
  const sent = [];
  return { sent, async send(body) { sent.push(body); } };
}
const envWithKv = () => {
  const kv = mockKv();
  const queue = mockQueue();
  return { env: { FATEEN_KV: kv, TASK_QUEUE: queue }, kv, queue };
};
function chat(body, env) {
  return chatRequest({
    request: new Request(`${ORIGIN}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  });
}
function tasksApi(method, body, env) {
  return tasksRequest({
    request: new Request(`${ORIGIN}/api/tasks`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  });
}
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
  try { return await fn(requests); } finally { globalThis.fetch = originalFetch; }
}

// A ------------------------------------------------------------------
test("A classify: simple vs complex/background, ar + en", () => {
  for (const text of ["What is 2+2?", "مرحباً، كيف حالك؟", "Write a short poem about the sea", "اكتب قصيدة قصيرة عن البحر", "make hi.txt"]) {
    const c = classifyRequest(text);
    assert.equal(c.complexity, "simple", text);
    assert.equal(c.background, false, text);
    assert.equal(c.mode, "direct", text);
  }
  const en = classifyRequest("Research the best laptops, compare prices from several sources, and create a detailed report");
  assert.equal(en.complexity, "complex");
  assert.equal(en.background, true);
  assert.equal(en.language, "en");
  const ar = classifyRequest("ابحث عن أفضل الجوالات وقارن الأسعار من عدة مصادر واكتب تقريراً مفصلاً");
  assert.equal(ar.complexity, "complex");
  assert.equal(ar.background, true);
  assert.equal(ar.language, "ar");
  assert.ok(ar.plan.every((s) => /[\u0600-\u06FF]/.test(s.label)), "Arabic plan steps");
  assert.ok(en.plan.every((s) => !/[\u0600-\u06FF]/.test(s.label)), "English plan steps");
  // Attachments and background steps never route to background.
  assert.equal(classifyRequest({ text: "Research laptops and compare prices and write a report", attachments: [{ mimeType: "image/png", data: "x" }] }).background, false);
  assert.equal(classifyRequest({ text: "Research laptops and compare prices and write a report", background: true }).background, false);
});

// B ------------------------------------------------------------------
test("B specialists: research/coding/browser/analysis/general", () => {
  assert.deepEqual(SPECIALIST_IDS, ["research", "coding", "browser", "analysis", "general"]);
  assert.equal(detectSpecialist("Research solar panel prices and cite sources"), "research");
  assert.equal(detectSpecialist("ابحث عن أسعار الألواح الشمسية من المصادر"), "research");
  assert.equal(detectSpecialist("Fix this JavaScript function bug in my code"), "coding");
  assert.equal(detectSpecialist("ابني لي تطبيق جوال بقاعدة بيانات"), "coding");
  assert.equal(detectSpecialist("Open the website and check the page"), "browser");
  assert.equal(detectSpecialist("افتح الموقع وتفقد الصفحة"), "browser");
  assert.equal(detectSpecialist("Analyze the sales data and find trends"), "analysis");
  assert.equal(detectSpecialist("حلل بيانات المبيعات والاتجاهات"), "analysis");
  assert.equal(detectSpecialist("Tell me a joke"), "general");
  for (const id of SPECIALIST_IDS) {
    assert.match(specialistPrompt(id), /Consequential actions/, id);
    assert.match(specialistPrompt(id), /explicit approval/, id);
  }
  assert.match(specialistPrompt("research"), /cite source URLs/);
  assert.equal(classifyRequest("Build a complete todo app with a database").specialist, "coding");
});

// C ------------------------------------------------------------------
test("C consequential: send/purchase/submit/delete/publish gated, drafts not", () => {
  const cases = [
    ["Send an email to Sara about the meeting", "send_email"],
    ["أرسل رسالة واتساب إلى محمد عن الاجتماع", "send_message"],
    ["Buy this laptop for me now", "purchase"],
    ["اشتري لي هذا الجوال وادفع الآن", "purchase"],
    ["Submit the application form for me", "submit_form"],
    ["قدّم طلب التقديم نيابة عني", "submit_form"],
    ["Delete all my data and files", "delete_data"],
    ["احذف كل بياناتي وملفاتي", "delete_data"],
    ["Publish this article on the site now", "publish"],
    ["انشر هذا المقال في الموقع الآن", "publish"],
  ];
  for (const [text, action] of cases) {
    const c = classifyRequest(text);
    assert.equal(c.requiresApproval, true, text);
    assert.ok(c.consequentialActions.includes(action), `${text} -> ${c.consequentialActions}`);
    assert.equal(c.background, true, text);
    assert.ok(c.plan.some((s) => s.requiresApproval), `approval step: ${text}`);
  }
  for (const text of [
    "How do I send an email?",
    "Draft an email to Sara about the meeting",
    "Explain how to delete a file",
    "Don't send that message yet",
    "كيف أرسل إيميل؟",
  ]) {
    assert.deepEqual(detectConsequentialActions(text), [], text);
    assert.equal(classifyRequest(text).requiresApproval, false, text);
  }
});

// D ------------------------------------------------------------------
test("D chat: complex guest request auto-creates KV task, enqueues, JSON ack", async () => {
  const { env, kv, queue } = envWithKv();
  const res = await chat({
    messages: [{ role: "user", content: "Research the best laptops, compare prices from several sources, and create a detailed report" }],
    guestId: GUEST,
    conversationId: "chat-abc123",
    clientRequestId: "req-xyz789",
    // stream defaults true: background ack is still JSON
  }, env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /application\/json/);
  const data = await res.json();
  assert.match(data.text, /background task/);
  assert.equal(data.task.id, data.backgroundTask.id);
  assert.equal(data.task.status, "pending");
  assert.equal(data.task.specialist, "research");
  assert.ok(data.task.steps.length >= 4);
  assert.equal(data.backgroundTask.background, true);
  assert.equal(data.backgroundTask.metadata.source, "chat");
  assert.equal(data.backgroundTask.metadata.specialist, "research");
  assert.equal(data.backgroundTask.metadata.conversationId, "chat-abc123");
  assert.equal(data.backgroundTask.conversationId, "chat-abc123");
  assert.equal(data.queued, true);
  assert.deepEqual(queue.sent, [{ taskId: data.backgroundTask.id, guestId: GUEST }]);
  assert.ok(kv.store.has(`task:${GUEST}:${data.backgroundTask.id}`));
  assert.equal((await listTasks(env, GUEST)).length, 1);

  // Retried send with same clientRequestId dedupes, no second enqueue.
  const retry = await (await chat({
    messages: [{ role: "user", content: "Research the best laptops, compare prices from several sources, and create a detailed report" }],
    guestId: GUEST, conversationId: "chat-abc123", clientRequestId: "req-xyz789",
  }, env)).json();
  assert.equal(retry.backgroundTask.id, data.backgroundTask.id);
  assert.equal(retry.deduped, true);
  assert.equal(queue.sent.length, 1);
  assert.equal((await listTasks(env, GUEST)).length, 1);
});

// E ------------------------------------------------------------------
test("E chat+worker: consequential awaits approval, approve enqueues, worker runs gated step", async () => {
  const { env, kv, queue } = envWithKv();
  const res = await chat({
    messages: [{ role: "user", content: "Send an email to Sara about the meeting" }],
    guestId: GUEST, conversationId: "chat-mail1", stream: false,
  }, env);
  const data = await res.json();
  assert.match(data.text, /approval/);
  assert.equal(data.backgroundTask.status, "awaiting_approval");
  assert.equal(data.task.status, "awaiting_approval");
  assert.equal(data.task.requiresApproval, true);
  assert.ok(data.task.steps.some((s) => s.requiresApproval));
  assert.equal(queue.sent.length, 0, "awaiting_approval is not enqueued");
  const stored = await getTask(env, GUEST, data.backgroundTask.id);
  assert.ok(stored.steps.some((s) => s.requiresApproval), "_db preserves requiresApproval");

  // Worker holds it while awaiting.
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ text: "step done", artifacts: [] }) };
  };
  let summary = await runTick({ kv, fetchImpl, now: T0 });
  assert.equal(summary.executed, 0);
  assert.equal(calls.length, 0);

  // Approve via tasks API (PATCH): status approved + queue wake-up.
  const approveRes = await tasksApi("PATCH", { guestId: GUEST, id: stored.id, action: "approve" }, env);
  assert.equal(approveRes.status, 200);
  assert.equal((await approveRes.json()).task.status, "approved");
  assert.deepEqual(queue.sent, [{ taskId: stored.id, guestId: GUEST }]);

  // Approved is claimable and the gated step passes after task approval.
  const approved = await getTask(env, GUEST, stored.id);
  assert.equal(claimability(approved, T0).claimable, true);
  const gated = approved.steps.find((s) => s.requiresApproval);
  assert.equal(stepNeedsApproval(approved, gated), false);
  assert.equal(stepNeedsApproval({ status: "pending" }, gated), true);

  // Fast-forward: mark pre-approval steps done, worker runs gated step.
  const seeded = kv.task(`task:${GUEST}:${stored.id}`);
  seeded.steps = seeded.steps.map((s) => s.requiresApproval ? s : { ...s, status: "completed", result: "prepared" });
  seeded.plan = seeded.steps;
  kv.seedTask(GUEST, seeded);
  summary = await runTick({ kv, fetchImpl, now: T0 + 1000 });
  assert.equal(summary.executed, 1);
  assert.equal(calls.length, 1);
  assert.match(calls[0].messages[0].content, /Execute the approved action/);
});

// F ------------------------------------------------------------------
test("F chat: simple direct unchanged, attachments + no-KV stay foreground", async () => {
  const { env, queue } = envWithKv();
  env.GEMINI_API_KEY = "test-key";
  await withGemini("Direct answer.", async (requests) => {
    const res = await chat({
      messages: [{ role: "user", content: "What is 2+2?" }],
      guestId: GUEST, stream: false,
    }, env);
    const data = await res.json();
    assert.equal(data.text, "Direct answer.");
    assert.equal(data.backgroundTask, undefined);
    assert.equal(requests.length, 1);
    assert.match(JSON.stringify(requests[0].body), /Specialist mode: general/);
  });
  assert.equal(queue.sent.length, 0);
  assert.equal((await listTasks(env, GUEST)).filter((t) => t.status === "pending").length, 0);

  // Complex + attachment: foreground, specialist prompt injected.
  await withGemini("Analyzed the file.", async (requests) => {
    const res = await chat({
      messages: [{ role: "user", content: "Analyze this sales data, compare trends, and create a detailed report" }],
      guestId: GUEST, stream: false,
      attachments: [{ mimeType: "text/plain", data: Buffer.from("sales").toString("base64"), name: "s.txt" }],
    }, env);
    const data = await res.json();
    assert.equal(data.text, "Analyzed the file.");
    assert.equal(data.backgroundTask, undefined);
    assert.match(JSON.stringify(requests[0].body), /Specialist mode: analysis/);
  });
  assert.equal(queue.sent.length, 0);

  // Complex guest request but KV unavailable: foreground fallback.
  await withGemini("Foreground research answer.", async () => {
    const res = await chat({
      messages: [{ role: "user", content: "Research the best laptops, compare prices from several sources, and create a detailed report" }],
      guestId: GUEST, stream: false,
    }, { GEMINI_API_KEY: "test-key" });
    const data = await res.json();
    assert.equal(data.text, "Foreground research answer.");
    assert.equal(data.backgroundTask, undefined);
  });

  // Invalid linkage ids are rejected.
  for (const field of ["conversationId", "clientRequestId"]) {
    const res = await chat({
      messages: [{ role: "user", content: "hello" }], guestId: GUEST, [field]: "bad:id",
    }, env);
    assert.equal(res.status, 400, field);
  }
});

// G ------------------------------------------------------------------
test("G clarify: appends via _db + tasks API, worker prompt carries specialist + clarifications", async () => {
  const { env } = envWithKv();
  const task = await createTask(env, GUEST, {
    prompt: "Research laptops and compare prices",
    status: "awaiting_approval",
    steps: [{ label: "Prepare", status: "pending" }, { label: "Send email", status: "pending", requiresApproval: true }],
    specialist: "research",
    metadata: { source: "chat", specialist: "research", conversationId: "chat-1" },
  });
  assert.equal(task.steps[1].requiresApproval, true);

  let updated = await clarifyTask(env, GUEST, task.id, "Budget is 4000 SAR max");
  assert.equal(updated.status, "awaiting_approval", "clarify keeps the approval gate");
  assert.deepEqual(updated.clarifications.map((c) => c.text), ["Budget is 4000 SAR max"]);

  updated = await transitionTask(env, GUEST, task.id, "clarify", { note: "Prefer 14 inch screens" });
  assert.equal(updated.clarifications.length, 2);

  const res = await tasksApi("PATCH", {
    guestId: GUEST, id: task.id, action: "clarify", clarification: "No gaming laptops",
  }, env);
  assert.equal(res.status, 200);
  updated = (await res.json()).task;
  assert.deepEqual(updated.clarifications.map((c) => c.text),
    ["Budget is 4000 SAR max", "Prefer 14 inch screens", "No gaming laptops"]);
  assert.deepEqual(updated.metadata.clarifications.map((c) => c.text),
    updated.clarifications.map((c) => c.text));

  const plan = normalizePlan(updated);
  const [msg] = buildStepMessages(updated, plan, 0);
  assert.match(msg.content, /Specialist: research/);
  assert.match(msg.content, /User clarifications/);
  assert.match(msg.content, /Budget is 4000 SAR max/);
  assert.match(msg.content, /No gaming laptops/);

  // Empty clarification is a validation error, not a silent append.
  const bad = await tasksApi("PATCH", { guestId: GUEST, id: task.id, action: "clarify" }, env);
  assert.equal(bad.status, 400);
});

// H ------------------------------------------------------------------
test("H worker: artifacts preserve id/downloadUrl through checkpoint", async () => {
  const kv = mockKv();
  const seeded = {
    id: "t-art", guestId: GUEST, userId: GUEST, objective: "Write the report", title: "Write the report", status: "approved",
    specialist: "research",
    clarifications: [{ text: "Cite Saudi prices", at: new Date(T0).toISOString() }],
    plan: [{ id: "s1", label: "Publish report", status: "pending", requiresApproval: true }],
    steps: [{ id: "s1", label: "Publish report", status: "pending", requiresApproval: true }],
    createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(),
  };
  seeded.approval = { decision: "approved", by: GUEST, stepId: "s1", nonce: "n-art",
    hash: await approvalHash(seeded), expiresAt: new Date(T0 + 3600_000).toISOString(), consumedAt: null };
  kv.seedTask(GUEST, seeded);
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return {
      ok: true, status: 200,
      json: async () => ({
        text: "Report ready",
        artifacts: [{
          id: "file-abc123", name: "report.md", mime: "text/markdown",
          downloadUrl: "/api/files/file-abc123?t=signed-token",
          sizeBytes: 42, sha256: "a".repeat(64), verified: true, content: "# Report",
        }],
      }),
    };
  };
  const summary = await runTick({ kv, fetchImpl, now: T0 });
  assert.equal(summary.executed, 1, "approved task with gated step executes");
  assert.match(calls[0].messages[0].content, /Specialist: research/);
  assert.match(calls[0].messages[0].content, /Cite Saudi prices/);
  const task = kv.task(`task:${GUEST}:t-art`);
  assert.equal(task.status, "completed");
  const artifact = task.checkpoint.artifacts[0];
  assert.equal(artifact.id, "file-abc123");
  assert.equal(artifact.downloadUrl, "/api/files/file-abc123?t=signed-token");
  assert.equal(artifact.name, "report.md");
  assert.equal(artifact.sizeBytes, 42);
  assert.equal(task.plan[0].artifacts[0].id, "file-abc123");
});
