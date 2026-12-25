import test from "node:test";
import assert from "node:assert/strict";
import {
  PLANS, POINT_COSTS, actualPoints, applyWebhookEvent, billingStatus,
  estimatePoints, loadEntitlement, normalizeWebhookEvent,
  pointsDisabled, premiumModelConfig, publicCheckoutConfig, reservePoints, settlePoints,
  verifyWebhook,
} from "../functions/_billing/subscriptions.js";
import { claudeProvider, buildClaudePayload } from "../functions/_providers/claude.js";
import { buildProviderChain } from "../functions/_providers/router.js";

function fakeKv() {
  const map = new Map();
  return {
    map,
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v) { map.set(k, String(v)); },
    async delete(k) { map.delete(k); },
    async list({ prefix = "" } = {}) {
      return { keys: [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) };
    },
  };
}
const env = () => ({ FATEEN_KV: fakeKv() });
const gid = "guest-test-1234";
const identity = { ownerId: `guest:${gid}`, guestId: gid, accountId: "" };
const NOW = Date.UTC(2026, 11, 25, 10, 0, 0);

test("plans: free 30/day, Pro 6000/month 400/day cap 59 SAR / $16", () => {
  assert.equal(PLANS.free.pointsPerDay, 30);
  assert.equal(PLANS.pro.pointsPerMonth, 6000);
  assert.equal(PLANS.pro.pointsPerDayAverage, 200);
  assert.equal(PLANS.pro.dailyCap, 400);
  assert.equal(PLANS.pro.priceSar, 59);
  assert.equal(PLANS.pro.priceUsd, 16);
  assert.deepEqual({ ...POINT_COSTS },
    { reply: 1, search: 2, fileCode: 3, browser: 5, longMin: 10, longMax: 20 });
});

test("estimate + actual costs, capped at 20", () => {
  assert.equal(estimatePoints({ text: "مرحبا" }).points, 1);
  assert.equal(estimatePoints({ text: "ابحث عن آخر الأخبار" }).points, 2);
  assert.equal(estimatePoints({ text: "أنشئ ملف تقرير" }).points, 3);
  assert.equal(estimatePoints({ text: "افتح الموقع وتصفحه" }).points, 5);
  const long = estimatePoints({ text: "x".repeat(3000),
    classification: { background: true, complexity: { score: 6 } } });
  assert.ok(long.points >= 10 && long.points <= 20);
  assert.equal(actualPoints({ task: { steps: [] } }), 1);
  assert.equal(actualPoints({ task: { steps: [
    { toolName: "web_search" }, { toolName: "create_file" },
    { toolName: "browser_open" }] } }), 10);
  assert.equal(actualPoints({ task: { steps: Array(30).fill({ toolName: "browser_open" }) } }), 20);
});

test("reserve/settle/refund/idempotent, exhaustion", async () => {
  const e = env();
  const r1 = await reservePoints(e, identity, { points: 10, chargeId: "c1", now: NOW });
  assert.equal(r1.ok, true);
  assert.equal(r1.view.points.remaining, 20);
  const dup = await reservePoints(e, identity, { points: 10, chargeId: "c1", now: NOW });
  assert.equal(dup.view.points.remaining, 20); // no double charge
  const settled = await settlePoints(e, r1.reservation, 3, { now: NOW });
  assert.equal(settled.refund, 7);
  assert.equal(settled.view.points.remaining, 27);
  const again = await settlePoints(e, r1.reservation, 3, { now: NOW });
  assert.equal(again.view.points.remaining, 27);
  const r2 = await reservePoints(e, identity, { points: 20, chargeId: "c2", now: NOW });
  assert.equal(r2.ok, true);
  const fail = await settlePoints(e, r2.reservation, 0, { now: NOW });
  assert.equal(fail.view.points.remaining, 27); // full refund
  const tooBig = await reservePoints(e, identity, { points: 20, chargeId: "c3", now: NOW });
  assert.equal(tooBig.ok, true);
  const exhausted = await reservePoints(e, identity, { points: 10, chargeId: "c4", now: NOW });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.code, "points_exhausted");
  // ledger written
  assert.ok([...e.FATEEN_KV.map.keys()].some((k) => k.startsWith("billing:ledger:")));
});

test("no KV / anonymous: unenforced, never claimed charged", async () => {
  const r = await reservePoints({}, identity, { points: 1, chargeId: "x", now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.enforced, false);
  const anon = await reservePoints(env(), null, { points: 1, chargeId: "x", now: NOW });
  assert.equal(anon.ok, true);
  assert.equal(anon.enforced, false);
});

test("Pro entitlement: monthly pool + 400/day fair cap, expiry", async () => {
  const e = env();
  const owner = `acct:acct-9`;
  const acctIdentity = { ownerId: owner, accountId: "acct-9", guestId: gid };
  await applyWebhookEvent(e, "paddle", {
    eventId: "evt-1", userId: "acct-9", plan: "pro", status: "active",
    currentPeriodEnd: NOW + 30 * 86400e3,
  });
  const ent = await loadEntitlement(e, owner, NOW);
  assert.equal(ent.plan, "pro");
  const view = await billingStatus(e, acctIdentity, NOW);
  assert.equal(view.points.periodLimit, 6000);
  assert.equal(view.points.period, "month");
  // duplicate webhook event: exactly once
  const dup = await applyWebhookEvent(e, "paddle", {
    eventId: "evt-1", userId: "acct-9", plan: "pro", status: "active",
  });
  assert.equal(dup.deduped, true);
  // daily cap: reserve 20 x20 = 400, next refused by cap not pool
  for (let i = 0; i < 20; i++) {
    const r = await reservePoints(e, acctIdentity, { points: 20, chargeId: `p${i}`, now: NOW });
    assert.equal(r.ok, true, `reserve ${i}`);
  }
  const capped = await reservePoints(e, acctIdentity, { points: 1, chargeId: "p-over", now: NOW });
  assert.equal(capped.ok, false);
  assert.equal(capped.code, "points_daily_cap");
  // cancellation at period end keeps Pro until then; past end -> free
  await applyWebhookEvent(e, "paddle", {
    eventId: "evt-2", userId: "acct-9", plan: "free", status: "canceled",
    currentPeriodEnd: Date.now() + 86400e3,
  });
  assert.equal((await loadEntitlement(e, owner)).plan, "pro");
  assert.equal((await loadEntitlement(e, owner, Date.now() + 2 * 86400e3)).plan, "free");
});

test("checkout + premium dormant without owner config", () => {
  assert.equal(publicCheckoutConfig({}).enabled, false);
  assert.equal(premiumModelConfig({}).enabled, false);
  assert.equal(premiumModelConfig({}).zeroSpend, true);
  // URL without webhook secret is still dormant
  assert.equal(publicCheckoutConfig({ PADDLE_CHECKOUT_URL: "https://x.test/?u={userId}" }).enabled, false);
  assert.equal(publicCheckoutConfig({
    PADDLE_CHECKOUT_URL: "https://x.test/?u={userId}", PADDLE_WEBHOOK_SECRET: "s",
  }).enabled, true);
  assert.equal(premiumModelConfig({ GEMINI_API_KEY: "free" }).geminiPro, false);
  assert.equal(premiumModelConfig({ GEMINI_PRO_API_KEY: "paid" }).geminiPro, false);
  assert.equal(premiumModelConfig({ GEMINI_PRO_API_KEY: "paid", FTEEN_PAID_MODELS_ENABLED: "1" }).geminiPro, true);
});

async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

test("webhook verifiers: paddle/lemon/moyasar/tap + tamper refusal", async () => {
  const body = JSON.stringify({ event_id: "e1", event_type: "subscription.activated",
    data: { custom_data: { user_id: "acct-1" }, status: "active",
      current_billing_period: { ends_at: new Date(Date.now() + 30 * 86400e3).toISOString() } } });
  const ts = Math.floor(Date.now() / 1000);
  const sig = await hmacHex("secret", `${ts}:${body}`);
  const headers = new Headers({ "Paddle-Signature": `ts=${ts};h1=${sig}` });
  assert.equal(await verifyWebhook({ PADDLE_WEBHOOK_SECRET: "secret" }, "paddle", body, headers), true);
  assert.equal(await verifyWebhook({ PADDLE_WEBHOOK_SECRET: "secret" }, "paddle", body + "x", headers), false);
  assert.equal(await verifyWebhook({}, "paddle", body, headers), false);
  const ev = normalizeWebhookEvent("paddle", JSON.parse(body));
  assert.equal(ev.userId, "acct-1");
  assert.equal(ev.plan, "pro");

  const lemonBody = JSON.stringify({ meta: { event_name: "subscription_created",
    custom_data: { user_id: "acct-2" } }, data: { id: "9", attributes: { status: "active",
      renews_at: new Date(Date.now() + 30 * 86400e3).toISOString() } } });
  const lemonSig = await hmacHex("ls", lemonBody);
  assert.equal(await verifyWebhook({ LEMONSQUEEZY_WEBHOOK_SECRET: "ls" }, "lemon",
    lemonBody, new Headers({ "X-Signature": lemonSig })), true);
  assert.equal(normalizeWebhookEvent("lemon", JSON.parse(lemonBody)).userId, "acct-2");

  const moyasar = { id: "evt-m1", type: "payment_paid", secret_token: "tok",
    data: { id: "pay1", status: "paid", amount: 5900, currency: "SAR",
      metadata: { user_id: "acct-3" } } };
  assert.equal(await verifyWebhook({ MOYASAR_WEBHOOK_SECRET: "tok" }, "moyasar",
    JSON.stringify(moyasar), new Headers()), true);
  assert.equal(await verifyWebhook({ MOYASAR_WEBHOOK_SECRET: "tok" }, "moyasar",
    JSON.stringify({ ...moyasar, secret_token: "bad" }), new Headers()), false);
  assert.equal(normalizeWebhookEvent("moyasar", moyasar).plan, "pro");

  const tap = { id: "chg1", amount: 59, currency: "SAR", status: "CAPTURED",
    reference: { gateway: "g1", payment: "p1" },
    transaction: { created: "1700000000000" }, metadata: { user_id: "acct-4" } };
  const hashText = "x_idchg1x_amount59.00x_currencySARx_gateway_referenceg1" +
    "x_payment_referencep1x_statusCAPTUREDx_created1700000000000";
  const tapHash = await hmacHex("tap-secret", hashText);
  assert.equal(await verifyWebhook({ TAP_SECRET_KEY: "tap-secret" }, "tap",
    JSON.stringify(tap), new Headers({ hashstring: tapHash })), true);
  assert.equal(await verifyWebhook({ TAP_SECRET_KEY: "tap-secret" }, "tap",
    JSON.stringify(tap), new Headers({ hashstring: "00" })), false);
  assert.equal(normalizeWebhookEvent("tap", tap).userId, "acct-4");
});

test("Claude adapter: payload, generate, stream, dormant", async () => {
  const payload = buildClaudePayload({ env: {}, systemPrompt: "sys",
    messages: [{ role: "user", content: "hi" }],
    attachments: [{ mimeType: "image/png", data: "AA==" }] });
  assert.equal(payload.system, "sys");
  assert.equal(payload.messages[0].content[1].type, "image");
  await assert.rejects(
    claudeProvider.generate({ env: {}, messages: [{ role: "user", content: "hi" }] }),
    (err) => err.code === "provider_not_configured");
  const fetchImpl = async (url, init) => {
    assert.equal(init.headers["anthropic-version"], "2023-06-01");
    assert.ok(init.headers["x-api-key"]);
    return new Response(JSON.stringify({
      content: [{ type: "text", text: "أهلاً" }], stop_reason: "end_turn" }),
      { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const out = await claudeProvider.generate({ env: { CLAUDE_API_KEY: "k" },
    messages: [{ role: "user", content: "hi" }], fetchImpl });
  assert.equal(out.text, "أهلاً");
  const sse = 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"مر"}}\n\n' +
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"حبا"}}\n\n';
  const streamFetch = async () => new Response(sse,
    { status: 200, headers: { "Content-Type": "text/event-stream" } });
  let text = "";
  for await (const chunk of claudeProvider.stream({ env: { CLAUDE_API_KEY: "k" },
    messages: [{ role: "user", content: "hi" }], fetchImpl: streamFetch })) text += chunk;
  assert.equal(text, "مرحبا");
});

test("routing: free economical, Pro heavy premium first, dormant safe", () => {
  const base = { GEMINI_API_KEY: "g", GROQ_API_KEY: "q" };
  const free = buildProviderChain(base, { primaryModel: "m", tier: "free", heavy: true });
  assert.ok(free.every((e) => !e.premium));
  const proNoKeys = buildProviderChain(base, { primaryModel: "m", tier: "pro", heavy: true });
  assert.ok(proNoKeys.every((e) => !e.premium));
  const pro = buildProviderChain(
    { ...base, CLAUDE_API_KEY: "c", GEMINI_PRO_API_KEY: "gp",
      FTEEN_PAID_MODELS_ENABLED: "1" },
    { primaryModel: "m", tier: "pro", heavy: true });
  assert.equal(pro[0].provider.id, "claude");
  assert.equal(pro[1].premium, true);
  assert.equal(pro[1].apiKeyOverride, "gp");
  const proLight = buildProviderChain(
    { ...base, CLAUDE_API_KEY: "c", FTEEN_PAID_MODELS_ENABLED: "1" },
    { primaryModel: "m", tier: "pro", heavy: false });
  assert.ok(proLight.every((e) => !e.premium));
});

test("settled chargeId reuse charges again (no unlimited free work)", async () => {
  const e = env();
  const r1 = await reservePoints(e, identity, { points: 1, chargeId: "reuse-me", now: NOW });
  await settlePoints(e, r1.reservation, 1, { now: NOW });
  const r2 = await reservePoints(e, identity, { points: 10, chargeId: "reuse-me", category: "long", now: NOW });
  assert.equal(r2.ok, true);
  assert.notEqual(r2.reservation.id, "reuse-me");
  assert.equal(r2.view.points.remaining, 19);
});

test("settle charges above keyword estimate up to cap", async () => {
  const e = env();
  const r = await reservePoints(e, identity, { points: 1, chargeId: "heavy-1", now: NOW });
  const settled = await settlePoints(e, r.reservation, 10, { now: NOW });
  assert.equal(settled.actual, 10);
  assert.equal(settled.view.points.remaining, 20);
});

test("webhook without period end or wrong amount grants nothing", () => {
  assert.equal(normalizeWebhookEvent("paddle", {
    event_type: "subscription.activated",
    data: { custom_data: { user_id: "acct-1" }, status: "active" },
  }), null);
  assert.equal(normalizeWebhookEvent("moyasar", {
    type: "payment_paid",
    data: { status: "paid", amount: 100, currency: "SAR", metadata: { user_id: "acct-3" } },
  }), null);
  assert.equal(normalizeWebhookEvent("tap", {
    status: "CAPTURED", amount: 1, currency: "SAR", metadata: { user_id: "acct-4" },
  }), null);
});

test("FTEEN_POINTS_DISABLED: no block, reserve, settle, balance, or ledger writes", async () => {
  const seeded = env();
  await reservePoints(seeded, identity,
    { points: 20, chargeId: "before-disable", now: NOW });
  await reservePoints(seeded, identity,
    { points: 10, chargeId: "exhaust", now: NOW });
  const e = { ...seeded, FTEEN_POINTS_DISABLED: "1" };
  assert.equal(pointsDisabled(e), true);
  assert.equal(pointsDisabled({ FTEEN_POINTS_DISABLED: "0" }), false);
  const snapshot = new Map(e.FATEEN_KV.map);
  const reserved = await reservePoints(e, identity,
    { points: 20, chargeId: "disabled-work", category: "long", now: NOW });
  assert.equal(reserved.ok, true);
  assert.equal(reserved.enforced, false);
  assert.equal(reserved.disabled, true);
  assert.equal(reserved.cost, 0);
  assert.equal(reserved.reservation, null);
  assert.equal(reserved.view.pointsDisabled, true);
  assert.equal(reserved.view.points.remaining, 0);
  const settled = await settlePoints(e,
    { id: "before-disable", ownerId: identity.ownerId }, 20, { now: NOW });
  assert.equal(settled.disabled, true);
  assert.equal(settled.actual, 0);
  assert.deepEqual(e.FATEEN_KV.map, snapshot);
  const status = await billingStatus(e, identity, NOW);
  assert.equal(status.pointsDisabled, true);
  assert.equal(status.points.remaining, 0);
});
