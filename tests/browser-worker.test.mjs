import test from "node:test";
import assert from "node:assert/strict";
import { createHandler, signSession, verifySession, isConsequential } from "../browser-worker/src/core.js";

function mockDeps() {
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
    acquire: async (binding, opts) => { calls.push(["acquire", opts]); return { sessionId: "cf-sess-1" }; },
    connect: async (binding, sid) => { calls.push(["connect", sid]); return browser; },
    sessions: async () => [] };
}

const env = () => ({ BROWSER_RUNTIME_TOKEN: "tok", BROWSER: { fetch: async () => ({ ok: true }) } });
const req = (path, body, token = "tok") => new Request(`https://bw.example.com${path}`, {
  method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify(body || {}) });

test("worker runtime: open -> inspect -> click -> close, signed session", async () => {
  const deps = mockDeps();
  const handle = createHandler(deps);
  const open = await (await handle(req("/sessions", { url: "https://example.com" }), env())).json();
  assert.equal(open.title, "Example");
  assert.ok(open.sessionId.includes("."));
  const payload = await verifySession("tok", open.sessionId);
  assert.equal(payload.sid, "cf-sess-1");
  assert.deepEqual(deps.calls[0], ["acquire", { keep_alive: 300000 }]);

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
});
