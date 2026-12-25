// Provider catalogue / privacy / zero-spend tests (mocked, no network).
import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyPrivacy, paidModelsEnabled, publicProviderConfig,
  OPENROUTER_FREE_MODELS,
} from "../functions/_providers/catalog.js";
import { buildProviderChain, recordCircuit, circuitOpen, circuitRetryAfterSeconds, providerCapacitySnapshot, resetCircuitsForTests, CIRCUIT_MAX_OPEN_MS } from "../functions/_providers/router.js";
import {
  acquireProviderSlot, mapHttpError, parseRetryAfterSeconds,
  providerPressureLimits, providerQueueStats, resetProviderQueuesForTests,
} from "../functions/_providers/shared.js";
import { geminiProvider } from "../functions/_providers/gemini.js";
import { claudeProvider } from "../functions/_providers/claude.js";
import { callGeminiAgent } from "../functions/_agent/gemini.js";
import { metaProvider } from "../functions/_providers/meta.js";
import { cloudflareAiProvider, extractCloudflareText } from "../functions/_providers/cloudflare-ai.js";
import { openRouterProvider } from "../functions/_providers/openrouter.js";
import { groqProvider } from "../functions/_providers/groq.js";

const FREE_KEYS = {
  GEMINI_API_KEY: "g", GROQ_API_KEY: "gr", OPENROUTER_API_KEY: "or",
  AI: { run: async () => ({ response: "cf" }) },
};
const ids = (chain) => chain.map((e) => `${e.provider.id}:${e.model}`);

test("zero-spend default: paid keys alone never enter the chain", () => {
  const env = { ...FREE_KEYS, MODEL_API_KEY: "m", CLAUDE_API_KEY: "c",
    GEMINI_PRO_API_KEY: "gp" };
  assert.equal(paidModelsEnabled(env), false);
  const chain = buildProviderChain(env,
    { primaryModel: "gemini-flash-lite-latest", tier: "pro", heavy: true });
  assert.ok(chain.every((e) => !e.premium));
  assert.ok(!ids(chain).some((x) => x.startsWith("meta:")));
  const paid = buildProviderChain(
    { ...env, FTEEN_PAID_MODELS_ENABLED: "1" },
    { primaryModel: "gemini-flash-lite-latest", tier: "pro", heavy: true });
  assert.equal(paid[0].model, "muse-wonder-1.0");
  assert.ok(ids(paid).includes("meta:muse-spark-1.3"));
  // FTEEN_ZERO_SPEND=1 wins over the paid opt-in.
  assert.equal(paidModelsEnabled(
    { FTEEN_PAID_MODELS_ENABLED: "1", FTEEN_ZERO_SPEND: "1" }), false);
});

test("privacy gate: sensitive and EEA never reach Gemini Free/OpenRouter", () => {
  const sensitive = classifyPrivacy({
    messages: [{ role: "user", content: "رتب بريدي في Gmail" }],
    connectorContext: { userId: "u" }, country: "SA",
  });
  assert.equal(sensitive.dataClass, "sensitive");
  const chain = buildProviderChain(FREE_KEYS,
    { primaryModel: "m", privacy: sensitive });
  assert.deepEqual([...new Set(chain.map((e) => e.provider.id))],
    ["cloudflare-ai", "groq"]);

  const eea = classifyPrivacy({
    messages: [{ role: "user", content: "hello" }], country: "DE",
  });
  assert.equal(eea.dataClass, "standard");
  assert.equal(eea.geminiFreeAllowed, false);
  const eeaChain = buildProviderChain(FREE_KEYS,
    { primaryModel: "m", privacy: eea });
  assert.ok(!eeaChain.some((e) => e.provider.id === "gemini"));
  assert.ok(eeaChain.some((e) => e.provider.id === "openrouter"));

  const standard = classifyPrivacy({
    messages: [{ role: "user", content: "اكتب قصيدة عن البحر" }],
    country: "SA",
  });
  assert.equal(standard.geminiFreeAllowed, true);
});

test("allowlist overrides cannot select paid/preview/dynamic models", () => {
  assert.equal(groqProvider.resolveModel(
    { GROQ_MODEL: "qwen/qwen3.8-27b" }), "openai/gpt-oss-120b");
  assert.equal(openRouterProvider.resolveModel(
    { OPENROUTER_MODEL: "openai/gpt-6.2" }), OPENROUTER_FREE_MODELS[0]);
  assert.equal(openRouterProvider.resolveModel(
    { OPENROUTER_MODEL: "openrouter/free" }), OPENROUTER_FREE_MODELS[0]);
  assert.equal(metaProvider.resolveModel(
    { META_MODEL: "muse-spark-1.3-contributor" }), "muse-ember-1.1");
  assert.equal(cloudflareAiProvider.resolveModel(
    { CLOUDFLARE_AI_MODEL: "anthropic/claude-opus-5.5" }),
    "@cf/openai/gpt-oss-20b");
});

test("openrouter payload is ZDR, no-collection, zero max price", async () => {
  let body;
  const fetchImpl = async (url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify(
      { choices: [{ message: { content: "ok" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const out = await openRouterProvider.generate({
    env: { OPENROUTER_API_KEY: "k" },
    messages: [{ role: "user", content: "hi" }], fetchImpl,
  });
  assert.equal(out.text, "ok");
  assert.ok(body.model.endsWith(":free"));
  assert.equal(body.provider.zdr, true);
  assert.equal(body.provider.data_collection, "deny");
  assert.deepEqual(body.provider.max_price, { prompt: 0, completion: 0 });
  assert.equal(body.models, undefined);
  assert.equal(body.plugins, undefined);
});

test("meta adapter calls api.meta.ai with allowlisted model", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url: String(url), body: JSON.parse(init.body),
      auth: init.headers.Authorization };
    return new Response(JSON.stringify(
      { choices: [{ message: { content: "مرحبا" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const out = await metaProvider.generate({
    env: { MODEL_API_KEY: "mk" }, model: "muse-spark-1.3",
    messages: [{ role: "user", content: "hi" }], fetchImpl,
  });
  assert.equal(out.text, "مرحبا");
  assert.equal(seen.url, "https://api.meta.ai/v1/chat/completions");
  assert.equal(seen.body.model, "muse-spark-1.3");
  assert.equal(seen.auth, "Bearer mk");
});

test("cloudflare binding generate + stream shapes", async () => {
  const env = { AI: { run: async (model, body) => {
    assert.ok(model.startsWith("@cf/"));
    if (!body.stream) return { response: "جواب" };
    return new Response(
      'data: {"response":"مر"}\n\ndata: {"response":"حبا"}\n\ndata: [DONE]\n\n',
      { headers: { "Content-Type": "text/event-stream" } }).body;
  } } };
  const out = await cloudflareAiProvider.generate({
    env, messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(out.text, "جواب");
  let text = "";
  for await (const chunk of cloudflareAiProvider.stream({
    env, messages: [{ role: "user", content: "hi" }],
  })) text += chunk;
  assert.equal(text, "مرحبا");
  assert.equal(extractCloudflareText(
    { choices: [{ delta: { content: "x" } }] }), "x");
});

test("circuit breaker opens after repeated failures, closes on success", () => {
  resetCircuitsForTests();
  const now = 1_000_000;
  for (let i = 0; i < 3; i++) recordCircuit("groq", "m", false, now);
  assert.equal(circuitOpen("groq", "m", now + 1000), true);
  assert.equal(circuitOpen("groq", "m", now + 61_000), false);
  recordCircuit("groq", "m", true, now);
  assert.equal(circuitOpen("groq", "m", now), false);
  resetCircuitsForTests();
});

test("public provider config exposes posture, never secrets", () => {
  const cfg = publicProviderConfig({
    MODEL_API_KEY: "secret-value", OPENROUTER_API_KEY: "or-secret",
    CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API_TOKEN: "cf-secret",
  });
  const text = JSON.stringify(cfg);
  assert.ok(!text.includes("secret-value"));
  assert.ok(!text.includes("or-secret"));
  assert.ok(!text.includes("cf-secret"));
  assert.ok(!text.includes("acct"));
  assert.equal(cfg.zeroSpend, true);
  assert.equal(cfg.providers.meta.configured, true);
  assert.equal(cfg.providers.meta.enabled, false);
});

// ------------------------------------------------ provider pressure

test("parseRetryAfterSeconds: header dialects, precedence, garbage", () => {
  const now = Date.parse("2026-12-25T00:00:00Z");
  assert.equal(parseRetryAfterSeconds(new Headers({ "retry-after": "30" }), now), 30);
  assert.equal(parseRetryAfterSeconds({ "Retry-After": "7.2" }, now), 8);
  assert.equal(parseRetryAfterSeconds(
    { "retry-after": "Thu, 25 Dec 2026 00:02:00 GMT" }, now), 120);
  assert.equal(parseRetryAfterSeconds({ "retry-after-ms": "1500" }, now), 2);
  // Groq/OpenAI duration resets: latest of requests/tokens wins.
  assert.equal(parseRetryAfterSeconds({
    "x-ratelimit-reset-requests": "2m59.56s",
    "x-ratelimit-reset-tokens": "7.66s",
  }, now), 180);
  assert.equal(parseRetryAfterSeconds(
    { "x-ratelimit-reset": String(now / 1000 + 45) }, now), 45);
  assert.equal(parseRetryAfterSeconds(
    { "x-ratelimit-reset": String(now + 45_000) }, now), 45);
  assert.equal(parseRetryAfterSeconds({
    "anthropic-ratelimit-requests-reset": "2026-12-25T00:02:00Z",
    "anthropic-ratelimit-tokens-reset": "2026-12-25T00:00:30Z",
  }, now), 120);
  assert.equal(parseRetryAfterSeconds({ "ratelimit-reset": "20" }, now), 20);
  // Explicit Retry-After outranks reset headers.
  assert.equal(parseRetryAfterSeconds({
    "retry-after": "5", "x-ratelimit-reset-requests": "10m",
  }, now), 5);
  // Garbage / negative / absurd values never become guidance.
  assert.equal(parseRetryAfterSeconds({ "retry-after": "soon" }, now), undefined);
  assert.equal(parseRetryAfterSeconds({ "retry-after": "-5" }, now), undefined);
  assert.equal(parseRetryAfterSeconds({}, now), undefined);
  assert.equal(parseRetryAfterSeconds(null, now), undefined);
  assert.equal(parseRetryAfterSeconds({ "retry-after": "99999999" }, now), 86_400);
});

test("mapHttpError: clear internal metadata, generic user message, no secrets", () => {
  const err = mapHttpError(429, "RESOURCE_EXHAUSTED", {
    headers: new Headers({
      "retry-after": "7200",
      "x-ratelimit-limit-requests": "50",
      "x-ratelimit-remaining-requests": "0",
      authorization: "Bearer super-secret",
    }),
    providerId: "openrouter", model: "google/gemma-4-31b-it:free",
    freeTier: true,
  });
  assert.equal(err.retryAfterSeconds, 7200);
  assert.equal(err.providerId, "openrouter");
  assert.equal(err.freeTier, true);
  assert.equal(err.limitKind, "quota");
  assert.deepEqual(err.rateLimit, { limitRequests: 50, remainingRequests: 0 });
  // The free limit is internal metadata, never shown as a user limit.
  assert.ok(!/free|quota|7200|2 hours/i.test(err.message));
  const json = JSON.stringify(err);
  assert.ok(!json.includes("super-secret"));
  assert.equal(JSON.parse(json).retryAfterSeconds, 7200);
  const short = mapHttpError(429, undefined, {
    headers: { "retry-after": "30" }, freeTier: true,
  });
  assert.equal(short.limitKind, "rate_limit");
});

const quotaResponse = (headers, body = { error: { code: 429 } }) =>
  new Response(JSON.stringify(body), { status: 429, headers });

test("adapters surface Retry-After/reset as retryAfterSeconds", async () => {
  const msgs = [{ role: "user", content: "hi" }];
  // Groq (OpenAI-compat): duration reset headers + counters.
  await assert.rejects(
    groqProvider.generate({
      env: { GROQ_API_KEY: "k" }, messages: msgs,
      fetchImpl: async () => quotaResponse({
        "x-ratelimit-reset-requests": "2m59.56s",
        "x-ratelimit-reset-tokens": "7.66s",
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "0",
      }),
    }),
    (e) => e.retryAfterSeconds === 180 && e.providerId === "groq" &&
      e.freeTier === true && e.rateLimit.limitRequests === 100);
  // OpenRouter free route.
  await assert.rejects(
    openRouterProvider.generate({
      env: { OPENROUTER_API_KEY: "k" }, messages: msgs,
      fetchImpl: async () => quotaResponse({ "retry-after": "3600" }),
    }),
    (e) => e.retryAfterSeconds === 3600 && e.freeTier === true &&
      e.limitKind === "quota");
  // Meta is paid: freeTier must say so.
  await assert.rejects(
    metaProvider.generate({
      env: { MODEL_API_KEY: "k" }, model: "muse-ember-1.1", messages: msgs,
      fetchImpl: async () => quotaResponse({ "retry-after": "10" }),
    }),
    (e) => e.retryAfterSeconds === 10 && e.freeTier === false);
  // Gemini: header first, Google RetryInfo body delay as fallback.
  await assert.rejects(
    geminiProvider.generate({
      env: { GEMINI_API_KEY: "k" }, model: "gemini-flash-lite-latest",
      messages: msgs,
      fetchImpl: async () => quotaResponse({ "retry-after": "45" },
        { error: { status: "RESOURCE_EXHAUSTED" } }),
    }),
    (e) => e.retryAfterSeconds === 45 && e.providerId === "gemini" &&
      e.freeTier === true && e.upstreamStatus === "RESOURCE_EXHAUSTED");
  await assert.rejects(
    geminiProvider.generate({
      env: { GEMINI_API_KEY: "k" }, model: "gemini-flash-lite-latest",
      messages: msgs,
      fetchImpl: async () => quotaResponse({},
        { error: { status: "RESOURCE_EXHAUSTED", details: [
          { "@type": "type.googleapis.com/google.rpc.RetryInfo",
            retryDelay: "42s" }] } }),
    }),
    (e) => e.retryAfterSeconds === 42);
  // Claude: Anthropic reset timestamps, paid route.
  const reset = new Date(Date.now() + 120_000).toISOString();
  await assert.rejects(
    claudeProvider.generate({
      env: { CLAUDE_API_KEY: "k" }, messages: msgs,
      fetchImpl: async () => quotaResponse(
        { "anthropic-ratelimit-requests-reset": reset },
        { error: { type: "rate_limit_error" } }),
    }),
    (e) => e.retryAfterSeconds >= 115 && e.retryAfterSeconds <= 120 &&
      e.providerId === "claude" && e.freeTier === false);
  // Cloudflare Workers AI REST.
  await assert.rejects(
    cloudflareAiProvider.generate({
      env: { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API_TOKEN: "tok" },
      messages: msgs,
      fetchImpl: async () => quotaResponse({ "retry-after": "90" }),
    }),
    (e) => e.retryAfterSeconds === 90 &&
      e.providerId === "cloudflare-ai" && e.freeTier === true &&
      !JSON.stringify(e).includes("acct") && !JSON.stringify(e).includes("tok"));
  // Agent Gemini transport: same parsing, no in-place retry.
  let agentCalls = 0;
  await assert.rejects(
    callGeminiAgent({
      env: { GEMINI_API_KEY: "k" }, model: "gemini-flash-lite-latest",
      payload: {},
      fetchImpl: async () => { agentCalls += 1;
        return quotaResponse({ "retry-after": "90" },
          { error: { status: "RESOURCE_EXHAUSTED" } }); },
    }),
    (e) => e.retryAfterSeconds === 90 && e.freeTier === true);
  assert.equal(agentCalls, 1);
});

test("circuit duration follows retryAfterSeconds immediately, capped", () => {
  resetCircuitsForTests();
  const now = 2_000_000;
  // One explicit signal opens it — no need for 3 failures.
  recordCircuit("gemini", "m", false, now,
    { code: "provider_quota_exceeded", retryAfterSeconds: 120, limitKind: "rate_limit" });
  assert.equal(circuitOpen("gemini", "m", now + 119_000), true);
  assert.equal(circuitOpen("gemini", "m", now + 121_000), false);
  assert.equal(circuitRetryAfterSeconds("gemini", "m", now), 120);
  // A longer later signal extends, never shortens.
  recordCircuit("gemini", "m", false, now,
    { code: "provider_quota_exceeded", retryAfterSeconds: 30 });
  assert.equal(circuitRetryAfterSeconds("gemini", "m", now), 120);
  // Absurd waits are capped for circuit purposes.
  recordCircuit("openrouter", "m", false, now,
    { code: "provider_quota_exceeded", retryAfterSeconds: 86_400 });
  assert.equal(circuitOpen("openrouter", "m", now + CIRCUIT_MAX_OPEN_MS - 1000), true);
  assert.equal(circuitOpen("openrouter", "m", now + CIRCUIT_MAX_OPEN_MS + 1000), false);
  // Success closes; retry-after 0 only counts as a failure.
  recordCircuit("gemini", "m", true, now);
  assert.equal(circuitOpen("gemini", "m", now), false);
  recordCircuit("groq", "m", false, now, { retryAfterSeconds: 0 });
  assert.equal(circuitOpen("groq", "m", now), false);
  resetCircuitsForTests();
});

test("queue: per provider+model cap, per-user fairness and caps", async () => {
  resetProviderQueuesForTests();
  const tick = () => new Promise((r) => setTimeout(r, 5));
  // Fair scheduling: freed slot goes to the user with fewer active.
  const opts = { maxConcurrent: 2, maxConcurrentPerUser: 2, queueTimeoutMs: 1000 };
  const r1 = await acquireProviderSlot("groq", "m", { ...opts, userKey: "user-1" });
  const r2 = await acquireProviderSlot("groq", "m", { ...opts, userKey: "user-2" });
  let thirdGranted = false, fourthGranted = false;
  const p3 = acquireProviderSlot("groq", "m", { ...opts, userKey: "user-1" })
    .then((r) => { thirdGranted = true; return r; });
  const p4 = acquireProviderSlot("groq", "m", { ...opts, userKey: "user-2" })
    .then((r) => { fourthGranted = true; return r; });
  await tick();
  assert.deepEqual(providerQueueStats("groq", "m"),
    { active: 2, queued: 2, users: 2, maxConcurrent: 2 });
  r2(); // user-2 now has 0 active, user-1 has 1: p4 jumps p3 fairly
  const r4 = await p4;
  assert.equal(fourthGranted, true);
  assert.equal(thirdGranted, false);
  r1(); r4();
  const r3 = await p3;
  r3(); r3(); // release is idempotent
  assert.equal(providerQueueStats("groq", "m").active, 0);

  // Per-user cap: same user queues even with global headroom,
  // another user is granted immediately.
  const cap = { maxConcurrent: 4, maxConcurrentPerUser: 1, queueTimeoutMs: 1000 };
  const a1 = await acquireProviderSlot("gemini", "m", { ...cap, userKey: "u1" });
  let a2Granted = false;
  const pa2 = acquireProviderSlot("gemini", "m", { ...cap, userKey: "u1" })
    .then((r) => { a2Granted = true; return r; });
  const b1 = await acquireProviderSlot("gemini", "m", { ...cap, userKey: "u2" });
  await tick();
  assert.equal(a2Granted, false);
  a1();
  const a2 = await pa2;
  a2(); b1();
  // Different model = independent queue.
  assert.equal(providerQueueStats("gemini", "other").active, 0);
  resetProviderQueuesForTests();
});

test("queue: abort/timeout/full shed as busy and never run later", async () => {
  resetProviderQueuesForTests();
  const hold = await acquireProviderSlot("groq", "m",
    { maxConcurrent: 1, queueTimeoutMs: 1000, userKey: "u1" });
  // Abort while queued.
  const ctl = new AbortController();
  const aborted = acquireProviderSlot("groq", "m",
    { maxConcurrent: 1, queueTimeoutMs: 1000, userKey: "u2", signal: ctl.signal });
  ctl.abort();
  await assert.rejects(aborted, (e) => e.name === "AbortError");
  assert.equal(providerQueueStats("groq", "m").queued, 0);
  // Queue timeout -> retryable provider_busy with limit metadata.
  await assert.rejects(
    acquireProviderSlot("groq", "m",
      { maxConcurrent: 1, queueTimeoutMs: 20, userKey: "u2", freeTier: true }),
    (e) => e.code === "provider_busy" && e.limitKind === "concurrency" &&
      e.freeTier === true && e.providerId === "groq");
  // Full queue (no queueing allowed) sheds immediately.
  await assert.rejects(
    acquireProviderSlot("groq", "m",
      { maxConcurrent: 1, maxQueue: 0, userKey: "u2" }),
    (e) => e.code === "provider_busy");
  hold();
  // The aborted/timed-out waiters never consumed the freed slot.
  const next = await acquireProviderSlot("groq", "m",
    { maxConcurrent: 1, queueTimeoutMs: 20, userKey: "u3" });
  next();
  // Paid routes default to higher concurrency than free routes.
  assert.ok(providerPressureLimits({}, { paid: true }).maxConcurrent >
    providerPressureLimits({}, { freeTier: true }).maxConcurrent);
  resetProviderQueuesForTests();
});

test("paid capacity fallback: explicit activation, after free, privacy-safe", () => {
  const env = { ...FREE_KEYS, MODEL_API_KEY: "m", CLAUDE_API_KEY: "c",
    GEMINI_PRO_API_KEY: "gp", FTEEN_PAID_MODELS_ENABLED: "1" };
  // Paid enabled alone: free tier still never spends.
  const noFlag = buildProviderChain(env,
    { primaryModel: "gemini-flash-lite-latest", tier: "free" });
  assert.ok(noFlag.every((e) => !e.premium));
  // Capacity fallback on: paid tail after the whole free chain.
  const chain = buildProviderChain(
    { ...env, FTEEN_PAID_CAPACITY_FALLBACK: "1" },
    { primaryModel: "gemini-flash-lite-latest", tier: "free" });
  const firstPremium = chain.findIndex((e) => e.premium);
  assert.ok(firstPremium > 0);
  assert.ok(chain.slice(0, firstPremium).every((e) => e.free));
  assert.deepEqual(chain.slice(firstPremium).map((e) => e.provider.id),
    ["meta", "claude", "gemini"]);
  // Sensitive: paid tail is Claude/Gemini Pro only, never Meta.
  const sensitive = classifyPrivacy({
    messages: [{ role: "user", content: "رتب بريدي في Gmail" }],
    connectorContext: { userId: "u" }, country: "SA",
  });
  const sChain = buildProviderChain(
    { ...env, FTEEN_PAID_CAPACITY_FALLBACK: "1" },
    { primaryModel: "m", tier: "free", privacy: sensitive });
  assert.ok(!sChain.some((e) => e.provider.id === "meta"));
  assert.ok(sChain.some((e) => e.provider.id === "claude" && e.premium));
  // Attachments: free Gemini first, paid file routes as tail.
  const att = buildProviderChain(
    { ...env, FTEEN_PAID_CAPACITY_FALLBACK: "1" },
    { primaryModel: "gemini-flash-lite-latest", hasAttachments: true });
  assert.deepEqual(att.map((e) => e.provider.id), ["gemini", "gemini", "gemini", "claude", "gemini"]);
  // Zero-spend wins over both paid flags.
  const zero = buildProviderChain(
    { ...env, FTEEN_PAID_CAPACITY_FALLBACK: "1", FTEEN_ZERO_SPEND: "1" },
    { primaryModel: "gemini-flash-lite-latest", tier: "free" });
  assert.ok(zero.every((e) => !e.premium));
});

test("capacity snapshot: headroom and pressure without secrets", () => {
  resetCircuitsForTests();
  resetProviderQueuesForTests();
  const chain = buildProviderChain(
    { ...FREE_KEYS, GEMINI_API_KEY: "snapshot-secret-key" },
    { primaryModel: "gemini-flash-lite-latest" });
  let snap = providerCapacitySnapshot(chain);
  assert.equal(snap.summary.pressure, "healthy");
  assert.ok(snap.summary.freeRoutes >= 4);
  recordCircuit("gemini", snap.routes[0].resolvedModel, false, Date.now(),
    { code: "provider_quota_exceeded", retryAfterSeconds: 3600 });
  snap = providerCapacitySnapshot(chain);
  assert.equal(snap.summary.pressure, "degraded");
  assert.equal(snap.routes[0].headroom, "circuit_open");
  assert.ok(snap.routes[0].retryAfterSeconds > 3500);
  assert.ok(!JSON.stringify(snap).includes("snapshot-secret-key"));
  resetCircuitsForTests();
});
