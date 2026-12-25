// Google connectors (Gmail / Calendar / Drive): read + manage.
//
// Security contract:
// - OAuth authorization-code flow with PKCE (S256) + single-use state.
// - Each service is a separate grant/row, so disconnecting one never
//   silently keeps or kills another service's consent.
// - Refresh tokens are AES-256-GCM encrypted server-side (AAD binds
//   user + service) and stored in a service-role-only Supabase table.
//   Access tokens are minted on demand and never persisted.
// - Tokens never reach the frontend, logs, model args, or tool output.
// - Dormant until Supabase accounts + Google client + encryption key
//   + KV (state store) are all configured; UI must say so honestly.
import { envString, flagOn } from "../_security/flags.js";
import { defineIntegration } from "./framework.js";
import { supabaseConfig, supabaseRest } from "../_security/supabase.js";

// Least-privilege manage scopes (2026-12-24 owner decision: Fteen is
// a controller/manager after explicit consent, not read-only):
// - gmail.modify: read/compose/send/drafts/trash/labels, short of
//   permanent message deletion (that needs the broad full-mailbox
//   scope, deliberately NOT requested; trash is the delete path,
//   drafts can be permanently deleted under modify).
// - calendar.events.owned: events on calendars the user owns only.
// - drive: full Drive is required to update/trash arbitrary existing
//   files the user names; drive.file only covers app-created or
//   picker-selected files. This is a restricted scope: Google
//   verification + CASA are required before public launch, and the
//   UI/docs say so. Approval gates in the tool layer bound its use.
// readScope keeps pre-upgrade read-only grants readable until the
// user reconnects; manage tools require `scope`.
export const GOOGLE_SERVICES = Object.freeze({
  gmail: Object.freeze({
    scope: "https://www.googleapis.com/auth/gmail.modify",
    readScope: "https://www.googleapis.com/auth/gmail.readonly",
    label: "Gmail",
  }),
  calendar: Object.freeze({
    scope: "https://www.googleapis.com/auth/calendar.events.owned",
    readScope: "https://www.googleapis.com/auth/calendar.events.readonly",
    label: "Google Calendar",
  }),
  drive: Object.freeze({
    scope: "https://www.googleapis.com/auth/drive",
    readScope: "https://www.googleapis.com/auth/drive.readonly",
    label: "Google Drive",
  }),
});
export const GOOGLE_SERVICE_IDS = Object.freeze(Object.keys(GOOGLE_SERVICES));

// Workspace editors (Docs/Sheets/Slides): REAL OAuth scopes and API
// surfaces, but DORMANT until the owner (a) runs the updated
// supabase/schema.sql (service check now includes docs/sheets/
// slides, idempotent for existing installs), (b) enables the
// Docs/Sheets/Slides APIs + scopes in Google Cloud, and (c) sets
// GOOGLE_WORKSPACE_CONNECTORS_ENABLED=1. Until then
// beginGoogleConnect refuses before any consent screen, the tools
// are not declared to the model, and status lists them as dormant —
// never as connected or connectable. Each is still its own grant.
export const GOOGLE_WORKSPACE_SERVICES = Object.freeze({
  docs: Object.freeze({
    scope: "https://www.googleapis.com/auth/documents",
    readScope: "https://www.googleapis.com/auth/documents.readonly",
    label: "Google Docs",
    mimeType: "application/vnd.google-apps.document",
  }),
  sheets: Object.freeze({
    scope: "https://www.googleapis.com/auth/spreadsheets",
    readScope: "https://www.googleapis.com/auth/spreadsheets.readonly",
    label: "Google Sheets",
    mimeType: "application/vnd.google-apps.spreadsheet",
  }),
  slides: Object.freeze({
    scope: "https://www.googleapis.com/auth/presentations",
    readScope: "https://www.googleapis.com/auth/presentations.readonly",
    label: "Google Slides",
    mimeType: "application/vnd.google-apps.presentation",
  }),
});
export const GOOGLE_WORKSPACE_SERVICE_IDS =
  Object.freeze(Object.keys(GOOGLE_WORKSPACE_SERVICES));
export const GOOGLE_ALL_SERVICES = Object.freeze({
  ...GOOGLE_SERVICES, ...GOOGLE_WORKSPACE_SERVICES,
});
export const GOOGLE_ALL_SERVICE_IDS =
  Object.freeze(Object.keys(GOOGLE_ALL_SERVICES));
export const isWorkspaceService = (value) =>
  GOOGLE_WORKSPACE_SERVICE_IDS.includes(value);
export function workspaceConnectorsEnabled(env) {
  return flagOn(env, "GOOGLE_WORKSPACE_CONNECTORS_ENABLED");
}

// Google Maps Platform has NO user OAuth scope: Places/Geocoding/
// Routes are server API-key + billing products. Modelled as such —
// dormant until the owner sets GOOGLE_MAPS_API_KEY (Secret) on a
// billing-enabled project; the key never reaches the frontend/model.
export function googleMapsConfig(env) {
  const apiKey = envString(env, "GOOGLE_MAPS_API_KEY");
  return { configured: Boolean(apiKey), apiKey,
    missing: apiKey ? [] : ["GOOGLE_MAPS_API_KEY"], auth: "api_key" };
}

export const GOOGLE_INTEGRATIONS = Object.freeze([
  ...GOOGLE_ALL_SERVICE_IDS.map((service) => defineIntegration({
    id: `google-${service}`,
    label: GOOGLE_ALL_SERVICES[service].label,
    kind: "google",
    auth: { type: "oauth2", scopes: [GOOGLE_ALL_SERVICES[service].scope] },
    capabilities: [
      { name: `${service}_read`, risk: "connector_read", readOnly: true },
      { name: `${service}_manage`, risk: "connector_sensitive",
        readOnly: false, requiresApproval: true },
    ],
    status: (env) => {
      const cfg = googleConfig(env, "https://alwakil.pages.dev/");
      if (isWorkspaceService(service) && !workspaceConnectorsEnabled(env)) {
        return { enabled: false, reason: "workspace_connectors_disabled",
          missing: ["google_workspace_connectors_enabled"] };
      }
      return { enabled: cfg.configured, missing: cfg.missing };
    },
  })),
  defineIntegration({
    id: "google-maps", label: "Google Maps", kind: "google",
    auth: { type: "api_key", envRefs: ["GOOGLE_MAPS_API_KEY"] },
    capabilities: [
      { name: "maps_search_places", risk: "read", readOnly: true },
      { name: "maps_geocode", risk: "read", readOnly: true },
      { name: "maps_directions", risk: "read", readOnly: true },
    ],
    status: (env) => {
      const cfg = googleMapsConfig(env);
      return { enabled: cfg.configured,
        missing: cfg.missing.map((m) => m.toLowerCase()) };
    },
  }),
]);
const IDENTITY_SCOPES = ["openid", "email"];
const STATE_TTL_SECONDS = 600;
const TABLE = "fateen_google_connections";

export function isGoogleService(value) {
  return typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(GOOGLE_ALL_SERVICES, value);
}

function decodeKey(raw) {
  if (!raw) return null;
  try {
    const b64 = raw.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    if (bin.length !== 32) return null;
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch { return null; }
}

export function googleConfig(env, requestUrl = "") {
  const clientId = envString(env, "GOOGLE_OAUTH_CLIENT_ID");
  const clientSecret = envString(env, "GOOGLE_OAUTH_CLIENT_SECRET");
  const keyBytes = decodeKey(envString(env, "GOOGLE_CONNECTOR_ENCRYPTION_KEY"));
  const sb = supabaseConfig(env);
  const kv = env?.FATEEN_KV;
  const kvOk = kv && typeof kv.get === "function" &&
    typeof kv.put === "function" && typeof kv.delete === "function";
  let redirectUri = envString(env, "GOOGLE_OAUTH_REDIRECT_URI");
  if (!redirectUri && requestUrl) {
    try {
      redirectUri = `${new URL(requestUrl).origin}/api/connectors/google/callback`;
    } catch { redirectUri = ""; }
  }
  let redirectOk = false;
  try {
    const u = new URL(redirectUri);
    redirectOk = u.protocol === "https:" ||
      (u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname));
  } catch { redirectOk = false; }
  const configured = Boolean(clientId && clientSecret && keyBytes &&
    sb.configured && sb.serviceKey && kvOk && redirectOk);
  return {
    configured, clientId, clientSecret, keyBytes, redirectUri,
    accountsConfigured: sb.configured,
    missing: [
      ...(!sb.configured ? ["supabase_accounts"] : []),
      ...(sb.configured && !sb.serviceKey ? ["supabase_service_key"] : []),
      ...(!clientId || !clientSecret ? ["google_oauth_client"] : []),
      ...(!keyBytes ? ["encryption_key"] : []),
      ...(!kvOk ? ["kv_state_store"] : []),
      ...(!redirectOk ? ["redirect_uri"] : []),
    ],
  };
}

export function publicGoogleConfig(env) {
  const cfg = googleConfig(env, "https://alwakil.pages.dev/");
  const workspaceEnabled = workspaceConnectorsEnabled(env);
  return {
    enabled: cfg.configured,
    services: [...GOOGLE_SERVICE_IDS], readOnly: false, manages: true,
    ...(cfg.configured ? {} : { accountsConfigured: cfg.accountsConfigured }),
    // Dormant-honest: listed, never implied connectable, until the
    // owner flag + schema/scopes prerequisites are done.
    workspace: { enabled: cfg.configured && workspaceEnabled,
      dormant: !workspaceEnabled,
      services: [...GOOGLE_WORKSPACE_SERVICE_IDS],
      ...(workspaceEnabled ? {}
        : { reason: "workspace_connectors_disabled" }) },
    maps: { enabled: googleMapsConfig(env).configured, auth: "api_key" },
  };
}

// ------------------------------------------------------------ crypto
const enc = new TextEncoder();
const dec = new TextDecoder();
function b64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64url(text) {
  const b64 = String(text).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
async function aesKey(cfg) {
  return crypto.subtle.importKey("raw", cfg.keyBytes, "AES-GCM", false,
    ["encrypt", "decrypt"]);
}
export async function encryptSecret(cfg, plaintext, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(aad) },
    await aesKey(cfg), enc.encode(plaintext));
  return `v1.${b64url(iv)}.${b64url(new Uint8Array(ct))}`;
}
export async function decryptSecret(cfg, packed, aad) {
  const parts = String(packed || "").split(".");
  if (parts.length !== 3 || parts[0] !== "v1") throw new Error("bad_ciphertext");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64url(parts[1]),
      additionalData: enc.encode(aad) },
    await aesKey(cfg), unb64url(parts[2]));
  return dec.decode(pt);
}
const tokenAad = (userId, service) => `fateen-google:${userId}:${service}`;
const stateAad = (stateHash) => `fateen-google-state:${stateHash}`;

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomToken(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

// ------------------------------------------------------------ OAuth
export async function beginGoogleConnect(env, { userId, service, requestUrl }) {
  const cfg = googleConfig(env, requestUrl);
  if (!cfg.configured) throw Object.assign(
    new Error("connectors_not_configured"), { code: "connectors_not_configured" });
  if (!isGoogleService(service) || !userId) throw Object.assign(
    new Error("invalid_service"), { code: "invalid_service" });
  if (isWorkspaceService(service) && !workspaceConnectorsEnabled(env)) {
    throw Object.assign(new Error("service_dormant"),
      { code: "service_dormant", service,
        reason: "workspace_connectors_disabled" });
  }
  const state = randomToken(32);
  const verifier = randomToken(48);
  const challenge = b64url(new Uint8Array(
    await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
  const stateHash = await sha256Hex(state);
  const payload = JSON.stringify({
    userId, service, verifier,
    exp: Date.now() + STATE_TTL_SECONDS * 1000,
  });
  await env.FATEEN_KV.put(
    `google-oauth-state:${stateHash}`,
    await encryptSecret(cfg, payload, stateAad(stateHash)),
    { expirationTtl: STATE_TTL_SECONDS });
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", cfg.clientId);
  url.searchParams.set("redirect_uri", cfg.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope",
    [...IDENTITY_SCOPES, GOOGLE_ALL_SERVICES[service].scope].join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "false");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return { authorizationUrl: url.toString(), service };
}

async function consumeState(env, cfg, state) {
  if (!state || state.length > 200) return null;
  const stateHash = await sha256Hex(state);
  const key = `google-oauth-state:${stateHash}`;
  const packed = await env.FATEEN_KV.get(key);
  if (!packed) return null;
  // Single-use even when exchange later fails.
  await env.FATEEN_KV.delete(key);
  try {
    const payload = JSON.parse(
      await decryptSecret(cfg, packed, stateAad(stateHash)));
    if (!payload.userId || !isGoogleService(payload.service) ||
        !payload.verifier || !(payload.exp > Date.now())) return null;
    return payload;
  } catch { return null; }
}

async function googleFetch(fetchImpl, url, init = {}, signal) {
  const timeout = AbortSignal.timeout(15_000);
  const res = await fetchImpl(url, {
    ...init,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  return res;
}

async function exchangeCode(cfg, { code, verifier }, fetchImpl) {
  const body = new URLSearchParams({
    code, client_id: cfg.clientId, client_secret: cfg.clientSecret,
    redirect_uri: cfg.redirectUri, grant_type: "authorization_code",
    code_verifier: verifier,
  });
  const res = await googleFetch(fetchImpl, "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!res.ok) throw new Error("token_exchange_failed");
  return res.json();
}

async function fetchGoogleIdentity(accessToken, fetchImpl) {
  const res = await googleFetch(fetchImpl,
    "https://openidconnect.googleapis.com/v1/userinfo",
    { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error("identity_failed");
  const me = await res.json();
  if (!me?.sub || me.email_verified === false) throw new Error("identity_failed");
  return { sub: String(me.sub),
    email: typeof me.email === "string" ? me.email.slice(0, 320) : "" };
}

export async function completeGoogleConnect(env, { code, state, requestUrl },
  fetchImpl = fetch) {
  const cfg = googleConfig(env, requestUrl);
  if (!cfg.configured) throw Object.assign(
    new Error("connectors_not_configured"), { code: "connectors_not_configured" });
  const pending = await consumeState(env, cfg, state);
  if (!pending || !code) throw Object.assign(
    new Error("invalid_oauth_state"), { code: "invalid_oauth_state" });
  if (isWorkspaceService(pending.service) &&
      !workspaceConnectorsEnabled(env)) {
    throw Object.assign(new Error("service_dormant"),
      { code: "service_dormant", service: pending.service });
  }
  const tokens = await exchangeCode(cfg,
    { code, verifier: pending.verifier }, fetchImpl);
  const granted = new Set(String(tokens.scope || "").split(/\s+/).filter(Boolean));
  if (!tokens.access_token || !tokens.refresh_token ||
      !granted.has(GOOGLE_ALL_SERVICES[pending.service].scope)) {
    // Partial consent / no offline grant: store nothing.
    if (tokens.refresh_token || tokens.access_token) {
      await revokeGoogleToken(tokens.refresh_token || tokens.access_token,
        fetchImpl).catch(() => {});
    }
    throw Object.assign(new Error("scope_not_granted"),
      { code: "scope_not_granted", service: pending.service });
  }
  const identity = await fetchGoogleIdentity(tokens.access_token, fetchImpl);
  const row = {
    user_id: pending.userId,
    service: pending.service,
    google_sub: identity.sub,
    google_email: identity.email,
    scopes: [...granted].sort(),
    refresh_token_ciphertext: await encryptSecret(cfg, tokens.refresh_token,
      tokenAad(pending.userId, pending.service)),
    connected_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    last_error: null,
  };
  const res = await supabaseRest(env, "", `/rest/v1/${TABLE}`, {
    method: "POST", service: true,
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(row),
  }, fetchImpl);
  if (!res.ok) {
    await revokeGoogleToken(tokens.refresh_token, fetchImpl).catch(() => {});
    throw new Error("connection_store_failed");
  }
  return { service: pending.service, email: identity.email };
}

// ------------------------------------------------------------ store
async function readRows(env, userId, fetchImpl, service = "") {
  const filter = service ? `&service=eq.${encodeURIComponent(service)}` : "";
  const res = await supabaseRest(env, "",
    `/rest/v1/${TABLE}?user_id=eq.${encodeURIComponent(userId)}${filter}` +
    "&select=user_id,service,google_sub,google_email,scopes," +
    "refresh_token_ciphertext,connected_at,updated_at,last_error",
    { service: true }, fetchImpl);
  if (!res.ok) throw new Error("connection_read_failed");
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

export async function googleConnectionStatus(env, userId, fetchImpl = fetch) {
  const cfg = googleConfig(env, "https://alwakil.pages.dev/");
  const workspaceEnabled = workspaceConnectorsEnabled(env);
  const dormantServices = workspaceEnabled ? []
    : GOOGLE_WORKSPACE_SERVICE_IDS.map((service) =>
        ({ service, enabled: false, dormant: true,
          reason: "workspace_connectors_disabled" }));
  if (!cfg.configured) {
    return { enabled: false, accountsConfigured: cfg.accountsConfigured,
      connections: GOOGLE_SERVICE_IDS.map((service) =>
        ({ service, connected: false })), dormantServices,
      maps: { enabled: googleMapsConfig(env).configured, auth: "api_key" } };
  }
  const rows = await readRows(env, userId, fetchImpl);
  const byService = new Map(rows.map((r) => [r.service, r]));
  const visibleIds = workspaceEnabled
    ? GOOGLE_ALL_SERVICE_IDS : GOOGLE_SERVICE_IDS;
  return {
    enabled: true, readOnly: false, manages: true, dormantServices,
    maps: { enabled: googleMapsConfig(env).configured, auth: "api_key" },
    connections: visibleIds.map((service) => {
      const row = byService.get(service);
      if (!row) return { service, connected: false };
      const scopes = row.scopes || [];
      const canManage = scopes.includes(GOOGLE_ALL_SERVICES[service].scope);
      const canRead = canManage ||
        scopes.includes(GOOGLE_ALL_SERVICES[service].readScope);
      // A pre-upgrade read-only grant is connected but must reconnect
      // to grant manage scopes; never silently pretend writes work.
      const upgradeNeeded = !canManage;
      return { service, connected: true, email: row.google_email || "",
        scopes, connectedAt: row.connected_at, canRead, canManage,
        upgradeNeeded,
        needsReconnect: row.last_error === "invalid_grant" || upgradeNeeded };
    }),
  };
}

export async function revokeGoogleToken(token, fetchImpl = fetch) {
  if (!token) return false;
  const res = await googleFetch(fetchImpl, "https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }).toString(),
  });
  return res.ok;
}

export async function disconnectGoogle(env, { userId, service },
  fetchImpl = fetch) {
  const cfg = googleConfig(env, "https://alwakil.pages.dev/");
  if (!cfg.configured) throw Object.assign(
    new Error("connectors_not_configured"), { code: "connectors_not_configured" });
  if (!isGoogleService(service)) throw Object.assign(
    new Error("invalid_service"), { code: "invalid_service" });
  const [row] = await readRows(env, userId, fetchImpl, service);
  let revoked = false;
  if (row?.refresh_token_ciphertext) {
    try {
      const refresh = await decryptSecret(cfg, row.refresh_token_ciphertext,
        tokenAad(userId, service));
      revoked = await revokeGoogleToken(refresh, fetchImpl);
    } catch { revoked = false; }
  }
  const res = await supabaseRest(env, "",
    `/rest/v1/${TABLE}?user_id=eq.${encodeURIComponent(userId)}` +
    `&service=eq.${encodeURIComponent(service)}`,
    { method: "DELETE", service: true }, fetchImpl);
  if (!res.ok) throw new Error("connection_delete_failed");
  // Local deletion always happens; Google-side revoke is reported
  // honestly (user can also revoke in their Google Account).
  return { service, disconnected: true, revokedAtGoogle: revoked };
}

export async function deleteAllGoogleConnections(env, userId,
  fetchImpl = fetch) {
  const cfg = googleConfig(env, "https://alwakil.pages.dev/");
  if (!cfg.configured) return { deleted: 0, skipped: true };
  const rows = await readRows(env, userId, fetchImpl);
  for (const row of rows) {
    if (!isGoogleService(row.service)) continue;
    try {
      const refresh = await decryptSecret(cfg, row.refresh_token_ciphertext,
        tokenAad(userId, row.service));
      await revokeGoogleToken(refresh, fetchImpl);
    } catch { /* deletion below still proceeds */ }
  }
  const res = await supabaseRest(env, "",
    `/rest/v1/${TABLE}?user_id=eq.${encodeURIComponent(userId)}`,
    { method: "DELETE", service: true }, fetchImpl);
  if (!res.ok) throw new Error("connection_delete_failed");
  return { deleted: rows.length };
}

// Mint a short-lived access token for one connected service.
// Throws coded errors the tool layer turns into honest messages.
export async function googleAccessToken(env, { userId, service, signal, mode = "manage" },
  fetchImpl = fetch) {
  const cfg = googleConfig(env, "https://alwakil.pages.dev/");
  if (!cfg.configured) throw Object.assign(
    new Error("connectors_not_configured"), { code: "connectors_not_configured" });
  if (isWorkspaceService(service) && !workspaceConnectorsEnabled(env)) {
    throw Object.assign(new Error("service_dormant"),
      { code: "service_dormant", service });
  }
  const [row] = await readRows(env, userId, fetchImpl, service);
  if (!row) throw Object.assign(new Error("not_connected"),
    { code: "not_connected", service });
  const grantedScopes = row.scopes || [];
  const canManage = grantedScopes.includes(GOOGLE_ALL_SERVICES[service].scope);
  const canRead = canManage ||
    grantedScopes.includes(GOOGLE_ALL_SERVICES[service].readScope);
  if (mode === "read" ? !canRead : !canManage) {
    throw Object.assign(new Error("scope_not_granted"),
      { code: "scope_not_granted", service, upgradeNeeded: canRead && !canManage });
  }
  let refresh;
  try {
    refresh = await decryptSecret(cfg, row.refresh_token_ciphertext,
      tokenAad(userId, service));
  } catch {
    throw Object.assign(new Error("needs_reconnect"),
      { code: "needs_reconnect", service });
  }
  const res = await googleFetch(fetchImpl, "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: cfg.clientId, client_secret: cfg.clientSecret,
      refresh_token: refresh, grant_type: "refresh_token",
    }).toString(),
  }, signal);
  if (!res.ok) {
    let code = "google_token_failed";
    try {
      const body = await res.json();
      if (body?.error === "invalid_grant") code = "needs_reconnect";
    } catch { /* keep generic */ }
    if (code === "needs_reconnect") {
      await supabaseRest(env, "",
        `/rest/v1/${TABLE}?user_id=eq.${encodeURIComponent(userId)}` +
        `&service=eq.${encodeURIComponent(service)}`,
        { method: "PATCH", service: true,
          body: JSON.stringify({ last_error: "invalid_grant",
            updated_at: new Date().toISOString() }) },
        fetchImpl).catch(() => {});
    }
    throw Object.assign(new Error(code), { code, service,
      retryable: res.status >= 500 || res.status === 429 });
  }
  const tokens = await res.json();
  if (!tokens.access_token) throw Object.assign(
    new Error("google_token_failed"), { code: "google_token_failed" });
  return tokens.access_token;
}

// ------------------------------------------------- approval context
// A connector read runs only when the user's own latest request (or
// the background task objective they wrote) explicitly names that
// service/data. OAuth consent is standing permission to connect;
// this is per-request approval to read. Negations fail closed.
// Generic words (appointments, meetings, mail, drafts, مواعيد،
// اجتماعات، بريد، مسودات) are ordinary planning/chat topics, NOT a
// request to touch a connected account. A service is approved only
// when the user names it (Gmail / Google Calendar / Drive) or refers
// to their own connected copy possessively (my calendar, بريدي،
// تقويمي). This keeps e.g. "خطّط لغدٍ: أولويات ومواعيد" a plain
// planning request with no connector context at all.
const SERVICE_SIGNALS = {
  gmail: /\b(gmail|my\s+(?:inbox|e-?mail))\b|جيميل|بريدي|رسائلي\s*(?:في\s*)?(?:البريد|الجيميل)/i,
  calendar: /\b(google\s+calendar|my\s+calendar)\b|تقويم\s*(?:جوجل|قوقل|Google)|تقويمي/i,
  drive: /\b(google\s+drive|drive)\b|درايف/i,
  // Workspace editors: explicit product naming only — generic
  // "document/spreadsheet/presentation" is ordinary chat, not a
  // request to touch a connected account.
  docs: /\bgoogle\s+docs?\b|(?:مستندات|دوكس)\s*(?:جوجل|قوقل)|جوجل\s*دوكس/i,
  sheets: /\bgoogle\s+sheets?\b|(?:جداول|شيتس)\s*(?:جوجل|قوقل)|جوجل\s*شيتس/i,
  slides: /\bgoogle\s+slides?\b|(?:عروض|سلايدز)\s*(?:جوجل|قوقل)|جوجل\s*سلايدز/i,
};
// "my files/documents" alone is ambiguous (could mean Fteen files);
// it approves Drive only with an explicit Drive/manage cue below.
const DRIVE_OBJECT = /\bmy\s+(?:files?|documents?|docs?)\b|ملفاتي|مستنداتي|ملف(?:ات)?\s+(?:في\s+)?(?:درايف|Drive)/i;
const READ_NEGATION =
  /\b(?:don'?t|do not|never|without)\b[^.\n]{0,40}\b(?:read|check|open|search|access|look)\b|(?:لا|بدون)\s*(?:تقرأ|تفحص|تفتح|تبحث|تصل|تشيك|تطّلع|تطلع)/i;
const WRITE_NEGATION =
  /\b(?:don'?t|do not|never|without|not yet)\b[^.\n]{0,40}\b(?:send|delete|trash|remove|create|update|edit|change|move|label|archive)\b|(?:لا|بدون)\s*(?:ترسل|تحذف|تمسح|تنشئ|تعدّل|تعدل|تغيّر|تغير|تنقل|تأرشف)/i;
// A write is approved per service only when the user's own words pair
// that service/object with a manage verb. Mentioning mail while
// asking to draft text in chat, or "schedule a reminder", approves
// nothing here (schedule tools have their own gate).
const WRITE_SIGNALS = {
  gmail: /\b(?:send|draft|create|delete|trash|remove|clean\s*up|organize|organise|label|archive|star|mark|reply|forward)\b[^.\n]{0,60}\b(?:e-?mail|mail|gmail|inbox|drafts?|messages?)\b|\b(?:e-?mail|gmail)\b[^.\n]{0,40}\b(?:send|delete|trash|label|archive)\b|(?:أرسل|ارسل|ابعث|احذف|امسح|نظّف|نظف|صنّف|صنف|أرشف|ارشيف|أنشئ|انشئ|جهّز|جهز)[^.\n]{0,50}(?:إيميل|ايميل|بريد|جيميل|مسودات|مسودة|رسائل)/i,
  calendar: /\b(?:create|add|schedule|book|update|edit|change|move|reschedule|delete|remove|cancel)\b[^.\n]{0,60}\b(?:google\s+calendar|my\s+calendar|calendar)\b|(?:أنشئ|انشئ|أضف|اضف|احجز|عدّل|عدل|غيّر|غير|انقل|احذف|امسح|ألغِ|الغِ|الغي)[^.\n]{0,50}(?:تقويمي|تقويم)/i,
  drive: /\b(?:create|upload|update|edit|rename|move|trash|delete|remove|organize|organise)\b[^.\n]{0,60}\b(?:google\s+)?drive\b|(?:أنشئ|انشئ|ارفع|عدّل|عدل|غيّر|غير|انقل|احذف|امسح|نظّم|نظم)[^.\n]{0,50}(?:درايف|Drive)/i,
  docs: /\b(?:create|write|edit|update|append|add)\b[^.\n]{0,60}\bgoogle\s+docs?\b|(?:أنشئ|انشئ|اكتب|عدّل|عدل|أضف|اضف)[^.\n]{0,50}(?:مستندات\s*(?:جوجل|قوقل)|جوجل\s*دوكس)/i,
  sheets: /\b(?:create|edit|update|append|add|fill)\b[^.\n]{0,60}\bgoogle\s+sheets?\b|(?:أنشئ|انشئ|عدّل|عدل|أضف|اضف)[^.\n]{0,50}(?:جداول\s*(?:جوجل|قوقل)|جوجل\s*شيتس)/i,
  slides: /\b(?:create|edit|update|add)\b[^.\n]{0,60}\bgoogle\s+slides?\b|(?:أنشئ|انشئ|عدّل|عدل|أضف|اضف)[^.\n]{0,50}(?:عروض\s*(?:جوجل|قوقل)|جوجل\s*سلايدز)/i,
};

export function approvedGoogleServices(text) {
  const value = String(text || "").slice(0, 20_000);
  if (!value.trim() || READ_NEGATION.test(value)) return [];
  return GOOGLE_ALL_SERVICE_IDS.filter((s) =>
    SERVICE_SIGNALS[s].test(value) ||
    (s === "drive" && DRIVE_OBJECT.test(value) &&
      /\b(?:drive|google)\b|درايف/i.test(value)));
}

// Services the user explicitly asked Fteen to manage (write) in this
// request/objective. Sensitive actions additionally need the
// background-task approval record (see chat.js / idempotency.js).
export function approvedGoogleWrites(text) {
  const value = String(text || "").slice(0, 20_000);
  if (!value.trim() || WRITE_NEGATION.test(value)) return [];
  return GOOGLE_ALL_SERVICE_IDS.filter((s) => WRITE_SIGNALS[s].test(value));
}

export function normalizeConnectorContext(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.userId !== "string" || !value.userId ||
      value.userId.length > 200) return null;
  const pick = (list) => Array.isArray(list)
    ? [...new Set(list.filter(isGoogleService))] : [];
  const approved = pick(value.approvedServices);
  const write = pick(value.writeServices);
  // Sensitive write approval can only narrow the write set.
  const sensitive = pick(value.sensitiveServices)
    .filter((s) => write.includes(s));
  if (!approved.length && !write.length) return null;
  return Object.freeze({ userId: value.userId,
    approvedServices: Object.freeze(approved),
    writeServices: Object.freeze(write),
    sensitiveServices: Object.freeze(sensitive) });
}
