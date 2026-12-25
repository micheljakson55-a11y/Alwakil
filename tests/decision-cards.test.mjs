// «يحتاج قرارك» decision cards: before-summary + per-option effect,
// after-summary outcome, single-use decide, expiry, wrong-user,
// tampered option, action execution through the precise grant.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createDecisionCard, decideDecisionCard, getDecisionCard,
  publicDecisionCard, setDecisionOutcome, validateDecisionOptions,
} from "../functions/_tools/decision-cards.js";
import {
  createApprovalRequest, decideApprovalRequest, loadApprovalExecution,
} from "../functions/_tools/approval-requests.js";
import {
  createToolRegistry, executeTool, toolRegistry,
} from "../functions/_tools/index.js";
import { onRequest as decisions } from "../functions/api/decisions.js";
import {
  newSessionPayload, signSessionToken, SESSION_COOKIE,
} from "../functions/_security/session.js";
import { agentReasoningGuide } from "../functions/_agent/prompt.js";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const SECRET = "test-session-secret-at-least-32-chars-long";

function fakeKv() {
  const map = new Map();
  return {
    map,
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v) { map.set(k, String(v)); },
    async delete(k) { map.delete(k); },
    async list({ prefix }) {
      return { keys: [...map.keys()].filter((k) => k.startsWith(prefix))
        .map((name) => ({ name })), list_complete: true };
    },
  };
}

const choiceOptions = () => ([
  { kind: "choice", label: "أرشف الدعائية", effect: "تتأرشف 40 رسالة دعائية فقط، والفواتير تبقى.", value: "أرشف الدعائية فقط" },
  { kind: "choice", label: "أرشف الكل", effect: "تتأرشف 43 رسالة شاملة الفواتير الثلاث.", value: "أرشف الكل" },
  { kind: "decline", label: "خلّها", effect: "ما يتغير شيء في البريد." },
]);

test("card creation: before-summary and per-option effects are public, internals are not", async () => {
  const kv = fakeKv();
  const card = await createDecisionCard(kv, {
    userId: "user-1",
    summary: "فحصت بريدك: 40 رسالة دعائية و3 فواتير.",
    options: choiceOptions(),
  });
  assert.equal(card.status, "pending");
  assert.match(card.summary, /40 رسالة دعائية و3 فواتير/);
  assert.equal(card.options.length, 3);
  assert.match(card.options[0].effect, /40 رسالة دعائية فقط/);
  assert.match(card.options[2].effect, /ما يتغير شيء/);
  // Resume values / args never reach the client.
  assert.equal(JSON.stringify(card).includes("أرشف الدعائية فقط"), false);
  assert.equal(card.options[0].value, undefined);
});

test("validation: 2-4 options, labels+effects required, model cannot mint actions", () => {
  assert.throws(() => validateDecisionOptions([choiceOptions()[0]]), /2-4/);
  assert.throws(() => validateDecisionOptions(
    [...choiceOptions(), choiceOptions()[0], choiceOptions()[1]]), /2-4/);
  assert.throws(() => validateDecisionOptions([
    { kind: "choice", label: "أ", value: "x" },
    { kind: "decline", label: "ب", effect: "لا شيء" },
  ]), /effect/);
  assert.throws(() => validateDecisionOptions([
    { kind: "action", label: "نفّذ", effect: "ينفّذ", tool: "send_thing",
      args: {}, approvalRequestId: "r1" },
    { kind: "decline", label: "خلّها", effect: "لا شيء" },
  ]), /server-created/);
});

test("decide choice: after-summary stored, replay and double-tap cannot re-decide", async () => {
  const kv = fakeKv();
  const card = await createDecisionCard(kv, {
    userId: "user-1", summary: "وجدت 40 دعائية و3 فواتير.", options: choiceOptions(),
  });
  const decided = await decideDecisionCard(kv, {
    cardId: card.id, optionId: "opt-1", userId: "user-1",
  });
  assert.equal(decided.ok, true);
  assert.equal(decided.option.value, "أرشف الدعائية فقط");
  const withOutcome = await setDecisionOutcome(kv, card.id, "user-1", {
    status: "done",
    text: "اخترت: أرشف الدعائية. تأرشفت 40 رسالة، والفواتير الثلاث بقيت كما هي.",
  });
  assert.match(withOutcome.outcome.text, /تأرشفت 40 رسالة/);
  assert.match(withOutcome.outcome.text, /بقيت كما هي/);
  const replay = await decideDecisionCard(kv, {
    cardId: card.id, optionId: "opt-2", userId: "user-1",
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, "already_decided");
  assert.equal(replay.card.chosenOptionId, "opt-1");
  assert.match(replay.card.outcome.text, /تأرشفت 40/);
});

test("decide: wrong user, tampered option, and expiry fail safely", async () => {
  const kv = fakeKv();
  const card = await createDecisionCard(kv, {
    userId: "user-1", summary: "ملخص قبل القرار.", options: choiceOptions(),
  });
  assert.equal((await decideDecisionCard(kv, {
    cardId: card.id, optionId: "opt-1", userId: "user-2",
  })).code, "not_found");
  assert.equal(await getDecisionCard(kv, card.id, "user-2"), null);
  const tampered = await decideDecisionCard(kv, {
    cardId: card.id, optionId: "opt-99", userId: "user-1",
  });
  assert.equal(tampered.code, "invalid_option");
  // Tampering does not burn the card.
  assert.equal((await getDecisionCard(kv, card.id, "user-1")).status, "pending");

  const short = await createDecisionCard(kv, {
    userId: "user-1", summary: "بطاقة قصيرة العمر.", options: choiceOptions(),
    ttlMs: 60_000,
  });
  const rec = JSON.parse(kv.map.get(`decision-card:user-1:${short.id}`));
  rec.expiresAt = new Date(Date.now() - 1000).toISOString();
  kv.map.set(`decision-card:user-1:${short.id}`, JSON.stringify(rec));
  const expired = await decideDecisionCard(kv, {
    cardId: short.id, optionId: "opt-1", userId: "user-1",
  });
  assert.equal(expired.code, "expired");
  assert.equal(expired.card.status, "expired");
});

test("action option executes exactly once through the precise approval grant", async () => {
  const kv = fakeKv();
  const calls = [];
  const registry = createToolRegistry([{
    name: "send_thing", risk: "external",
    permission: { level: "external", requiresApproval: true },
    inputSchema: { type: "object", additionalProperties: false,
      properties: { to: { type: "string" } } },
    isConfigured: () => true,
    handler: async (args) => { calls.push(args); return { ok: true }; },
  }]);
  const req = await createApprovalRequest(kv, {
    userId: "user-1", tool: "send_thing", args: { to: "a@example.com" },
    summary: "send_thing",
  });
  const card = await createDecisionCard(kv, {
    userId: "user-1", allowAction: true,
    summary: "جهّزت إرسال رسالة إلى a@example.com.",
    options: [
      { kind: "action", label: "نفّذ", effect: "يرسل الرسالة مرة وحدة إلى a@example.com.",
        tool: "send_thing", args: { to: "a@example.com" }, approvalRequestId: req.id },
      { kind: "decline", label: "خلّها", effect: "ما يُرسل شيء.",
        approvalRequestId: req.id },
    ],
  });
  // Public card hides exact args.
  assert.equal(JSON.stringify(card).includes("a@example.com"), true); // in summary/effect text only
  assert.equal(card.options[0].args, undefined);

  const decided = await decideDecisionCard(kv, {
    cardId: card.id, optionId: "opt-1", userId: "user-1",
  });
  assert.equal(decided.ok, true);
  const approval = await decideApprovalRequest(kv, {
    requestId: req.id, userId: "user-1", decision: "approve",
  });
  assert.equal(approval.ok, true);
  const execution = await loadApprovalExecution(kv, req.id, "user-1");
  const approvalCtx = { userId: "user-1", grantId: execution.grantId,
    nonce: execution.nonce, store: execution.store };
  await executeTool(registry, {
    name: "send_thing", args: { to: "a@example.com" }, env: {},
    userId: "user-1", approval: approvalCtx,
  });
  assert.deepEqual(calls, [{ to: "a@example.com" }]);
  // Grant is single-use; card replay is already_decided. No double-run.
  await assert.rejects(executeTool(registry, {
    name: "send_thing", args: { to: "a@example.com" }, env: {},
    userId: "user-1", approval: approvalCtx,
  }), /approval/);
  assert.equal(calls.length, 1);
  assert.equal((await decideDecisionCard(kv, {
    cardId: card.id, optionId: "opt-1", userId: "user-1",
  })).code, "already_decided");
});

test("present_decision tool creates a real card; no session fails honestly", async () => {
  const kv = fakeKv();
  const result = await executeTool(toolRegistry, {
    name: "present_decision",
    args: { summary: "عندك خياران جاهزان.", options: choiceOptions() },
    env: { FATEEN_KV: kv }, userId: "user-1",
  });
  assert.equal(result.presented, true);
  assert.equal(result.decisionCard.status, "pending");
  assert.match(result.instruction, /End your turn/);
  await assert.rejects(executeTool(toolRegistry, {
    name: "present_decision",
    args: { summary: "x", options: choiceOptions() },
    env: { FATEEN_KV: kv },
  }), /signed session/);
});

async function cookieFor(gid) {
  const token = await signSessionToken(SECRET, newSessionPayload(Date.now(), { gid }));
  return `${SESSION_COOKIE}=${token}`;
}
function decisionReq(body, cookie) {
  return new Request("https://alwakil.pages.dev/api/decisions", {
    method: "POST",
    headers: { "Content-Type": "application/json",
      Origin: "https://alwakil.pages.dev", Cookie: cookie },
    body: JSON.stringify(body),
  });
}

test("API: choice returns resumeText + after-summary; decline executes nothing", async () => {
  const kv = fakeKv();
  const env = { FATEEN_KV: kv, SESSION_SECRET: SECRET };
  const card = await createDecisionCard(kv, {
    userId: "guest-11111111-2222-3333-4444-555555555555", summary: "فحصت بريدك: 40 دعائية و3 فواتير.",
    options: choiceOptions(),
  });
  const res = await decisions({
    request: decisionReq({ cardId: card.id, optionId: "opt-1" },
      await cookieFor("guest-11111111-2222-3333-4444-555555555555")), env });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.resumeText, "أرشف الدعائية فقط");
  assert.match(data.outcome.text, /اخترت: أرشف الدعائية/);
  assert.match(data.card.outcome.text, /اخترت/);
  assert.equal(data.card.status, "decided");

  const card2 = await createDecisionCard(kv, {
    userId: "guest-11111111-2222-3333-4444-555555555555", summary: "ملخص آخر.", options: choiceOptions(),
  });
  const res2 = await decisions({
    request: decisionReq({ cardId: card2.id, optionId: "opt-3" },
      await cookieFor("guest-11111111-2222-3333-4444-555555555555")), env });
  const data2 = await res2.json();
  assert.equal(data2.outcome.status, "declined");
  assert.match(data2.outcome.text, /ما تنفّذ شيء/);
  assert.equal(data2.resumeText, undefined);

  // Another user's session cannot decide or read the card.
  const card3 = await createDecisionCard(kv, {
    userId: "guest-11111111-2222-3333-4444-555555555555", summary: "بطاقة ثالثة.", options: choiceOptions(),
  });
  const res3 = await decisions({
    request: decisionReq({ cardId: card3.id, optionId: "opt-1" },
      await cookieFor("guest-99999999-8888-7777-6666-555555555555")), env });
  assert.equal(res3.status, 404);
});

test("prompt + UI carry before/after summaries", () => {
  const guide = agentReasoningGuide({ maxSteps: 8, maxToolCalls: 16,
    toolNames: ["present_decision"] });
  assert.match(guide, /present_decision/);
  assert.match(guide, /Before-summary/);
  assert.match(guide, /after-summary/);
  assert.match(guide, /never invent numbers/);
  const app = read("app.js");
  assert.match(app, /decisionTitle/);
  assert.match(app, /\/api\/decisions/);
  assert.match(app, /decision-option-effect/);
  const i18n = read("i18n.js");
  assert.match(i18n, /يحتاج قرارك/);
  assert.match(i18n, /Needs your decision/);
  const css = read("styles.css");
  assert.match(css, /\.decision-card\{/);
  assert.match(css, /min-height:56px/);
});
