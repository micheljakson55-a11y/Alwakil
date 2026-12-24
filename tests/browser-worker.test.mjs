import test from "node:test";
import assert from "node:assert/strict";
import { createHandler, signSession, verifySession, isConsequential } from "../browser-worker/src/core.js";

function mockDeps(options = {}) {
  const calls = [];
  const page = {
    _url: "about:blank",
    setDefaultTimeout() {},
    url() { return this._url; },
    async goto(u) { this._url = u; calls.push(["goto", u]); },
    async evaluate(fn, arg) {
      if (arg) return { text: "التالي", type: "", name: "", id: "next" };
      return { title: "Example", text: "hello", elements: [{ selector: "#next", tag: "a", type: "", text: "التالي" }] };
    },
    async click(sel) { calls.push(["click", sel]); },
    async fill(sel, text) { calls.push(["fill", sel, text]); },
    async waitForLoadState() {},
    mouse: { async wheel(x, y) { calls.push(["wheel", y]); } },
    async screenshot() { return new Uint8Array([137, 80, 78, 71]); },
  };
  const context = { pages: () => [page], async route() {} };
  const browser = { contexts: () => [context], async newContext() { return context; },
    async close() { calls.push(["disconnect"]); } };
  return { calls, page,
    acquire: options.acquire || (async (binding, opts) => { calls.push(["acquire", opts]); return { sessionId: "cf-sess-1" }; }),
    connect: options.connect
      ? (binding, sid) => options.connect(binding, sid, browser)
      : (async (binding, sid) => { calls.push(["connect", sid]); return browser; }),
    sessions: options.sessions || (async () => []) };
}

const env = (overrides = {}, fetchCalls = null) => ({
  BROWSER_RUNTIME_TOKEN: "tok",
  BROWSER: { fetch: async (url, init) => {
    if (fetchCalls) fetchCalls.push([url, init?.method]);
    return { ok: true };
  } },
  ...overrides,
});
const req = (path, body, token = "tok") => new Request(`https://bw.example.com${path}`, {
  method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify(body || {}) });
const get = (path, token = "tok") => new Request(`https://bw.example.com${path}`, {
  headers: { authorization: `Bearer ${token}` } });

test("worker runtime: open -> inspect -> click -> close, signed session", async () => {
  const deps = mockDeps();
  const handle = createHandler(deps);
  const open = await (await handle(req("/sessions", { url: "https://example.com" }), env())).json();
  assert.equal(open.title, "Example");
  assert.ok(open.sessionId.includes("."));
  const payload = await verifySession("tok", open.sessionId);
  assert.equal(payload.sid, "cf-sess-1");
  // Default inactivity timeout is 60s and drives keep_alive.
  assert.deepEqual(deps.calls[0], ["acquire", { keep_alive: 60000 }]);
  assert.ok(payload.exp > Date.now() + 50_000 && payload.exp <= Date.now() + 60_000);

  const click = await (await handle(
    req(`/sessions/${encodeURIComponent(open.sessionId)}/click`, { selector: "#next" }), env())).json();
  assert.equal(click.title, "Example");
  assert.equal((await verifySession("tok", click.sessionId)).actions, 1);

  const shot = await (await handle(
    req(`/sessions/${encodeURIComponent(click.sessionId)}/screenshot`), env())).json();
  assert.equal(shot.mimeType, "image/png");
  assert.ok(shot.base64.length > 0);

  const closed = await (await handle(
    req(`/sessions/${encodeURIComponent(shot.sessionId)}/close`), env())).json();
  assert.equal(closed.closed, true);
  assert.equal(closed.terminated, true);
});

test("worker runtime: auth, SSRF, tampered/expired session, action limit", async () => {
  const handle = createHandler(mockDeps());
  assert.equal((await handle(req("/sessions", { url: "https://example.com" }, "wrong"), env())).status, 401);
  const ssrf = await handle(req("/sessions", { url: "http://127.0.0.1/admin" }), env());
  assert.equal((await ssrf.json()).code, "ssrf_blocked");
  const tampered = await handle(req("/sessions/abc.def/inspect"), env());
  assert.equal((await tampered.json()).code, "invalid_session_id");
  const expired = await signSession("tok", { sid: "cf-sess-1", exp: Date.now() - 1, actions: 0 });
  const exp = await handle(req(`/sessions/${encodeURIComponent(expired)}/inspect`), env());
  assert.equal((await exp.json()).code, "session_expired");
  const maxed = await signSession("tok", { sid: "cf-sess-1", exp: Date.now() + 60000, actions: 40 });
  const lim = await handle(req(`/sessions/${encodeURIComponent(maxed)}/inspect`), env());
  assert.equal((await lim.json()).code, "action_limit");
  assert.equal(isConsequential({ text: "اشتر الآن" }), true);
});

test("worker runtime: health reports configuration", async () => {
  const handle = createHandler(mockDeps());
  const res = await handle(new Request("https://bw.example.com/health"), env());
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.configured, true);
  assert.equal(body.runtime, "cloudflare-browser-run");
  assert.equal(body.sessionInactivityMs, 60000);
  assert.equal(body.maxSessions, 3);
});

test("V2.1: SESSION_INACTIVITY_MS configures keep_alive and token expiry slides on activity", async () => {
  const deps = mockDeps();
  const handle = createHandler(deps);
  const custom = env({ SESSION_INACTIVITY_MS: "45000" });
  const open = await (await handle(req("/sessions", { url: "https://example.com" }), custom)).json();
  assert.deepEqual(deps.calls[0], ["acquire", { keep_alive: 45000 }]);
  const openPayload = await verifySession("tok", open.sessionId);
  assert.ok(openPayload.exp <= Date.now() + 45_000 && openPayload.exp > Date.now() + 35_000);

  // A token about to idle-expire slides a full window forward on use.
  const soon = await signSession("tok", { sid: "cf-sess-1", exp: Date.now() + 1000, actions: 0 });
  const acted = await (await handle(
    req(`/sessions/${encodeURIComponent(soon)}/inspect`), custom)).json();
  const actedPayload = await verifySession("tok", acted.sessionId);
  assert.ok(actedPayload.exp > Date.now() + 35_000, `exp ${actedPayload.exp} did not slide`);
  assert.equal(actedPayload.actions, 1);

  // Invalid / oversized config falls back / clamps instead of breaking.
  const deps2 = mockDeps();
  const handle2 = createHandler(deps2);
  await handle2(req("/sessions", { url: "https://example.com" }),
    env({ SESSION_INACTIVITY_MS: "99999999" }));
  assert.deepEqual(deps2.calls[0], ["acquire", { keep_alive: 1_200_000 }]);
});

test("V2.1: opportunistic cleanup terminates only provably expired listed sessions", async () => {
  const now = Date.now();
  const listed = [
    { sessionId: "old-unknown", startTime: now - 120_000 },          // expired: terminate
    { sessionId: "fresh", startTime: now - 5_000 },                  // keep
    { sessionId: "connected-old", startTime: now - 120_000, connectionId: "c1" }, // keep: live connection
    { sessionId: "weird", startTime: "not-a-time" },                 // keep: unparseable
    { sessionId: "future", startTime: now + 120_000 },               // keep: clock skew
    { sessionId: "old-seconds", startTime: Math.floor((now - 120_000) / 1000) }, // expired (seconds)
  ];
  const fetchCalls = [];
  const handle = createHandler(mockDeps({ sessions: async () => listed }));
  const res = await handle(req("/sessions", { url: "https://example.com" }),
    env({ MAX_SESSIONS: "5" }, fetchCalls));
  assert.equal(res.status, 200); // cleanup freed slots under the cap
  const deleted = fetchCalls.filter(([, m]) => m === "DELETE").map(([u]) => u);
  assert.deepEqual(deleted.sort(), [
    "http://fake.host/v1/devtools/browser/old-seconds",
    "http://fake.host/v1/devtools/browser/old-unknown",
  ]);
});

test("V2.1: cleanup never terminates the current or recently-active session", async () => {
  const now = Date.now();
  const fetchCalls = [];
  // Session started long ago but this isolate just opened it (lastSeen
  // is fresh), so its old startTime must not get it killed.
  const handle = createHandler(mockDeps({
    sessions: async () => [{ sessionId: "cf-sess-1", startTime: now - 600_000 }],
  }));
  const open = await (await handle(req("/sessions", { url: "https://example.com" }),
    env({}, fetchCalls))).json();
  assert.ok(open.sessionId);
  // Cleanup ran before acquire, when the session was unknown and old.
  assert.equal(fetchCalls.filter(([, m]) => m === "DELETE").length, 1);
  fetchCalls.length = 0;
  const acted = await handle(
    req(`/sessions/${encodeURIComponent(open.sessionId)}/inspect`), env({}, fetchCalls));
  assert.equal(acted.status, 200);
  assert.deepEqual(fetchCalls, []); // current + recently active: untouched
  const usage = await (await handle(get("/usage"), env({}, fetchCalls))).json();
  assert.equal(usage.activeSessions, 1);
  assert.deepEqual(fetchCalls, []);
});

test("V2.1: expired token terminates its session; action limit frees it too", async () => {
  const fetchCalls = [];
  const handle = createHandler(mockDeps());
  const expired = await signSession("tok", { sid: "cf-sess-9", exp: Date.now() - 1, actions: 0 });
  const res = await handle(req(`/sessions/${encodeURIComponent(expired)}/inspect`),
    env({}, fetchCalls));
  assert.equal((await res.json()).code, "session_expired");
  assert.deepEqual(fetchCalls, [["http://fake.host/v1/devtools/browser/cf-sess-9", "DELETE"]]);

  fetchCalls.length = 0;
  const maxed = await signSession("tok", { sid: "cf-sess-8", exp: Date.now() + 60000, actions: 40 });
  const lim = await handle(req(`/sessions/${encodeURIComponent(maxed)}/inspect`),
    env({}, fetchCalls));
  assert.equal(lim.status, 429);
  assert.deepEqual(fetchCalls, [["http://fake.host/v1/devtools/browser/cf-sess-8", "DELETE"]]);
});

test("V2.1: GET /usage is authed and tracks ops, failures, 429s and duration", async () => {
  const handle = createHandler(mockDeps({
    sessions: async () => [{ sessionId: "cf-sess-1", startTime: Date.now() }],
  }));
  assert.equal((await handle(get("/usage", "wrong"), env())).status, 401);

  const open = await (await handle(req("/sessions", { url: "https://example.com" }), env())).json();
  await handle(req(`/sessions/${encodeURIComponent(open.sessionId)}/inspect`), env());
  await handle(req("/sessions", { url: "http://127.0.0.1/admin" }), env()); // failed op
  const maxed = await signSession("tok", { sid: "cf-sess-1", exp: Date.now() + 60000, actions: 40 });
  await handle(req(`/sessions/${encodeURIComponent(maxed)}/inspect`), env()); // 429

  const usage = await (await handle(get("/usage"), env())).json();
  assert.equal(usage.activeSessions, 1);
  assert.equal(usage.successfulOps, 2);
  assert.equal(usage.failedOps, 2);
  assert.equal(usage.rateLimitEvents, 1);
  assert.ok(Number.isFinite(usage.totalExecutionMs) && usage.totalExecutionMs >= 0);
  assert.ok(Number.isFinite(Date.parse(usage.startedAt)));
  assert.match(usage.note, /isolate-scoped/);
});

test("V2.1: acquire quota vs rate-limit mapping, single attempt, no backoff", async () => {
  let attempts = 0;
  const quota = createHandler(mockDeps({
    acquire: async () => { attempts++; throw new Error("429 Browser Rendering quota exceeded: daily browser minutes used up"); },
  }));
  const res = await quota(req("/sessions", { url: "https://example.com" }), env());
  const body = await res.json();
  assert.equal(res.status, 429);
  assert.equal(body.code, "browser_quota_exhausted");
  assert.equal(body.retryable, false);
  assert.equal(attempts, 1); // never retried inside the Worker

  const limited = createHandler(mockDeps({
    acquire: async () => { throw Object.assign(new Error("Too many concurrent sessions"), { status: 429 }); },
  }));
  const res2 = await limited(req("/sessions", { url: "https://example.com" }), env());
  assert.equal(res2.status, 429);
  assert.equal((await res2.json()).code, "rate_limited");

  const usage = await (await quota(get("/usage"), env())).json();
  assert.equal(usage.failedOps, 1);
  assert.equal(usage.rateLimitEvents, 1);
  assert.equal(usage.successfulOps, 0);
});

test("V2.1: max concurrent sessions is configurable and cleanup frees slots first", async () => {
  const now = Date.now();
  const full = createHandler(mockDeps({
    sessions: async () => [
      { sessionId: "a", startTime: now }, { sessionId: "b", startTime: now },
    ],
  }));
  const blocked = await full(req("/sessions", { url: "https://example.com" }),
    env({ MAX_SESSIONS: "2" }));
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json()).code, "too_many_sessions");

  // Same cap, but one listed session is idle-expired: cleanup frees it.
  const fetchCalls = [];
  const freeing = createHandler(mockDeps({
    sessions: async () => [
      { sessionId: "a", startTime: now }, { sessionId: "stale", startTime: now - 120_000 },
    ],
  }));
  const opened = await freeing(req("/sessions", { url: "https://example.com" }),
    env({ MAX_SESSIONS: "2" }, fetchCalls));
  assert.equal(opened.status, 200);
  assert.deepEqual(fetchCalls, [["http://fake.host/v1/devtools/browser/stale", "DELETE"]]);
});

test("V2.1: duplicate concurrent open is rejected without a second launch", async () => {
  let attempts = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const handle = createHandler(mockDeps({
    acquire: async () => { attempts++; await gate; return { sessionId: "cf-sess-1" }; },
  }));
  const first = handle(req("/sessions", { url: "https://example.com" }), env());
  while (attempts === 0) await new Promise((r) => setTimeout(r, 1));
  const duplicate = await handle(req("/sessions", { url: "https://example.com" }), env());
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, "duplicate_open");
  release();
  assert.equal((await first).status, 200);
  assert.equal(attempts, 1);
});

test("V2.1: failed action still slides expiry and returns a refreshed token", async () => {
  const handle = createHandler(mockDeps());
  // Page is still about:blank in the mock, so click's post-navigation
  // SSRF check fails with a coded error while the session stays alive.
  const soon = await signSession("tok", { sid: "cf-sess-1", exp: Date.now() + 1000, actions: 0 });
  const res = await handle(req(`/sessions/${encodeURIComponent(soon)}/click`, { selector: "#next" }), env());
  const body = await res.json();
  assert.equal(body.code, "ssrf_blocked");
  const payload = await verifySession("tok", body.sessionId);
  assert.ok(payload.exp > Date.now() + 50_000, "failed action did not slide expiry");
  assert.equal(payload.actions, 1); // failed actions still count
});

test("V2.1: concurrent action on the same session is rejected as busy", async () => {
  let connects = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const handle = createHandler(mockDeps({
    connect: async (binding, sid, browser) => { connects++; await gate; return browser; },
  }));
  const token = await signSession("tok", { sid: "cf-sess-1", exp: Date.now() + 60000, actions: 0 });
  const first = handle(req(`/sessions/${encodeURIComponent(token)}/inspect`), env());
  while (connects === 0) await new Promise((r) => setTimeout(r, 1));
  const duplicate = await handle(req(`/sessions/${encodeURIComponent(token)}/inspect`), env());
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, "session_busy");
  release();
  assert.equal((await first).status, 200);
  assert.equal(connects, 1);
});
