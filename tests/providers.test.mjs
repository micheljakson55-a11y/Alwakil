// Provider catalogue / privacy / zero-spend tests (mocked, no network).
import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyPrivacy, paidModelsEnabled, publicProviderConfig,
  OPENROUTER_FREE_MODELS,
} from "../functions/_providers/catalog.js";
import { buildProviderChain, recordCircuit, circuitOpen, resetCircuitsForTests } from "../functions/_providers/router.js";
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
