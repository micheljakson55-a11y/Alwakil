// Mock tests for provider routing (Gemini -> Groq -> OpenRouter).
// Run: npm test   (node --test, no network: global fetch is stubbed)
import test from "node:test";
import assert from "node:assert/strict";

import { onRequest } from "../functions/api/chat.js";
import { extractCompatDelta } from "../functions/_providers/openai-compat.js";
import {
  buildProviderChain,
  circuitOpen,
  fallbackBackoffMs,
  generateWithFallback,
  inlineTextAttachments,
  isRetryableProviderError,
  providerCapacitySnapshot,
  recordCircuit,
  streamWithFallback,
} from "../functions/_providers/router.js";
import { resetCircuitsForTests } from "../functions/_providers/router.js";
import {
  ProviderError, providerQueueStats, resetProviderQueuesForTests,
} from "../functions/_providers/shared.js";

const KEYS = {
  GEMINI_API_KEY: "fake-gemini-key-AAA",
  GROQ_API_KEY: "fake-groq-key-BBB",
  OPENROUTER_API_KEY: "fake-openrouter-key-CCC",
};

let ipCounter = 0;
let calls = [];
let handlers = {}; // host -> (url, init) => Response | Promise<Response>

globalThis.fetch = async (url, init = {}) => {
  const host = new URL(url).hostname;
  calls.push({
    host,
    url: String(url),
    headers: init.headers || {},
    body: init.body ? JSON.parse(init.body) : null,
    signal: init.signal,
  });
  const handler = handlers[host];
  if (!handler) throw new Error(`no mock for ${host}`);
  return handler(url, init);
};

function reset(env = KEYS) {
  resetCircuitsForTests();
  resetProviderQueuesForTests();
  calls = [];
  handlers = {};
  return { ...env };
}

async function chat(env, body = {}) {
  ipCounter += 1;
  const request = new Request("https://alwakil.pages.dev/api/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://alwakil.pages.dev",
      "cf-connecting-ip": `10.0.0.${ipCounter}`,
    },
    body: JSON.stringify({
      messages: [{ role: "user", content: "مرحباً" }],
      // These tests cover the plain provider-routing path; agent mode
      // (the default when Gemini is configured) is covered separately
      // in agent.test.mjs. A test may still override with agent: true.
      agent: false,
      ...body,
    }),
  });
  return onRequest({ request, env });
}

const geminiChunk = (text) =>
  `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\n\n`;
const compatChunk = (text) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;

function sse(body) {
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}
function upstreamError(status, body = "upstream secret detail") {
  return new Response(body, { status });
}
const hosts = () => calls.map((c) => c.host);
const GEMINI = "generativelanguage.googleapis.com";
const GROQ = "api.groq.com";
const OPENROUTER = "openrouter.ai";

test("gemini success: no fallback calls, SSE contract preserved", async () => {
  const env = reset();
  handlers[GEMINI] = () => sse(geminiChunk("أهلاً") + geminiChunk(" بك"));
  const res = await chat(env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const text = await res.text();
  assert.ok(text.includes('data: {"text":"أهلاً"}'));
  assert.ok(text.trimEnd().endsWith("data: [DONE]"));
  assert.deepEqual(hosts(), [GEMINI]);
  assert.equal(calls[0].headers["x-goog-api-key"], KEYS.GEMINI_API_KEY);
  assert.ok(!calls[0].url.includes(KEYS.GEMINI_API_KEY));
});

test("gemini 429 -> groq stream fallback with correct model/auth/system", async () => {
  const env = reset();
  handlers[GEMINI] = () => upstreamError(429);
  handlers[GROQ] = () =>
    sse(": keep-alive\n\n" + compatChunk("من") + compatChunk(" Groq") + "data: [DONE]\n\n");
  const res = await chat(env);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes("من") && text.includes(" Groq"));
  assert.deepEqual(hosts(), [GEMINI, GEMINI, GEMINI, GROQ]);
  assert.equal(calls[3].body.model, "openai/gpt-oss-120b");
  assert.equal(calls[3].body.stream, true);
  assert.equal(calls[3].body.messages[0].role, "system");
  assert.equal(calls[3].headers.Authorization, `Bearer ${KEYS.GROQ_API_KEY}`);
  assert.ok(!text.includes(KEYS.GROQ_API_KEY));
});

test("gemini 500 + groq 429 -> openrouter fallback", async () => {
  const env = reset();
  handlers[GEMINI] = () => upstreamError(500);
  handlers[GROQ] = () => upstreamError(429);
  handlers[OPENROUTER] = () => sse(compatChunk("OpenRouter") + "data: [DONE]\n\n");
  const res = await chat(env);
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes("OpenRouter"));
  assert.deepEqual(hosts(), [GEMINI, GEMINI, GEMINI, GROQ, GROQ, OPENROUTER]);
  assert.ok(calls[5].body.model.endsWith(":free"));
  assert.equal(calls[5].body.provider.zdr, true);
  assert.deepEqual(calls[5].body.provider.max_price, { prompt: 0, completion: 0 });
  assert.equal(calls[5].headers.Authorization, `Bearer ${KEYS.OPENROUTER_API_KEY}`);
  assert.equal(calls[5].headers["X-Title"], "Fteen");
});

test("absent groq key is skipped gracefully", async () => {
  const env = reset({ GEMINI_API_KEY: KEYS.GEMINI_API_KEY, OPENROUTER_API_KEY: KEYS.OPENROUTER_API_KEY });
  handlers[GEMINI] = () => upstreamError(503);
  handlers[OPENROUTER] = () => sse(compatChunk("ok"));
  const res = await chat(env);
  assert.equal(res.status, 200);
  await res.text();
  assert.deepEqual(hosts(), [GEMINI, GEMINI, GEMINI, OPENROUTER]);
});

test("absent gemini key: groq serves as first configured provider", async () => {
  const env = reset({ GROQ_API_KEY: KEYS.GROQ_API_KEY });
  handlers[GROQ] = () => sse(compatChunk("groq only"));
  const res = await chat(env);
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes("groq only"));
  assert.deepEqual(hosts(), [GROQ]);
});

test("no keys at all -> honest 503, no upstream calls", async () => {
  const env = reset({});
  const res = await chat(env);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "provider_not_configured");
  assert.deepEqual(hosts(), []);
});

test("attachments: gemini quota failure never falls back or drops files", async () => {
  const env = reset();
  handlers[GEMINI] = () => upstreamError(429);
  handlers[GROQ] = () => sse(compatChunk("should not happen"));
  const res = await chat(env, {
    attachments: [{ mimeType: "image/png", data: "aGVsbG8=", name: "x.png" }],
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "attachments_unavailable");
  assert.deepEqual(hosts(), [GEMINI, GEMINI, GEMINI]);
});

test("attachments without gemini key -> attachments_unavailable, no fallback call", async () => {
  const env = reset({ GROQ_API_KEY: KEYS.GROQ_API_KEY });
  handlers[GROQ] = () => sse(compatChunk("should not happen"));
  const res = await chat(env, {
    attachments: [{ mimeType: "application/pdf", data: "aGVsbG8=" }],
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "attachments_unavailable");
  assert.deepEqual(hosts(), []);
});

test("content blocked is non-retryable: no fallback evasion", async () => {
  const env = reset();
  handlers[GEMINI] = () =>
    sse(`data: ${JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } })}\n\n`);
  handlers[GROQ] = () => sse(compatChunk("should not happen"));
  const res = await chat(env);
  assert.equal(res.status, 422);
  assert.equal((await res.json()).error.code, "content_blocked");
  assert.deepEqual(hosts(), [GEMINI]);
});

test("non-streaming generate falls back in order and reports provider", async () => {
  const env = reset();
  handlers[GEMINI] = () => upstreamError(429);
  handlers[GROQ] = () =>
    new Response(
      JSON.stringify({ choices: [{ message: { content: "جواب Groq" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  const res = await chat(env, { stream: false });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.text, "جواب Groq");
  assert.equal(json.provider, "groq");
  assert.equal(json.model, "openai/gpt-oss-120b");
  assert.deepEqual(hosts(), [GEMINI, GEMINI, GEMINI, GROQ]);
});

test("all providers quota -> 429, upstream bodies and keys never leak", async () => {
  const env = reset();
  const leaky = `quota for key ${KEYS.GEMINI_API_KEY} ${KEYS.GROQ_API_KEY}`;
  handlers[GEMINI] = () => upstreamError(429, leaky);
  handlers[GROQ] = () => upstreamError(429, leaky);
  handlers[OPENROUTER] = () => upstreamError(429, leaky);
  const res = await chat(env);
  assert.equal(res.status, 429);
  const text = await res.text();
  assert.equal(JSON.parse(text).error.code, "provider_quota_exceeded");
  for (const key of Object.values(KEYS)) assert.ok(!text.includes(key));
  assert.deepEqual(hosts(), [GEMINI, GEMINI, GEMINI, GROQ, GROQ, OPENROUTER, OPENROUTER, OPENROUTER, OPENROUTER, OPENROUTER, OPENROUTER]);
});

test("first-chunk timeout falls back to groq", async () => {
  const env = reset({ ...KEYS, ALWAKIL_FIRST_CHUNK_TIMEOUT_MS: "50" });
  handlers[GEMINI] = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
      );
    });
  handlers[GROQ] = () => sse(compatChunk("بعد المهلة"));
  const res = await chat(env);
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes("بعد المهلة"));
  assert.deepEqual(hosts(), [GEMINI, GEMINI, GEMINI, GROQ]);
});

test("empty gemini stream falls back", async () => {
  const env = reset();
  handlers[GEMINI] = () => sse("");
  handlers[GROQ] = () => sse(compatChunk("ليس فارغاً"));
  const res = await chat(env);
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes("ليس فارغاً"));
  assert.deepEqual(hosts(), [GEMINI, GEMINI, GEMINI, GROQ]);
});

test("mid-stream failure: in-band error, NO provider switch", async () => {
  const env = reset();
  handlers[GEMINI] = () => {
    let pulls = 0;
    const stream = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(new TextEncoder().encode(geminiChunk("بداية")));
        } else {
          controller.error(new Error("boom"));
        }
      },
    });
    return new Response(stream, { status: 200 });
  };
  handlers[GROQ] = () => sse(compatChunk("should not happen"));
  const res = await chat(env);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes("بداية"));
  assert.ok(text.includes('"error"'));
  assert.deepEqual(hosts(), [GEMINI]);
});

test("single provider: stream failure keeps legacy JSON generate fallback", async () => {
  const env = reset({ GEMINI_API_KEY: KEYS.GEMINI_API_KEY });
  let n = 0;
  handlers[GEMINI] = () => {
    n += 1;
    if (n <= 3) return upstreamError(500); // all Gemini models, streamGenerateContent
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: "JSON fallback" }] } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };
  const res = await chat(env);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.text, "JSON fallback");
  assert.equal(json.provider, "gemini");
});

test("fallback models are not client-selectable", async () => {
  const env = reset();
  const res = await chat(env, { model: "openai/gpt-oss-120b" });
  assert.equal(res.status, 400);
  assert.deepEqual(hosts(), []);
});

test("GROQ_MODEL env override is honored server-side", async () => {
  const env = reset({ ...KEYS, GROQ_MODEL: "openai/gpt-oss-20b" });
  handlers[GEMINI] = () => upstreamError(429);
  handlers[GROQ] = () => sse(compatChunk("ok"));
  const res = await chat(env);
  await res.text();
  assert.equal(calls.find((c) => c.host === GROQ).body.model, "openai/gpt-oss-20b");
});

test("router units: chain order, attachments, retryable classification", () => {
  const chain = buildProviderChain(KEYS, { primaryModel: "gemini-2.5-flash" });
  assert.deepEqual(chain.map((c) => c.provider.id),
    ["gemini", "gemini", "gemini", "groq", "groq",
     "openrouter", "openrouter", "openrouter",
     "openrouter", "openrouter", "openrouter"]);
  assert.equal(chain[0].model, "gemini-2.5-flash");
  const att = buildProviderChain(KEYS, { primaryModel: "m", hasAttachments: true });
  assert.deepEqual(att.map((c) => c.provider.id), ["gemini", "gemini", "gemini", "gemini"]);
  assert.equal(isRetryableProviderError(new ProviderError(429, "provider_quota_exceeded", "x")), true);
  assert.equal(isRetryableProviderError(new ProviderError(422, "content_blocked", "x")), false);
  assert.equal(isRetryableProviderError(new ProviderError(400, "provider_rejected_request", "x")), false);
  assert.equal(isRetryableProviderError(new Error("bug")), false);
});

test("compat delta: reasoning/role chunks ignored, error events mapped", () => {
  assert.equal(extractCompatDelta({ choices: [{ delta: { role: "assistant" } }] }), "");
  assert.equal(extractCompatDelta({ choices: [{ delta: { reasoning: "…" } }] }), "");
  assert.equal(extractCompatDelta({ choices: [{ delta: { content: "نص" } }] }), "نص");
  assert.throws(
    () => extractCompatDelta({ error: { code: 429, message: "secret" } }),
    (err) => err.code === "provider_quota_exceeded" && !err.message.includes("secret")
  );
});

// ------------------------------------------------ provider pressure
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const quotaErr = (retryAfterSeconds) => new ProviderError(
  429, "provider_quota_exceeded", "busy", undefined,
  { retryAfterSeconds, freeTier: true });
function fakeProvider(id, generate, stream) {
  return {
    id, models: [], isConfigured: () => true,
    generate: generate || (async () => ({ text: id })),
    stream: stream || (async function* () { yield id; }),
  };
}
const entry = (provider, model = "m", extra = {}) =>
  ({ provider, model, free: true, ...extra });
const baseOpts = { env: {}, messages: [{ role: "user", content: "hi" }] };

test("backoff: short jitter only for small retry-after, no same-route retry", async () => {
  reset();
  assert.equal(fallbackBackoffMs({ retryAfterSeconds: 1 }, () => 0), 500);
  assert.equal(fallbackBackoffMs({ retryAfterSeconds: 1 }, () => 1), 1000);
  assert.equal(fallbackBackoffMs({ retryAfterSeconds: 3600 }, () => 1), 0);
  assert.equal(fallbackBackoffMs({}, () => 1), 0);
  const calls = [];
  const sleeps = [];
  const a = fakeProvider("a", async () => { calls.push("a"); throw quotaErr(2); });
  const b = fakeProvider("b", async () => { calls.push("b"); return { text: "b" }; });
  const out = await generateWithFallback([entry(a), entry(b)], {
    ...baseOpts,
    randomImpl: () => 1,
    backoffSleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(out.text, "b");
  assert.deepEqual(calls, ["a", "b"]); // a is never re-sent after waiting
  assert.deepEqual(sleeps, [1000]); // capped jittered pause before fallback
});

test("large retry-after: immediate fallback, circuit skips route next time", async () => {
  reset();
  const calls = [];
  const sleeps = [];
  const a = fakeProvider("a", async () => { calls.push("a"); throw quotaErr(3600); });
  const b = fakeProvider("b", async () => { calls.push("b"); return { text: "b" }; });
  const chain = [entry(a), entry(b)];
  const opts = { ...baseOpts, backoffSleep: async (ms) => { sleeps.push(ms); } };
  assert.equal((await generateWithFallback(chain, opts)).text, "b");
  assert.deepEqual(sleeps, []); // user never waits out an exhausted route
  assert.equal(circuitOpen("a", "m"), true);
  // Next request degrades straight to b: zero calls to exhausted a.
  assert.equal((await generateWithFallback(chain, opts)).text, "b");
  assert.deepEqual(calls, ["a", "b", "b"]);
  const snap = providerCapacitySnapshot(chain);
  assert.equal(snap.summary.pressure, "degraded");
  assert.equal(snap.routes[0].outcomes.quotaFailures, 1);
  assert.equal(snap.routes[0].outcomes.circuitSkips, 1);
});

test("duplicate route in chain is sent once; all-open fails fast generic", async () => {
  reset();
  let calls = 0;
  const a = fakeProvider("a", async () => { calls += 1; throw quotaErr(0); });
  await assert.rejects(
    generateWithFallback([entry(a), entry(a)], baseOpts),
    (e) => e.code === "provider_quota_exceeded");
  assert.equal(calls, 1);

  reset();
  calls = 0;
  const b = fakeProvider("b", async () => { calls += 1; return { text: "b" }; });
  recordCircuit("a", "m", false, Date.now(),
    { code: "provider_quota_exceeded", retryAfterSeconds: 600 });
  recordCircuit("b", "m", false, Date.now(),
    { code: "provider_quota_exceeded", retryAfterSeconds: 120 });
  await assert.rejects(
    generateWithFallback([entry(a), entry(b)], baseOpts),
    (e) => e.code === "provider_quota_exceeded" &&
      e.retryAfterSeconds >= 115 && e.retryAfterSeconds <= 120 &&
      e.freeTier === true && e.limitKind === "rate_limit" &&
      !/free|quota/i.test(e.message));
  assert.equal(calls, 0); // no quota burned rediscovering exhaustion
});

test("queue: concurrency cap serialises same route, abort while queued", async () => {
  reset();
  let started = 0;
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  const a = fakeProvider("a", async () => {
    started += 1;
    if (started === 1) await gate;
    return { text: `a${started}` };
  });
  const chain = [entry(a)];
  const opts = { ...baseOpts, maxConcurrent: 1, queueTimeoutMs: 2000 };
  const first = generateWithFallback(chain, { ...opts, userKey: "u1" });
  await tick();
  const ctl = new AbortController();
  const aborted = generateWithFallback(chain,
    { ...opts, userKey: "u2", signal: ctl.signal });
  const second = generateWithFallback(chain, { ...opts, userKey: "u3" });
  await tick();
  assert.equal(started, 1); // queued, not stampeding upstream
  assert.equal(providerQueueStats("a", "m").queued, 2);
  ctl.abort();
  await assert.rejects(aborted, (e) => e.name === "AbortError");
  releaseFirst();
  assert.equal((await first).text, "a1");
  assert.equal((await second).text, "a2"); // aborted waiter never ran
  assert.equal(started, 2);
});

test("queue timeout sheds to fallback and does not trip the circuit", async () => {
  reset();
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  const a = fakeProvider("a", async () => { await gate; return { text: "a" }; });
  const b = fakeProvider("b", async () => ({ text: "b" }));
  const first = generateWithFallback([entry(a)],
    { ...baseOpts, maxConcurrent: 1, queueTimeoutMs: 2000, userKey: "u1" });
  await tick();
  const out = await generateWithFallback([entry(a), entry(b)],
    { ...baseOpts, maxConcurrent: 1, queueTimeoutMs: 20, userKey: "u2" });
  assert.equal(out.text, "b"); // graceful degradation, not a user limit
  assert.equal(circuitOpen("a", "m"), false);
  releaseFirst();
  assert.equal((await first).text, "a");
});

test("fairness: one user cannot monopolise a route's slots", async () => {
  reset();
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  let aCalls = 0;
  const a = fakeProvider("a", async () => {
    aCalls += 1;
    if (aCalls === 1) await gate;
    return { text: "a" };
  });
  const b = fakeProvider("b", async () => ({ text: "b" }));
  const opts = { ...baseOpts, maxConcurrent: 2, maxConcurrentPerUser: 1,
    queueTimeoutMs: 20 };
  const first = generateWithFallback([entry(a)], { ...opts, userKey: "u1" });
  await tick();
  // Same user, second request: per-user cap sheds it to fallback
  // even though a global slot is free.
  const sameUser = await generateWithFallback([entry(a), entry(b)],
    { ...opts, userKey: "u1" });
  assert.equal(sameUser.text, "b");
  // Another user gets the free global slot immediately.
  const other = await generateWithFallback([entry(a)],
    { ...opts, userKey: "u2", queueTimeoutMs: 2000 });
  assert.equal(other.text, "a");
  releaseFirst();
  assert.equal((await first).text, "a");
});

test("stream slot is held for the stream's life, released on return", async () => {
  reset();
  const a = fakeProvider("a", null, async function* () {
    yield "first";
    await new Promise(() => {}); // stream stays open
  });
  const b = fakeProvider("b", async () => ({ text: "b" }));
  const started = await streamWithFallback([entry(a)],
    { ...baseOpts, maxConcurrent: 1, queueTimeoutMs: 2000, userKey: "u1" });
  assert.equal(started.firstChunk, "first");
  assert.equal(providerQueueStats("a", "m").active, 1);
  const out = await generateWithFallback([entry(a), entry(b)],
    { ...baseOpts, maxConcurrent: 1, queueTimeoutMs: 20, userKey: "u2" });
  assert.equal(out.text, "b");
  await started.iterator.return();
  assert.equal(providerQueueStats("a", "m").active, 0);
});

test("text attachment is inlined into the user message for any provider (#38)", async () => {
  reset();
  const seen = [];
  const a = fakeProvider("a", async (opts) => {
    seen.push(opts);
    return { text: "ok" };
  });
  const data = Buffer.from("هذا ملف اختبار لفطين", "utf8").toString("base64");
  const out = await generateWithFallback([entry(a)], {
    env: {},
    messages: [{ role: "user", content: "لخّص الملف" }],
    attachments: [{ mimeType: "text/plain", data, name: "fteen_test.txt" }],
  });
  assert.equal(out.text, "ok");
  assert.equal(seen[0].attachments.length, 0);
  assert.match(seen[0].messages.at(-1).content, /fteen_test\.txt/);
  assert.match(seen[0].messages.at(-1).content, /هذا ملف اختبار لفطين/);
});

test("inlineTextAttachments keeps binary files and labels truncation", () => {
  const big = Buffer.from("x".repeat(100_001), "utf8").toString("base64");
  const { messages, attachments, inlined } = inlineTextAttachments(
    [{ role: "user", content: "hi" }],
    [
      { mimeType: "text/plain", data: big, name: "big.txt" },
      { mimeType: "image/png", data: "AAAA", name: "a.png" },
    ]
  );
  assert.deepEqual(inlined, ["big.txt"]);
  assert.deepEqual(attachments.map((a) => a.mimeType), ["image/png"]);
  assert.match(messages[0].content, /Truncated: only the first 100000/);
});

test("inlineTextAttachments rejects non-UTF-8 text honestly", () => {
  const bad = Buffer.from([0xff, 0xfe, 0xfd]).toString("base64");
  assert.throws(
    () => inlineTextAttachments(
      [{ role: "user", content: "hi" }],
      [{ mimeType: "text/plain", data: bad, name: "bad.txt" }]
    ),
    (err) => err.code === "attachment_unreadable"
  );
});
