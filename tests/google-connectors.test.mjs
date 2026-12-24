// Google connectors: dormant honesty, PKCE/state, encrypted tokens,
// per-service consent, explicit-request approval, read-only tools,
// disconnect/revoke, account-delete integration. Mock fetch/KV only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { publicConfig } from "../functions/api/config.js";
import {
  approvedGoogleServices, beginGoogleConnect, completeGoogleConnect,
  decryptSecret, disconnectGoogle, encryptSecret, googleConfig,
  googleConnectionStatus, GOOGLE_SERVICES,
} from "../functions/_connectors/google.js";
import { handleGoogleConnectors }
  from "../functions/api/connectors/google.js";
import { handleGoogleCallback }
  from "../functions/api/connectors/google/callback.js";
import { googleConnectorTools }
  from "../functions/_tools/google-connectors.js";
import { createToolRegistry, executeTool, geminiFunctionDeclarations }
  from "../functions/_tools/index.js";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const KEY = Buffer.alloc(32, 7).toString("base64");
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const TOKEN = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({
  sub: "user-1", email: "a@b.co", aud: "authenticated",
  iss: "https://abc.supabase.co/auth/v1",
  exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

function makeEnv() {
  const kvMap = new Map();
  return {
    kvMap,
    env: {
      SUPABASE_URL: "https://abc.supabase.co",
      SUPABASE_ANON_KEY: "anon-public",
      SUPABASE_SERVICE_ROLE_KEY: "svc-secret",
      GOOGLE_OAUTH_CLIENT_ID: "client-id",
      GOOGLE_OAUTH_CLIENT_SECRET: "client-secret",
      GOOGLE_CONNECTOR_ENCRYPTION_KEY: KEY,
      FATEEN_KV: {
        get: async (k) => kvMap.get(k) ?? null,
        put: async (k, v) => kvMap.set(k, v),
        delete: async (k) => kvMap.delete(k),
      },
    },
  };
}

// Stateful mock: Supabase auth/rest + Google token/userinfo/revoke/APIs.
function mockFetch(state) {
  return async (url, init = {}) => {
    const u = String(url);
    state.calls.push({ u, method: init.method || "GET",
      body: typeof init.body === "string" ? init.body : "" });
    if (u.endsWith("/auth/v1/user")) {
      return init.headers.Authorization === `Bearer ${TOKEN}`
        ? Response.json({ id: "user-1", email: "a@b.co" })
        : new Response("no", { status: 401 });
    }
    if (u.includes("/rest/v1/fateen_google_connections")) {
      assert.equal(init.headers.Authorization, "Bearer svc-secret",
        "connection rows are service-role only");
      const method = init.method || "GET";
      if (method === "GET") {
        const svc = /service=eq\.(\w+)/.exec(u)?.[1];
        return Response.json(state.rows.filter(
          (r) => !svc || r.service === svc));
      }
      if (method === "DELETE") {
        const svc = /service=eq\.(\w+)/.exec(u)?.[1];
        state.rows = state.rows.filter((r) => svc && r.service !== svc);
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH") {
        const svc = /service=eq\.(\w+)/.exec(u)?.[1];
        const patch = JSON.parse(init.body);
        state.rows = state.rows.map((r) =>
          r.service === svc ? { ...r, ...patch } : r);
        return Response.json([]);
      }
      const row = JSON.parse(init.body);
      state.rows = [...state.rows.filter((r) => r.service !== row.service), row];
      return new Response(null, { status: 201 });
    }
    if (u === "https://oauth2.googleapis.com/token") {
      const params = new URLSearchParams(init.body);
      if (params.get("grant_type") === "authorization_code") {
        assert.ok(params.get("code_verifier"), "PKCE verifier sent");
        assert.equal(params.get("client_secret"), "client-secret");
        return Response.json({
          access_token: "google-access", refresh_token: "google-refresh",
          expires_in: 3600,
          scope: `openid email ${GOOGLE_SERVICES[state.grantService].scope}`,
        });
      }
      assert.equal(params.get("grant_type"), "refresh_token");
      assert.equal(params.get("refresh_token"), "google-refresh");
      return Response.json({ access_token: "google-access-2", expires_in: 3600 });
    }
    if (u.includes("openidconnect.googleapis.com/v1/userinfo")) {
      return Response.json({ sub: "google-sub-1", email: "me@gmail.com" });
    }
    if (u === "https://oauth2.googleapis.com/revoke") {
      state.revoked.push(new URLSearchParams(init.body).get("token"));
      return Response.json({});
    }
    if (u.includes("gmail.googleapis.com/gmail/v1/users/me/messages?")) {
      assert.equal(init.headers.Authorization, "Bearer google-access-2");
      return Response.json({ messages: [{ id: "m1", threadId: "t1" }] });
    }
    if (u.includes("gmail.googleapis.com/gmail/v1/users/me/messages/m1")) {
      const full = u.includes("format=full");
      return Response.json({ id: "m1", threadId: "t1", snippet: "hello",
        labelIds: ["INBOX"],
        payload: { mimeType: "text/plain",
          headers: [{ name: "From", value: "x@y.z" },
            { name: "Subject", value: "Hi" }, { name: "Date", value: "today" }],
          body: { data: Buffer.from("secret body text").toString("base64url") } },
        ...(full ? {} : {}) });
    }
    if (u.includes("calendar/v3/calendars/primary/events")) {
      return Response.json({ items: [{ id: "e1", summary: "Meet",
        start: { dateTime: "2026-12-25T10:00:00+03:00" },
        end: { dateTime: "2026-12-25T11:00:00+03:00" },
        attendees: [{ email: "a@b.co" }] }] });
    }
    if (u.includes("drive/v3/files?")) {
      return Response.json({ files: [{ id: "f1", name: "notes.txt",
        mimeType: "text/plain", modifiedTime: "2026-12-24T00:00:00Z" }] });
    }
    if (u.includes("drive/v3/files/f1?alt=media")) {
      return new Response("file contents here");
    }
    if (u.includes("drive/v3/files/f1?")) {
      return Response.json({ id: "f1", name: "notes.txt",
        mimeType: "text/plain" });
    }
    return new Response("?", { status: 404 });
  };
}
const freshState = (grantService = "gmail") =>
  ({ rows: [], revoked: [], calls: [], grantService });

test("dormant without full config; config never leaks secrets", async () => {
  assert.equal(publicConfig({}).connectors.google.enabled, false);
  const { env } = makeEnv();
  const c = publicConfig(env);
  assert.equal(c.connectors.google.enabled, true);
  const text = JSON.stringify(c);
  for (const secret of ["client-secret", "svc-secret", KEY, "client-id"]) {
    assert.ok(!text.includes(secret), secret);
  }
  const req = new Request("https://alwakil.pages.dev/api/connectors/google",
    { headers: { origin: "https://alwakil.pages.dev",
      authorization: `Bearer ${TOKEN}` } });
  const r = await handleGoogleConnectors({ request: req, env: {} },
    mockFetch(freshState()));
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error.code, "connectors_not_configured");
  // Tools are not declared to the model while dormant.
  const names = geminiFunctionDeclarations({}).map((d) => d.name);
  assert.ok(!names.includes("gmail_search"));
  assert.ok(geminiFunctionDeclarations(env).map((d) => d.name)
    .includes("gmail_search"));
});

test("encryption: AES-GCM roundtrip, AAD binding, no plaintext", async () => {
  const { env } = makeEnv();
  const cfg = googleConfig(env, "https://alwakil.pages.dev/");
  const packed = await encryptSecret(cfg, "google-refresh",
    "fateen-google:user-1:gmail");
  assert.ok(!packed.includes("google-refresh"));
  assert.equal(await decryptSecret(cfg, packed,
    "fateen-google:user-1:gmail"), "google-refresh");
  await assert.rejects(decryptSecret(cfg, packed,
    "fateen-google:user-2:gmail"));
  await assert.rejects(decryptSecret(cfg, packed,
    "fateen-google:user-1:drive"));
});

test("OAuth: PKCE+state, single-use, encrypted row, status clean", async () => {
  const { env, kvMap } = makeEnv();
  const state = freshState("gmail");
  const f = mockFetch(state);
  const { authorizationUrl } = await beginGoogleConnect(env,
    { userId: "user-1", service: "gmail",
      requestUrl: "https://alwakil.pages.dev/api/connectors/google" });
  const url = new URL(authorizationUrl);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("redirect_uri"),
    "https://alwakil.pages.dev/api/connectors/google/callback");
  assert.ok(url.searchParams.get("scope").includes("gmail.readonly"));
  assert.ok(!url.searchParams.get("scope").includes("gmail.modify"));
  const oauthState = url.searchParams.get("state");
  // State record in KV is ciphertext, no verifier/user plaintext.
  const stored = [...kvMap.values()].join("");
  assert.ok(!stored.includes("user-1"));
  const done = await completeGoogleConnect(env,
    { code: "auth-code", state: oauthState,
      requestUrl: "https://alwakil.pages.dev/api/connectors/google/callback" }, f);
  assert.equal(done.service, "gmail");
  assert.equal(state.rows.length, 1);
  assert.ok(!JSON.stringify(state.rows).includes("google-refresh"),
    "refresh token stored only as ciphertext");
  // Replay of the same state fails (single-use).
  await assert.rejects(completeGoogleConnect(env,
    { code: "auth-code", state: oauthState,
      requestUrl: "https://alwakil.pages.dev/api/connectors/google/callback" }, f),
    /invalid_oauth_state/);
  const status = await googleConnectionStatus(env, "user-1", f);
  const gmail = status.connections.find((c) => c.service === "gmail");
  assert.equal(gmail.connected, true);
  assert.equal(gmail.email, "me@gmail.com");
  assert.ok(!JSON.stringify(status).includes("refresh"));
  assert.equal(status.connections.find((c) => c.service === "drive")
    .connected, false);
});

test("callback redirects with status only, no code/token", async () => {
  const { env } = makeEnv();
  const state = freshState("calendar");
  const { authorizationUrl } = await beginGoogleConnect(env,
    { userId: "user-1", service: "calendar",
      requestUrl: "https://alwakil.pages.dev/api/connectors/google" });
  const oauthState = new URL(authorizationUrl).searchParams.get("state");
  const req = new Request(
    "https://alwakil.pages.dev/api/connectors/google/callback" +
    `?code=auth-code&state=${encodeURIComponent(oauthState)}`);
  const res = await handleGoogleCallback({ request: req, env },
    mockFetch(state));
  assert.equal(res.status, 302);
  const loc = res.headers.get("location");
  assert.ok(loc.includes("connectorStatus=connected"));
  assert.ok(!loc.includes("auth-code") && !loc.includes("google-refresh"));
});

test("approval: explicit service naming only, negation fails closed", () => {
  assert.deepEqual(approvedGoogleServices("لخّص آخر رسائل بريدي في Gmail"),
    ["gmail"]);
  assert.deepEqual(approvedGoogleServices("What is on my calendar?"),
    ["calendar"]);
  assert.deepEqual(approvedGoogleServices("ابحث في ملفاتي في Drive"),
    ["drive"]);
  assert.deepEqual(approvedGoogleServices("نظّم يومي"), []);
  assert.deepEqual(approvedGoogleServices("لا تقرأ بريدي"), []);
  assert.deepEqual(approvedGoogleServices("don't read my email"), []);
});

async function connectedEnv(service = "gmail") {
  const { env } = makeEnv();
  const state = freshState(service);
  const f = mockFetch(state);
  const { authorizationUrl } = await beginGoogleConnect(env,
    { userId: "user-1", service,
      requestUrl: "https://alwakil.pages.dev/api/connectors/google" });
  await completeGoogleConnect(env, { code: "c",
    state: new URL(authorizationUrl).searchParams.get("state"),
    requestUrl: "https://alwakil.pages.dev/api/connectors/google/callback" }, f);
  return { env, state, f };
}

test("tools: approval gate, then real read-only reads", async () => {
  const { env, f } = await connectedEnv("gmail");
  const registry = createToolRegistry(googleConnectorTools);
  // No trusted context -> refused, handler never reads.
  await assert.rejects(executeTool(registry,
    { name: "gmail_search", args: {}, env, fetchImpl: f }),
    /explicit request|signed-in/);
  // Approved for calendar only -> gmail refused.
  await assert.rejects(executeTool(registry,
    { name: "gmail_search", args: {}, env, fetchImpl: f,
      connectorContext: { userId: "user-1", approvedServices: ["calendar"] } }),
    /did not explicitly approve/);
  // Model-supplied identity fields are rejected by schema.
  await assert.rejects(executeTool(registry,
    { name: "gmail_search", args: { userId: "user-2" }, env, fetchImpl: f,
      connectorContext: { userId: "user-1", approvedServices: ["gmail"] } }),
    /unknown property/);
  const ctx = { userId: "user-1", approvedServices: ["gmail"] };
  const found = await executeTool(registry,
    { name: "gmail_search", args: { query: "in:inbox" }, env,
      fetchImpl: f, connectorContext: ctx });
  assert.equal(found.messages[0].subject, "Hi");
  assert.ok(!JSON.stringify(found).includes("secret body"),
    "search returns metadata/snippet only");
  const msg = await executeTool(registry,
    { name: "gmail_read", args: { messageId: "m1" }, env,
      fetchImpl: f, connectorContext: ctx });
  assert.equal(msg.bodyText, "secret body text");
  assert.ok(googleConnectorTools.every((t) => t.untrustedOutput));
});

test("calendar + drive tools read; disconnect revokes only that grant",
  async () => {
    const cal = await connectedEnv("calendar");
    const registry = createToolRegistry(googleConnectorTools);
    const events = await executeTool(registry,
      { name: "calendar_list_events", args: { daysAhead: 7 },
        env: cal.env, fetchImpl: cal.f,
        connectorContext: { userId: "user-1", approvedServices: ["calendar"] } });
    assert.equal(events.events[0].title, "Meet");

    const drv = await connectedEnv("drive");
    const files = await executeTool(registry,
      { name: "drive_search", args: { query: "notes" },
        env: drv.env, fetchImpl: drv.f,
        connectorContext: { userId: "user-1", approvedServices: ["drive"] } });
    assert.equal(files.files[0].name, "notes.txt");
    const file = await executeTool(registry,
      { name: "drive_read_file", args: { fileId: "f1" },
        env: drv.env, fetchImpl: drv.f,
        connectorContext: { userId: "user-1", approvedServices: ["drive"] } });
    assert.equal(file.contentText, "file contents here");

    const out = await disconnectGoogle(drv.env,
      { userId: "user-1", service: "drive" }, drv.f);
    assert.equal(out.disconnected, true);
    assert.equal(out.revokedAtGoogle, true);
    assert.deepEqual(drv.state.revoked, ["google-refresh"]);
    assert.equal(drv.state.rows.length, 0);
    // After disconnect the tool refuses honestly.
    await assert.rejects(executeTool(registry,
      { name: "drive_search", args: {}, env: drv.env, fetchImpl: drv.f,
        connectorContext: { userId: "user-1", approvedServices: ["drive"] } }),
      /not connected/);
  });

test("API: account required, start returns Google URL, bad service 400",
  async () => {
    const { env } = makeEnv();
    const state = freshState();
    const f = mockFetch(state);
    const noAuth = new Request("https://alwakil.pages.dev/api/connectors/google",
      { headers: { origin: "https://alwakil.pages.dev" } });
    assert.equal((await handleGoogleConnectors(
      { request: noAuth, env }, f)).status, 401);
    const start = new Request("https://alwakil.pages.dev/api/connectors/google",
      { method: "POST",
        headers: { origin: "https://alwakil.pages.dev",
          authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start", service: "drive" }) });
    const res = await handleGoogleConnectors({ request: start, env }, f);
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.ok(d.authorizationUrl.startsWith(
      "https://accounts.google.com/o/oauth2/v2/auth?"));
    assert.ok(!JSON.stringify(d).includes("client-secret"));
    const bad = new Request("https://alwakil.pages.dev/api/connectors/google",
      { method: "POST",
        headers: { origin: "https://alwakil.pages.dev",
          authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start", service: "whatsapp" }) });
    assert.equal((await handleGoogleConnectors(
      { request: bad, env }, f)).status, 400);
  });

test("schema/docs/UI wiring: service-role table, honest dormant UI", () => {
  const sql = read("supabase/schema.sql");
  assert.match(sql, /fateen_google_connections/);
  assert.match(sql, /revoke all on public\.fateen_google_connections from anon, authenticated/);
  const doc = read("docs/google-connectors-setup.md");
  assert.match(doc, /gmail\.readonly/);
  assert.match(doc, /calendar\.events\.readonly/);
  assert.match(doc, /drive\.readonly/);
  assert.match(doc, /CASA/);
  assert.match(doc, /Testing/);
  const ui = read("account-sync.js") + read("app.js") + read("i18n.js");
  assert.match(ui, /FATEEN_CONNECTORS/);
  assert.match(ui, /connectorSoonNote/);
  assert.match(ui, /data-connector|dataset\.connector/);
  assert.ok(!ui.includes("GOOGLE_OAUTH_CLIENT_SECRET"));
  const chat = read("functions/api/chat.js");
  assert.match(chat, /approvedGoogleServices/);
  assert.match(chat, /verifySupabaseUser/);
});
