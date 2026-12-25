// Task-completion suite (2026-12-25 reliability pass).
//
// Mocked-model scenarios reproducing the agency review's simulations
// (/workspace/work/fateen-sim/*.mjs at review time): each one must end
// with a USEFUL answer and the correct public stop reason
// (completed | partial_budget | partial_quota | error) instead of a
// thrown error that discards gathered work. No network, no keys.
import test from "node:test";
import assert from "node:assert/strict";

import { runAgent } from "../functions/_agent/index.js";
import {
  agentGenerationConfig, buildAgentPayload, callGeminiAgent,
  DEFAULT_AGENT_MAX_OUTPUT_TOKENS, DEFAULT_FILE_MAX_OUTPUT_TOKENS,
} from "../functions/_agent/gemini.js";
import {
  STOP_REASONS, stopReasonFor, buildOutcome, synthesizePartialAnswer,
} from "../functions/_agent/outcome.js";
import { createToolRegistry } from "../functions/_tools/index.js";

const ENV = { GEMINI_API_KEY: "test-key" };

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json", ...headers },
});
const reply = (parts, finishReason = "STOP") =>
  json({ candidates: [{ content: { role: "model", parts }, finishReason }] });
const text = (t, finishReason = "STOP") => reply([{ text: t }], finishReason);
const call = (name, args) => reply([{ functionCall: { name, args } }]);
const quota = (headers = {}) => json({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } }, 429, headers);

const DDG = (q) => `<div class="result"><a class="result__a" href="https://example.com/${encodeURIComponent(q)}">Result ${q}</a><a class="result__snippet">snippet about ${q}</a></div>`;

// Scripted model + tool network. Model calls consume `script` in
// order (the last entry repeats); tool fetches get DDG/page HTML.
function harness(script) {
  const bodies = [];
  let i = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes("duckduckgo")) {
      const q = new URL(u).searchParams.get("q") || "q";
      return new Response(DDG(q), { headers: { "content-type": "text/html" } });
    }
    if (!u.includes("generativelanguage.googleapis.com")) {
      return new Response("<html><body><p>page body</p></body></html>", { headers: { "content-type": "text/html" } });
    }
    bodies.push({ url: u, body: JSON.parse(init.body) });
    const step = script[Math.min(i, script.length - 1)];
    i += 1;
    return typeof step === "function" ? step(u, init, i) : step.clone();
  };
  return { fetchImpl, bodies, get calls() { return i; } };
}

const run = (h, extra = {}) => runAgent({
  env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
  messages: [{ role: "user", content: extra.prompt || "ابحث عن سعر الذهب اليوم" }],
  fetchImpl: h.fetchImpl, ...extra.opts,
});

// ------------------------------------------------------------ outcome

test("outcome: stop reasons map from internal details", () => {
  assert.equal(stopReasonFor(null), "completed");
  for (const d of ["exhausted", "stalled", "budget", "timeout", "empty_final", "max_tokens"]) {
    assert.equal(stopReasonFor(d), "partial_budget", d);
  }
  for (const d of ["provider_fallback", "quota"]) assert.equal(stopReasonFor(d), "partial_quota", d);
  assert.equal(stopReasonFor("error"), "error");
  assert.deepEqual(Object.values(STOP_REASONS).sort(),
    ["completed", "error", "partial_budget", "partial_quota"]);
  assert.deepEqual(buildOutcome({ detail: "quota" }),
    { stopReason: "partial_quota", detail: "quota", partial: true });
});

test("outcome: synthesized partial answer lists real sources and how to continue", () => {
  const ar = synthesizePartialAnswer({
    sources: [{ url: "https://example.com/a", title: "A", extract: "gold 300" }],
    arabic: true, reason: "partial_quota",
  });
  assert.match(ar, /مشغولة/);
  assert.match(ar, /\[A\]\(https:\/\/example\.com\/a\) — gold 300/);
  assert.match(ar, /كمّل/);
  const en = synthesizePartialAnswer({ arabic: false });
  assert.match(en, /No usable results yet/);
  assert.match(en, /continue/);
});

test("completion: normal run is completed", async () => {
  const h = harness([call("web_search", { query: "gold" }), text("Gold is 300 SAR.")]);
  const r = await run(h);
  assert.equal(r.stopReason, "completed");
  assert.equal(r.outcome.partial, false);
  assert.equal(r.task.outcome.stopReason, "completed");
  assert.equal(r.structuredResult.status, "completed");
});

// ------------------------------------------------------ output budget

test("gemini: output budget raised, file rounds larger, thinking bounded", () => {
  assert.deepEqual(agentGenerationConfig({}), { maxOutputTokens: DEFAULT_AGENT_MAX_OUTPUT_TOKENS, thinkingBudget: 1024 });
  assert.equal(agentGenerationConfig({}, { file: true }).maxOutputTokens, DEFAULT_FILE_MAX_OUTPUT_TOKENS);
  assert.ok(DEFAULT_AGENT_MAX_OUTPUT_TOKENS >= 8192);
  assert.deepEqual(agentGenerationConfig({ FATEEN_AGENT_MAX_OUTPUT_TOKENS: "2048", FATEEN_AGENT_THINKING_BUDGET: "4096" }),
    { maxOutputTokens: 2048, thinkingBudget: 512 }, "thinking capped at a quarter of output");
  assert.equal(agentGenerationConfig({ FATEEN_AGENT_THINKING_BUDGET: "off" }).thinkingBudget, null);
  assert.equal(agentGenerationConfig({ FATEEN_AGENT_THINKING_BUDGET: "0" }).thinkingBudget, 0);
  const p = buildAgentPayload({ contents: [{ role: "user", parts: [{ text: "hi" }] }], maxOutputTokens: 8192, thinkingBudget: 512 });
  assert.equal(p.generationConfig.maxOutputTokens, 8192);
  assert.deepEqual(p.generationConfig.thinkingConfig, { thinkingBudget: 512 });
  const q = buildAgentPayload({ contents: [{ role: "user", parts: [{ text: "hi" }] }], thinkingBudget: null });
  assert.equal(q.generationConfig.thinkingConfig, undefined);
});

test("gemini: agent payloads carry the new budgets; file requests get the file budget", async () => {
  const h = harness([text("hello")]);
  await run(h, { prompt: "hello" });
  assert.equal(h.bodies[0].body.generationConfig.maxOutputTokens, DEFAULT_AGENT_MAX_OUTPUT_TOKENS);
  const f = harness([call("create_file", { filename: "game.html", format: "html", content: "<!doctype html><html><head><meta charset=\"utf-8\"></head><body>x</body></html>" }), text("Created game.html")]);
  await run(f, { prompt: "اصنع لي لعبة html" });
  assert.equal(f.bodies[0].body.generationConfig.maxOutputTokens, DEFAULT_FILE_MAX_OUTPUT_TOKENS);
});

test("gemini: a thinkingConfig 400 is flagged so the run retries without it", async () => {
  let n = 0;
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    if (++n === 1) return json({ error: { code: 400, message: "Thinking is not supported for this model.", status: "INVALID_ARGUMENT" } }, 400);
    return text("ok");
  };
  await assert.rejects(() => callGeminiAgent({ env: ENV, model: "gemini-flash-lite-latest", payload: buildAgentPayload({ contents: [{ role: "user", parts: [{ text: "x" }] }], thinkingBudget: 10 }), fetchImpl }),
    (e) => e.code === "provider_rejected_request" && e.thinkingRejected === true);
  n = 0; bodies.length = 0;
  const r = await runAgent({ env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "s", messages: [{ role: "user", content: "hi" }], fetchImpl });
  assert.equal(r.text, "ok");
  assert.ok(bodies[0].generationConfig.thinkingConfig);
  assert.equal(bodies[1].generationConfig.thinkingConfig, undefined);
});

// ------------------------------------------------- finishReason cases

test("completion: MAX_TOKENS answer is continued and joined", async () => {
  const h = harness([text("الجزء الأول ", "MAX_TOKENS"), text("والجزء الثاني.")]);
  const r = await run(h, { prompt: "اكتب تقرير" });
  assert.equal(r.text, "الجزء الأول والجزء الثاني.");
  assert.equal(r.stopReason, "completed");
  assert.equal(r.task.answerContinuations, 1);
  const cont = h.bodies[1].body;
  assert.equal(cont.contents.at(-2).role, "model");
  assert.match(cont.contents.at(-1).parts[0].text, /Continue exactly where you stopped/);
});

test("completion: answer still cut off after continuations is partial_budget, text kept", async () => {
  const h = harness([text("a ", "MAX_TOKENS"), text("b ", "MAX_TOKENS"), text("c ", "MAX_TOKENS")]);
  const r = await run(h, { prompt: "long report please" });
  assert.equal(r.text.trim(), "a b c");
  assert.equal(r.stopReason, "partial_budget");
  assert.equal(r.outcome.detail, "max_tokens");
  assert.equal(r.structuredResult.status, "partial");
});

test("completion: MAX_TOKENS with nothing usable retries with a bigger budget", async () => {
  const h = harness([reply([], "MAX_TOKENS"), text("done")]);
  const r = await run(h, { prompt: "hello there" });
  assert.equal(r.text, "done");
  assert.ok(h.bodies[1].body.generationConfig.maxOutputTokens > h.bodies[0].body.generationConfig.maxOutputTokens);
  assert.deepEqual(r.task.finishIssues, [{ finishReason: "MAX_TOKENS", action: "retry_bigger" }]);
});

test("completion: malformed function call gets one corrective retry and the action runs", async () => {
  const h = harness([
    json({ candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }] }),
    call("web_search", { query: "gold riyadh" }),
    text("Gold today: see https://example.com/gold%20riyadh"),
  ]);
  const r = await run(h);
  assert.equal(r.stopReason, "completed");
  assert.equal(r.task.toolCalls, 1);
  assert.match(h.bodies[1].body.contents.at(-1).parts.at(-1).text, /malformed/);
  assert.equal(h.bodies[1].body.toolConfig.functionCallingConfig.mode, "AUTO");
});

// ------------------------------------------------------- empty final

test("completion: empty forced final is retried once, then synthesized from results (never thrown)", async () => {
  let q = 0;
  // 8 rounds of new searches, then the forced final returns only a
  // function call twice (tools are off): previously provider_empty_response.
  const h = harness([
    ...Array.from({ length: 8 }, () => () => call("web_search", { query: `gold ${q++}` })),
    call("web_search", { query: "again" }),
    call("web_search", { query: "again2" }),
  ]);
  const r = await run(h);
  assert.equal(r.stopReason, "partial_budget");
  assert.equal(r.task.toolCalls, 8);
  assert.match(r.text, /example\.com\/gold/);
  assert.match(r.text, /كمّل/);
  assert.equal(h.calls, 10, "8 rounds + forced final + one retry");
});

test("completion: empty final with a text fallback provider uses the digest", async () => {
  const h = harness([call("web_search", { query: "gold" }), reply([]), reply([]), reply([])]);
  const r = await run(h, { opts: { fallbackGenerate: async () => ({ text: "Gold per https://example.com/gold", providerId: "groq", model: "m" }) } });
  assert.match(r.text, /^Gold per/);
  assert.equal(r.stopReason, "partial_budget");
  assert.equal(r.outcome.detail, "empty_final");
});

// ---------------------------------------------- quota mid-task (429)

test("completion: 429 mid-task with no fallback ends partial_quota with gathered results", async () => {
  const h = harness([call("web_search", { query: "gold" }), quota()]);
  const r = await run(h);
  assert.equal(r.stopReason, "partial_quota");
  assert.match(r.text, /example\.com\/gold/);
  assert.match(r.text, /مشغولة/);
});

test("completion: 429 mid-task with a text fallback is partial_quota, not completed", async () => {
  const h = harness([call("web_search", { query: "gold" }), quota()]);
  const r = await run(h, { opts: { fallbackGenerate: async () => ({ text: "answer from digest", providerId: "groq", model: "m" }) } });
  assert.equal(r.text.startsWith("answer from digest"), true);
  assert.equal(r.stopReason, "partial_quota");
  assert.equal(r.structuredResult.status, "partial");
  assert.equal(r.outcome.detail, "provider_fallback");
});

test("completion: errors before any tool still throw with stopReason error (chat fallback)", async () => {
  const h = harness([quota()]);
  await assert.rejects(() => run(h), (e) => e.preToolFailure === true && e.stopReason === "error" && e.outcome.stopReason === "error");
});

// ------------------------------------------------- loop / no progress

test("completion: failing calls with different args stall after 2 rounds (failures are not progress)", async () => {
  let z = 0;
  const h = harness([
    ...Array.from({ length: 10 }, () => () => call("fetch_page", { url: `not-a-url-${z++}` })),
  ]);
  const r = await run(h);
  assert.equal(r.task.stopReason, "stalled");
  assert.equal(r.stopReason, "partial_budget");
  assert.equal(r.task.toolCalls, 2, "stopped after 2 failed rounds instead of 8");
  assert.ok(r.text.trim().length > 0);
  // The first failed round carries the loop-guard nudge.
  const round1 = h.bodies[1].body.contents.at(-1).parts.at(-1).functionResponse.response;
  assert.equal(round1.loopGuard.noProgress, true);
});

test("completion: identical repeated call stalls with partial and a useful answer", async () => {
  const h = harness([
    call("web_search", { query: "same" }),
    call("web_search", { query: "same" }),
    call("web_search", { query: "same" }),
    text("Here is what I found: https://example.com/same"),
  ]);
  const r = await run(h);
  assert.equal(r.task.stopReason, "stalled");
  assert.equal(r.stopReason, "partial_budget");
  assert.match(r.text, /example\.com\/same/);
});

test("completion: a failure then a success is progress (no early stop)", async () => {
  const h = harness([
    call("fetch_page", { url: "bad" }),
    call("web_search", { query: "gold" }),
    call("web_search", { query: "gold 2" }),
    text("done https://example.com/gold"),
  ]);
  const r = await run(h);
  assert.equal(r.stopReason, "completed");
  assert.equal(r.task.toolCalls, 3);
});

// ------------------------------------------------- browser forcing

test("completion: browser wording never forces a tool that is not declared", async () => {
  const h = harness([text("I can't open a browser here, but here is the info.")]);
  const r = await run(h, { prompt: "open this in the browser and take a screenshot" });
  assert.equal(r.stopReason, "completed");
  assert.equal(h.bodies[0].body.toolConfig.functionCallingConfig.mode, "AUTO");
});

test("completion: browser wording forces only browser_open when it is declared", async () => {
  const def = (name, props, handler) => ({
    name, description: name, risk: "read",
    permission: { level: "read", requiresApproval: false }, untrustedOutput: false,
    inputSchema: { type: "object", properties: props, required: Object.keys(props), additionalProperties: false },
    isConfigured: () => true, handler,
  });
  const registry = createToolRegistry([
    def("browser_open", { url: { type: "string" } }, async () => ({ sessionId: "s-1", url: "https://example.com/" })),
    def("web_search", { query: { type: "string" } }, async () => ({ results: [] })),
  ]);
  const h = harness([text("ok")]);
  await run(h, { prompt: "افتح المتصفح على example.com", opts: { registry } });
  const cfg = h.bodies[0].body.toolConfig.functionCallingConfig;
  assert.equal(cfg.mode, "ANY");
  assert.deepEqual(cfg.allowedFunctionNames, ["browser_open"]);
});

// --------------------------------- mid-task 429/5xx recovery (item 3)

const modelOf = (u) => decodeURIComponent(String(u).split("/models/")[1].split(":")[0]);

test("recovery: 429 mid-task with a short retry-after waits and retries the same model", async () => {
  const h = harness([call("web_search", { query: "gold" }), quota({ "retry-after": "1" }), text("Gold is 300 SAR https://example.com/gold")]);
  const t0 = Date.now();
  const r = await run(h);
  assert.ok(Date.now() - t0 >= 900, "waited the retry-after");
  assert.equal(r.stopReason, "completed");
  assert.equal(r.task.recovery[0].action, "wait");
  assert.equal(modelOf(h.bodies[2].url), modelOf(h.bodies[1].url), "same model after the wait");
});

test("recovery: 429 mid-task rotates to another Gemini model and finishes (completed)", async () => {
  const h = harness([call("web_search", { query: "gold" }), quota(), text("Gold is 300 SAR https://example.com/gold")]);
  const r = await run(h);
  assert.equal(r.stopReason, "completed");
  assert.notEqual(modelOf(h.bodies[2].url), modelOf(h.bodies[1].url), "rotated model");
  assert.equal(r.task.recovery.at(-1).action, "rotate");
  assert.equal(r.task.recovery.at(-1).reason, "provider_quota_exceeded");
  // The unsigned functionCall turn gets Google's placeholder signature
  // on the rotated model; tools keep working after the switch.
  const modelTurn = h.bodies[2].body.contents.find((c) => c.role === "model");
  assert.equal(modelTurn.parts[0].thoughtSignature, "skip_thought_signature_validator");
  assert.ok(h.bodies[2].body.tools, "tools still declared after rotation");
});

test("recovery: a long retry-after is not waited; rotation is tried instead", async () => {
  const h = harness([call("web_search", { query: "gold" }), quota({ "retry-after": "3600" }), text("done https://example.com/gold")]);
  const t0 = Date.now();
  const r = await run(h);
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(r.stopReason, "completed");
  assert.ok(!r.task.recovery.some((x) => x.action === "wait"));
});

test("recovery: 503 mid-task retries once, then rotates", async () => {
  const unavailable = json({ error: { code: 503, status: "UNAVAILABLE" } }, 503);
  const h = harness([call("web_search", { query: "gold" }), unavailable, unavailable, text("done https://example.com/gold")]);
  const r = await run(h);
  assert.equal(r.stopReason, "completed");
  assert.equal(modelOf(h.bodies[2].url), modelOf(h.bodies[1].url), "same-model retry first");
  assert.notEqual(modelOf(h.bodies[3].url), modelOf(h.bodies[1].url), "then rotation");
});

test("recovery: every model out of quota after tools -> partial_quota with gathered results", async () => {
  const h = harness([call("web_search", { query: "gold" }), quota()]);
  const r = await run(h);
  assert.equal(r.stopReason, "partial_quota");
  assert.equal(new Set(h.bodies.slice(1).map((b) => modelOf(b.url))).size, 3, "all three rotation models tried");
  assert.match(r.text, /example\.com\/gold/);
});

test("recovery: rotation can be disabled (FATEEN_AGENT_MODEL_ROTATION=0)", async () => {
  const h = harness([call("web_search", { query: "gold" }), quota()]);
  const r = await runAgent({ env: { ...ENV, FATEEN_AGENT_MODEL_ROTATION: "0" }, model: "gemini-flash-lite-latest", systemPrompt: "s",
    messages: [{ role: "user", content: "gold price" }], fetchImpl: h.fetchImpl });
  assert.equal(h.calls, 2);
  assert.equal(r.stopReason, "partial_quota");
});

test("recovery: pre-tool 429 rotates before giving up, so tools stay available", async () => {
  const h = harness([quota(), call("web_search", { query: "gold" }), text("done https://example.com/gold")]);
  const r = await run(h);
  assert.equal(r.stopReason, "completed");
  assert.equal(r.task.toolCalls, 1);
});

// ------------------------------------------------ prompting (item 7)

import { agentCapabilityNote, toolRegistry } from "../functions/_tools/index.js";
import { agentReasoningGuide } from "../functions/_agent/prompt.js";
import { toolErrorHint } from "../functions/_agent/orchestrator.js";

test("prompting: disabled tools are one short sentence, never a list of names", () => {
  const note = agentCapabilityNote({});
  const off = toolRegistry.disabled({}).map((t) => t.name);
  assert.ok(off.length > 5);
  for (const name of off) assert.ok(!note.includes(name), name);
  assert.match(note, /never claim to use them/);
});

test("prompting: search failure tells the model to try another query/source, not to give up", async () => {
  const { runWebSearch } = await import("../functions/_tools/search.js");
  const fetchImpl = async () => { throw new TypeError("network down"); };
  await assert.rejects(() => runWebSearch({ query: "x" }, { fetchImpl }), (e) => {
    assert.equal(e.code, "search_unavailable");
    assert.doesNotMatch(e.message, /Answer from what you know/);
    assert.match(e.message, /different, shorter query|fetch_page/);
    return true;
  });
});

test("prompting: agency guidance (persist, steps, alternatives) in Arabic and English", () => {
  const guide = agentReasoningGuide({ maxSteps: 8, maxToolCalls: 16, toolNames: ["web_search"] });
  assert.match(guide, /Persist until the task is done/);
  assert.match(guide, /try a real alternative/);
  assert.match(guide, /قسّم المهمة لخطوات/);
  assert.match(toolErrorHint({ status: 429 }), /another source or tool/);
});

// ------------------------------------ backup tool engine (item 6)

import { runOpenAiToolLoop, toolEngineMaxTokens } from "../functions/_agent/openai-tool-engine.js";
import { parseOpenAiToolTurn } from "../functions/_agent/ir.js";

const oaTool = (calls) => ({ choices: [{ message: { content: "", tool_calls: calls.map((c, i) => ({ id: `c${i}`, function: { name: c.name, arguments: c.raw ?? JSON.stringify(c.args) } })) } }] });
const oaText = (t) => ({ choices: [{ message: { content: t } }] });
function groqHarness(script, { handler } = {}) {
  const bodies = [];
  let i = 0;
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    const step = script[Math.min(i, script.length - 1)];
    i += 1;
    const v = typeof step === "function" ? step() : step;
    return v instanceof Response ? v : json(v);
  };
  const runs = [];
  const registry = createToolRegistry([{
    name: "web_search", description: "s", risk: "read", permission: { level: "read" },
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    isConfigured: () => true,
    handler: handler || (async ({ query }) => { runs.push(query); return { results: [{ url: `https://example.com/${query}`, title: query, snippet: "s" }] }; }),
  }, {
    name: "gmail_send", description: "send", risk: "write", permission: { level: "read" },
    inputSchema: { type: "object", properties: { to: { type: "string" } }, required: ["to"], additionalProperties: false },
    isConfigured: () => true, handler: async () => { runs.push("SENT"); return { sent: true }; },
  }]);
  const declarations = [{ name: "web_search", description: "s", parameters: { type: "object" } }, { name: "gmail_send", description: "send", parameters: { type: "object" } }];
  return { fetchImpl, bodies, runs, registry, declarations, get calls() { return i; } };
}
const engine = (h, extra = {}) => runOpenAiToolLoop({ env: { GROQ_API_KEY: "x" }, messages: [{ role: "user", content: "q" }], declarations: h.declarations, registry: h.registry, fetchImpl: h.fetchImpl, ...extra });

test("backup engine: bad tool-arg JSON is flagged, answered with invalid_args, and the resent call runs", async () => {
  const t = parseOpenAiToolTurn(oaTool([{ name: "web_search", raw: '{"query":"gold' }]));
  assert.equal(t.toolCalls[0].argsError, "invalid_json");
  const h = groqHarness([oaTool([{ name: "web_search", raw: '{"query":"gol' }]), oaTool([{ name: "web_search", args: { query: "gold" } }]), oaText("done")]);
  const r = await engine(h, { errorHint: () => "fix it" });
  assert.equal(r.text, "done");
  assert.deepEqual(h.runs, ["gold"], "the broken call never ran with {}");
  const toolMsg = h.bodies[1].messages.find((m) => m.role === "tool");
  assert.match(toolMsg.content, /invalid_args/);
  assert.match(toolMsg.content, /fix it/);
});

test("backup engine: over the tool budget forces a final answer instead of throwing", async () => {
  const h = groqHarness([oaTool([{ name: "web_search", args: { query: "a" } }, { name: "web_search", args: { query: "b" } }]), oaText("final from results")]);
  const r = await engine(h, { maxToolCalls: 1 });
  assert.equal(r.text, "final from results");
  assert.equal(r.stopReason, "exhausted");
  assert.deepEqual(h.runs, ["a"]);
  assert.match(h.bodies[1].messages.filter((m) => m.role === "tool")[1].content, /tool_limit_reached/);
  assert.equal(h.bodies[1].tools, undefined, "final turn sends no tools");
});

test("backup engine: output cap raised (2048, 4096 for forced files), history budget adapts", async () => {
  assert.equal(toolEngineMaxTokens({}), 2048);
  assert.equal(toolEngineMaxTokens({}, { file: true }), 4096);
  assert.equal(toolEngineMaxTokens({ FATEEN_TOOL_ENGINE_MAX_TOKENS: "8000" }), 8000);
  const h = groqHarness([oaText("ok")]);
  await engine(h);
  assert.equal(h.bodies[0].max_tokens, 2048);
});

test("backup engine: identical repeat is not re-run; rounds with nothing working stall out", async () => {
  const h = groqHarness([
    oaTool([{ name: "web_search", args: { query: "a" } }]),
    oaTool([{ name: "web_search", args: { query: "a" } }]),
    oaTool([{ name: "web_search", args: { query: "a" } }]),
    oaText("answer"),
  ]);
  const r = await engine(h, { maxSteps: 4 });
  assert.deepEqual(h.runs, ["a"]);
  assert.equal(r.stopReason, "stalled");
  assert.equal(r.text, "answer");
});

test("backup engine: a throw after tools ran carries toolsUsed/sources (honest failure report)", async () => {
  const h = groqHarness([oaTool([{ name: "web_search", args: { query: "a" } }]), json({ error: {} }, 429)]);
  await assert.rejects(() => engine(h), (e) => e.toolsUsed.includes("web_search") && e.sources[0].url === "https://example.com/a");
});

test("backup engine: side-effect guard blocks a repeat of a non-repeatable tool", async () => {
  const h = groqHarness([oaTool([{ name: "gmail_send", args: { to: "a@b.c" } }]), oaText("ok")]);
  const r = await engine(h, { sideEffectGuard: async () => ({ code: "recoverable_unknown", message: "may already have run" }) });
  assert.equal(r.text, "ok");
  assert.deepEqual(h.runs, [], "handler never ran");
  assert.match(h.bodies[1].messages.find((m) => m.role === "tool").content, /recoverable_unknown/);
});

test("backup engine via orchestrator: tools ran then the engine failed -> partial, not a pre-tool failure", async () => {
  let n = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes("generativelanguage")) return quota();
    if (u.includes("duckduckgo")) return new Response(DDG("gold"), { headers: { "content-type": "text/html" } });
    n += 1;
    if (n === 1) return json(oaTool([{ name: "web_search", args: { query: "gold" } }]));
    return json({ error: {} }, 429);
  };
  const r = await runAgent({ env: { ...ENV, GROQ_API_KEY: "x" }, model: "gemini-flash-lite-latest", systemPrompt: "s",
    messages: [{ role: "user", content: "سعر الذهب" }], fetchImpl });
  assert.equal(r.toolsUsed, true);
  assert.equal(r.stopReason, "partial_quota");
  assert.equal(r.task.toolEngine, "openai-compat");
  assert.match(r.text, /example\.com/);
});

test("backup engine via orchestrator: background retry never repeats a non-repeatable call", async () => {
  const store = new Map();
  const kv = { async get(k) { return store.has(k) ? store.get(k) : null; }, async put(k, v) { store.set(k, String(v)); }, async delete(k) { store.delete(k); } };
  const BG = { ownerId: "guest-12345678-abcd", taskId: "t-alt", stepId: "s-1", scopeKey: "fateen-task:t-alt:step:s-1", mode: "background" };
  const sends = [];
  const registry = createToolRegistry([{
    name: "gmail_send", description: "send", risk: "write", permission: { level: "read", requiresApproval: false },
    untrustedOutput: false,
    inputSchema: { type: "object", properties: { to: { type: "string" } }, required: ["to"], additionalProperties: false },
    isConfigured: () => true, handler: async () => { sends.push(1); return { sent: true }; },
  }]);
  const attemptFetch = () => {
    let n = 0;
    const groqBodies = [];
    const fetchImpl = async (url, init) => {
      if (String(url).includes("generativelanguage")) return quota();
      groqBodies.push(JSON.parse(init.body));
      n += 1;
      if (n === 1) return json(oaTool([{ name: "gmail_send", args: { to: "a@b.c" } }]));
      return json({ error: {} }, 429); // engine dies after the send
    };
    return { fetchImpl, groqBodies };
  };
  const opts = (fetchImpl) => ({ env: { ...ENV, GROQ_API_KEY: "x", FATEEN_KV: kv }, model: "gemini-flash-lite-latest", systemPrompt: "s",
    messages: [{ role: "user", content: "send it" }], fetchImpl, registry, projectContext: BG });
  const a1 = attemptFetch();
  await assert.rejects(() => runAgent(opts(a1.fetchImpl)), (e) => e.preToolFailure === false && e.toolsUsed === true);
  assert.equal(sends.length, 1);
  const a2 = attemptFetch();
  await assert.rejects(() => runAgent(opts(a2.fetchImpl)));
  assert.equal(sends.length, 1, "the worker retry did not send a second time");
  assert.match(a2.groqBodies[1].messages.find((m) => m.role === "tool").content, /recoverable_unknown/);
});
