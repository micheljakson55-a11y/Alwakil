// Platform hardening: quota fail-closed, browser consequential
// approval gate, /api/account delete + feedback, honest UI/legal
// copy. Mock KV/fetch only — no network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkDailyQuota } from "../functions/_security/quota.js";
import { classifyBrowserAction, evaluateApproval } from "../functions/_tools/approval.js";
import { browserTools } from "../functions/_tools/browser.js";
import { onRequest as account } from "../functions/api/account.js";
import { newSessionPayload, signSessionToken, SESSION_COOKIE } from "../functions/_security/session.js";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

// ------------------------------------------------------------- quota
function quotaKv() {
  const map = new Map();
  return {
    map,
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v) { map.set(k, String(v)); },
  };
}

test("quota: no KV binding stays a no-op (local development)", async () => {
  assert.deepEqual(await checkDailyQuota({}, { ip: "1.2.3.4", sid: "s" }),
    { enforced: false, allowed: true });
});

test("quota: bound KV that errors fails closed, not open", async () => {
  const env = { RATE_LIMIT: { async get() { throw new Error("kv down"); }, async put() {} } };
  const r = await checkDailyQuota(env, { ip: "1.1.1.1", sid: "s" });
  assert.equal(r.allowed, false);
  assert.equal(r.enforced, true);
  assert.equal(r.degraded, true);
  assert.equal(r.code, "quota_unavailable");
  assert.ok(r.retryAfterSeconds > 0 && r.retryAfterSeconds <= 300);
});

test("quota: write failure and corrupt counter also fail closed", async () => {
  const writeFail = { FATEEN_KV: { async get() { return "0"; },
    async put() { throw new Error("write cap"); } } };
  assert.equal((await checkDailyQuota(writeFail, { sid: "s" })).allowed, false);
  const corrupt = { RATE_LIMIT: { async get() { return "lots"; }, async put() {} } };
  const r = await checkDailyQuota(corrupt, { sid: "s" });
  assert.equal(r.allowed, false);
  assert.equal(r.code, "quota_unavailable");
});

test("quota: configured KV with no identity is not daily-enforced", async () => {
  const r = await checkDailyQuota({ RATE_LIMIT: quotaKv() }, { ip: "unknown" });
  assert.equal(r.allowed, true);
  assert.equal(r.enforced, false);
  assert.equal(r.code, "quota_identity_missing");
});

test("quota: FTEEN_POINTS_DISABLED does not lift the daily cap", async () => {
  const kv = quotaKv();
  const env = { RATE_LIMIT: kv, DAILY_LIMIT: "1", DAILY_IP_LIMIT: "10",
    FTEEN_POINTS_DISABLED: "1" };
  const now = Date.UTC(2026, 11, 24, 12, 0, 0);
  const first = await checkDailyQuota(env, { ip: "9.9.9.9", sid: "a" }, now);
  assert.equal(first.enforced, true);
  assert.equal(first.allowed, true);
  assert.equal(first.disabled, undefined);
  const second = await checkDailyQuota(env, { ip: "9.9.9.9", sid: "a" }, now);
  assert.equal(second.allowed, false);
  assert.equal(second.scope, "session");
  assert.ok(kv.map.size > 0);
});

test("quota: config dailyLimit stays set while points are disabled", async () => {
  const { publicConfig } = await import("../functions/api/config.js");
  const cfg = publicConfig({ RATE_LIMIT: quotaKv(), DAILY_LIMIT: "50",
    FTEEN_POINTS_DISABLED: "1" });
  assert.equal(cfg.dailyLimit, 50);
  assert.equal(cfg.billing.pointsDisabled, true);
});

test("quota: normal counting still allows under the limit, blocks at it", async () => {
  const env = { RATE_LIMIT: quotaKv(), DAILY_LIMIT: "2", DAILY_IP_LIMIT: "10" };
  const now = Date.UTC(2026, 11, 24, 12, 0, 0);
  assert.equal((await checkDailyQuota(env, { ip: "9.9.9.9", sid: "a" }, now)).allowed, true);
  assert.equal((await checkDailyQuota(env, { ip: "9.9.9.9", sid: "a" }, now)).allowed, true);
  const third = await checkDailyQuota(env, { ip: "9.9.9.9", sid: "a" }, now);
  assert.equal(third.allowed, false);
  assert.equal(third.scope, "session");
});

// -------------------------------------------------- browser approval
const el = (over) => ({ selector: "#x", tag: "button", type: "button", text: "Details", ...over });

test("browser gate: structural form submit needs approval whatever the label", () => {
  for (const element of [
    el({ type: "submit", text: "OK" }),
    el({ type: "", text: "OK" }),               // <button> defaults to submit
    el({ tag: "input", type: "submit", text: "Go" }),
    el({ tag: "input", type: "image", text: "" }),
    el({ type: "button", text: "Details", formId: "f1" }),
  ]) {
    const v = classifyBrowserAction("browser_click", { selector: "#x" }, element);
    assert.equal(v.allowed, false, JSON.stringify(element));
    assert.equal(v.reason, "form_submit");
  }
});

test("browser gate: continue/next, payment, account, delete need approval", () => {
  for (const element of [
    el({ text: "Continue" }), el({ text: "Next" }), el({ text: "التالي" }),
    el({ text: "Pay now" }), el({ text: "Checkout" }), el({ text: "اشتر الآن" }),
    el({ text: "Delete account" }), el({ text: "Sign in" }),
    el({ tag: "a", type: "", text: "Here", href: "https://shop.example/checkout" }),
    el({ tag: "a", type: "", text: "Here", href: "https://ex.example/account/settings" }),
    el({ selector: "#placeOrderBtn", text: "Done" }),
  ]) {
    assert.equal(classifyBrowserAction("browser_click", { selector: element.selector }, element).allowed,
      false, JSON.stringify(element));
  }
});

test("browser gate: unknown/unprovable elements fail closed", () => {
  assert.equal(classifyBrowserAction("browser_click", { selector: "#nope" }, null).reason,
    "unknown_element");
  assert.equal(classifyBrowserAction("browser_click", { selector: "#x" },
    el({ tag: "div", type: "", text: "Details" })).allowed, false);
  assert.equal(classifyBrowserAction("browser_click", { selector: "#x" },
    el({ tag: "a", type: "", text: "Details", href: "javascript:void(0)" })).allowed, false);
  assert.equal(classifyBrowserAction("browser_click", { selector: "#x" },
    el({ text: "" })).allowed, false); // unlabelled button
});

test("browser gate: plain links, benign buttons, search fields still work", () => {
  assert.equal(classifyBrowserAction("browser_click", { selector: "#x" },
    el({ tag: "a", type: "", text: "Read the article", href: "https://ex.example/article" })).allowed, true);
  assert.equal(classifyBrowserAction("browser_click", { selector: "#x" },
    el({ text: "Show details" })).allowed, true);
  // "border" must not trip the "order" signal.
  assert.equal(classifyBrowserAction("browser_click", { selector: "#x" },
    el({ tag: "a", type: "", text: "Border collies", href: "https://ex.example/border" })).allowed, true);
  assert.equal(classifyBrowserAction("browser_type", { selector: "#q", text: "cats" },
    { selector: "#q", tag: "input", type: "search", text: "Search" }).allowed, true);
  assert.equal(classifyBrowserAction("browser_type", { selector: "#t", text: "hello" },
    { selector: "#t", tag: "textarea", type: "", text: "Comment" }).allowed, true);
});

test("browser gate: sensitive fields and card values blocked for typing", () => {
  for (const [args, element] of [
    [{ selector: "#p", text: "hunter2" }, { selector: "#p", tag: "input", type: "password", text: "Password" }],
    [{ selector: "#e", text: "a@b.example" }, { selector: "#e", tag: "input", type: "email", text: "Email" }],
    [{ selector: "#c", text: "4242 4242 4242 4242" }, { selector: "#c", tag: "input", type: "text", text: "Notes" }],
    [{ selector: "#u", text: "x" }, null],
  ]) {
    assert.equal(classifyBrowserAction("browser_type", args, element).allowed, false,
      JSON.stringify(element));
  }
});

test("browser gate: read-only ops are never gated", () => {
  for (const name of ["browser_open", "browser_inspect", "browser_scroll",
                      "browser_screenshot", "browser_close"]) {
    assert.equal(classifyBrowserAction(name, {}, null).allowed, true, name);
  }
});

test("evaluateApproval gates a known consequential browser element", () => {
  const tool = browserTools.find((t) => t.name === "browser_click");
  const gated = evaluateApproval({ tool, args: { selector: "#x" },
    browserElement: el({ type: "submit", text: "OK" }) });
  assert.equal(gated.decision, "needs_approval");
  assert.equal(gated.reason, "approval_required");
  const ok = evaluateApproval({ tool, args: { selector: "#x" },
    browserElement: el({ tag: "a", type: "", text: "Article", href: "https://ex.example/a" }) });
  assert.equal(ok.decision, "allow");
});

// Browser handler integration: preflight inspect, then click/type
// only reaches the runtime when the element is provably benign.
const browserEnv = { BROWSER_RUNTIME_URL: "https://browser.example.com",
  BROWSER_RUNTIME_TOKEN: "test-token" };
function runtimeMock(elements) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith("/inspect")) {
      return { ok: true, status: 200, json: async () => ({
        sessionId: "sess-123456", url: "https://ex.example/page",
        title: "Page", text: "hi", elements }) };
    }
    return { ok: true, status: 200, json: async () => ({
      sessionId: "sess-123456", url: "https://ex.example/page", title: "Page", text: "done" }) };
  };
  return { calls, fetchImpl };
}
const toolByName = (n) => browserTools.find((t) => t.name === n);

test("browser handler: consequential click refused, runtime never clicked", async () => {
  const { calls, fetchImpl } = runtimeMock([
    { selector: "#buy", tag: "button", type: "submit", text: "OK" }]);
  await assert.rejects(
    () => toolByName("browser_click").handler(
      { sessionId: "sess-123456", selector: "#buy" }, { env: browserEnv, fetchImpl }),
    (e) => e.status === 403 && e.code === "approval_required" && /form_submit/.test(e.message));
  assert.deepEqual(calls, ["https://browser.example.com/sessions/sess-123456/inspect"]);
});

test("browser handler: unknown selector refused; benign link click goes through", async () => {
  const unknown = runtimeMock([]);
  await assert.rejects(
    () => toolByName("browser_click").handler(
      { sessionId: "sess-123456", selector: "#ghost" },
      { env: browserEnv, fetchImpl: unknown.fetchImpl }),
    (e) => e.code === "approval_required");
  assert.equal(unknown.calls.length, 1); // inspect only

  const benign = runtimeMock([
    { selector: "#more", tag: "a", type: "", text: "Read more", href: "https://ex.example/more" }]);
  const r = await toolByName("browser_click").handler(
    { sessionId: "sess-123456", selector: "#more" },
    { env: browserEnv, fetchImpl: benign.fetchImpl });
  assert.equal(r.text, "done");
  assert.equal(benign.calls.length, 2); // inspect + click
});

test("browser handler: typing into search works, into password refused", async () => {
  const search = runtimeMock([
    { selector: "#q", tag: "input", type: "search", text: "Search" }]);
  await toolByName("browser_type").handler(
    { sessionId: "sess-123456", selector: "#q", text: "cats" },
    { env: browserEnv, fetchImpl: search.fetchImpl });
  assert.equal(search.calls.length, 2);

  const pw = runtimeMock([
    { selector: "#p", tag: "input", type: "password", text: "Password" }]);
  await assert.rejects(
    () => toolByName("browser_type").handler(
      { sessionId: "sess-123456", selector: "#p", text: "hunter2" },
      { env: browserEnv, fetchImpl: pw.fetchImpl }),
    (e) => e.code === "approval_required");
  assert.equal(pw.calls.length, 1);
});

// ------------------------------------------------------- /api/account
function accountKv(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, String(v)); },
    async delete(k) { store.delete(k); },
    async list({ prefix, limit = 1000 }) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      return {
        keys: keys.slice(0, limit).map((name) => ({ name })),
        list_complete: keys.length <= limit,
      };
    },
  };
}
const SECRET = "test-session-secret";
const GID = "guest-11111111-2222-3333-4444-555555555555";
const OTHER = "guest-99999999-8888-7777-6666-555555555555";
async function cookieFor(gid) {
  const token = await signSessionToken(SECRET, newSessionPayload(Date.now(), { gid }));
  return `${SESSION_COOKIE}=${token}`;
}
function accountReq(body, { cookie, origin = "https://alwakil.pages.dev" } = {}) {
  const headers = { "content-type": "application/json" };
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  return new Request("https://alwakil.pages.dev/api/account", {
    method: "POST", headers, body: JSON.stringify(body),
  });
}

test("account: bound signed session is mandatory (bare guestId refused)", async () => {
  const env = { FATEEN_KV: accountKv(), SESSION_SECRET: SECRET };
  const noCookie = await account({ request: accountReq(
    { action: "delete", confirm: "DELETE", guestId: GID }), env });
  assert.equal(noCookie.status, 401);
  const mismatch = await account({ request: accountReq(
    { action: "delete", confirm: "DELETE", guestId: OTHER },
    { cookie: await cookieFor(GID) }), env });
  assert.equal(mismatch.status, 403);
  const crossOrigin = await account({ request: accountReq(
    { action: "feedback", message: "hello there" },
    { cookie: await cookieFor(GID), origin: "https://evil.example" }), env });
  assert.equal(crossOrigin.status, 403);
  const noKv = await account({ request: accountReq(
    { action: "delete", confirm: "DELETE" }, { cookie: await cookieFor(GID) }),
    env: { SESSION_SECRET: SECRET } });
  assert.equal(noKv.status, 503);
});

test("account delete: prefix scan removes only this guest, honest counts", async () => {
  const kv = accountKv({
    [`task:${GID}:t1`]: "{}", [`task:${GID}:t2`]: "{}", [`task-index:${GID}`]: "[]",
    [`mem:${GID}:m1`]: "{}", [`mem-index:${GID}`]: "[]",
    [`ckpt:${GID}:t1:c1`]: "{}", [`ckpt-index:${GID}:t1`]: "[]",
    [`artifact:${GID}:a1`]: "{}", [`artifact-index:${GID}`]: "[]",
    [`project:${GID}:p1`]: "{}", [`project-index:${GID}`]: "[]",
    [`manifest:${GID}:p1`]: "{}", [`assoc:${GID}:t1`]: "{}",
    [`idem:bg:${GID}:t1:abc`]: "{}", [`feedback:${GID}:f1`]: "{}", [`feedback-rate:${GID}:2026-12-24`]: "1",
    // Another guest, including an id that starts with GID's prefix
    // characters, must survive untouched.
    [`task:${OTHER}:t9`]: "{}", [`mem:${GID}x:m9`]: "{}", [`task-index:${GID}x`]: "[]",
  });
  const env = { FATEEN_KV: kv, SESSION_SECRET: SECRET };
  const res = await account({ request: accountReq(
    { action: "delete", confirm: "DELETE", guestId: GID },
    { cookie: await cookieFor(GID) }), env });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.complete, true);
  assert.deepEqual(data.counts, {
    tasks: 3, memories: 2, checkpoints: 2, artifacts: 2, projects: 2,
    manifests: 1, associations: 1, idempotency: 1, feedback: 2, schedules: 0, notifications: 0, history: 0, decisions: 0,
  });
  assert.equal(data.total, 16);
  assert.match(res.headers.get("set-cookie") || "", /Max-Age=0/);
  assert.deepEqual([...kv.store.keys()].sort(),
    [`mem:${GID}x:m9`, `task-index:${GID}x`, `task:${OTHER}:t9`].sort());
});

test("account delete: explicit confirmation required, nothing deleted without it", async () => {
  const kv = accountKv({ [`task:${GID}:t1`]: "{}" });
  const env = { FATEEN_KV: kv, SESSION_SECRET: SECRET };
  const res = await account({ request: accountReq(
    { action: "delete" }, { cookie: await cookieFor(GID) }), env });
  assert.equal(res.status, 400);
  assert.equal(kv.store.size, 1);
});

test("account feedback: stored without identifiers, secret refused, quota enforced", async () => {
  const kv = accountKv();
  const env = { FATEEN_KV: kv, SESSION_SECRET: SECRET, FEEDBACK_DAILY_LIMIT: "2" };
  const cookie = await cookieFor(GID);
  const send = (message) => account({ request: accountReq(
    { action: "feedback", message, category: "bug", lang: "en", guestId: GID },
    { cookie }), env });

  const first = await send("The chat froze on my phone");
  assert.equal(first.status, 201);
  const { id } = await first.json();
  const stored = JSON.parse(kv.store.get(`feedback:${GID}:${id}`));
  assert.equal(stored.message, "The chat froze on my phone");
  assert.equal(stored.category, "bug");
  assert.ok(!("ip" in stored) && !("guestId" in stored) && !("userAgent" in stored));

  const secret = await send("my key is AIzaSyD12345678901234567890123456789012");
  assert.equal(secret.status, 400);
  assert.equal((await secret.json()).error.code, "secret_detected");

  assert.equal((await send("second note")).status, 201);
  const third = await send("third note");
  assert.equal(third.status, 429);
  assert.equal((await third.json()).error.code, "feedback_limit_reached");
  // Exactly the two accepted records exist.
  assert.equal([...kv.store.keys()].filter((k) => k.startsWith("feedback:")).length, 2);
});

test("account feedback: KV failure is an honest 503, nothing received", async () => {
  const kv = accountKv();
  kv.put = async () => { throw new Error("kv down"); };
  const env = { FATEEN_KV: kv, SESSION_SECRET: SECRET };
  const res = await account({ request: accountReq(
    { action: "feedback", message: "hello fateen" },
    { cookie: await cookieFor(GID) }), env });
  assert.equal(res.status, 503);
});

// --------------------------------------------------- honest UI / legal
test("UI: no ordering/goals promises, search available, ideas/goals/connectors honest", () => {
  const i18n = read("i18n.js");
  const app = read("app.js");
  const index = read("index.html");
  assert.doesNotMatch(i18n, /your projects, your orders, your day/);
  assert.doesNotMatch(i18n, /orders, organises your day and goals/);
  assert.doesNotMatch(i18n, /مشاريعك، طلباتك، وتنظيم يومك/);
  assert.match(i18n, /does not place orders, make payments/);
  assert.match(app, /title: "toolSearch", desc: "toolSearchDesc", status: "via"/);
  assert.doesNotMatch(app, /title: "toolSearch"[^}]*status: "soon"/);
  assert.match(app, /status: "soon"/); assert.match(i18n, /soon:/);
  assert.match(i18n, /Ideas are not available yet/);
  assert.match(i18n, /Goals are not available yet/);
  assert.match(index, /href="\/privacy\.html"/);
  assert.match(index, /href="\/terms\.html"/);
  assert.match(index, /id="deleteServerBtn"/);
  assert.match(index, /id="feedbackBtn"/);
  assert.match(app, /\/api\/account/);
});

test("legal pages: bilingual, free beta, Gemini, no sale, deletion limits", () => {
  const privacy = read("privacy.html");
  const terms = read("terms.html");
  for (const page of [privacy, terms]) {
    assert.match(page, /lang="ar"/);
    assert.match(page, /lang="en"/);
    assert.match(page, /Gemini/);
    assert.match(page, /بيتا|تجريبية/);
    assert.match(page, /free beta/i);
  }
  assert.match(privacy, /لا نبيع بياناتك/);
  assert.match(privacy, /do not sell your data/i);
  assert.match(privacy, /180/);
  assert.match(terms, /cannot currently place orders/i);
  assert.match(terms, /Google connectors are enabled and you connect them yourself, they are read-and-manage/);
});
