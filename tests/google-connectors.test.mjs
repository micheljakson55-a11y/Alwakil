// Google connectors: dormant honesty, PKCE/state, encrypted tokens,
// per-service consent, explicit-request approval, read-only tools,
// disconnect/revoke, account-delete integration. Mock fetch/KV only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { publicConfig } from "../functions/api/config.js";
import {
  approvedGoogleServices, approvedGoogleWrites, beginGoogleConnect, completeGoogleConnect,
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

    const method = init.method || "GET";
    if (u.includes("gmail.googleapis.com/gmail/v1/users/me/drafts/send")) {
      return Response.json({ id: "sent1", threadId: "t9" });
    }
    if (u.includes("gmail.googleapis.com/gmail/v1/users/me/messages/send")) {
      return Response.json({ id: "sent1", threadId: "t9" });
    }
    if (u.includes("gmail.googleapis.com/gmail/v1/users/me/messages/sent1")) {
      return Response.json({ id: "sent1", labelIds: ["SENT"],
        payload: { headers: [{ name: "Subject", value: "Hello" }] } });
    }
    if (/\/drafts\/d1/.test(u)) {
      if (method === "DELETE") { state.draftDeleted = true; return new Response(null, { status: 204 }); }
      if (state.draftDeleted) return new Response("gone", { status: 404 });
      return Response.json({ id: "d1", message: { id: "dm1", snippet: "old",
        payload: { headers: [{ name: "To", value: "a@b.co" }, { name: "Subject", value: "Old draft" }] } } });
    }
    if (u.includes("gmail.googleapis.com/gmail/v1/users/me/drafts")) {
      if (method === "POST") return Response.json({ id: "d1", message: { id: "dm1" } });
      return Response.json({ drafts: [{ id: "d1", message: { id: "dm1" } }] });
    }
    if (u.includes("/messages/m1/trash")) { state.trashed = true; return Response.json({ id: "m1" }); }
    if (u.includes("/messages/m1/modify")) {
      const b = JSON.parse(init.body);
      state.labels = ["INBOX", ...(b.addLabelIds || [])].filter((l) => !(b.removeLabelIds || []).includes(l));
      return Response.json({ id: "m1", labelIds: state.labels });
    }
    if (u.includes("gmail.googleapis.com/gmail/v1/users/me/labels")) {
      return Response.json({ id: "Label_1", name: JSON.parse(init.body).name });
    }
    if (/calendar\/v3\/calendars\/primary\/events\/e1/.test(u)) {
      if (method === "DELETE") { state.eventDeleted = true; return new Response(null, { status: 204 }); }
      if (state.eventDeleted) return new Response("gone", { status: 404 });
      return Response.json({ id: "e1", summary: state.eventTitle || "Meet",
        start: { dateTime: "2026-12-25T10:00:00+03:00" },
        end: { dateTime: "2026-12-25T11:00:00+03:00" } });
    }
    if (u.includes("calendar/v3/calendars/primary/events") && method === "POST") {
      state.eventTitle = JSON.parse(init.body).summary;
      return Response.json({ id: "e1", summary: state.eventTitle,
        start: JSON.parse(init.body).start, end: JSON.parse(init.body).end });
    }
    if (u.includes("upload/drive/v3/files")) {
      return Response.json({ id: "f1", name: "notes.txt", mimeType: "text/plain" });
    }
    if (/drive\/v3\/files\/f1/.test(u) && method === "PATCH") {
      const b = JSON.parse(init.body || "{}");
      if (b.trashed) state.fileTrashed = true;
      if (b.name) state.fileName = b.name;
      return Response.json({ id: "f1", name: state.fileName || "notes.txt", trashed: !!state.fileTrashed });
    }
    if (/drive\/v3\/files\/f1/.test(u) && method === "DELETE") {
      state.fileDeleted = true; return new Response(null, { status: 204 });
    }
    if (state.fileDeleted && /drive\/v3\/files\/f1/.test(u)) {
      return new Response("gone", { status: 404 });
    }
    if (u.includes("gmail.googleapis.com/gmail/v1/users/me/messages?")) {
      assert.equal(init.headers.Authorization, "Bearer google-access-2");
      return Response.json({ messages: [{ id: "m1", threadId: "t1" }] });
    }
    if (u.includes("gmail.googleapis.com/gmail/v1/users/me/messages/m1")) {
      const full = u.includes("format=full");
      return Response.json({ id: "m1", threadId: "t1", snippet: "hello",
        labelIds: state.trashed ? ["TRASH"] : (state.labels || ["INBOX"]),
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
      return Response.json({ id: "f1", name: state.fileName || "notes.txt",
        mimeType: "text/plain", trashed: !!state.fileTrashed,
        modifiedTime: "2026-12-24T00:00:00Z" });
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
  assert.ok(url.searchParams.get("scope").includes("gmail.modify"));
  assert.ok(!url.searchParams.get("scope").includes("auth/mail") && !url.searchParams.get("scope").includes("gmail.readonly"));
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

test("regression: generic planning words are not a connector request", () => {
  // Screenshot bug: this suggestion was classified as Calendar work
  // ("مواعيد") and refused by the privacy route. Generic planning
  // vocabulary must never create connector context.
  for (const text of [
    "خطّط لغدٍ في خمس دقائق: أولويات ومواعيد",
    "نظّم اجتماعاتي ومواعيدي غدًا",
    "راجع بريدي ومسوداتي", // possessive inbox is explicit, see below
    "plan tomorrow in five minutes: priorities and appointments",
    "organize my meetings and events",
    "اكتب لي إيميل اعتذار",
  ]) {
    const services = approvedGoogleServices(text);
    if (text.startsWith("راجع")) assert.deepEqual(services, ["gmail"]);
    else assert.deepEqual(services, [], text);
    assert.deepEqual(approvedGoogleWrites(text), [], text);
  }
  // Named/possessive connected services still approve.
  assert.deepEqual(approvedGoogleServices("شوف تقويمي بكرة"), ["calendar"]);
  assert.deepEqual(approvedGoogleServices("check my Google Calendar"), ["calendar"]);
  assert.deepEqual(approvedGoogleServices("check my inbox"), ["gmail"]);
  // The refusal gate must not trigger on schedule context alone, and
  // its message is localized (Arabic for Arabic requests).
  const chat = read("functions/api/chat.js");
  assert.ok(!chat.includes("(connectorContext || scheduleContext)"));
  assert.match(chat, /privacy_route_unavailable[\s\S]{0,400}حسابك المربوط/);
  const ui = read("app.js") + read("i18n.js");
  assert.match(ui, /errorPrivacyRoute/);
  assert.match(ui, /privacy_route_unavailable/);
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

test("tools: approval gate, then real reads", async () => {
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
    /explicit request/);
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
  assert.match(doc, /gmail\.modify/);
  assert.match(doc, /calendar\.events\.owned/);
  assert.match(doc, /auth\/drive/);
  assert.match(doc, /Secret/);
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

test("polish wiring: in-chat suggestion, reconnect/disconnect, status errors", () => {
  const ui = read("account-sync.js") + read("app.js") + read("index.html") + read("i18n.js");
  assert.match(ui, /connectorSuggest/);
  assert.match(ui, /fateen:user-message/);
  assert.match(ui, /connectorNeedsReconnect/);
  assert.match(ui, /connectorDisconnectConfirm/);
  assert.match(ui, /connectorStatusError/);
  assert.match(ui, /scope_not_granted/);
});

test("writes: explicit manage approval, sensitive needs task approval, verified", async () => {
  const { env, state, f } = await connectedEnv("gmail");
  const registry = createToolRegistry(googleConnectorTools);
  const writeCtx = { userId: "user-1", approvedServices: ["gmail"],
    writeServices: ["gmail"] };
  const sensitiveCtx = { ...writeCtx, sensitiveServices: ["gmail"] };
  // Read approval alone cannot write.
  await assert.rejects(executeTool(registry,
    { name: "gmail_create_draft", env, fetchImpl: f,
      args: { to: "a@b.co", subject: "Hi", bodyText: "x" },
      connectorContext: { userId: "user-1", approvedServices: ["gmail"] } }),
    /explicit request/);
  const draft = await executeTool(registry,
    { name: "gmail_create_draft", env, fetchImpl: f,
      args: { to: "a@b.co", subject: "Old draft", bodyText: "x" },
      connectorContext: writeCtx });
  assert.equal(draft.verified, true);
  const drafts = await executeTool(registry,
    { name: "gmail_list_drafts", args: {}, env, fetchImpl: f,
      connectorContext: writeCtx });
  assert.equal(drafts.drafts[0].subject, "Old draft");
  // Sensitive delete/send refused without task approval, nothing runs.
  await assert.rejects(executeTool(registry,
    { name: "gmail_delete_draft", args: { draftId: "d1" }, env,
      fetchImpl: f, connectorContext: writeCtx }), /approval/);
  assert.ok(!state.draftDeleted);
  await assert.rejects(executeTool(registry,
    { name: "gmail_send", env, fetchImpl: f,
      args: { to: "a@b.co", subject: "Hello", bodyText: "x" },
      connectorContext: writeCtx }), /approval/);
  const deleted = await executeTool(registry,
    { name: "gmail_delete_draft", args: { draftId: "d1" }, env,
      fetchImpl: f, connectorContext: sensitiveCtx });
  assert.equal(deleted.action, "draft_deleted");
  assert.equal(deleted.verified, true);
  const sent = await executeTool(registry,
    { name: "gmail_send", env, fetchImpl: f,
      args: { to: "a@b.co", subject: "Hello", bodyText: "x" },
      connectorContext: sensitiveCtx });
  assert.equal(sent.action, "email_sent");
  const labelled = await executeTool(registry,
    { name: "gmail_modify_labels", env, fetchImpl: f,
      args: { messageId: "m1", addLabelIds: ["STARRED"],
        removeLabelIds: ["INBOX"] },
      connectorContext: writeCtx });
  assert.ok(labelled.labels.includes("STARRED"));
  const trashed = await executeTool(registry,
    { name: "gmail_trash_message", args: { messageId: "m1" }, env,
      fetchImpl: f, connectorContext: writeCtx });
  assert.equal(trashed.action, "message_trashed");
});

test("calendar + drive writes with approval tiers", async () => {
  const cal = await connectedEnv("calendar");
  const registry = createToolRegistry(googleConnectorTools);
  const calWrite = { userId: "user-1", approvedServices: ["calendar"],
    writeServices: ["calendar"] };
  const created = await executeTool(registry,
    { name: "calendar_create_event", env: cal.env, fetchImpl: cal.f,
      args: { title: "Meet", start: "2026-12-25T10:00:00+03:00",
        end: "2026-12-25T11:00:00+03:00", timezone: "Asia/Riyadh" },
      connectorContext: calWrite });
  assert.equal(created.action, "event_created");
  await assert.rejects(executeTool(registry,
    { name: "calendar_delete_event", args: { eventId: "e1" },
      env: cal.env, fetchImpl: cal.f, connectorContext: calWrite }),
    /approval/);
  const calSensitive = { ...calWrite, sensitiveServices: ["calendar"] };
  const updated = await executeTool(registry,
    { name: "calendar_update_event", env: cal.env, fetchImpl: cal.f,
      args: { eventId: "e1", title: "Meet" },
      connectorContext: calSensitive });
  assert.equal(updated.action, "event_updated");
  const removed = await executeTool(registry,
    { name: "calendar_delete_event", args: { eventId: "e1" },
      env: cal.env, fetchImpl: cal.f, connectorContext: calSensitive });
  assert.equal(removed.action, "event_deleted");

  const drv = await connectedEnv("drive");
  const drvWrite = { userId: "user-1", approvedServices: ["drive"],
    writeServices: ["drive"] };
  const file = await executeTool(registry,
    { name: "drive_create_file", env: drv.env, fetchImpl: drv.f,
      args: { name: "notes.txt", content: "hello" },
      connectorContext: drvWrite });
  assert.equal(file.action, "file_created");
  const trashed = await executeTool(registry,
    { name: "drive_trash_file", args: { fileId: "f1" },
      env: drv.env, fetchImpl: drv.f, connectorContext: drvWrite });
  assert.equal(trashed.action, "file_trashed");
  await assert.rejects(executeTool(registry,
    { name: "drive_delete_file", args: { fileId: "f1" },
      env: drv.env, fetchImpl: drv.f, connectorContext: drvWrite }),
    /approval/);
  const gone = await executeTool(registry,
    { name: "drive_delete_file", args: { fileId: "f1" },
      env: drv.env, fetchImpl: drv.f,
      connectorContext: { ...drvWrite, sensitiveServices: ["drive"] } });
  assert.equal(gone.action, "file_deleted");
});

test("write approval detection: manage verbs only, negation closed", () => {
  assert.deepEqual(approvedGoogleWrites("احذف المسودات غير اللازمة في Gmail"), ["gmail"]);
  assert.deepEqual(approvedGoogleWrites("أنشئ مسودة إيميل لفلان"), ["gmail"]);
  assert.deepEqual(approvedGoogleWrites("أضف موعد اجتماع في التقويم"), ["calendar"]);
  assert.deepEqual(approvedGoogleWrites("احذف ملف notes من Drive"), ["drive"]);
  assert.deepEqual(approvedGoogleWrites("اكتب لي نص إيميل"), []);
  assert.deepEqual(approvedGoogleWrites("جدول لي تذكير بكرة"), []);
  assert.deepEqual(approvedGoogleWrites("لا تحذف المسودات"), []);
  assert.deepEqual(approvedGoogleWrites("don't delete my drafts"), []);
  assert.deepEqual(approvedGoogleServices("نظّم يومي"), []);
});

test("upgrade: old read-only grant reads, manage refused, status flags", async () => {
  const { env, state, f } = await connectedEnv("gmail");
  state.rows[0].scopes = ["openid", "email",
    "https://www.googleapis.com/auth/gmail.readonly"];
  const status = await googleConnectionStatus(env, "user-1", f);
  const gmail = status.connections.find((c) => c.service === "gmail");
  assert.equal(gmail.canRead, true);
  assert.equal(gmail.canManage, false);
  assert.equal(gmail.upgradeNeeded, true);
  assert.equal(gmail.needsReconnect, true);
  const registry = createToolRegistry(googleConnectorTools);
  const found = await executeTool(registry,
    { name: "gmail_search", args: {}, env, fetchImpl: f,
      connectorContext: { userId: "user-1", approvedServices: ["gmail"] } });
  assert.equal(found.messages[0].subject, "Hi");
  await assert.rejects(executeTool(registry,
    { name: "gmail_create_draft", env, fetchImpl: f,
      args: { to: "a@b.co", subject: "Hi", bodyText: "x" },
      connectorContext: { userId: "user-1", approvedServices: ["gmail"],
        writeServices: ["gmail"] } }), /reconnect/);
});
