// v62 capacity: per-model rotation, in-request wait-and-retry,
// dormant eval providers, privacy routing intact.
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildProviderChain, generateWithFallback, resetCircuitsForTests,
  rotateModels, streamWithFallback, waitRetryDelayMs,
} from "../functions/_providers/router.js";
import { ProviderError } from "../functions/_providers/shared.js";
import { publicProviderConfig } from "../functions/_providers/catalog.js";

const KEYS = {
  GEMINI_API_KEY: "g", GROQ_API_KEY: "q", OPENROUTER_API_KEY: "o",
};
const quota = (retryAfterSeconds) => new ProviderError(
  429, "provider_quota_exceeded", "busy", undefined, { retryAfterSeconds });
function fake(id, gen) {
  return { id, models: [], isConfigured: () => true,
    generate: gen, stream: async function* () { yield id; } };
}
const entry = (provider, model = "m") => ({ provider, model, free: true });
const opts = { env: {}, messages: [{ role: "user", content: "hi" }] };

test("rotation: consecutive chains start on different groq/openrouter models", () => {
  resetCircuitsForTests();
  const a = buildProviderChain(KEYS, { primaryModel: "gemini-flash-lite-latest" });
  const b = buildProviderChain(KEYS, { primaryModel: "gemini-flash-lite-latest" });
  const groqA = a.filter((e) => e.provider.id === "groq").map((e) => e.model);
  const groqB = b.filter((e) => e.provider.id === "groq").map((e) => e.model);
  assert.notEqual(groqA[0], groqB[0]);
  assert.deepEqual([...groqA].sort(), [...groqB].sort());
  const orA = a.filter((e) => e.provider.id === "openrouter").map((e) => e.model);
  const orB = b.filter((e) => e.provider.id === "openrouter").map((e) => e.model);
  assert.equal(orA.length, 6);
  assert.notEqual(orA[0], orB[0]);
  // Gemini primary stays first, second model is an extra bucket.
  assert.deepEqual(a.filter((e) => e.provider.id === "gemini").map((e) => e.model),
    ["gemini-flash-lite-latest", "gemini-3.1-flash-lite", "gemini-2.5-flash"]);
  assert.deepEqual(rotateModels("x", ["a", "b", "c"]), ["a", "b", "c"]);
  assert.deepEqual(rotateModels("x", ["a", "b", "c"]), ["b", "c", "a"]);
});

test("privacy: sensitive/personal chains unchanged by capacity work", () => {
  resetCircuitsForTests();
  const sensitive = buildProviderChain(
    { ...KEYS, CEREBRAS_API_KEY: "c", FTEEN_EVAL_PROVIDERS_ENABLED: "1" },
    { primaryModel: "gemini-flash-lite-latest",
      privacy: { dataClass: "sensitive", geminiFreeAllowed: false } });
  assert.ok(!sensitive.some((e) => ["gemini", "openrouter", "cerebras"].includes(e.provider.id)));
  const personal = buildProviderChain(KEYS,
    { primaryModel: "gemini-flash-lite-latest",
      privacy: { dataClass: "personal", geminiFreeAllowed: true } });
  assert.ok(!personal.some((e) => e.provider.id === "openrouter"));
  assert.ok(personal.some((e) => e.provider.id === "gemini"));
});

test("dormant eval providers: key alone never activates", () => {
  resetCircuitsForTests();
  const keyOnly = buildProviderChain(
    { ...KEYS, CEREBRAS_API_KEY: "c", MISTRAL_API_KEY: "m" },
    { primaryModel: "gemini-flash-lite-latest" });
  assert.ok(!keyOnly.some((e) => ["cerebras", "mistral"].includes(e.provider.id)));
  const enabled = buildProviderChain(
    { ...KEYS, CEREBRAS_API_KEY: "c", FTEEN_EVAL_PROVIDERS_ENABLED: "1" },
    { primaryModel: "gemini-flash-lite-latest" });
  assert.ok(enabled.some((e) => e.provider.id === "cerebras"));
  const cfg = publicProviderConfig({ CEREBRAS_API_KEY: "c" });
  assert.equal(cfg.providers.extraEvalProviders.enabled, false);
  assert.equal(cfg.providers.extraEvalProviders.cerebras.productionFree, false);
});

test("wait-retry: minute bucket refill succeeds inside one request", async () => {
  resetCircuitsForTests();
  let calls = 0; const sleeps = [];
  const a = fake("a", async () => {
    calls += 1;
    if (calls === 1) throw quota(20);
    return { text: "ok" };
  });
  const realNow = Date.now; let now = realNow();
  Date.now = () => now;
  let out;
  try {
    out = await generateWithFallback([entry(a)], {
      ...opts, waitBudgetMs: 75_000,
      waitSleep: async (ms) => { sleeps.push(ms); now += ms; },
    });
  } finally { Date.now = realNow; }
  assert.equal(out.text, "ok");
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [20_250]);
});

test("wait-retry: daily-scale retry-after is not waited out", async () => {
  resetCircuitsForTests();
  let calls = 0;
  const a = fake("a", async () => { calls += 1; throw quota(3600); });
  await assert.rejects(
    generateWithFallback([entry(a)], {
      ...opts, waitBudgetMs: 75_000, waitSleep: async () => {},
    }),
    (err) => err.code === "provider_quota_exceeded");
  assert.equal(calls, 1);
  assert.equal(waitRetryDelayMs(quota(3600), 75_000, 0), 0);
  assert.equal(waitRetryDelayMs({ code: "content_blocked" }, 75_000, 0), 0);
});

test("wait-retry: budget exhausted -> single honest error", async () => {
  resetCircuitsForTests();
  let calls = 0; const sleeps = [];
  const a = fake("a", async () => { calls += 1; throw quota(10); });
  const realNow = Date.now; let now = realNow();
  Date.now = () => now;
  try {
    await assert.rejects(
      generateWithFallback([entry(a)], {
        ...opts, waitBudgetMs: 25_000,
        waitSleep: async (ms) => { sleeps.push(ms); now += ms; },
      }),
      (err) => err.code === "provider_quota_exceeded");
  } finally { Date.now = realNow; }
  // Real elapsed time is ~0 in tests, so passes continue until the
  // delay no longer fits the remaining wall budget computed from
  // Date.now(); assert it retried at least once and slept bounded.
  assert.ok(calls >= 2);
  assert.ok(sleeps.every((ms) => ms <= 25_000));
});

test("wait-retry: streaming first chunk after refill", async () => {
  resetCircuitsForTests();
  let calls = 0;
  const a = { id: "a", models: [], isConfigured: () => true,
    generate: async () => ({ text: "a" }),
    stream: async function* () {
      calls += 1;
      if (calls === 1) throw quota(5);
      yield "hello";
    } };
  const realNow = Date.now; let now = realNow();
  Date.now = () => now;
  let started;
  try {
    started = await streamWithFallback([entry(a)], {
      ...opts, waitBudgetMs: 75_000,
      waitSleep: async (ms) => { now += ms; },
    });
  } finally { Date.now = realNow; }
  assert.equal(started.firstChunk, "hello");
  assert.equal(calls, 2);
});
