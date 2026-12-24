// Phase 0 regression tests: background final-step provider_rejected
// (400) total loss, invented sandbox: links, invented retrieval
// dates. No network: providers/fetch are mocked in-process.
import test from "node:test";
import assert from "node:assert/strict";

import { sanitizeFinalText, deliveryFooter, sourceRecords } from "../functions/_agent/quality.js";
import {
  prepareHistory,
  compactContents,
  contentsSize,
  sanitizeContents,
} from "../functions/_agent/context.js";
import { runAgent } from "../functions/_agent/index.js";
import { buildGeminiPayload } from "../functions/_providers/gemini.js";
import { buildCompatPayload } from "../functions/_providers/openai-compat.js";
import { generateWithFallback, streamWithFallback } from "../functions/_providers/router.js";
import { ProviderError, trimMessagesForRetry } from "../functions/_providers/shared.js";
import {
  runTick,
  buildStepMessages,
  buildPartialResult,
  MAX_STEP_MESSAGE_CHARS,
} from "../tasks-worker/src/index.js";

const ENV = { GEMINI_API_KEY: "test-key" };
const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const geminiReply = (parts) =>
  jsonResponse({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] });
const geminiFunctionCall = (name, args) =>
  geminiReply([{ functionCall: { name, args }, thoughtSignature: "sig-keep-me" }]);
const rejected = () =>
  new ProviderError(400, "provider_rejected_request", "rejected", "INVALID_ARGUMENT");

// ---------------------------------------------------------- quality
test("quality: sandbox links stripped, filename label kept", () => {
  const out = sanitizeFinalText(
    "Done. [audit.txt](sandbox:/audit.txt) and ![img](sandbox://x.png) " +
      "bare sandbox:/secret.txt plus <a href=\"sandbox:/y.txt\">y.txt</a> end."
  );
  assert.ok(!out.includes("sandbox:"), out);
  assert.match(out, /audit\.txt/);
  assert.match(out, /y\.txt/);
});

test("quality: invented retrieval dates stripped (EN+AR), real dates kept", () => {
  const out = sanitizeFinalText(
    "Per the report (retrieved on 2026-01-05), revenue grew. " +
      "Source accessed 3 March 2026. Retrieval date: 2026-02-01. " +
      "The law was published on 2024-06-01 and the deadline is 2027-01-15."
  );
  assert.ok(!out.includes("2026-01-05"), out);
  assert.ok(!out.includes("3 March 2026"), out);
  assert.ok(!out.includes("2026-02-01"), out);
  assert.match(out, /published on 2024-06-01/);
  assert.match(out, /deadline is 2027-01-15/);

  const ar = sanitizeFinalText(
    "حسب المصدر (تم الاسترجاع بتاريخ 2026-01-05) نما السوق. تاريخ الاطلاع: 2026-02-01. نُشر القانون في 2024-06-01."
  );
  assert.ok(!ar.includes("2026-01-05"), ar);
  assert.ok(!ar.includes("2026-02-01"), ar);
  assert.match(ar, /2024-06-01/);
});

test("quality: footer retrieval date survives (appended after sanitising)", () => {
  const sources = sourceRecords(
    "fetch_page",
    { url: "https://docs.example.com/a", title: "Docs", text: "body" },
    new Date("2026-12-24T10:00:00Z")
  );
  const text = sanitizeFinalText("Fact (retrieved on 2020-01-01).") +
    deliveryFooter({ sources, verification: { status: "verified" }, arabic: false });
  assert.ok(!text.includes("2020-01-01"), text);
  assert.match(text, /2026-12-24/); // the real recorded date, from the footer
});

// ---------------------------------------------------------- context
test("context: single huge background message is middle-trimmed, head+tail kept", () => {
  const content = `Objective: audit\n${"x".repeat(90_000)}\nCurrent step (4 of 4): write final`;
  const { messages } = prepareHistory([{ role: "user", content }], { budgetChars: 16_000 });
  assert.equal(messages.length, 1);
  assert.ok(messages[0].content.length <= 16_000);
  assert.match(messages[0].content, /^Objective: audit/);
  assert.match(messages[0].content, /Current step \(4 of 4\): write final$/);
});

test("context: consecutive roles merged, leading assistant dropped", () => {
  const { messages } = prepareHistory([
    { role: "assistant", content: "orphan" },
    { role: "user", content: "one" },
    { role: "user", content: "two" },
    { role: "assistant", content: "reply" },
    { role: "user", content: "three" },
  ]);
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user"]);
  assert.match(messages[0].content, /one[\s\S]*two/);
});

test("context: sanitizeContents merges user turns, fixes orphans, keeps thoughtSignature", () => {
  const out = sanitizeContents([
    { role: "user", parts: [{ text: "q" }] },
    { role: "model", parts: [{ functionCall: { name: "web_search", args: { query: "x" } }, thoughtSignature: "sig-keep-me" }] },
    { role: "user", parts: [{ functionResponse: { name: "web_search", response: { result: 1 } } }] },
    { role: "user", parts: [{ text: "final answer now" }] }, // forced-final nudge shape
  ]);
  assert.deepEqual(out.map((t) => t.role), ["user", "model", "user"]);
  assert.equal(out[1].parts[0].thoughtSignature, "sig-keep-me");
  assert.equal(out[2].parts.length, 2);
  assert.match(out[2].parts[1].text, /final answer/);

  const orphan = sanitizeContents([
    { role: "user", parts: [{ functionResponse: { name: "fetch_page", response: { text: "hi" } } }] },
  ]);
  assert.match(orphan[0].parts[0].text, /Tool result: fetch_page/);

  const trailing = sanitizeContents([
    { role: "user", parts: [{ text: "q" }] },
    { role: "model", parts: [{ functionCall: { name: "create_file", args: {} } }] },
  ]);
  assert.equal(trailing.at(-1).parts[0].functionResponse.response.error.code, "interrupted");
});

test("context: compactContents shrinks functionCall file bodies to budget", () => {
  const contents = [
    { role: "user", parts: [{ text: "make a big file then summarise" }] },
    { role: "model", parts: [{ functionCall: { name: "create_file", args: { filename: "a.txt", content: "x".repeat(90_000) } }, thoughtSignature: "sig" }] },
    { role: "user", parts: [{ functionResponse: { name: "create_file", response: { result: { ok: true } } } }] },
  ];
  const { contents: out, compacted } = compactContents(contents, { budgetChars: 40_000 });
  assert.ok(compacted >= 1);
  assert.ok(contentsSize(out) <= 40_000, String(contentsSize(out)));
  assert.equal(out[1].parts[0].functionCall.name, "create_file");
  assert.equal(out[1].parts[0].thoughtSignature, "sig");
  // Input not mutated.
  assert.equal(contents[1].parts[0].functionCall.args.content.length, 90_000);
});

test("providers: payload builders emit alternating turns", () => {
  const messages = [
    { role: "assistant", content: "orphan" },
    { role: "user", content: "one" },
    { role: "user", content: "two" },
  ];
  const gemini = buildGeminiPayload({ systemPrompt: "s", messages });
  assert.deepEqual(gemini.contents.map((c) => c.role), ["user"]);
  const compat = buildCompatPayload({ model: "m", systemPrompt: "s", messages, stream: false });
  assert.deepEqual(compat.messages.map((m) => m.role), ["system", "user"]);
});

// ----------------------------------------------------------- router
const fakeProvider = (id, generate) => ({ id, generate, stream: async function* () { yield "x"; } });

test("router: provider_rejected moves to next provider with trimmed history", async () => {
  const seen = [];
  const chain = [
    { provider: fakeProvider("gemini", async () => { throw rejected(); }), model: "g" },
    { provider: fakeProvider("groq", async (o) => { seen.push(o.messages); return { text: "groq ok" }; }), model: "q" },
    { provider: fakeProvider("openrouter", async () => ({ text: "or" })), model: "o" },
  ];
  const big = [{ role: "user", content: `Objective ${"x".repeat(60_000)} Current step` }];
  const result = await generateWithFallback(chain, { messages: big });
  assert.equal(result.providerId, "groq");
  const total = seen[0].reduce((n, m) => n + m.content.length, 0);
  assert.ok(total <= 24_000, String(total));
  assert.match(seen[0][0].content, /Current step$/);
});

test("router: groq 400 reaches openrouter; content_blocked never falls back", async () => {
  const chain = [
    { provider: fakeProvider("gemini", async () => { throw rejected(); }), model: "g" },
    { provider: fakeProvider("groq", async () => { throw rejected(); }), model: "q" },
    { provider: fakeProvider("openrouter", async () => ({ text: "or ok" })), model: "o" },
  ];
  const result = await generateWithFallback(chain, { messages: [{ role: "user", content: "hi" }] });
  assert.equal(result.providerId, "openrouter");

  let fallbackCalls = 0;
  const blocked = [
    { provider: fakeProvider("gemini", async () => {
        throw new ProviderError(422, "content_blocked", "blocked");
      }), model: "g" },
    { provider: fakeProvider("groq", async () => { fallbackCalls++; return { text: "evaded" }; }), model: "q" },
  ];
  await assert.rejects(
    () => generateWithFallback(blocked, { messages: [{ role: "user", content: "hi" }] }),
    (e) => e.code === "content_blocked"
  );
  assert.equal(fallbackCalls, 0);
});

test("router: single provider retries once trimmed after 400, then gives up honestly", async () => {
  let calls = 0;
  const sizes = [];
  const chain = [{ provider: fakeProvider("gemini", async (o) => {
    calls++;
    sizes.push(o.messages[0].content.length);
    if (calls === 1) throw rejected();
    return { text: "trimmed ok" };
  }), model: "g" }];
  const big = [{ role: "user", content: "x".repeat(60_000) }];
  const result = await generateWithFallback(chain, { messages: big });
  assert.equal(result.text, "trimmed ok");
  assert.equal(calls, 2);
  assert.ok(sizes[1] < sizes[0] * 0.9);

  // Small payload: trimming cannot help, no identical retry.
  calls = 0;
  const small = [{ provider: fakeProvider("gemini", async () => { calls++; throw rejected(); }), model: "g" }];
  await assert.rejects(
    () => generateWithFallback(small, { messages: [{ role: "user", content: "hi" }] }),
    (e) => e.code === "provider_rejected_request" && e.upstreamStatus === "INVALID_ARGUMENT"
  );
  assert.equal(calls, 1);
});

test("router: streaming 400 before first chunk falls back trimmed", async () => {
  const chain = [
    { provider: { id: "gemini", stream: async function* () { throw rejected(); } }, model: "g" },
    { provider: { id: "groq", stream: async function* () { yield "groq chunk"; } }, model: "q" },
  ];
  const started = await streamWithFallback(chain, {
    messages: [{ role: "user", content: "x".repeat(60_000) }],
  });
  assert.equal(started.providerId, "groq");
  assert.equal(started.firstChunk, "groq chunk");
});

test("trimMessagesForRetry keeps alternating shape and newest tail", () => {
  const messages = [];
  for (let i = 0; i < 10; i++) {
    messages.push({ role: "user", content: `q${i} ${"x".repeat(5_000)}` });
    messages.push({ role: "assistant", content: `a${i} ${"y".repeat(5_000)}` });
  }
  messages.push({ role: "user", content: "final request" });
  const out = trimMessagesForRetry(messages, { budgetChars: 16_000 });
  assert.ok(out.reduce((n, m) => n + m.content.length, 0) <= 16_000);
  assert.equal(out[0].role, "user");
  assert.match(out.at(-1).content, /final request/);
  for (let i = 1; i < out.length; i++) assert.notEqual(out[i].role, out[i - 1].role);
});

// ------------------------------------------------------- orchestrator
test("agent: 400 after tools finishes via fallback with valid capped messages", async () => {
  let modelCalls = 0;
  const fetchImpl = async () => {
    modelCalls++;
    if (modelCalls === 1) return geminiFunctionCall("create_file", { filename: "audit.txt", format: "txt", content: "findings" });
    return jsonResponse({ error: { status: "INVALID_ARGUMENT", message: "secret detail" } }, 400);
  };
  const fallbackCalls = [];
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: `Objective ${"x".repeat(30_000)} final step` }],
    fetchImpl,
    fallbackGenerate: async (o) => {
      fallbackCalls.push(o);
      return { text: "Partial synthesis. [audit.txt](sandbox:/audit.txt) (retrieved on 2020-01-01)", providerId: "groq", model: "q" };
    },
  });
  assert.equal(result.providerId, "groq");
  assert.equal(result.artifacts.length, 1);
  assert.ok(!result.text.includes("sandbox:"), result.text);
  assert.ok(!result.text.includes("2020-01-01"), result.text);
  const msgs = fallbackCalls[0].messages;
  for (let i = 1; i < msgs.length; i++) assert.notEqual(msgs[i].role, msgs[i - 1].role);
  assert.ok(msgs.reduce((n, m) => n + m.content.length, 0) <= 34_000);
  assert.match(msgs.at(-1).content, /create_file/);
});

test("agent: 400 with huge functionCall args retries trimmed on Gemini", async () => {
  const sizes = [];
  let modelCalls = 0;
  const fetchImpl = async (url, init) => {
    modelCalls++;
    sizes.push(init.body.length);
    if (modelCalls === 1) {
      return geminiFunctionCall("create_file", {
        filename: "big.txt", format: "txt", content: "x".repeat(80_000),
      });
    }
    if (modelCalls === 2) return jsonResponse({ error: { status: "INVALID_ARGUMENT" } }, 400);
    return geminiReply([{ text: "Created big.txt." }]);
  };
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "make a big file" }],
    fetchImpl,
  });
  assert.equal(result.text, "Created big.txt.");
  assert.equal(result.artifacts.length, 1);
  assert.equal(modelCalls, 3);
  assert.ok(sizes[2] < sizes[1] * 0.9, `${sizes[2]} vs ${sizes[1]}`);
  assert.equal(result.task.context.providerRejectedRetries, 1);
});

test("agent: content_blocked after tools still never uses fallback", async () => {
  let modelCalls = 0;
  const fetchImpl = async () => {
    modelCalls++;
    if (modelCalls === 1) return geminiFunctionCall("create_file", { filename: "a.txt", format: "txt", content: "x" });
    return jsonResponse({ promptFeedback: { blockReason: "SAFETY" } });
  };
  let fallbackUsed = false;
  await assert.rejects(
    () => runAgent({
      env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
      messages: [{ role: "user", content: "x" }], fetchImpl,
      fallbackGenerate: async () => { fallbackUsed = true; return { text: "evaded" }; },
    }),
    (e) => e.code === "content_blocked"
  );
  assert.equal(fallbackUsed, false);
});

// ------------------------------------------------------------ worker
function mockKv(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, value); },
    async list({ prefix = "", cursor } = {}) {
      const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = names.slice(start, start + 2);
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
const T0 = Date.parse("2026-12-24T09:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

test("worker: step message capped, checkpoint deduped, newest step kept", () => {
  const plan = [1, 2, 3, 4].map((i) => ({
    id: `s${i}`,
    label: `Step label ${i}`,
    status: i < 4 ? "completed" : "pending",
    ...(i < 4 ? { result: `RESULT-${i} ${"y".repeat(15_000)} END-${i}` } : {}),
  }));
  const task = {
    id: "t1", guestId: "guest-abc", objective: `Audit ${"o".repeat(5_000)}`,
    checkpoint: { summary: plan.slice(0, 3).map((s) => s.result).join("\n\n") },
    clarifications: Array.from({ length: 20 }, (_, i) => `clarification ${i} ${"c".repeat(500)}`),
  };
  const [msg] = buildStepMessages(task, plan, 3);
  assert.ok(msg.content.length <= MAX_STEP_MESSAGE_CHARS, String(msg.content.length));
  // Each prior result appears once (not summary + results again).
  assert.equal(msg.content.split("RESULT-1").length - 1, 1);
  assert.match(msg.content, /RESULT-3/);
  assert.match(msg.content, /Current step \(4 of 4\): Step label 4$/);
  assert.match(msg.content, /Specialist: general\./);
});

test("worker: terminal final-step failure delivers honest partial + artifacts", async () => {
  const kv = mockKv();
  kv.seedTask("guest-abc", {
    id: "t1", guestId: "guest-abc", objective: "Audit and write report",
    status: "pending", currentStep: 3, createdAt: iso(T0), updatedAt: iso(T0),
    plan: [
      { id: "s1", label: "Research", status: "completed", result: "Finding one", artifacts: [] },
      { id: "s2", label: "Analyse", status: "completed", result: "Finding two", artifacts: [{ name: "notes.md", mime: "text/markdown", content: "# n", downloadUrl: "/api/files/1?t=x", id: "1" }] },
      { id: "s3", label: "Draft", status: "completed", result: "Draft text [x](sandbox:/x.txt)", artifacts: [] },
      { id: "s4", label: "Final report", status: "pending", attempts: 2, idempotencyKey: "fateen-task:t1:step:s4" },
    ],
  });
  // Final attempt: provider 400, but a file was created before it.
  const fetchImpl = async () => ({
    ok: false, status: 400,
    json: async () => ({
      error: { code: "provider_rejected_request" },
      artifacts: [{ name: "audit.txt", mime: "text/plain", content: "audit", downloadUrl: "/api/files/2?t=y", id: "2" }],
    }),
  });
  const summary = await runTick({ kv, fetchImpl, now: T0, ownerId: "tick-a" });
  assert.equal(summary.outcomes[0].outcome, "failed");
  assert.equal(summary.outcomes[0].partial, true);
  const task = kv.task("task:guest-abc:t1");
  assert.equal(task.status, "failed");
  assert.equal(task.partial, true);
  assert.equal(task.completedSteps, 3);
  assert.match(task.result, /Partial result: 3 of 4 steps completed/);
  assert.match(task.result, /Finding one/);
  assert.match(task.result, /Finding two/);
  assert.match(task.result, /audit\.txt/);
  assert.ok(!task.result.includes("sandbox:"), task.result);
  assert.equal(task.error, "chat_api_400:provider_rejected_request");
  // Both the earlier artifact and the failed step's artifact survive.
  assert.deepEqual(task.artifacts.map((a) => a.name).sort(), ["audit.txt", "notes.md"]);
  assert.deepEqual(task.checkpoint.artifacts.map((a) => a.name).sort(), ["audit.txt", "notes.md"]);
  assert.equal(task.plan[3].status, "failed");
  assert.equal(task.plan[3].attempts, 3);
});

test("worker: no completed work -> no fake partial; buildPartialResult null", async () => {
  assert.equal(
    buildPartialResult([{ id: "s1", label: "Only", status: "failed" }], 0, "chat_api_400:x"),
    null
  );
  const kv = mockKv();
  kv.seedTask("guest-abc", {
    id: "t2", guestId: "guest-abc", objective: "One step", status: "pending",
    currentStep: 0, createdAt: iso(T0), updatedAt: iso(T0),
    plan: [{ id: "s1", label: "Only", status: "pending", attempts: 2 }],
  });
  const fetchImpl = async () => ({
    ok: false, status: 400,
    json: async () => ({ error: { code: "provider_rejected_request" } }),
  });
  await runTick({ kv, fetchImpl, now: T0 });
  const task = kv.task("task:guest-abc:t2");
  assert.equal(task.status, "failed");
  assert.equal(task.partial, false);
  assert.ok(!task.result);
});
