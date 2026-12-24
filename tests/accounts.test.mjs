// Accounts + sync: dormant without Supabase env, JWT-verified identity,
// revision conflicts, guest claim, honest delete. Mock fetch/KV only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { publicConfig } from "../functions/api/config.js";
import { handleSync } from "../functions/api/sync.js";
import { newSessionPayload, signSessionToken, SESSION_COOKIE }
  from "../functions/_security/session.js";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const ENV = { SUPABASE_URL: "https://abc.supabase.co",
  SUPABASE_ANON_KEY: "anon-public", SUPABASE_SERVICE_ROLE_KEY: "svc-secret",
  SESSION_SECRET: "test-secret" };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const TOKEN = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({
  sub: "user-1", email: "a@b.co", aud: "authenticated",
  iss: "https://abc.supabase.co/auth/v1",
  exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

function mockFetch(state) {
  return async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/auth/v1/user")) {
      return init.headers.Authorization === `Bearer ${TOKEN}`
        ? Response.json({ id: "user-1", email: "a@b.co" })
        : new Response("no", { status: 401 });
    }
    if (u.includes("/rest/v1/fateen_sync")) {
      if ((init.method || "GET") === "GET") {
        return Response.json(state.row ? [state.row] : []);
      }
      if (init.method === "DELETE") { state.row = null; return new Response(null, { status: 204 }); }
      state.row = JSON.parse(init.body);
      return Response.json([state.row], { status: 201 });
    }
    if (u.includes("/auth/v1/admin/users/")) {
      state.adminDeleted = init.headers.Authorization === "Bearer svc-secret";
      return Response.json({});
    }
    return new Response("?", { status: 404 });
  };
}
function req(method, body, extra = {}) {
  return new Request("https://alwakil.pages.dev/api/sync", {
    method, headers: { origin: "https://alwakil.pages.dev",
      authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...extra },
    body: body ? JSON.stringify(body) : undefined });
}

test("config: accounts dormant without env, public keys only with env", () => {
  assert.deepEqual(publicConfig({}).accounts, { enabled: false });
  const c = publicConfig(ENV);
  assert.equal(c.accounts.enabled, true);
  assert.equal(c.accounts.supabaseAnonKey, "anon-public");
  assert.ok(!JSON.stringify(c).includes("svc-secret"));
});

test("sync: 503 honest when not configured; 401 bad token", async () => {
  const r1 = await handleSync({ request: req("GET"), env: {} }, mockFetch({}));
  assert.equal(r1.status, 503);
  const bad = new Request("https://alwakil.pages.dev/api/sync", {
    headers: { origin: "https://alwakil.pages.dev", authorization: "Bearer x.y.z" } });
  assert.equal((await handleSync({ request: bad, env: ENV }, mockFetch({}))).status, 401);
});

test("sync: push, revision conflict, pull", async () => {
  const state = { row: null };
  const f = mockFetch(state);
  let r = await handleSync({ request: req("POST",
    { action: "push", state: { goals: [{ id: "g1" }] }, baseRevision: 0 }), env: ENV }, f);
  assert.equal(r.status, 200); assert.equal((await r.json()).revision, 1);
  r = await handleSync({ request: req("POST",
    { action: "push", state: { goals: [] }, baseRevision: 0 }), env: ENV }, f);
  assert.equal(r.status, 409);
  assert.equal((await r.json()).state.goals[0].id, "g1");
  r = await handleSync({ request: req("GET"), env: ENV }, f);
  const d = await r.json();
  assert.equal(d.user.id, "user-1"); assert.equal(d.revision, 1);
});

test("link: claims signed guest, second device adopts it", async () => {
  const state = { row: null };
  const kvMap = new Map();
  const env = { ...ENV, FATEEN_KV: {
    get: async (k) => kvMap.get(k) ?? null,
    put: async (k, v) => kvMap.set(k, v),
    delete: async (k) => kvMap.delete(k) } };
  const gid = "guest-12345678-abcd";
  const cookie = await signSessionToken("test-secret",
    newSessionPayload(Date.now(), { gid }));
  let r = await handleSync({ request: req("POST", { action: "link" },
    { cookie: `${SESSION_COOKIE}=${cookie}` }), env }, mockFetch(state));
  let d = await r.json();
  assert.equal(d.linkedGuestId, gid); assert.equal(d.claimed, true);
  assert.equal(kvMap.get(`account-owner:${gid}`), "user-1");
  r = await handleSync({ request: req("POST", { action: "link" }), env }, mockFetch(state));
  d = await r.json();
  assert.equal(d.linkedGuestId, gid); assert.equal(d.claimed, false);
});

test("delete-account: honest 503 without service key; full delete with it", async () => {
  const state = { row: { user_id: "user-1", revision: 1, state: {}, guest_id: null } };
  const noSvc = { ...ENV, SUPABASE_SERVICE_ROLE_KEY: "" };
  let r = await handleSync({ request: req("POST",
    { action: "delete-account", confirm: "DELETE" }), env: noSvc }, mockFetch(state));
  assert.equal(r.status, 503); assert.ok(state.row);
  r = await handleSync({ request: req("POST",
    { action: "delete-account", confirm: "DELETE" }), env: ENV }, mockFetch(state));
  assert.equal(r.status, 200); assert.equal(state.row, null);
  assert.equal(state.adminDeleted, true);
});

test("schema + UI wiring present, guest path intact", () => {
  const sql = read("supabase/schema.sql");
  assert.match(sql, /enable row level security/);
  assert.match(sql, /auth\.uid\(\) = user_id/);
  const html = read("index.html"), js = read("account-sync.js");
  assert.match(html, /account-sync\.js/);
  assert.match(js, /auth\/v1\/otp/);
  assert.match(js, /delete-account/);
  assert.match(read("_headers"), /connect-src 'self' https:\/\/\*\.supabase\.co/);
  assert.match(read("docs/accounts-supabase-setup.md"), /fateen/);
});
