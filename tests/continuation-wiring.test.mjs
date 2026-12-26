// Continuation wiring (Hark #28): KV checkpoint store, signed
// single-use token, orchestrator resume with ledger dedupe, caps.
// Mocked model + fake KV only; no network, no real keys.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  consumeCheckpoint, saveCheckpoint,
} from "../functions/_agent/continuation-store.js";
import { CHECKPOINT_TTL_MS } from "../functions/_agent/continuation.js";
import { publicOutcome } from "../functions/_agent/run-outcome.js";
import { runAgent } from "../functions/_agent/index.js";
import { createToolRegistry } from "../functions/_tools/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");

function fakeKv() {
  const map = new Map();
  return {
    map,
    async get(key) { return map.has(key) ? map.get(key) : null; },
    async put(key, value) { map.set(key, value); },
    async delete(key) { map.delete(key); },
  };
}

const NOW = 1_800_000_000_000;
const CONTENTS = [
  { role: "user", parts: [{ text: "do the three writes" }] },
  { role: "model", parts: [{ functionCall: { name: "write_x", args: { v: "a" } } }] },
  { role: "user", parts: [{ functionResponse: { name: "write_x", response: { result: { ok: true } } } }] },
];

function storeEnv(kv, extra = {}) {
  return { FATEEN_KV: kv, SESSION_SECRET: "test-secret", ...extra };
}

async function saved(kv, overrides = {}) {
  return saveCheckpoint({
    env: storeEnv(kv),
    ownerId: "owner-1",
    taskId: "task-1",
    stopReason: "exhausted",
    used: { rounds: 2, toolCalls: 2, wallMs: 5_000 },
    contents: CONTENTS,
    ledger: [{ signature: 'write_x:{"v":"a"}', ok: true, response: { result: { ok: true } } }],
    nowMs: NOW,
    ...overrides,
  });
}

test("store: round-trip returns contents/used/ledger, token holds no contents or owner", async () => {
  const kv = fakeKv();
  const out = await saved(kv);
  assert.ok(out?.token);
  assert.equal(kv.map.size, 1);
  assert.ok([...kv.map.keys()][0].startsWith("ckpt:owner-1:task-1"));
  const payload = JSON.parse(Buffer.from(
    out.token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString());
  assert.deepEqual(Object.keys(payload).sort(), ["exp", "kind", "taskId", "v"]);
  assert.ok(!out.token.includes("owner-1"));
  assert.ok(!JSON.stringify(payload).includes("write_x"));

  const resumed = await consumeCheckpoint({
    env: storeEnv(kv), ownerId: "owner-1", token: out.token, nowMs: NOW + 1_000,
  });
  assert.equal(resumed.error, undefined);
  assert.deepEqual(resumed.contents, CONTENTS);
  assert.deepEqual(resumed.used, { rounds: 2, toolCalls: 2, wallMs: 5_000 });
  assert.equal(resumed.ledger[0].signature, 'write_x:{"v":"a"}');
  assert.equal(resumed.taskId, "task-1");
  assert.equal(kv.map.size, 0, "single-use: key deleted on consume");
});

test("store: single-use — second consume refused", async () => {
  const kv = fakeKv();
  const out = await saved(kv);
  const first = await consumeCheckpoint({
    env: storeEnv(kv), ownerId: "owner-1", token: out.token, nowMs: NOW,
  });
  assert.equal(first.error, undefined);
  const second = await consumeCheckpoint({
    env: storeEnv(kv), ownerId: "owner-1", token: out.token, nowMs: NOW,
  });
  assert.equal(second.error, "missing");
});

test("store: other owner refused, real checkpoint untouched", async () => {
  const kv = fakeKv();
  const out = await saved(kv);
  const refused = await consumeCheckpoint({
    env: storeEnv(kv), ownerId: "owner-2", token: out.token, nowMs: NOW,
  });
  assert.equal(refused.error, "missing");
  assert.equal(kv.map.size, 1, "other owner's attempt must not delete it");
  const ok = await consumeCheckpoint({
    env: storeEnv(kv), ownerId: "owner-1", token: out.token, nowMs: NOW,
  });
  assert.equal(ok.error, undefined);
});

test("store: expired token and expired record refused", async () => {
  const kv = fakeKv();
  const out = await saved(kv);
  const late = await consumeCheckpoint({
    env: storeEnv(kv), ownerId: "owner-1", token: out.token,
    nowMs: NOW + CHECKPOINT_TTL_MS + 1_000,
  });
  assert.equal(late.error, "invalid_token");
});

test("store: tampered contents refused (hash mismatch) and deleted", async () => {
  const kv = fakeKv();
  const out = await saved(kv);
  const [key] = [...kv.map.keys()];
  const record = JSON.parse(kv.map.get(key));
  record.contents[0].parts[0].text = "do something else instead";
  kv.map.set(key, JSON.stringify(record));
  const refused = await consumeCheckpoint({
    env: storeEnv(kv), ownerId: "owner-1", token: out.token, nowMs: NOW,
  });
  assert.equal(refused.error, "hash_mismatch");
  assert.equal(kv.map.size, 0);
});

test("store: forged token, flag off, and missing config refuse/no-op", async () => {
  const kv = fakeKv();
  const out = await saved(kv);
  const forged = await consumeCheckpoint({
    env: storeEnv(kv), ownerId: "owner-1",
    token: `${out.token.split(".")[0]}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`,
    nowMs: NOW,
  });
  assert.equal(forged.error, "invalid_token");
  assert.equal(kv.map.size, 1);

  const off = storeEnv(kv, { FATEEN_CONTINUATION: "0" });
  assert.equal(await saved(kv, { env: off }), null);
  assert.equal((await consumeCheckpoint({
    env: off, ownerId: "owner-1", token: out.token, nowMs: NOW,
  })).error, "disabled");

  assert.equal(await saveCheckpoint({
    env: {}, ownerId: "o", taskId: "t", stopReason: "exhausted",
    used: {}, contents: CONTENTS, ledger: [],
  }), null);
  assert.equal((await consumeCheckpoint({
    env: {}, ownerId: "o", token: out.token,
  })).error, "unavailable");
  // Oversized contents: no token, nothing stored.
  const big = [{ role: "user", parts: [{ text: "x".repeat(600 * 1024) }] }];
  assert.equal(await saved(kv, { contents: big }), null);
});

test("publicOutcome: only continuable + opaque token leave the server", () => {
  const out = publicOutcome({
    stopReason: "partial_budget",
    outcome: {
      stopReason: "partial_budget", detail: "exhausted", partial: true,
      continuation: {
        v: 1, resumable: true, reason: "exhausted", token: "abc.def",
        contents: CONTENTS, contentsRef: "ckpt:owner-1:task-1",
      },
    },
  });
  assert.deepEqual(out, {
    stopReason: "partial_budget", partial: true,
    continuable: true, continuationToken: "abc.def",
  });
});

// ---------------------------------------------------------- orchestrator

const json = (body) => new Response(JSON.stringify(body), {
  status: 200, headers: { "content-type": "application/json" },
});
const reply = (parts) =>
  json({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] });
const textReply = (t) => reply([{ text: t }]);
const callReply = (name, args) =>
  reply([{ functionCall: { name, args }, thoughtSignature: "sig" }]);

function writeTool(runs) {
  return {
    name: "write_x", description: "write_x", risk: "write",
    permission: { level: "artifact", requiresApproval: false },
    inputSchema: {
      type: "object", properties: { v: { type: "string" } },
      additionalProperties: false,
    },
    isConfigured: () => true,
    handler: async (args) => { runs.push(args.v); return { ok: true, v: args.v }; },
  };
}

// Scripted model: AUTO rounds consume `calls` in order, then answer;
// tools-off (forced final) answers with the partial text.
function scriptedModel(calls, finalText = "partial so far") {
  const bodies = [];
  let i = 0;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (body.toolConfig?.functionCallingConfig?.mode === "NONE") {
      return textReply(finalText);
    }
    const next = calls[i++];
    return next ? callReply("write_x", { v: next }) : textReply("all done");
  };
  return { fetchImpl, bodies };
}

test("orchestrator: partial run checkpoints; resume finishes without re-executing", async () => {
  const kv = fakeKv();
  const env = { GEMINI_API_KEY: "test-key", ...storeEnv(kv) };
  const runs = [];
  const registry = createToolRegistry([writeTool(runs)]);

  // Run 1: two write rounds exhaust maxSteps=2 -> partial + token.
  const h1 = scriptedModel(["a", "b"]);
  const r1 = await runAgent({
    env, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "do writes a b c" }],
    fetchImpl: h1.fetchImpl, registry, maxSteps: 2,
    continuation: { ownerId: "owner-1" },
  });
  assert.equal(r1.stopReason, "partial_budget");
  assert.equal(r1.outcome.detail, "exhausted");
  assert.deepEqual(runs, ["a", "b"]);
  const token = r1.outcome.continuation?.token;
  assert.equal(typeof token, "string");
  assert.equal(r1.outcome.continuation.roundsUsed, 2);
  assert.equal(publicOutcome(r1).continuationToken, token);
  assert.equal(kv.map.size, 1);
  // Forced-final nudge must not pollute the checkpoint contents.
  const stored = JSON.parse([...kv.map.values()][0]);
  assert.ok(!JSON.stringify(stored.contents).includes("Tool step limit reached"),
    "checkpoint is pre-nudge contents");
  assert.equal(stored.ledger.length, 2);

  // Chat consumes the token (single-use) and passes the resume state.
  const resumed = await consumeCheckpoint({ env, ownerId: "owner-1", token });
  assert.equal(resumed.error, undefined);
  assert.equal(kv.map.size, 0);

  // Run 2: model first repeats write b (must be blocked by the
  // restored ledger), then writes c, then answers.
  const h2 = scriptedModel(["b", "c"]);
  const r2 = await runAgent({
    env, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "كمّل من حيث وقفت" }],
    fetchImpl: h2.fetchImpl, registry,
    continuation: { ownerId: "owner-1", resume: resumed },
  });
  assert.equal(r2.stopReason, "completed");
  assert.deepEqual(runs, ["a", "b", "c"], "completed call b not re-executed");
  assert.equal(r2.outcome.continuation, undefined);
  // Resume seeded from checkpoint contents + one continue turn.
  const firstContents = h2.bodies[0].contents;
  assert.match(JSON.stringify(firstContents), /do writes a b c/);
  assert.match(JSON.stringify(firstContents.at(-1)),
    /do not repeat completed calls/);
  // The blocked repeat got the duplicate error, not a handler run.
  const dupResponse = h2.bodies[1].contents.at(-1)
    .parts[0].functionResponse.response;
  assert.equal(dupResponse.error.code, "duplicate_call");
});

test("orchestrator: flag off and no owner issue no token", async () => {
  for (const extra of [
    { env: { FATEEN_CONTINUATION: "0" }, continuation: { ownerId: "owner-1" } },
    { env: {}, continuation: null },
  ]) {
    const kv = fakeKv();
    const runs = [];
    const h = scriptedModel(["a", "b"]);
    const r = await runAgent({
      env: { GEMINI_API_KEY: "test-key", ...storeEnv(kv), ...extra.env },
      model: "gemini-flash-lite-latest", systemPrompt: "sys",
      messages: [{ role: "user", content: "do writes" }],
      fetchImpl: h.fetchImpl,
      registry: createToolRegistry([writeTool(runs)]),
      maxSteps: 2,
      ...(extra.continuation ? { continuation: extra.continuation } : {}),
    });
    assert.equal(r.stopReason, "partial_budget");
    assert.equal(r.outcome.continuation, undefined);
    assert.equal(kv.map.size, 0);
  }
});

test("orchestrator caps: owner env raises, plan limits only lower", async () => {
  const runs = [];
  const registry = createToolRegistry([writeTool(runs)]);
  const run = async (env, limits) => {
    const h = scriptedModel([]);
    return runAgent({
      env: { GEMINI_API_KEY: "test-key", ...env },
      model: "gemini-flash-lite-latest", systemPrompt: "sys",
      messages: [{ role: "user", content: "hi" }],
      fetchImpl: h.fetchImpl, registry, limits,
    });
  };
  // Defaults unchanged.
  let r = await run({}, { maxModelStepsPerRun: 64, maxToolCallsPerRun: 64 });
  assert.equal(r.task.limits.maxSteps, 8, "plan cannot raise past default");
  assert.equal(r.task.limits.maxToolCalls, 16);
  // Owner env raises to 12/32; plan asking 64 is clamped to owner.
  r = await run(
    { FATEEN_AGENT_MAX_STEPS: "12", FATEEN_AGENT_MAX_TOOL_CALLS: "32" },
    { maxModelStepsPerRun: 64, maxToolCallsPerRun: 64 });
  assert.equal(r.task.limits.maxSteps, 12);
  assert.equal(r.task.limits.maxToolCalls, 32);
  // Plan may still lower below the owner's raise.
  r = await run(
    { FATEEN_AGENT_MAX_STEPS: "12" },
    { maxModelStepsPerRun: 3, maxToolCallsPerRun: 5 });
  assert.equal(r.task.limits.maxSteps, 3);
  assert.equal(r.task.limits.maxToolCalls, 5);
  // Env past the ceilings clamps to 24/48.
  r = await run(
    { FATEEN_AGENT_MAX_STEPS: "999", FATEEN_AGENT_MAX_TOOL_CALLS: "999" },
    { maxModelStepsPerRun: 999, maxToolCallsPerRun: 999 });
  assert.equal(r.task.limits.maxSteps, 24);
  assert.equal(r.task.limits.maxToolCalls, 48);
});

test("wiring: chat consumes before billing, 409 on refusal; client sends token once", () => {
  const chat = read("functions/api/chat.js");
  assert.match(chat, /consumeCheckpoint\(\{/);
  assert.match(chat, /409, "continuation_expired"/);
  assert.ok(chat.indexOf("consumeCheckpoint") <
    chat.indexOf("reservePoints(env"),
    "token consumed before billing reserve");
  assert.match(chat, /continuation,\n      userId: verifiedUserId/);
  const app = read("app.js");
  assert.match(app, /assistant\.continuationToken = data\.continuationToken/);
  assert.match(app, /delete msg\.continuationToken; saveChats\(\);/);
  assert.match(app, /payload\.continuationToken = continuationToken/);
  assert.match(app, /code === "continuation_expired"/);
  const i18n = read("i18n.js");
  assert.equal(i18n.split("continuationExpired:").length - 1, 2);
});

// ------------------------------------------------- background (#28 slice)

import { toPublicStoredTask } from "../functions/_security/gate.js";
import { BACKGROUND_CHECKPOINT_TTL_MS } from "../functions/_agent/continuation.js";

const bgContext = (stepId) => ({
  ownerId: "owner-1234", taskId: "t1", stepId,
  scopeKey: `fateen-task:t1:step:${stepId}`,
  taskApproved: false, mode: "background",
});

test("background: partial step checkpoints (24h), continuation resumes exact, ledger blocks repeat write", async () => {
  const kv = fakeKv();
  const env = { GEMINI_API_KEY: "test-key", ...storeEnv(kv) };
  const runs = [];
  const registry = createToolRegistry([writeTool(runs)]);

  const h1 = scriptedModel(["a", "b"]);
  const r1 = await runAgent({
    env, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "Objective:\ndo writes a b c" }],
    fetchImpl: h1.fetchImpl, registry, maxSteps: 2,
    projectContext: bgContext("s1"),
    continuation: { ownerId: "owner-1234" },
  });
  assert.equal(r1.stopReason, "partial_budget");
  assert.deepEqual(runs, ["a", "b"]);
  const token = r1.outcome.continuation?.token;
  assert.equal(typeof token, "string", "background partial issues token");
  const ckptKey = [...kv.map.keys()].find((k) => k.startsWith("ckpt:"));
  assert.ok(ckptKey, "checkpoint stored");
  const record = JSON.parse(kv.map.get(ckptKey));
  assert.ok(record.meta.expiresAtMs - record.meta.createdAtMs >
    BACKGROUND_CHECKPOINT_TTL_MS - 60_000, "background TTL ~24h");
  assert.equal(record.ledger.length, 2);

  // Other owner cannot consume it; checkpoint untouched.
  const refused = await consumeCheckpoint({
    env, ownerId: "owner-5678", token });
  assert.equal(refused.error, "missing");
  assert.ok(kv.map.has(ckptKey));

  const resumed = await consumeCheckpoint({ env, ownerId: "owner-1234", token });
  assert.equal(resumed.error, undefined);

  // Continuation step: new step/scope, exact contents seeded, model
  // repeats write b (blocked by ledger) then writes c and finishes.
  const h2 = scriptedModel(["b", "c"]);
  const r2 = await runAgent({
    env, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "Objective:\ncontinue" }],
    fetchImpl: h2.fetchImpl, registry,
    projectContext: bgContext("s1-cont1"),
    continuation: { ownerId: "owner-1234", resume: resumed },
  });
  assert.equal(r2.stopReason, "completed");
  assert.deepEqual(runs, ["a", "b", "c"], "completed write b not repeated");
  assert.match(JSON.stringify(h2.bodies[0].contents), /do writes a b c/,
    "exact checkpoint contents seeded");
});

test("background: continuation owner mismatching trusted context issues no token", async () => {
  const kv = fakeKv();
  const runs = [];
  const h = scriptedModel(["a", "b"]);
  const r = await runAgent({
    env: { GEMINI_API_KEY: "test-key", ...storeEnv(kv) },
    model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "Objective:\ndo writes" }],
    fetchImpl: h.fetchImpl,
    registry: createToolRegistry([writeTool(runs)]),
    maxSteps: 2,
    projectContext: bgContext("s1"),
    continuation: { ownerId: "owner-5678" },
  });
  assert.equal(r.stopReason, "partial_budget");
  assert.equal(r.outcome.continuation, undefined);
  assert.ok(![...kv.map.keys()].some((k) => k.startsWith("ckpt:")));
});

test("client payload: continuationToken stripped from stored task (incl. DEBUG)", () => {
  const task = {
    id: "t1", status: "pending", continuationToken: "aaa.bbb",
    plan: [{ id: "s1-cont1", label: "x", status: "pending",
      continuationToken: "aaa.bbb", idempotencyKey: "k" }],
    steps: [{ id: "s1-cont1", label: "x", continuationToken: "aaa.bbb" }],
    checkpoint: { results: [{ stepId: "s1", result: "r",
      continuationToken: "aaa.bbb" }] },
  };
  for (const env of [{}, { DEBUG_TASKS: "1" }]) {
    const pub = toPublicStoredTask(structuredClone(task), env);
    assert.ok(!JSON.stringify(pub).includes("aaa.bbb"),
      "token absent from GET /api/tasks payload");
    assert.ok(!JSON.stringify(pub).includes("continuationToken"));
  }
  const chat = read("functions/api/chat.js");
  assert.match(chat, /parsed\.background && worker\n    \? projectContext\?\.ownerId/);
  const worker = read("tasks-worker/src/index.js");
  assert.match(worker, /continuationToken: step\.continuationToken/);
  assert.match(worker, /chat_api_409:continuation_expired/);
});
