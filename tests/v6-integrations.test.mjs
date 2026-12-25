// V6 slice B/D: browser lifecycle isolation/recovery + DOM/visual
// fallback, integration framework + MCP adapter contract, Google
// Docs/Sheets/Slides (dormant-honest) + Maps (API-key), and
// WhatsApp/Telegram webhook/status/context. Mocks only.
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMcpRequest, createIntegrationRegistry, defineIntegration,
  integrationStatus, mcpStatus, mcpToolToFteenTool, normalizeMcpResult,
  parseMcpResponse, validateMcpInitialize, validateMcpServerConfig,
} from "../functions/_connectors/framework.js";
import {
  approvedGoogleServices, approvedGoogleWrites, beginGoogleConnect,
  encryptSecret, googleConfig, publicGoogleConfig,
  GOOGLE_WORKSPACE_SERVICES,
} from "../functions/_connectors/google.js";
import {
  createWebhookDedupe, messagingStatus, normalizeMessagingContext,
  parseTelegramUpdate, parseWhatsAppWebhook, sendTelegramText,
  sendWhatsAppText, whatsappWindowStatus,
} from "../functions/_connectors/messaging.js";
import { googleConnectorTools }
  from "../functions/_tools/google-connectors.js";
import { browserTools } from "../functions/_tools/browser.js";
import { createHandler, signSession }
  from "../browser-worker/src/core.js";
import {
  enabledTools, executeTool, geminiFunctionDeclarations, toolRegistry,
} from "../functions/_tools/index.js";

// ---------------------------------------------------------- framework
test("framework: descriptor validation, secret refusal, public status", () => {
  const d = defineIntegration({
    id: "demo", label: "Demo", kind: "connector",
    auth: { type: "api_key", envRefs: ["DEMO_API_KEY"] },
    capabilities: [
      { name: "demo_read", risk: "read", readOnly: true },
      { name: "demo_send", risk: "external" },
    ],
    status: (env) => ({ enabled: Boolean(env.DEMO_API_KEY),
      missing: env.DEMO_API_KEY ? [] : ["demo_api_key"],
      leaked: env.DEMO_API_KEY }),
  });
  // Non-read capability defaults to approval-gated.
  assert.equal(d.capabilities[1].requiresApproval, true);
  const off = integrationStatus(d, {});
  assert.equal(off.dormant, true);
  assert.deepEqual(off.missing, ["demo_api_key"]);
  const on = integrationStatus(d, { DEMO_API_KEY: "super-secret" });
  assert.equal(on.enabled, true);
  assert.ok(!JSON.stringify(on).includes("super-secret"));
  assert.throws(() => defineIntegration({
    id: "bad", label: "Bad", auth: { type: "api_key", apiKey: "value" },
    capabilities: [], status: () => ({}) }), /never a value/);
  assert.throws(() => createIntegrationRegistry([d, d]), /duplicate/);
});

test("MCP contract: config validation is dormant-honest", () => {
  assert.equal(validateMcpServerConfig({
    id: "files", transport: "stdio", command: "npx server",
  }).reason, "stdio_unavailable_in_workers");
  const http = validateMcpServerConfig({
    id: "remote", transport: "streamable-http",
    url: "https://mcp.example.com/mcp", auth: { envRef: "MCP_TOKEN" },
  });
  assert.equal(http.ok, true);
  assert.equal(http.runnable, false); // transport not wired yet
  assert.equal(validateMcpServerConfig({
    id: "x", transport: "streamable-http",
    url: "http://mcp.example.com/mcp" }).ok, false);
  assert.equal(validateMcpServerConfig({
    id: "x", transport: "streamable-http",
    url: "https://user:pass@mcp.example.com/" }).ok, false);
  assert.equal(validateMcpServerConfig({
    id: "x", transport: "streamable-http",
    url: "https://mcp.example.com/", token: "raw" }).ok, false);
  const st = mcpStatus({ MCP_SERVERS_JSON: JSON.stringify([
    { id: "a", transport: "stdio", command: "x" }]) });
  assert.equal(st.enabled, false);
  assert.equal(st.declaredServers, 1);
  assert.equal(st.validServers, 1);
});

test("MCP contract: JSON-RPC, initialize, tool mapping, result caps", async () => {
  assert.deepEqual(buildMcpRequest(1, "tools/list"),
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  assert.throws(() => buildMcpRequest(1, "sampling/createMessage"),
    /not allowed/);
  assert.equal(parseMcpResponse(
    { jsonrpc: "2.0", id: 2, result: {} }, 1).code, "mcp_id_mismatch");
  assert.equal(validateMcpInitialize({
    protocolVersion: "1999-01-01" }).ok, false);
  assert.equal(validateMcpInitialize({
    protocolVersion: "2025-06-18", capabilities: { tools: {} },
    serverInfo: { name: "s", version: "1" } }).tools, true);

  const gated = mcpToolToFteenTool({ id: "srv" }, {
    name: "delete_thing", description: "x",
    inputSchema: { type: "object", properties: { id: { type: "string" } },
      required: ["id"] } });
  assert.equal(gated.name, "mcp_srv_delete_thing");
  assert.equal(gated.permission.requiresApproval, true);
  assert.equal(gated.isConfigured({}), false);
  await assert.rejects(gated.handler({}, {}), /not wired/);
  const readOnly = mcpToolToFteenTool(
    { id: "srv", trustedReadOnly: true },
    { name: "lookup", annotations: { readOnlyHint: true } });
  assert.equal(readOnly.permission.requiresApproval, false);
  // readOnlyHint alone (untrusted server) stays gated.
  assert.equal(mcpToolToFteenTool({ id: "srv" },
    { name: "lookup", annotations: { readOnlyHint: true } })
    .permission.requiresApproval, true);

  const norm = normalizeMcpResult({ isError: false, content: [
    { type: "text", text: "hi" },
    { type: "image", mimeType: "image/png", data: "AAAA" }] });
  assert.equal(norm.untrusted, true);
  assert.equal(norm.content[1].omitted, true);
  assert.ok(!JSON.stringify(norm).includes("AAAA"));
});

// ---------------------------------------------------------- messaging
const WA_ENV = {
  WHATSAPP_ACCESS_TOKEN: "wa-token", WHATSAPP_PHONE_NUMBER_ID: "123",
  WHATSAPP_VERIFY_TOKEN: "verify", WHATSAPP_APP_SECRET: "secret",
};
const TG_ENV = { TELEGRAM_BOT_TOKEN: "1:tok", TELEGRAM_WEBHOOK_SECRET: "s" };

test("messaging: structured webhook parsing + context", () => {
  const wa = parseWhatsAppWebhook({ entry: [{ changes: [{ value: {
    contacts: [{ wa_id: "9665", profile: { name: "Sara" } }],
    messages: [{ id: "wamid.1", from: "9665", timestamp: "1766000000",
      type: "text", text: { body: "hello" },
      context: { id: "wamid.0", forwarded: true } }],
    statuses: [{ id: "wamid.2", status: "delivered",
      recipient_id: "9665", timestamp: "1766000060",
      conversation: { id: "conv1", origin: { type: "user_initiated" } } }],
  } }] }] });
  assert.equal(wa.messages, 1);
  assert.equal(wa.statuses, 1);
  assert.equal(wa.events[0].profileName, "Sara");
  assert.equal(wa.events[0].context.quotedMessageId, "wamid.0");
  assert.equal(wa.events[0].untrusted, true);
  assert.equal(wa.events[1].status, "delivered");
  assert.equal(wa.events[1].conversationId, "conv1");

  const tg = parseTelegramUpdate({ update_id: 9,
    message: { message_id: 3, date: 1766000000, text: "hi",
      chat: { id: 42, type: "private" },
      from: { id: 7, is_bot: false, first_name: "A", username: "a" },
      reply_to_message: { message_id: 2 } },
    callback_query: { id: "cb1", data: "approve:1",
      from: { id: 7 }, message: { message_id: 3, chat: { id: 42 } } } });
  assert.equal(tg.events[0].chat.id, 42);
  assert.equal(tg.events[0].replyToMessageId, 2);
  assert.equal(tg.events[1].kind, "callback_query");
  assert.equal(tg.events[1].data, "approve:1");
});

test("messaging: status, window, dedupe, context-bound send", async () => {
  const st = messagingStatus({});
  assert.equal(st.whatsapp.dormant, true);
  assert.ok(st.whatsapp.missing.includes("WHATSAPP_ACCESS_TOKEN"));
  assert.equal(st.telegram.autoReply, false);
  assert.ok(!JSON.stringify(messagingStatus({ ...WA_ENV, ...TG_ENV }))
    .includes("wa-token"));

  const now = Date.parse("2026-12-25T00:00:00Z");
  assert.equal(whatsappWindowStatus(now - 3600e3, now).open, true);
  assert.equal(whatsappWindowStatus(now - 25 * 3600e3, now).open, false);
  assert.equal(whatsappWindowStatus(null, now).known, false);

  const dedupe = createWebhookDedupe();
  assert.equal(dedupe.checkAndMark("whatsapp", "wamid.1"), false);
  assert.equal(dedupe.checkAndMark("whatsapp", "wamid.1"), true);
  assert.equal(dedupe.checkAndMark("telegram", "wamid.1"), false);

  // Context bound to a different recipient does not approve.
  const ctx = normalizeMessagingContext({ service: "telegram",
    userId: "u1", recipient: "42", approvedActions: ["send"] });
  assert.ok(ctx);
  await assert.rejects(sendTelegramText(TG_ENV,
    { chatId: 99, text: "hi", context: ctx }), /approval_required/);
  const sent = await sendTelegramText(TG_ENV,
    { chatId: 42, text: "hi", context: ctx },
    async () => Response.json({ ok: true, result: { message_id: 5 } }));
  assert.equal(sent.verified, true);
  assert.equal(normalizeMessagingContext(
    { service: "telegram", userId: "u", recipient: "1",
      approvedActions: ["read"] }), null);
});

test("messaging: window-closed refusal + structured rate limits", async () => {
  await assert.rejects(sendWhatsAppText(WA_ENV, {
    to: "+966 55 123 4567", text: "hi", approved: true,
    lastInboundAt: Date.now() - 25 * 3600e3,
  }, async () => { throw new Error("must not call"); }),
  (e) => e.code === "whatsapp_window_closed" && /template/.test(e.hint));
  await assert.rejects(sendWhatsAppText(WA_ENV,
    { to: "123", text: "hi", approved: true }),
  (e) => e.code === "invalid_recipient");
  await assert.rejects(sendTelegramText(TG_ENV,
    { chatId: 1, text: "hi", approved: true },
    async () => Response.json({ ok: false, error_code: 429,
      description: "Too Many Requests",
      parameters: { retry_after: 30 } }, { status: 429 })),
  (e) => e.code === "telegram_rate_limited" && e.retryAfterSeconds === 30);
  await assert.rejects(sendWhatsAppText(WA_ENV,
    { to: "966551234567", text: "hi", approved: true },
    async () => Response.json({ error: { code: 130429,
      message: "rate" } }, { status: 400 })),
  (e) => e.code === "whatsapp_rate_limited" && e.retryable === true);
});

// ------------------------------------------------------------- google
const KEY = Buffer.alloc(32, 7).toString("base64");
function googleEnv(extra = {}) {
  const kv = new Map();
  return {
    SUPABASE_URL: "https://abc.supabase.co",
    SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "svc",
    GOOGLE_OAUTH_CLIENT_ID: "cid", GOOGLE_OAUTH_CLIENT_SECRET: "cs",
    GOOGLE_CONNECTOR_ENCRYPTION_KEY: KEY,
    FATEEN_KV: { get: async (k) => kv.get(k) ?? null,
      put: async (k, v) => kv.set(k, v),
      delete: async (k) => kv.delete(k) },
    ...extra,
  };
}

test("google workspace: real scopes, dormant until owner flag", async () => {
  assert.equal(GOOGLE_WORKSPACE_SERVICES.docs.scope,
    "https://www.googleapis.com/auth/documents");
  assert.equal(GOOGLE_WORKSPACE_SERVICES.sheets.scope,
    "https://www.googleapis.com/auth/spreadsheets");
  assert.equal(GOOGLE_WORKSPACE_SERVICES.slides.scope,
    "https://www.googleapis.com/auth/presentations");
  const pub = publicGoogleConfig(googleEnv());
  assert.equal(pub.workspace.dormant, true);
  assert.equal(pub.maps.enabled, false);
  assert.equal(pub.maps.auth, "api_key");
  await assert.rejects(beginGoogleConnect(googleEnv(), {
    userId: "u1", service: "docs",
    requestUrl: "https://alwakil.pages.dev/api/connectors/google" }),
  (e) => e.code === "service_dormant");
  // Explicit product naming only; generic words approve nothing.
  assert.deepEqual(approvedGoogleServices("اقرأ مستندات جوجل"), ["docs"]);
  assert.deepEqual(approvedGoogleServices("check my Google Sheets"),
    ["sheets"]);
  assert.deepEqual(approvedGoogleServices("write a document about sheets"),
    []);
  assert.deepEqual(approvedGoogleWrites("create a Google Slides deck"),
    ["slides"]);
  // Tools undeclared while dormant; declared with flag / maps key.
  const names = (env) => geminiFunctionDeclarations(env).map((d) => d.name);
  assert.ok(!names(googleEnv()).includes("docs_read"));
  assert.ok(!names(googleEnv()).includes("maps_search_places"));
  const on = googleEnv({ GOOGLE_WORKSPACE_CONNECTORS_ENABLED: "1",
    GOOGLE_MAPS_API_KEY: "maps-key" });
  for (const n of ["docs_read", "sheets_create", "slides_add_text",
    "maps_search_places", "maps_geocode", "maps_directions"]) {
    assert.ok(names(on).includes(n), n);
  }
  assert.ok(!JSON.stringify(publicGoogleConfig(on)).includes("maps-key"));
});

async function workspaceFetch(env, service, apiHandler) {
  const cfg = googleConfig(env, "https://alwakil.pages.dev/");
  const row = { user_id: "u1", service, google_sub: "g1",
    google_email: "me@gmail.com",
    scopes: ["openid", "email", GOOGLE_WORKSPACE_SERVICES[service].scope],
    refresh_token_ciphertext: await encryptSecret(cfg, "refresh",
      `fateen-google:u1:${service}`) };
  return async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/rest/v1/fateen_google_connections")) {
      return Response.json([row]);
    }
    if (u === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "at" });
    }
    return apiHandler(u, init);
  };
}
const ctxFor = (service, env, fetchImpl, tier = "read") => ({
  env, fetchImpl,
  connectorContext: { userId: "u1",
    approvedServices: tier === "read" ? [service] : [],
    writeServices: tier !== "read" ? [service] : [],
    sensitiveServices: tier === "sensitive" ? [service] : [] },
});
const toolByName = (name) => googleConnectorTools.find((t) => t.name === name);

test("google workspace tools: docs/sheets/slides read+create verified", async () => {
  const env = googleEnv({ GOOGLE_WORKSPACE_CONNECTORS_ENABLED: "1" });
  const docsFetch = await workspaceFetch(env, "docs", async (u, init) => {
    if (init.method === "POST" && u.endsWith("/documents")) {
      return Response.json({ documentId: "d1", title: "Plan" });
    }
    if (u.includes(":batchUpdate")) return Response.json({});
    return Response.json({ documentId: "d1", title: "Plan",
      body: { content: [{ endIndex: 20, paragraph: { elements: [
        { textRun: { content: "Hello plan\n" } }] } }] } });
  });
  const read = await toolByName("docs_read").handler(
    { documentId: "d1" }, ctxFor("docs", env, docsFetch));
  assert.match(read.contentText, /Hello plan/);
  const created = await toolByName("docs_create").handler(
    { title: "Plan", content: "Hello plan" },
    ctxFor("docs", env, docsFetch, "write"));
  assert.equal(created.verified, true);
  assert.equal(created.contentVerified, true);
  // No explicit approval context -> gate refuses.
  await assert.rejects(toolByName("docs_read").handler(
    { documentId: "d1" }, { env, fetchImpl: docsFetch }),
  (e) => e.code === "connector_approval_required");

  const sheetsFetch = await workspaceFetch(env, "sheets", async (u) => {
    if (u.includes("/values/")) {
      return Response.json({ range: "A1:B2", values: [["a", "b"], ["1", "2"]] });
    }
    return Response.json({ spreadsheetId: "s1",
      properties: { title: "Budget" } });
  });
  const sheet = await toolByName("sheets_read").handler(
    { spreadsheetId: "s1" }, ctxFor("sheets", env, sheetsFetch));
  assert.deepEqual(sheet.values[0], ["a", "b"]);

  const slidesFetch = await workspaceFetch(env, "slides", async (u, init) => {
    if (u.includes(":batchUpdate")) return Response.json({});
    return Response.json({ presentationId: "p1", title: "Deck",
      slides: [{ objectId: "sl1", pageElements: [{ shape: { text: {
        textElements: [{ textRun: { content: "Title text" } }] } } }] }] });
  });
  const deck = await toolByName("slides_read").handler(
    { presentationId: "p1" }, ctxFor("slides", env, slidesFetch));
  assert.equal(deck.slides[0].text, "Title text");
  const added = await toolByName("slides_add_text").handler(
    { presentationId: "p1", text: "Title text" },
    ctxFor("slides", env, slidesFetch, "sensitive"));
  assert.equal(added.verified, true);
});

test("google maps tools: api-key gated, capped, key never in output", async () => {
  const env = googleEnv({ GOOGLE_MAPS_API_KEY: "maps-secret-key" });
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url: String(url), headers: init.headers });
    if (String(url).includes("places:searchText")) {
      return Response.json({ places: [{ id: "pl1",
        displayName: { text: "Cafe" }, formattedAddress: "Riyadh",
        location: { latitude: 24.7, longitude: 46.7 }, rating: 4.5,
        googleMapsUri: "https://maps.google.com/?cid=1" }] });
    }
    if (String(url).includes("geocode")) {
      return Response.json({ status: "OK", results: [{
        formatted_address: "Riyadh", place_id: "pl1",
        geometry: { location: { lat: 24.7, lng: 46.7 } } }] });
    }
    return Response.json({ routes: [{ duration: "900s",
      distanceMeters: 5000, legs: [{ steps: [
        { navigationInstruction: { instructions: "Head north" } }] }] }] });
  };
  const places = await executeTool(toolRegistry, {
    name: "maps_search_places", args: { query: "cafe riyadh" },
    env, fetchImpl });
  assert.equal(places.places[0].name, "Cafe");
  assert.equal(seen[0].headers["X-Goog-Api-Key"], "maps-secret-key");
  assert.ok(!JSON.stringify(places).includes("maps-secret-key"));
  const geo = await executeTool(toolRegistry, {
    name: "maps_geocode", args: { address: "Riyadh" }, env, fetchImpl });
  assert.equal(geo.results[0].placeId, "pl1");
  const route = await executeTool(toolRegistry, {
    name: "maps_directions",
    args: { origin: "A", destination: "B", mode: "walking" },
    env, fetchImpl });
  assert.equal(route.found, true);
  assert.deepEqual(route.steps, ["Head north"]);
  // Dormant without key: not declared, handler refuses honestly.
  assert.ok(!enabledTools({}).some((t) => t.name.startsWith("maps_")));
  await assert.rejects(toolByName("maps_search_places").handler(
    { query: "x" }, { env: {}, fetchImpl }),
  (e) => e.code === "maps_not_configured");
});

// ------------------------------------------------------------ browser
function mockWorker({ inspectData, connectFails = false } = {}) {
  const page = {
    _url: "about:blank",
    setDefaultTimeout() {},
    url() { return this._url; },
    async goto(u) { this._url = u; },
    async evaluate(fn, arg) {
      if (arg) return { text: "Next page", type: "", name: "", id: "n",
        role: "", autocomplete: "", inForm: false };
      return inspectData || {
        title: "Example", text: "hello",
        elements: [{ selector: "#n", tag: "a", type: "", text: "Next page",
          href: "https://example.com/next", visible: true, inForm: false }],
        dom: { headings: [{ level: 1, text: "Hi" }], interactiveTotal: 1,
          interactiveReturned: 1, truncated: false, textLength: 5,
          hasCanvas: false },
      };
    },
    async click() { this._url = "https://example.com/next"; },
    async fill() {},
    async waitForLoadState() {},
    mouse: { async wheel() {} },
    viewportSize: () => ({ width: 1280, height: 800 }),
    async screenshot() { return new Uint8Array([137, 80, 78, 71]); },
  };
  const context = { pages: () => [page], async route() {} };
  const browser = { contexts: () => [context],
    async newContext() { return context; }, async close() {} };
  let seq = 0;
  return createHandler({
    acquire: async () => ({ sessionId: `cf-${++seq}` }),
    connect: async () => {
      if (connectFails) throw new Error("gone");
      return browser;
    },
    sessions: async () => [],
  });
}
const wenv = () => ({ BROWSER_RUNTIME_TOKEN: "tok",
  BROWSER: { fetch: async () => ({ ok: true }) } });
const wreq = (path, body = {}) => new Request(`https://bw.example.com${path}`, {
  method: "POST",
  headers: { authorization: "Bearer tok",
    "content-type": "application/json" },
  body: JSON.stringify(body) });

test("browser worker: owner isolation, lifecycle, monotonic actions", async () => {
  const handle = mockWorker();
  const open = await (await handle(wreq("/sessions",
    { url: "https://example.com", ownerId: "owner-a" }), wenv())).json();
  assert.equal(open.session.state, "active");
  assert.equal(open.session.ownerBound, true);
  assert.equal(open.session.isolated, true);
  assert.equal(open.fallback.dom, "structured");
  assert.equal(open.dom.headings[0].text, "Hi");
  assert.ok(!open.sessionId.includes("owner-a"));

  const wrong = await handle(wreq(
    `/sessions/${encodeURIComponent(open.sessionId)}/inspect`,
    { ownerId: "owner-b" }), wenv());
  assert.equal(wrong.status, 403);
  const wrongBody = await wrong.json();
  assert.equal(wrongBody.code, "session_owner_mismatch");
  assert.equal(wrongBody.recovery.action, "none");
  // Real owner still works after a mismatch attempt.
  const ok = await (await handle(wreq(
    `/sessions/${encodeURIComponent(open.sessionId)}/inspect`,
    { ownerId: "owner-a" }), wenv())).json();
  assert.equal(ok.session.actions, 1);

  // Replaying the original (actions=0) token cannot reset the count.
  const replay = await (await handle(wreq(
    `/sessions/${encodeURIComponent(open.sessionId)}/inspect`,
    { ownerId: "owner-a" }), wenv())).json();
  assert.equal(replay.session.actions, 2);
});

test("browser worker: close revokes, DOM-empty visual fallback, gone recovery", async () => {
  const handle = mockWorker({ inspectData: {
    title: "Canvas app", text: "", elements: [],
    dom: { headings: [], interactiveTotal: 0, interactiveReturned: 0,
      truncated: false, textLength: 0, hasCanvas: true } } });
  const open = await (await handle(wreq("/sessions",
    { url: "https://example.com" }), wenv())).json();
  assert.equal(open.fallback.visualRecommended, true);
  assert.equal(open.fallback.nextTool, "browser_screenshot");
  const shot = await (await handle(wreq(
    `/sessions/${encodeURIComponent(open.sessionId)}/screenshot`),
    wenv())).json();
  assert.equal(shot.visual.kind, "screenshot");
  assert.deepEqual(shot.visual.viewport, { width: 1280, height: 800 });

  const closed = await (await handle(wreq(
    `/sessions/${encodeURIComponent(shot.sessionId)}/close`),
    wenv())).json();
  assert.equal(closed.session.state, "closed");
  const reuse = await handle(wreq(
    `/sessions/${encodeURIComponent(shot.sessionId)}/inspect`), wenv());
  assert.equal(reuse.status, 410);
  assert.equal((await reuse.json()).recovery.action, "reopen");

  const gone = mockWorker({ connectFails: true });
  const token = await signSession("tok",
    { sid: "cf-gone", exp: Date.now() + 60000, actions: 0 });
  const res = await gone(wreq(
    `/sessions/${encodeURIComponent(token)}/inspect`), wenv());
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.code, "session_not_found");
  assert.equal(body.recovery.action, "reopen");
});

test("browser adapter: owner forwarding, recovery, idempotent close", async () => {
  const env = { BROWSER_RUNTIME_URL: "https://browser.example.com",
    BROWSER_RUNTIME_TOKEN: "secret" };
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({
      sessionId: "sess-123456", url: "https://example.com/",
      title: "", text: "", elements: [] }) };
  };
  const openTool = browserTools.find((t) => t.name === "browser_open");
  const opened = await openTool.handler(
    { url: "https://example.com/" },
    { env, fetchImpl, projectContext: { ownerId: "owner-a" } });
  assert.equal(calls[0].body.ownerId, "owner-a");
  assert.equal(opened.fallback.visualRecommended, true);
  assert.equal(opened.fallback.nextTool, "browser_screenshot");

  const closeTool = browserTools.find((t) => t.name === "browser_close");
  const closed = await closeTool.handler({ sessionId: "sess-123456" }, {
    env,
    fetchImpl: async () => ({ ok: false, status: 410, json: async () => ({
      code: "session_closed", error: "closed",
      recovery: { action: "reopen", sessionState: "closed",
        retryable: false } }) }),
  });
  assert.equal(closed.closed, true);
  assert.equal(closed.alreadyClosed, true);

  const inspectTool = browserTools.find((t) => t.name === "browser_inspect");
  await assert.rejects(inspectTool.handler({ sessionId: "sess-123456" }, {
    env,
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({
      code: "session_expired", error: "expired",
      recovery: { action: "reopen", sessionState: "expired",
        retryable: false } }) }),
  }), (e) => e.code === "session_expired" &&
    e.recovery.action === "reopen" && /browser_open/.test(e.message));
});
