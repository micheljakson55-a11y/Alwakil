// Improvement plan item 5b/5c: structured log sink + per-run quality
// fields, and env-configured agent model routing.
import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createChatLog } from "../functions/_security/log.js";
import { logSinkConfig, shipLogLine, toSinkRecord } from "../functions/_security/log-sink.js";
import { routeAgentModel, isComplexRequest } from "../functions/_agent/model-routing.js";
import { classifyRequest } from "../functions/_agent/unified.js";
import { onRequest as chat } from "../functions/api/chat.js";

test("log line: tool failures (name+code only), tokens and cost from the usage ledger", () => {
  const lines = [];
  const log = createChatLog({}, { sink: (l) => lines.push(JSON.parse(l)), now: () => 1000 });
  log.event({ event: "tool", status: "started", tool: "web_search" });
  log.event({ event: "tool", status: "failed", tool: "web_search", error: { code: "search_unavailable", message: "secret detail" } });
  log.event({ event: "tool", status: "failed", tool: "fetch_page", error: "weird code!" });
  log.fromTask({ id: "t1", usage: { inputTokens: 120, outputTokens: 30, inputTokensEstimated: 0, outputTokensEstimated: 0, costUsd: null } });
  log.finish({ status: 200 });
  const line = lines[0];
  assert.deepEqual(line.tool_failures, [
    { tool: "web_search", code: "search_unavailable" }, { tool: "fetch_page", code: "weird_code_" }]);
  assert.equal(line.tokens_in, 120);
  assert.equal(line.tokens_out, 30);
  assert.equal(line.tokens_estimated, false);
  assert.equal(line.cost_usd, null);
  assert.equal(typeof line.latency_ms, "number");
  assert.doesNotMatch(JSON.stringify(line), /secret detail/);
});

test("log sink: off without LOG_SINK_URL, https only", async () => {
  assert.equal(logSinkConfig({}), null);
  assert.equal(logSinkConfig({ LOG_SINK_URL: "http://insecure.example/x" }), null);
  assert.equal(logSinkConfig({ LOG_SINK_URL: "https://u:p@x.example/" }), null);
  let called = 0;
  assert.equal(await shipLogLine({}, { outcome: "ok" }, { fetchImpl: async () => { called += 1; } }), false);
  assert.equal(called, 0);
});

test("log sink: posts a Logpush-shaped record with bearer token; sampling never drops errors", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push({ url, init }); return new Response(null, { status: 204 }); };
  const env = { LOG_SINK_URL: "https://logs.example/ingest", LOG_SINK_TOKEN: "tok", LOG_SINK_SAMPLE: "0" };
  assert.equal(await shipLogLine(env, { evt: "chat", outcome: "ok" }, { fetchImpl }), false, "sampled out");
  assert.equal(await shipLogLine(env, { evt: "chat", outcome: "error", error_code: "x" }, { fetchImpl, now: 0 }), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].init.headers.authorization, "Bearer tok");
  const body = JSON.parse(sent[0].init.body);
  assert.deepEqual(body, { ts: "1970-01-01T00:00:00.000Z", service: "fteen-chat", evt: "chat", outcome: "error", error_code: "x" });
  assert.deepEqual(toSinkRecord({ a: 1 }, { now: 0 }).service, "fteen-chat");
});

test("log sink: a failing collector never throws", async () => {
  const ok = await shipLogLine({ LOG_SINK_URL: "https://logs.example/" }, { outcome: "ok" },
    { fetchImpl: async () => { throw new Error("down"); } });
  assert.equal(ok, false);
});

test("chat: onRequest ships the log line to LOG_SINK_URL via waitUntil", async () => {
  const shipped = [];
  const original = globalThis.fetch;
  const origLog = console.log; console.log = () => {};
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("https://logs.example/")) { shipped.push(JSON.parse(init.body)); return new Response("", { status: 200 }); }
    if (u.includes("generativelanguage.googleapis.com")) {
      return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "هلا" }] }, finishReason: "STOP" }] }),
        { headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected ${u}`);
  };
  const waits = [];
  try {
    const res = await chat({ env: { GEMINI_API_KEY: "k", LOG_SINK_URL: "https://logs.example/ingest" },
      waitUntil: (p) => waits.push(p),
      request: new Request("https://alwakil.pages.dev/api/chat", { method: "POST",
        headers: { "content-type": "application/json", origin: "https://alwakil.pages.dev", "cf-connecting-ip": "198.51.100.40" },
        body: JSON.stringify({ messages: [{ role: "user", content: "هلا" }], stream: false }) }) });
    assert.equal(res.status, 200);
    await res.text();
    await Promise.all(waits);
  } finally { globalThis.fetch = original; console.log = origLog; }
  assert.equal(shipped.length, 1);
  assert.equal(shipped[0].service, "fteen-chat");
  assert.equal(shipped[0].status, 200);
  assert.doesNotMatch(JSON.stringify(shipped[0]), /هلا/, "no message text in logs");
});

test("model routing: default keeps the requested model (flash-lite)", () => {
  const r = routeAgentModel({ env: {}, requestedModel: "gemini-flash-lite-latest",
    defaultModel: "gemini-flash-lite-latest", classification: { complexity: "complex" } });
  assert.deepEqual(r, { model: "gemini-flash-lite-latest", route: "default" });
});

test("model routing: AGENT_MODEL_COMPLEX only for multi-step/tool work, SIMPLE optional", () => {
  const env = { AGENT_MODEL_COMPLEX: "gemini-2.5-flash" };
  const base = { env, requestedModel: "gemini-flash-lite-latest", defaultModel: "gemini-flash-lite-latest" };
  const simple = classifyRequest({ text: "هلا والله كيفك" });
  const complex = classifyRequest({ text: "ابحث لي عن أفضل مطاعم مندي في جدة وقارن بينها بالأسعار والتقييمات" });
  assert.equal(isComplexRequest(simple), false);
  assert.equal(isComplexRequest(complex), true);
  assert.deepEqual(routeAgentModel({ ...base, classification: simple }), { model: "gemini-flash-lite-latest", route: "default" });
  assert.deepEqual(routeAgentModel({ ...base, classification: complex }), { model: "gemini-2.5-flash", route: "complex" });
  assert.deepEqual(routeAgentModel({ ...base, classification: simple, heavy: true }), { model: "gemini-2.5-flash", route: "complex" });
  assert.deepEqual(routeAgentModel({ ...base, env: { ...env, AGENT_MODEL_SIMPLE: "gemini-2.0-flash-lite" }, classification: simple }),
    { model: "gemini-2.0-flash-lite", route: "simple" });
});

test("model routing: invalid env codes ignored; explicit client model never overridden", () => {
  const cls = { complexity: "complex" };
  assert.equal(routeAgentModel({ env: { AGENT_MODEL_COMPLEX: "gpt-4o; rm -rf" }, requestedModel: "gemini-flash-lite-latest",
    defaultModel: "gemini-flash-lite-latest", classification: cls }).route, "default");
  assert.deepEqual(routeAgentModel({ env: { AGENT_MODEL_COMPLEX: "gemini-2.5-flash" }, requestedModel: "gemini-2.5-flash",
    defaultModel: "gemini-flash-lite-latest", classification: { complexity: "simple" } }),
  { model: "gemini-2.5-flash", route: "requested" });
});

test("log line: partial run is distinguishable — stop_reason, fallback, retries, trace (Hark #30)", () => {
  const lines = [];
  let t = 1000;
  const log = createChatLog({}, { sink: (l) => lines.push(JSON.parse(l)), now: () => t });
  log.event({ event: "step", status: "started", step: 1 });
  log.event({ event: "tool", status: "started", step: 1, tool: "web_search", argsPreview: "private query" });
  log.event({ event: "step", status: "retrying", phase: "model", error: { code: "provider_rate_limited" } });
  t = 1600;
  log.event({ event: "step", status: "completed", step: 1, phase: "tools" });
  log.fromTask({
    id: "t-partial",
    stepsUsed: 8,
    stopReason: "partial_quota",
    outcome: { status: "partial", detail: "quota" },
    fallback: { provider: "groq", model: "openai/gpt-oss-120b", reason: "provider_rate_limited" },
    modelRetries: 3,
    rotations: 2,
    finishIssues: ["MAX_TOKENS", { code: "truncated" }, { code: "bad code with spaces" }],
  });
  log.finish({ status: 200 });
  const line = lines[0];
  assert.equal(line.outcome, "partial");
  assert.equal(line.partial, true);
  assert.equal(line.stop_reason, "partial_quota");
  assert.equal(line.stop_detail, "quota");
  assert.deepEqual(line.fallback, { provider: "groq", model: "openai/gpt-oss-120b", reason: "provider_rate_limited" });
  assert.equal(line.model_retries, 3);
  assert.equal(line.rotations, 2);
  assert.deepEqual(line.finish_issues, ["MAX_TOKENS", "truncated", "bad_code_with_spaces"]);
  assert.deepEqual(line.trace, [{ step: 1, phase: "tools", ms: 600, tools: ["web_search"], retries: 1 }]);
  assert.doesNotMatch(JSON.stringify(line), /private query/);
});

test("log line: trace is capped and a completed run stays ok with no stop_reason", () => {
  const lines = [];
  const log = createChatLog({}, { sink: (l) => lines.push(JSON.parse(l)), now: () => 1000 });
  for (let step = 1; step <= 15; step += 1) {
    log.event({ event: "step", status: "started", step });
    log.event({ event: "step", status: "completed", step, phase: "tools" });
  }
  log.fromTask({ id: "t-ok", stepsUsed: 15, modelRetries: 0 });
  log.finish({ status: 200 });
  const line = lines[0];
  assert.equal(line.outcome, "ok");
  assert.equal(line.partial, false);
  assert.equal(line.stop_reason, null);
  assert.equal(line.trace.length, 12);
  assert.equal(line.trace_truncated, 3);
});

test("identity prompt: one name only, chosen companion name wins (Hark #45.1)", () => {
  const src = readFileSync(new URL("../functions/api/chat.js", import.meta.url), "utf8");
  assert.ok(!src.includes("You are Fteen (فطين)"), "no duplicated-name identity line");
  assert.match(src, /never duplicate a name in parentheses/);
  assert.match(src, /do not introduce yourself unless the user explicitly asks/);
  assert.match(src, /companion name the user chose/);
});
