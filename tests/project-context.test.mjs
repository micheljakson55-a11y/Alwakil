// Phase A Step 2: trusted ProjectContext threading only.
// Background context is constructed in handleBackgroundStep after
// exact verification and passed execute -> chat -> runAgent ->
// orchestrator -> executeTool ctx; foreground context comes only
// from a verified bound session gid, else null. No project
// persistence/manifest/association/invocation ids exist yet and
// projectStore behavior is unchanged — these tests prove the
// threading and the trust boundaries, not any later step.
import test from "node:test";
import assert from "node:assert/strict";
import { handleBackgroundStep } from "../functions/_security/idempotency.js";
import {
  backgroundProjectContext, foregroundProjectContext, normalizeProjectContext,
} from "../functions/_security/project-context.js";
import {
  SESSION_COOKIE, newSessionPayload, sessionFromRequest, signSessionToken,
} from "../functions/_security/session.js";
import {
  createToolRegistry, executeTool, geminiFunctionDeclarations, toolRegistry,
} from "../functions/_tools/index.js";
import { runAgent } from "../functions/_agent/index.js";
import { onRequest as chat } from "../functions/api/chat.js";

const G = "guest-12345678-abcd";
const EVIL = "guest-87654321-wxyz";
const TOKEN = "bg-token-1234567890";
const TASK = "task-1";
const KEY = `fateen-task:${TASK}:step:step-1`;
const BG = { ownerId: G, taskId: TASK, stepId: "step-1", scopeKey: KEY, taskApproved: false, mode: "background" };
const FG = { ownerId: G, mode: "foreground" };

const json = (body, status = 200) => new Response(JSON.stringify(body),
  { status, headers: { "content-type": "application/json" } });
const geminiCall = (name, args) => json({ candidates: [{ content: { role: "model",
  parts: [{ functionCall: { name, args } }] }, finishReason: "STOP" }] });
const geminiText = (text) => json({ candidates: [{ content: { role: "model",
  parts: [{ text }] }, finishReason: "STOP" }] });

// ---------------------------------------------------------- constructors
test("constructors/normalize: exact frozen shapes, malformed -> null, extras dropped", () => {
  assert.deepEqual(backgroundProjectContext(BG), BG);
  assert.ok(Object.isFrozen(backgroundProjectContext(BG)));
  assert.deepEqual(foregroundProjectContext({ gid: G, sid: "s" }), FG);
  assert.ok(Object.isFrozen(foregroundProjectContext({ gid: G })));
  for (const bad of [null, undefined, {}, { gid: "x" }, { sid: "only" }, "guest-12345678"]) {
    assert.equal(foregroundProjectContext(bad), null, JSON.stringify(bad));
  }
  // Extra fields never survive canonicalization; partial bg is null,
  // not partial trust; unknown modes are null.
  assert.deepEqual(normalizeProjectContext({ ...FG, taskId: TASK, scopeKey: KEY }), FG);
  assert.deepEqual(normalizeProjectContext({ ...BG, projectId: "p1", invocationId: "i1" }), BG);
  assert.equal(normalizeProjectContext({ ownerId: G, mode: "background" }), null);
  assert.equal(normalizeProjectContext({ ...BG, scopeKey: "short" }), null);
  assert.equal(normalizeProjectContext({ ...BG, ownerId: "bad:id" }), null);
  assert.equal(normalizeProjectContext({ ownerId: G, mode: "admin" }), null);
  assert.equal(normalizeProjectContext(null), null);
});

// ---------------------------------------------------------- background
function kvMock() {
  const store = new Map();
  return { store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, String(v)); },
    async delete(k) { store.delete(k); } };
}
function claimedTask(over = {}) {
  const now = Date.now();
  return { id: TASK, userId: G, guestId: G, status: "running", currentStep: 0,
    plan: [{ id: "step-1", label: "Work", status: "running", idempotencyKey: KEY }],
    lease: { owner: "worker-1", claimedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 120000).toISOString() }, ...over };
}
function bgEnv(task = claimedTask()) {
  const kv = kvMock();
  if (task) kv.store.set(`task:${G}:${TASK}`, JSON.stringify(task));
  return { FATEEN_KV: kv, FATEEN_BACKGROUND_TOKEN: TOKEN };
}
const bgReq = (key = KEY, auth = `Bearer ${TOKEN}`) =>
  new Request("https://alwakil.pages.dev/api/chat", { method: "POST",
    headers: { "content-type": "application/json", authorization: auth,
      "x-fateen-task-id": TASK, "idempotency-key": key }, body: "{}" });

test("background verified: execute receives exact context; body fields cannot override", async () => {
  const env = bgEnv();
  const seen = [];
  const res = await handleBackgroundStep({ request: bgReq(), env,
    // Attacker-shaped body extras: owner/task/context are not inputs.
    body: { background: true, guestId: G, ownerId: EVIL, taskId: "task-9",
      projectContext: { ownerId: EVIL, taskId: "task-9", stepId: "step-9",
        scopeKey: "fateen-task:task-9:step:step-9", taskApproved: false, mode: "background" } },
    execute: async (ctx) => { seen.push(ctx); return json({ text: "done" }); } });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [BG]);
  assert.ok(Object.isFrozen(seen[0]));
  // scopeKey/context are not persisted in the idempotency marker.
  const marker = [...env.FATEEN_KV.store.entries()]
    .filter(([k]) => k.startsWith("idem:")).map(([, v]) => v).join("\n");
  assert.ok(!marker.includes(KEY) && !marker.includes("scopeKey"), marker);
});

test("background second step: context binds the verified current step", async () => {
  const key2 = `fateen-task:${TASK}:step:step-2`;
  const env = bgEnv(claimedTask({ currentStep: 1, plan: [
    { id: "step-1", status: "completed", idempotencyKey: KEY },
    { id: "step-2", status: "running", idempotencyKey: key2 }] }));
  const seen = [];
  const res = await handleBackgroundStep({ request: bgReq(key2), env,
    body: { background: true, guestId: G },
    execute: async (ctx) => { seen.push(ctx); return json({ text: "done" }); } });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [{ ...BG, stepId: "step-2", scopeKey: key2 }]);
});

test("background replay: no execute, so no context is constructed/passed again", async () => {
  const env = bgEnv();
  const seen = [];
  const execute = async (ctx) => { seen.push(ctx); return json({ text: "run" }); };
  const body = { background: true, guestId: G };
  let res = await handleBackgroundStep({ request: bgReq(), env, body, execute });
  assert.equal(res.status, 200);
  res = await handleBackgroundStep({ request: bgReq(), env, body, execute });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(seen, [BG], "replay must not re-execute or re-issue context");
});

test("background unverified: no execute/context (auth, lease, ambiguous step binding)", async () => {
  const cases = [
    ["wrong worker token", bgEnv(), bgReq(KEY, "Bearer wrong-token-000"), 401],
    ["lease expired", bgEnv(claimedTask({ lease: { owner: "w",
      claimedAt: new Date(Date.now() - 200000).toISOString(),
      expiresAt: new Date(Date.now() - 1000).toISOString() } })), bgReq(), 409],
    // Same key planted on two steps, current is the second: binding
    // is ambiguous, so exact verification refuses rather than
    // issuing a context for either step.
    ["duplicate step key", bgEnv(claimedTask({ currentStep: 1, plan: [
      { id: "step-1", status: "running", idempotencyKey: KEY },
      { id: "step-2", status: "running", idempotencyKey: KEY }] })), bgReq(), 409],
  ];
  for (const [name, env, request, status] of cases) {
    let ran = 0;
    const res = await handleBackgroundStep({ request, env,
      body: { background: true, guestId: G },
      execute: async () => { ran++; return json({ text: "x" }); } });
    assert.equal(res.status, status, name);
    assert.equal(ran, 0, name);
  }
});

// ---------------------------------------------------------- foreground
async function sessionFor(payload, secret = "sess-secret", envSecret = "sess-secret") {
  const token = await signSessionToken(secret, payload);
  const request = new Request("https://alwakil.pages.dev/api/chat",
    { headers: { cookie: `${SESSION_COOKIE}=${token}` } });
  return sessionFromRequest(request, { SESSION_SECRET: envSecret });
}

test("foreground: only verified bound gid yields context; unbound/forged/expired -> null", async () => {
  const bound = await sessionFor(newSessionPayload(Date.now(), { gid: G }));
  assert.deepEqual(foregroundProjectContext(bound), FG);
  const unbound = await sessionFor(newSessionPayload(Date.now(), {}));
  assert.ok(unbound?.sid && !unbound.gid, "legacy sid-only session still verifies");
  assert.equal(foregroundProjectContext(unbound), null);
  const forged = await sessionFor(newSessionPayload(Date.now(), { gid: EVIL }), "attacker-secret");
  assert.equal(forged, null);
  assert.equal(foregroundProjectContext(forged), null);
  const expiredPayload = newSessionPayload(Date.now() - 8 * 24 * 3600 * 1000, { gid: G });
  assert.equal(foregroundProjectContext(await sessionFor(expiredPayload)), null);
  const noCookie = await sessionFromRequest(
    new Request("https://alwakil.pages.dev/api/chat"), { SESSION_SECRET: "sess-secret" });
  assert.equal(foregroundProjectContext(noCookie), null);
});

// ------------------------------------------------- orchestrator + tools
function probeTool(name, capture, result = { ok: true }) {
  return { name, description: "probe", risk: "read",
    permission: { level: "read", requiresApproval: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    isConfigured: () => true,
    handler: async (args, ctx) => { capture.push({ args, ctx }); return result; } };
}
async function runWithTool(tool, projectContext, callArgs = {}) {
  let calls = 0;
  const fetchImpl = async () => (++calls === 1
    ? geminiCall(tool.name, callArgs) : geminiText("done"));
  return runAgent({ env: { GEMINI_API_KEY: "test-key" },
    model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "go" }], fetchImpl,
    registry: createToolRegistry([tool]), projectContext });
}

test("runAgent -> executeTool ctx: exact context threaded, projectStore unchanged, not in task", async () => {
  const capture = [];
  const result = await runWithTool(probeTool("probe_ctx", capture), BG);
  assert.equal(result.text, "done");
  assert.equal(capture.length, 1);
  assert.deepEqual(capture[0].ctx.projectContext, BG);
  assert.ok(Object.isFrozen(capture[0].ctx.projectContext));
  assert.ok(capture[0].ctx.projectStore.projects instanceof Map,
    "in-memory projectStore is still the per-run store");
  assert.ok(!JSON.stringify(result.task).includes(KEY), "context/scopeKey not in task state");
  // Foreground + null thread through the same path.
  for (const [ctx, expected] of [[FG, FG], [null, null], [undefined, null]]) {
    const c = [];
    await runWithTool(probeTool("probe_ctx", c), ctx);
    assert.deepEqual(c[0].ctx.projectContext, expected);
  }
});

test("runAgent browser path: open and cleanup close both receive the context", async () => {
  const capture = [];
  const open = probeTool("browser_open", capture,
    { sessionId: "sess-1", url: "https://example.com/" });
  open.inputSchema = { type: "object", additionalProperties: false,
    properties: { url: { type: "string" } }, required: ["url"] };
  const close = probeTool("browser_close", capture, { ok: true });
  close.inputSchema = { type: "object", additionalProperties: false,
    properties: { sessionId: { type: "string" } }, required: ["sessionId"] };
  let calls = 0;
  const result = await runAgent({ env: { GEMINI_API_KEY: "test-key" },
    model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "go" }],
    fetchImpl: async () => (++calls === 1
      ? geminiCall("browser_open", { url: "https://example.com/" })
      : geminiText("done")),
    registry: createToolRegistry([open, close]), projectContext: BG });
  assert.equal(result.text, "done");
  assert.equal(capture.length, 2, "open + guaranteed cleanup close");
  for (const c of capture) assert.deepEqual(c.ctx.projectContext, BG);
});

test("model args cannot inject owner/task/context: rejected, handler never runs", async () => {
  const capture = [];
  const registry = createToolRegistry([probeTool("probe_ctx", capture)]);
  for (const args of [{ ownerId: EVIL }, { taskId: "task-9" }, { stepId: "step-9" },
      { scopeKey: KEY }, { projectContext: { ownerId: EVIL, mode: "foreground" } },
      { mode: "background" }]) {
    await assert.rejects(
      () => executeTool(registry, { name: "probe_ctx", args, env: {}, projectContext: FG }),
      (e) => e.code === "invalid_args", JSON.stringify(args));
  }
  assert.equal(capture.length, 0);
  // Real tool schema too, and no declaration offers these properties.
  await assert.rejects(
    () => executeTool(toolRegistry, { name: "create_project", env: {},
      args: { name: "x", language: "python", ownerId: EVIL }, projectContext: FG }),
    (e) => e.code === "invalid_args");
  for (const d of geminiFunctionDeclarations({})) {
    for (const prop of ["ownerId", "taskId", "stepId", "scopeKey", "projectContext"]) {
      assert.ok(!(prop in (d.parameters.properties || {})), `${d.name}.${prop}`);
    }
  }
  // A legit call still gets exactly the server context, unaltered.
  await executeTool(registry, { name: "probe_ctx", args: {}, env: {}, projectContext: FG });
  assert.deepEqual(capture[0].ctx.projectContext, FG);
});

// ---------------------------------------------------------- chat wiring
let ipSeq = 0;
async function chatWithGemini({ body, env, headers = {} }) {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    if (!String(url).includes("generativelanguage.googleapis.com")) {
      throw new Error(`unexpected fetch ${url}`);
    }
    return ++calls === 1
      ? geminiCall("create_project", { name: "demo", language: "python" })
      : geminiText("Created demo.");
  };
  try {
    return await chat({ env, request: new Request("https://alwakil.pages.dev/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json",
        origin: "https://alwakil.pages.dev",
        "cf-connecting-ip": `198.51.100.${++ipSeq}`, ...headers },
      body: JSON.stringify(body) }) });
  } finally { globalThis.fetch = original; }
}
const evilBody = { ownerId: EVIL, taskId: "task-9",
  projectContext: { ownerId: EVIL, taskId: "task-9", stepId: "step-9",
    scopeKey: "fateen-task:task-9:step:step-9", taskApproved: false, mode: "background" } };

test("chat foreground bound session: body context ignored, nothing leaks, tools unchanged", async () => {
  const secret = "sess-secret";
  const token = await signSessionToken(secret, newSessionPayload(Date.now(), { gid: G }));
  const res = await chatWithGemini({
    env: { GEMINI_API_KEY: "test-key", SESSION_SECRET: secret, REQUIRE_SESSION: "1" },
    headers: { cookie: `${SESSION_COOKIE}=${token}` },
    body: { stream: false, guestId: G, ...evilBody,
      messages: [{ role: "user", content: "hi" }] } });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /Created demo/);
  assert.ok(!text.includes(EVIL) && !text.includes("projectContext") &&
    !text.includes("scopeKey"), text);
});

test("chat foreground unbound (no session): still answers, context is null internally", async () => {
  const res = await chatWithGemini({
    env: { GEMINI_API_KEY: "test-key" },
    body: { stream: false, guestId: EVIL, ...evilBody,
      messages: [{ role: "user", content: "hi" }] } });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /Created demo/, "projectStore behavior unchanged without context");
  assert.ok(!text.includes("projectContext") && !text.includes("scopeKey"), text);
});

test("chat background verified step: executes, context/scopeKey never in response or KV", async () => {
  const env = { ...bgEnv(), GEMINI_API_KEY: "test-key" };
  const res = await chatWithGemini({ env,
    headers: { authorization: `Bearer ${TOKEN}`,
      "x-fateen-task-id": TASK, "idempotency-key": KEY },
    body: { stream: false, background: true, guestId: G, ...evilBody,
      messages: [{ role: "user", content: "hi" }] } });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /Created demo/);
  assert.ok(!text.includes(EVIL) && !text.includes(KEY) &&
    !text.includes("projectContext") && !text.includes("scopeKey"), text);
  const kvDump = [...env.FATEEN_KV.store.entries()]
    .filter(([k]) => k.startsWith("idem:")).map(([, v]) => v).join("\n");
  assert.ok(kvDump && !kvDump.includes(KEY) && !kvDump.includes("scopeKey"), kvDump);
});
