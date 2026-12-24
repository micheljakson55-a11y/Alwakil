// Read-only Google connector tools (Gmail / Calendar / Drive).
// Handler gate (all server-side, model cannot supply any of it):
// configured env + trusted connectorContext (verified Fateen account
// + explicit per-request approval for that service) + a live
// encrypted connection row. Output is untrusted third-party content.
import { ToolError } from "./errors.js";
import {
  googleAccessToken, googleConfig, normalizeConnectorContext,
} from "../_connectors/google.js";

const clip = (v, n) => String(v ?? "").slice(0, n);

function gate(service, ctx) {
  const context = normalizeConnectorContext(ctx?.connectorContext);
  if (!context) {
    throw new ToolError(403, "connector_approval_required",
      `Reading ${service} needs a signed-in Fateen account and the user's explicit request to read it in this conversation. Ask the user to sign in, connect ${service} in Ideas/Profile, and explicitly ask for it. Do not claim any ${service} data was read.`);
  }
  if (!context.approvedServices.includes(service)) {
    throw new ToolError(403, "connector_approval_required",
      `The user's request did not explicitly approve reading ${service}. Ask them to explicitly ask for their ${service} data first. Do not claim it was read.`);
  }
  return context;
}

async function api(ctx, service, url, { text = false } = {}) {
  const context = gate(service, ctx);
  const fetchImpl = ctx.fetchImpl || fetch;
  let token;
  try {
    token = await googleAccessToken(ctx.env,
      { userId: context.userId, service, signal: ctx.signal }, fetchImpl);
  } catch (err) {
    if (err?.code === "not_connected" || err?.code === "scope_not_granted" ||
        err?.code === "needs_reconnect") {
      throw new ToolError(403, err.code,
        `${service} is not connected (or needs reconnecting). Tell the user to connect it in Ideas/Profile first; do not claim any data was read.`);
    }
    throw new ToolError(err?.retryable ? 502 : 503,
      err?.code || "connector_unavailable",
      `${service} could not be reached right now. Say so honestly.`,
      { retryable: Boolean(err?.retryable) });
  }
  const timeout = AbortSignal.timeout(15_000);
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
  });
  if (!res.ok) {
    throw new ToolError(res.status === 429 || res.status >= 500 ? 502 : 403,
      res.status === 401 || res.status === 403
        ? "needs_reconnect" : "connector_read_failed",
      `${service} refused the read (${res.status}). Say so honestly; ` +
      "the user may need to reconnect it in Ideas/Profile.",
      { retryable: res.status === 429 || res.status >= 500 });
  }
  return text ? res.text() : res.json();
}

const header = (msg, name) => clip(
  (msg?.payload?.headers || []).find(
    (h) => String(h.name).toLowerCase() === name)?.value, 500);

function gmailBody(payload, depth = 0) {
  if (!payload || depth > 6) return "";
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    try {
      const b64 = payload.body.data.replace(/-/g, "+").replace(/_/g, "/");
      const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
      return clip(new TextDecoder().decode(
        Uint8Array.from(bin, (c) => c.charCodeAt(0))), 6_000);
    } catch { return ""; }
  }
  for (const part of payload.parts || []) {
    const found = gmailBody(part, depth + 1);
    if (found) return found;
  }
  return "";
}

async function gmailSearch(args, ctx) {
  const max = Math.min(10, Math.max(1, args.maxResults || 5));
  const q = clip(args.query || "in:inbox", 300);
  const list = await api(ctx, "gmail",
    "https://gmail.googleapis.com/gmail/v1/users/me/messages?" +
    new URLSearchParams({ q, maxResults: String(max) }));
  const ids = (list.messages || []).slice(0, max).map((m) => m.id);
  const messages = [];
  for (const id of ids) {
    const msg = await api(ctx, "gmail",
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?` +
      new URLSearchParams({ format: "metadata",
        metadataHeaders: "Subject" }) +
      "&metadataHeaders=From&metadataHeaders=Date");
    messages.push({ id: msg.id, threadId: msg.threadId,
      from: header(msg, "from"), subject: header(msg, "subject"),
      date: header(msg, "date"), snippet: clip(msg.snippet, 400),
      labels: (msg.labelIds || []).slice(0, 10) });
  }
  return { service: "gmail", readOnly: true, query: q, messages };
}

async function gmailRead(args, ctx) {
  const msg = await api(ctx, "gmail",
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(args.messageId)}?format=full`);
  return { service: "gmail", readOnly: true, id: msg.id,
    threadId: msg.threadId, from: header(msg, "from"),
    to: header(msg, "to"), subject: header(msg, "subject"),
    date: header(msg, "date"), snippet: clip(msg.snippet, 400),
    bodyText: gmailBody(msg.payload) || clip(msg.snippet, 400),
    note: "Attachments are not downloaded by this read-only tool." };
}

async function calendarList(args, ctx) {
  const days = Math.min(60, Math.max(1, args.daysAhead || 14));
  const now = new Date();
  const params = new URLSearchParams({
    timeMin: now.toISOString(),
    timeMax: new Date(now.getTime() + days * 86_400_000).toISOString(),
    singleEvents: "true", orderBy: "startTime", maxResults: "20",
  });
  if (args.query) params.set("q", clip(args.query, 200));
  const data = await api(ctx, "calendar",
    `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`);
  return { service: "calendar", readOnly: true, daysAhead: days,
    events: (data.items || []).slice(0, 20).map((e) => ({
      id: e.id, title: clip(e.summary, 300),
      start: e.start?.dateTime || e.start?.date || "",
      end: e.end?.dateTime || e.end?.date || "",
      location: clip(e.location, 300),
      description: clip(e.description, 800),
      attendees: (e.attendees || []).slice(0, 10)
        .map((a) => clip(a.email, 200)),
    })) };
}

const driveFields =
  "files(id,name,mimeType,modifiedTime,size,webViewLink,owners(displayName))";
async function driveSearch(args, ctx) {
  const max = Math.min(20, Math.max(1, args.maxResults || 10));
  const term = clip(args.query || "", 200).replace(/['\\]/g, " ");
  const q = term
    ? `trashed = false and name contains '${term}'` : "trashed = false";
  const data = await api(ctx, "drive",
    "https://www.googleapis.com/drive/v3/files?" + new URLSearchParams({
      q, pageSize: String(max), orderBy: "modifiedTime desc",
      fields: driveFields, spaces: "drive",
    }));
  return { service: "drive", readOnly: true,
    files: (data.files || []).slice(0, max).map((f) => ({
      id: f.id, name: clip(f.name, 300), mimeType: f.mimeType,
      modifiedTime: f.modifiedTime, size: f.size || null,
      webViewLink: f.webViewLink || "",
    })) };
}

const EXPORT_MIME = {
  "application/vnd.google-apps.document": "text/plain",
  "application/vnd.google-apps.spreadsheet": "text/csv",
  "application/vnd.google-apps.presentation": "text/plain",
};
async function driveRead(args, ctx) {
  const meta = await api(ctx, "drive",
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(args.fileId)}?` +
    new URLSearchParams({ fields: "id,name,mimeType,modifiedTime,size,webViewLink" }));
  const exportMime = EXPORT_MIME[meta.mimeType];
  const isText = String(meta.mimeType || "").startsWith("text/") ||
    meta.mimeType === "application/json";
  if (!exportMime && !isText) {
    return { service: "drive", readOnly: true, file: meta,
      contentText: "",
      note: "This file type is not text-readable here; metadata only. Do not claim its contents were read." };
  }
  const url = exportMime
    ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(args.fileId)}/export?` +
      new URLSearchParams({ mimeType: exportMime })
    : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(args.fileId)}?alt=media`;
  const text = await api(ctx, "drive", url, { text: true });
  return { service: "drive", readOnly: true, file: meta,
    contentText: clip(text, 8_000),
    truncated: String(text).length > 8_000 };
}

const configured = (env) =>
  googleConfig(env, "https://alwakil.pages.dev/").configured;
const base = (name, description, handler, properties, required = []) => ({
  name, description, handler,
  risk: "connector_read",
  permission: { level: "connector_read", requiresApproval: false },
  untrustedOutput: true,
  isConfigured: configured,
  inputSchema: { type: "object", additionalProperties: false,
    properties, ...(required.length ? { required } : {}) },
});

export const googleConnectorTools = [
  base("gmail_search",
    "Search the signed-in user's Gmail (read-only) and return message metadata + snippets. Use ONLY when the user explicitly asked about their email/inbox in this request. Never send, modify, or delete mail.",
    gmailSearch,
    { query: { type: "string", maxLength: 300 },
      maxResults: { type: "integer", minimum: 1, maximum: 10 } }),
  base("gmail_read",
    "Read one Gmail message by id from gmail_search (read-only, text body capped, no attachments). Use ONLY when the user explicitly asked about their email.",
    gmailRead,
    { messageId: { type: "string", minLength: 1, maxLength: 200 } },
    ["messageId"]),
  base("calendar_list_events",
    "List upcoming events on the signed-in user's primary Google Calendar (read-only). Use ONLY when the user explicitly asked about their calendar/schedule/meetings. Never create or change events.",
    calendarList,
    { daysAhead: { type: "integer", minimum: 1, maximum: 60 },
      query: { type: "string", maxLength: 200 } }),
  base("drive_search",
    "Search the signed-in user's Google Drive files by name (read-only metadata). Use ONLY when the user explicitly asked about their Drive/files/documents. Never modify or delete files.",
    driveSearch,
    { query: { type: "string", maxLength: 200 },
      maxResults: { type: "integer", minimum: 1, maximum: 20 } }),
  base("drive_read_file",
    "Read a text-readable Google Drive file by id from drive_search (read-only, capped). Use ONLY when the user explicitly asked about their Drive/files/documents.",
    driveRead,
    { fileId: { type: "string", minLength: 1, maxLength: 300 } },
    ["fileId"]),
];
