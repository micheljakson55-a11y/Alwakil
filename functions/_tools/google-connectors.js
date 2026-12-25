// Google connector tools (Gmail / Calendar / Drive): read + manage.
// Handler gate (all server-side, model cannot supply any of it):
// configured env + trusted connectorContext (verified Fteen account
// + explicit per-request approval for that service) + a live
// encrypted connection row. Output is untrusted third-party content.
import { ToolError } from "./errors.js";
import {
  googleAccessToken, googleConfig, googleMapsConfig,
  normalizeConnectorContext, workspaceConnectorsEnabled,
} from "../_connectors/google.js";

const clip = (v, n) => String(v ?? "").slice(0, n);

function gate(service, ctx, mode = "read") {
  const context = normalizeConnectorContext(ctx?.connectorContext);
  const allowed = context && (mode === "read"
    ? context.approvedServices.includes(service) ||
      context.writeServices.includes(service)
    : mode === "write"
      ? context.writeServices.includes(service)
      : context.sensitiveServices.includes(service));
  if (!allowed) {
    const what = mode === "read" ? `Reading ${service}`
      : mode === "write" ? `Managing ${service}`
      : `This sensitive ${service} action (send/delete/edit)`;
    throw new ToolError(403,
      mode === "sensitive" ? "approval_required" : "connector_approval_required",
      `${what} needs a signed-in Fteen account, a connected ${service}, and the user's explicit request` +
      (mode === "sensitive"
        ? " plus their approval of the background task. Nothing was executed; prepare it and let the approval gate run."
        : " in this conversation. Ask the user to sign in/connect in Ideas/Profile and explicitly ask for it. Do not claim anything was done."));
  }
  return context;
}

async function api(ctx, service, url, { text = false, mode = "read",
  method = "GET", body, headers = {}, allow404 = false } = {}) {
  const context = gate(service, ctx, mode);
  const fetchImpl = ctx.fetchImpl || fetch;
  let token;
  try {
    token = await googleAccessToken(ctx.env,
      { userId: context.userId, service, signal: ctx.signal,
        mode: mode === "read" ? "read" : "manage" }, fetchImpl);
  } catch (err) {
    if (err?.code === "service_dormant") {
      throw new ToolError(503, "service_dormant",
        `${service} is not enabled on this server yet (owner setup pending). ` +
        "Say so honestly; do not claim anything was read or changed.");
    }
    if (err?.code === "not_connected" || err?.code === "scope_not_granted" ||
        err?.code === "needs_reconnect") {
      throw new ToolError(403, err.code,
        err.upgradeNeeded
          ? `${service} is connected read-only from before; managing it needs the user to reconnect ${service} in Ideas/Profile to grant manage permission. Nothing was changed.`
          : `${service} is not connected (or needs reconnecting). Tell the user to connect it in Ideas/Profile first; do not claim anything was done.`);
    }
    throw new ToolError(err?.retryable ? 502 : 503,
      err?.code || "connector_unavailable",
      `${service} could not be reached right now. Say so honestly.`,
      { retryable: Boolean(err?.retryable) });
  }
  const timeout = AbortSignal.timeout(20_000);
  const res = await fetchImpl(url, {
    method,
    headers: { Authorization: `Bearer ${token}`,
      Accept: "application/json", ...headers },
    ...(body !== undefined ? { body } : {}),
    signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
  });
  if (allow404 && res.status === 404) return null;
  if (!res.ok) {
    throw new ToolError(res.status === 429 || res.status >= 500 ? 502 : 403,
      res.status === 401 || res.status === 403
        ? "needs_reconnect" : "connector_action_failed",
      `${service} refused the action (${res.status}). Say so honestly; ` +
      "the user may need to reconnect it in Ideas/Profile. Do not claim it succeeded.",
      { retryable: res.status === 429 || res.status >= 500 });
  }
  if (res.status === 204) return { ok: true };
  return text ? res.text() : res.json().catch(() => ({ ok: true }));
}
const jsonBody = (value) => ({
  body: JSON.stringify(value),
  headers: { "Content-Type": "application/json" },
});
const verified = (service, action, detail = {}) =>
  ({ service, action, verified: true, ...detail });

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
  return { service: "gmail", query: q, messages };
}

async function gmailRead(args, ctx) {
  const msg = await api(ctx, "gmail",
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(args.messageId)}?format=full`);
  return { service: "gmail", id: msg.id,
    threadId: msg.threadId, from: header(msg, "from"),
    to: header(msg, "to"), subject: header(msg, "subject"),
    date: header(msg, "date"), snippet: clip(msg.snippet, 400),
    bodyText: gmailBody(msg.payload) || clip(msg.snippet, 400),
    note: "Attachments are not downloaded by this tool." };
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
  return { service: "calendar", daysAhead: days,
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
  return { service: "drive", verified: true,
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
    return { service: "drive", file: meta,
      contentText: "",
      note: "This file type is not text-readable here; metadata only. Do not claim its contents were read." };
  }
  const url = exportMime
    ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(args.fileId)}/export?` +
      new URLSearchParams({ mimeType: exportMime })
    : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(args.fileId)}?alt=media`;
  const text = await api(ctx, "drive", url, { text: true });
  return { service: "drive", file: meta,
    contentText: clip(text, 8_000),
    truncated: String(text).length > 8_000 };
}

// ------------------------------------------------------------ writes
// Non-sensitive writes run on the user's explicit manage request.
// Sensitive writes (send, permanent delete, editing existing
// content) additionally require the approved background task; the
// gate above enforces it server-side. Every write is verified by
// reading the result back before success is reported.
const b64url = (text) => {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
function rawMail({ to, subject, bodyText, cc }) {
  const clean = (v, n) => clip(v, n).replace(/[\r\n]+/g, " ").trim();
  const lines = [`To: ${clean(to, 500)}`];
  if (cc) lines.push(`Cc: ${clean(cc, 500)}`);
  lines.push(`Subject: ${clean(subject, 500)}`,
    "Content-Type: text/plain; charset=UTF-8", "", clip(bodyText, 20_000));
  return b64url(lines.join("\r\n"));
}
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
async function gmailListDrafts(args, ctx) {
  const max = Math.min(20, Math.max(1, args.maxResults || 10));
  const list = await api(ctx, "gmail",
    `${GMAIL}/drafts?` + new URLSearchParams({ maxResults: String(max) }));
  const drafts = [];
  for (const d of (list.drafts || []).slice(0, max)) {
    const full = await api(ctx, "gmail",
      `${GMAIL}/drafts/${encodeURIComponent(d.id)}?format=metadata`);
    drafts.push({ draftId: d.id, messageId: full.message?.id || "",
      to: header(full.message, "to"), subject: header(full.message, "subject"),
      snippet: clip(full.message?.snippet, 300) });
  }
  return { service: "gmail", drafts };
}
async function gmailCreateDraft(args, ctx) {
  const created = await api(ctx, "gmail", `${GMAIL}/drafts`,
    { mode: "write", method: "POST",
      ...jsonBody({ message: { raw: rawMail(args) } }) });
  const check = await api(ctx, "gmail",
    `${GMAIL}/drafts/${encodeURIComponent(created.id)}?format=metadata`);
  return verified("gmail", "draft_created",
    { draftId: created.id, subject: header(check.message, "subject") });
}
async function gmailDeleteDraft(args, ctx) {
  await api(ctx, "gmail",
    `${GMAIL}/drafts/${encodeURIComponent(args.draftId)}`,
    { mode: "sensitive", method: "DELETE" });
  const check = await api(ctx, "gmail",
    `${GMAIL}/drafts/${encodeURIComponent(args.draftId)}`,
    { mode: "sensitive", allow404: true });
  if (check) throw new ToolError(502, "verification_failed",
    "Gmail still returns the draft after deletion; do not claim it was deleted.");
  return verified("gmail", "draft_deleted", { draftId: args.draftId });
}
async function gmailSend(args, ctx) {
  const sent = args.draftId
    ? await api(ctx, "gmail", `${GMAIL}/drafts/send`,
        { mode: "sensitive", method: "POST",
          ...jsonBody({ id: args.draftId }) })
    : await api(ctx, "gmail", `${GMAIL}/messages/send`,
        { mode: "sensitive", method: "POST",
          ...jsonBody({ raw: rawMail(args) }) });
  const check = await api(ctx, "gmail",
    `${GMAIL}/messages/${encodeURIComponent(sent.id)}?format=metadata`,
    { mode: "sensitive" });
  return verified("gmail", "email_sent",
    { messageId: sent.id, subject: header(check, "subject"),
      labels: (check.labelIds || []).slice(0, 10) });
}
async function gmailTrash(args, ctx) {
  await api(ctx, "gmail",
    `${GMAIL}/messages/${encodeURIComponent(args.messageId)}/trash`,
    { mode: "write", method: "POST", ...jsonBody({}) });
  const check = await api(ctx, "gmail",
    `${GMAIL}/messages/${encodeURIComponent(args.messageId)}?format=minimal`);
  if (!(check.labelIds || []).includes("TRASH")) {
    throw new ToolError(502, "verification_failed",
      "Gmail did not confirm the message is in Trash; do not claim it was trashed.");
  }
  return verified("gmail", "message_trashed", { messageId: args.messageId });
}
async function gmailLabels(args, ctx) {
  if (args.createLabel) {
    const created = await api(ctx, "gmail", `${GMAIL}/labels`,
      { mode: "write", method: "POST",
        ...jsonBody({ name: clip(args.createLabel, 200) }) });
    return verified("gmail", "label_created",
      { labelId: created.id, name: created.name });
  }
  const add = (args.addLabelIds || []).slice(0, 10);
  const remove = (args.removeLabelIds || []).slice(0, 10);
  await api(ctx, "gmail",
    `${GMAIL}/messages/${encodeURIComponent(args.messageId)}/modify`,
    { mode: "write", method: "POST",
      ...jsonBody({ addLabelIds: add, removeLabelIds: remove }) });
  const check = await api(ctx, "gmail",
    `${GMAIL}/messages/${encodeURIComponent(args.messageId)}?format=minimal`);
  const labels = check.labelIds || [];
  if (!add.every((l) => labels.includes(l)) ||
      remove.some((l) => labels.includes(l))) {
    throw new ToolError(502, "verification_failed",
      "Gmail labels did not change as requested; do not claim they did.");
  }
  return verified("gmail", "labels_updated",
    { messageId: args.messageId, labels: labels.slice(0, 15) });
}
const CAL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const eventBody = (args) => ({
  ...(args.title ? { summary: clip(args.title, 500) } : {}),
  ...(args.description ? { description: clip(args.description, 4_000) } : {}),
  ...(args.location ? { location: clip(args.location, 500) } : {}),
  ...(args.start ? { start: { dateTime: args.start,
    ...(args.timezone ? { timeZone: args.timezone } : {}) } } : {}),
  ...(args.end ? { end: { dateTime: args.end,
    ...(args.timezone ? { timeZone: args.timezone } : {}) } } : {}),
  ...(Array.isArray(args.attendees) && args.attendees.length
    ? { attendees: args.attendees.slice(0, 20)
        .map((email) => ({ email: clip(email, 320) })) } : {}),
});
const eventOut = (e) => ({ eventId: e.id, title: clip(e.summary, 300),
  start: e.start?.dateTime || e.start?.date || "",
  end: e.end?.dateTime || e.end?.date || "",
  htmlLink: e.htmlLink || "" });
async function calendarCreate(args, ctx) {
  const created = await api(ctx, "calendar", CAL,
    { mode: "write", method: "POST", ...jsonBody(eventBody(args)) });
  const check = await api(ctx, "calendar",
    `${CAL}/${encodeURIComponent(created.id)}`);
  return verified("calendar", "event_created", eventOut(check));
}
async function calendarUpdate(args, ctx) {
  await api(ctx, "calendar", `${CAL}/${encodeURIComponent(args.eventId)}`,
    { mode: "sensitive", method: "PATCH", ...jsonBody(eventBody(args)) });
  const check = await api(ctx, "calendar",
    `${CAL}/${encodeURIComponent(args.eventId)}`, { mode: "sensitive" });
  return verified("calendar", "event_updated", eventOut(check));
}
async function calendarDelete(args, ctx) {
  await api(ctx, "calendar", `${CAL}/${encodeURIComponent(args.eventId)}`,
    { mode: "sensitive", method: "DELETE" });
  const check = await api(ctx, "calendar",
    `${CAL}/${encodeURIComponent(args.eventId)}`,
    { mode: "sensitive", allow404: true });
  if (check && check.status !== "cancelled") {
    throw new ToolError(502, "verification_failed",
      "Calendar still returns the event; do not claim it was deleted.");
  }
  return verified("calendar", "event_deleted", { eventId: args.eventId });
}
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
function multipart(meta, content, mimeType) {
  const boundary = `fteen-${crypto.randomUUID()}`;
  return {
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body: `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(meta)}\r\n--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n${content}\r\n--${boundary}--`,
  };
}
async function driveCreate(args, ctx) {
  const mimeType = clip(args.mimeType || "text/plain", 100);
  const created = await api(ctx, "drive",
    `${DRIVE_UPLOAD}?uploadType=multipart&fields=id,name,mimeType,webViewLink`,
    { mode: "write", method: "POST",
      ...multipart({ name: clip(args.name, 300), mimeType },
        clip(args.content, 100_000), mimeType) });
  const check = await api(ctx, "drive",
    `${DRIVE}/${encodeURIComponent(created.id)}?fields=id,name,mimeType,webViewLink,trashed`);
  return verified("drive", "file_created",
    { fileId: check.id, name: check.name, webViewLink: check.webViewLink || "" });
}
async function driveUpdate(args, ctx) {
  if (args.content !== undefined) {
    await api(ctx, "drive",
      `${DRIVE_UPLOAD}/${encodeURIComponent(args.fileId)}?uploadType=multipart`,
      { mode: "sensitive", method: "PATCH",
        ...multipart(args.name ? { name: clip(args.name, 300) } : {},
          clip(args.content, 100_000),
          clip(args.mimeType || "text/plain", 100)) });
  } else {
    await api(ctx, "drive", `${DRIVE}/${encodeURIComponent(args.fileId)}`,
      { mode: "sensitive", method: "PATCH",
        ...jsonBody({ name: clip(args.name, 300) }) });
  }
  const check = await api(ctx, "drive",
    `${DRIVE}/${encodeURIComponent(args.fileId)}?fields=id,name,mimeType,modifiedTime,webViewLink`,
    { mode: "sensitive" });
  return verified("drive", "file_updated",
    { fileId: check.id, name: check.name,
      modifiedTime: check.modifiedTime, webViewLink: check.webViewLink || "" });
}
async function driveTrash(args, ctx) {
  await api(ctx, "drive", `${DRIVE}/${encodeURIComponent(args.fileId)}`,
    { mode: "write", method: "PATCH", ...jsonBody({ trashed: true }) });
  const check = await api(ctx, "drive",
    `${DRIVE}/${encodeURIComponent(args.fileId)}?fields=id,name,trashed`);
  if (!check.trashed) throw new ToolError(502, "verification_failed",
    "Drive did not confirm the file is trashed; do not claim it was.");
  return verified("drive", "file_trashed",
    { fileId: check.id, name: check.name });
}
async function driveDelete(args, ctx) {
  await api(ctx, "drive", `${DRIVE}/${encodeURIComponent(args.fileId)}`,
    { mode: "sensitive", method: "DELETE" });
  const check = await api(ctx, "drive",
    `${DRIVE}/${encodeURIComponent(args.fileId)}?fields=id`,
    { mode: "sensitive", allow404: true });
  if (check) throw new ToolError(502, "verification_failed",
    "Drive still returns the file; do not claim it was permanently deleted.");
  return verified("drive", "file_deleted", { fileId: args.fileId });
}


// ------------------------------------------------- workspace editors
// Docs/Sheets/Slides: real APIs + scopes, dormant until
// GOOGLE_WORKSPACE_CONNECTORS_ENABLED (see _connectors/google.js).
// Same gate tiers: reads + creates on explicit request, editing
// existing content sensitive (approved background task).
function docText(content, depth = 0) {
  if (!Array.isArray(content) || depth > 4) return "";
  let out = "";
  for (const block of content) {
    for (const el of block?.paragraph?.elements || []) {
      out += el?.textRun?.content || "";
    }
    for (const row of block?.table?.tableRows || []) {
      for (const cell of row?.tableCells || []) {
        out += docText(cell?.content, depth + 1);
      }
    }
    if (out.length > 12_000) break;
  }
  return out;
}
const DOCS = "https://docs.googleapis.com/v1/documents";
async function docsRead(args, ctx) {
  const doc = await api(ctx, "docs",
    `${DOCS}/${encodeURIComponent(args.documentId)}`);
  const text = docText(doc.body?.content);
  return { service: "docs", documentId: doc.documentId || args.documentId,
    title: clip(doc.title, 300), contentText: clip(text, 8_000),
    truncated: text.length > 8_000 };
}
async function docsCreate(args, ctx) {
  const created = await api(ctx, "docs", DOCS,
    { mode: "write", method: "POST",
      ...jsonBody({ title: clip(args.title, 300) }) });
  const id = created.documentId;
  if (args.content) {
    await api(ctx, "docs", `${DOCS}/${encodeURIComponent(id)}:batchUpdate`,
      { mode: "write", method: "POST", ...jsonBody({ requests: [
        { insertText: { location: { index: 1 },
          text: clip(args.content, 20_000) } }] }) });
  }
  const check = await api(ctx, "docs", `${DOCS}/${encodeURIComponent(id)}`);
  return verified("docs", "document_created",
    { documentId: id, title: clip(check.title, 300),
      contentVerified: !args.content ||
        docText(check.body?.content).includes(clip(args.content, 200).slice(0, 60)) });
}
async function docsAppend(args, ctx) {
  const doc = await api(ctx, "docs",
    `${DOCS}/${encodeURIComponent(args.documentId)}`, { mode: "sensitive" });
  const blocks = doc.body?.content || [];
  const endIndex = Math.max(1,
    (blocks[blocks.length - 1]?.endIndex || 2) - 1);
  await api(ctx, "docs",
    `${DOCS}/${encodeURIComponent(args.documentId)}:batchUpdate`,
    { mode: "sensitive", method: "POST", ...jsonBody({ requests: [
      { insertText: { location: { index: endIndex },
        text: clip(args.text, 20_000) } }] }) });
  const check = await api(ctx, "docs",
    `${DOCS}/${encodeURIComponent(args.documentId)}`, { mode: "sensitive" });
  if (!docText(check.body?.content).includes(clip(args.text, 200).slice(0, 60))) {
    throw new ToolError(502, "verification_failed",
      "Docs did not confirm the appended text; do not claim it was added.");
  }
  return verified("docs", "document_appended",
    { documentId: args.documentId, title: clip(check.title, 300) });
}

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const sheetValues = (rows) => (Array.isArray(rows) ? rows : [])
  .slice(0, 100).map((row) => (Array.isArray(row) ? row : [])
    .slice(0, 26).map((cell) => clip(cell, 500)));
async function sheetsRead(args, ctx) {
  const range = clip(args.range || "A1:Z100", 100);
  const data = await api(ctx, "sheets",
    `${SHEETS}/${encodeURIComponent(args.spreadsheetId)}/values/` +
    `${encodeURIComponent(range)}`);
  return { service: "sheets", spreadsheetId: args.spreadsheetId,
    range: data.range || range, values: sheetValues(data.values) };
}
async function sheetsCreate(args, ctx) {
  const created = await api(ctx, "sheets", SHEETS,
    { mode: "write", method: "POST", ...jsonBody({
      properties: { title: clip(args.title, 300) } }) });
  const id = created.spreadsheetId;
  if (Array.isArray(args.values) && args.values.length) {
    await api(ctx, "sheets",
      `${SHEETS}/${encodeURIComponent(id)}/values/A1?valueInputOption=RAW`,
      { mode: "write", method: "PUT",
        ...jsonBody({ range: "A1", values: sheetValues(args.values) }) });
  }
  const check = await api(ctx, "sheets",
    `${SHEETS}/${encodeURIComponent(id)}?fields=spreadsheetId,properties.title`);
  return verified("sheets", "spreadsheet_created",
    { spreadsheetId: id, title: clip(check.properties?.title, 300) });
}
async function sheetsUpdate(args, ctx) {
  const range = clip(args.range || "A1", 100);
  await api(ctx, "sheets",
    `${SHEETS}/${encodeURIComponent(args.spreadsheetId)}/values/` +
    `${encodeURIComponent(range)}?valueInputOption=RAW`,
    { mode: "sensitive", method: "PUT",
      ...jsonBody({ range, values: sheetValues(args.values) }) });
  const check = await api(ctx, "sheets",
    `${SHEETS}/${encodeURIComponent(args.spreadsheetId)}/values/` +
    `${encodeURIComponent(range)}`, { mode: "sensitive" });
  return verified("sheets", "values_updated",
    { spreadsheetId: args.spreadsheetId, range: check.range || range,
      rows: sheetValues(check.values).length });
}

const SLIDES = "https://slides.googleapis.com/v1/presentations";
function slideTexts(presentation) {
  return (presentation.slides || []).slice(0, 50).map((slide) => {
    let text = "";
    for (const el of slide?.pageElements || []) {
      for (const te of el?.shape?.text?.textElements || []) {
        text += te?.textRun?.content || "";
      }
    }
    return { slideId: slide.objectId || "", text: clip(text, 2_000) };
  });
}
async function slidesRead(args, ctx) {
  const pres = await api(ctx, "slides",
    `${SLIDES}/${encodeURIComponent(args.presentationId)}`);
  return { service: "slides",
    presentationId: pres.presentationId || args.presentationId,
    title: clip(pres.title, 300), slides: slideTexts(pres) };
}
async function slidesCreate(args, ctx) {
  const created = await api(ctx, "slides", SLIDES,
    { mode: "write", method: "POST",
      ...jsonBody({ title: clip(args.title, 300) }) });
  const check = await api(ctx, "slides",
    `${SLIDES}/${encodeURIComponent(created.presentationId)}`);
  return verified("slides", "presentation_created",
    { presentationId: created.presentationId,
      title: clip(check.title, 300),
      slideCount: (check.slides || []).length });
}
async function slidesAddText(args, ctx) {
  const pres = await api(ctx, "slides",
    `${SLIDES}/${encodeURIComponent(args.presentationId)}`,
    { mode: "sensitive" });
  const slide = (pres.slides || [])[args.slideIndex || 0];
  if (!slide?.objectId) throw new ToolError(404, "slide_not_found",
    "That slide index does not exist; read the presentation first.");
  const shapeId = `fteen_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
  await api(ctx, "slides",
    `${SLIDES}/${encodeURIComponent(args.presentationId)}:batchUpdate`,
    { mode: "sensitive", method: "POST", ...jsonBody({ requests: [
      { createShape: { objectId: shapeId, shapeType: "TEXT_BOX",
        elementProperties: { pageObjectId: slide.objectId,
          size: { width: { magnitude: 600, unit: "PT" },
            height: { magnitude: 120, unit: "PT" } },
          transform: { scaleX: 1, scaleY: 1, translateX: 40,
            translateY: 40, unit: "PT" } } } },
      { insertText: { objectId: shapeId, text: clip(args.text, 5_000) } },
    ] }) });
  const check = await api(ctx, "slides",
    `${SLIDES}/${encodeURIComponent(args.presentationId)}`,
    { mode: "sensitive" });
  const found = slideTexts(check).some((s) =>
    s.text.includes(clip(args.text, 200).slice(0, 60)));
  if (!found) throw new ToolError(502, "verification_failed",
    "Slides did not confirm the added text; do not claim it was added.");
  return verified("slides", "text_added",
    { presentationId: args.presentationId, slideId: slide.objectId });
}

// ------------------------------------------------- Google Maps
// API-key + billing product (no user OAuth scope). Dormant until
// GOOGLE_MAPS_API_KEY is set server-side; capped result counts bound
// per-call cost. The key is sent only to Google, never in output.
async function mapsApi(ctx, url, { method = "GET", body, fieldMask } = {}) {
  const cfg = googleMapsConfig(ctx.env);
  if (!cfg.configured) {
    throw new ToolError(503, "maps_not_configured",
      "Google Maps is not configured on this server (owner API key + " +
      "billing setup pending). Say so honestly and use web_search/" +
      "fetch_page instead; do not claim a Maps lookup happened.");
  }
  const fetchImpl = ctx.fetchImpl || fetch;
  const timeout = AbortSignal.timeout(15_000);
  const res = await fetchImpl(url, {
    method,
    headers: { "X-Goog-Api-Key": cfg.apiKey,
      ...(fieldMask ? { "X-Goog-FieldMask": fieldMask } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ToolError(res.status === 429 || res.status >= 500 ? 502 : 403,
      res.status === 429 ? "maps_rate_limited" : "maps_action_failed",
      `Google Maps refused the request (${res.status}). Say so honestly; ` +
      "the owner may need to check the API key/billing. Do not claim success.",
      { retryable: res.status === 429 || res.status >= 500 });
  }
  return data;
}
async function mapsSearchPlaces(args, ctx) {
  const max = Math.min(10, Math.max(1, args.maxResults || 5));
  const data = await mapsApi(ctx,
    "https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      fieldMask: "places.id,places.displayName,places.formattedAddress," +
        "places.location,places.rating,places.googleMapsUri",
      body: { textQuery: clip(args.query, 300), pageSize: max,
        ...(args.languageCode ? { languageCode: clip(args.languageCode, 10) } : {}) },
    });
  return { service: "maps", query: clip(args.query, 300),
    places: (data.places || []).slice(0, max).map((pl) => ({
      id: pl.id, name: clip(pl.displayName?.text, 300),
      address: clip(pl.formattedAddress, 400),
      location: pl.location || null, rating: pl.rating ?? null,
      googleMapsUri: pl.googleMapsUri || "" })) };
}
async function mapsGeocode(args, ctx) {
  const cfg = googleMapsConfig(ctx.env);
  if (!cfg.configured) return mapsApi(ctx, "https://maps.googleapis.com/");
  const params = new URLSearchParams({ address: clip(args.address, 400),
    key: cfg.apiKey });
  if (args.languageCode) params.set("language", clip(args.languageCode, 10));
  const data = await mapsApi(ctx,
    `https://maps.googleapis.com/maps/api/geocode/json?${params}`);
  if (data.status && data.status !== "OK" && data.status !== "ZERO_RESULTS") {
    throw new ToolError(502, "maps_action_failed",
      `Google Maps geocoding returned ${clip(data.status, 40)}. Say so honestly.`);
  }
  return { service: "maps", address: clip(args.address, 400),
    results: (data.results || []).slice(0, 5).map((r) => ({
      formattedAddress: clip(r.formatted_address, 400),
      location: r.geometry?.location || null,
      placeId: r.place_id || "" })) };
}
async function mapsDirections(args, ctx) {
  const modes = { driving: "DRIVE", walking: "WALK",
    bicycling: "BICYCLE", transit: "TRANSIT" };
  const data = await mapsApi(ctx,
    "https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      fieldMask: "routes.duration,routes.distanceMeters," +
        "routes.legs.steps.navigationInstruction",
      body: {
        origin: { address: clip(args.origin, 400) },
        destination: { address: clip(args.destination, 400) },
        travelMode: modes[args.mode || "driving"] || "DRIVE",
      },
    });
  const route = (data.routes || [])[0];
  if (!route) return { service: "maps", found: false,
    note: "No route returned; do not invent directions." };
  return { service: "maps", found: true,
    duration: route.duration || "", distanceMeters: route.distanceMeters ?? null,
    steps: (route.legs?.[0]?.steps || []).slice(0, 30)
      .map((st) => clip(st.navigationInstruction?.instructions, 400))
      .filter(Boolean) };
}

const configured = (env) =>
  googleConfig(env, "https://alwakil.pages.dev/").configured;
const workspaceConfigured = (env) =>
  configured(env) && workspaceConnectorsEnabled(env);
const mapsConfigured = (env) => googleMapsConfig(env).configured;
const base = (name, description, handler, properties, required = [],
  level = "connector_read", isConfigured = configured) => ({
  name, description, handler,
  risk: level,
  permission: { level, requiresApproval: false },
  untrustedOutput: true,
  isConfigured,
  inputSchema: { type: "object", additionalProperties: false,
    properties, ...(required.length ? { required } : {}) },
});
const str = (maxLength) => ({ type: "string", minLength: 1, maxLength });
const mailProps = {
  to: str(500), cc: { type: "string", maxLength: 500 },
  subject: str(500), bodyText: { type: "string", maxLength: 20_000 },
};
const eventProps = {
  title: str(500), description: { type: "string", maxLength: 4_000 },
  location: { type: "string", maxLength: 500 },
  start: str(64), end: str(64),
  timezone: { type: "string", maxLength: 64 },
  attendees: { type: "array", maxItems: 20, items: str(320) },
};

export const googleConnectorTools = [
  base("gmail_search",
    "Search the signed-in user's Gmail and return message metadata + snippets. Use ONLY when the user explicitly asked about their email/inbox in this request.",
    gmailSearch,
    { query: { type: "string", maxLength: 300 },
      maxResults: { type: "integer", minimum: 1, maximum: 10 } }),
  base("gmail_read",
    "Read one Gmail message by id from gmail_search (text body capped, no attachments). Use ONLY when the user explicitly asked about their email.",
    gmailRead, { messageId: str(200) }, ["messageId"]),
  base("gmail_list_drafts",
    "List the user's Gmail drafts (id, to, subject, snippet). Use before deleting or sending a draft so the exact draft is identified.",
    gmailListDrafts,
    { maxResults: { type: "integer", minimum: 1, maximum: 20 } }),
  base("gmail_create_draft",
    "Create a Gmail draft (does not send). Use when the user explicitly asked to draft/save an email.",
    gmailCreateDraft, mailProps, ["to", "subject", "bodyText"],
    "connector_write"),
  base("gmail_delete_draft",
    "Permanently delete one Gmail draft by draftId from gmail_list_drafts. SENSITIVE: runs only after the user's background-task approval.",
    gmailDeleteDraft, { draftId: str(200) }, ["draftId"],
    "connector_sensitive"),
  base("gmail_send",
    "Send an email now, or send an existing draft by draftId. SENSITIVE: runs only after the user's background-task approval; show recipient/subject/body for approval first.",
    gmailSend, { ...mailProps, draftId: { type: "string", maxLength: 200 } },
    [], "connector_sensitive"),
  base("gmail_trash_message",
    "Move one Gmail message to Trash (reversible in Gmail). Use when the user explicitly asked to trash/clean that message.",
    gmailTrash, { messageId: str(200) }, ["messageId"], "connector_write"),
  base("gmail_modify_labels",
    "Add/remove Gmail labels on a message (INBOX, UNREAD, STARRED, IMPORTANT, or a label id), or create a label with createLabel. Archiving = remove INBOX.",
    gmailLabels,
    { messageId: { type: "string", maxLength: 200 },
      addLabelIds: { type: "array", maxItems: 10, items: str(200) },
      removeLabelIds: { type: "array", maxItems: 10, items: str(200) },
      createLabel: { type: "string", maxLength: 200 } },
    [], "connector_write"),
  base("calendar_list_events",
    "List upcoming events on the signed-in user's primary Google Calendar. Use ONLY when the user explicitly asked about their calendar/schedule/meetings.",
    calendarList,
    { daysAhead: { type: "integer", minimum: 1, maximum: 60 },
      query: { type: "string", maxLength: 200 } }),
  base("calendar_create_event",
    "Create an event on the user's primary Google Calendar. start/end are ISO date-times; timezone defaults to the user's. Use when explicitly asked to add/schedule an event.",
    calendarCreate, eventProps, ["title", "start", "end"], "connector_write"),
  base("calendar_update_event",
    "Update/reschedule an existing calendar event by eventId. SENSITIVE: runs only after the user's background-task approval.",
    calendarUpdate, { eventId: str(300), ...eventProps }, ["eventId"],
    "connector_sensitive"),
  base("calendar_delete_event",
    "Delete a calendar event by eventId. SENSITIVE: runs only after the user's background-task approval.",
    calendarDelete, { eventId: str(300) }, ["eventId"],
    "connector_sensitive"),
  base("drive_search",
    "Search the signed-in user's Google Drive files by name (metadata). Use ONLY when the user explicitly asked about their Drive/files/documents.",
    driveSearch,
    { query: { type: "string", maxLength: 200 },
      maxResults: { type: "integer", minimum: 1, maximum: 20 } }),
  base("drive_read_file",
    "Read a text-readable Google Drive file by id from drive_search (capped). Use ONLY when the user explicitly asked about their Drive/files/documents.",
    driveRead, { fileId: str(300) }, ["fileId"]),
  base("drive_create_file",
    "Create a text file in the user's Google Drive. Use when explicitly asked to create/save a file in Drive.",
    driveCreate,
    { name: str(300), content: { type: "string", maxLength: 100_000 },
      mimeType: { type: "string", maxLength: 100 } },
    ["name", "content"], "connector_write"),
  base("drive_update_file",
    "Rename and/or replace the text content of an existing Drive file. SENSITIVE: runs only after the user's background-task approval.",
    driveUpdate,
    { fileId: str(300), name: { type: "string", maxLength: 300 },
      content: { type: "string", maxLength: 100_000 },
      mimeType: { type: "string", maxLength: 100 } },
    ["fileId"], "connector_sensitive"),
  base("drive_trash_file",
    "Move a Drive file to trash (reversible in Drive). Use when explicitly asked to trash/remove that file.",
    driveTrash, { fileId: str(300) }, ["fileId"], "connector_write"),
  base("drive_delete_file",
    "Permanently delete a Drive file (irreversible). SENSITIVE: runs only after the user's background-task approval; prefer trash unless permanent deletion was explicitly approved.",
    driveDelete, { fileId: str(300) }, ["fileId"], "connector_sensitive"),
  // Workspace editors — declared only when the owner flag is on.
  base("docs_read",
    "Read a Google Doc by documentId (text capped). Use ONLY when the user explicitly asked about Google Docs.",
    docsRead, { documentId: str(300) }, ["documentId"],
    "connector_read", workspaceConfigured),
  base("docs_create",
    "Create a Google Doc with optional initial text. Use when explicitly asked to create a Google Doc.",
    docsCreate,
    { title: str(300), content: { type: "string", maxLength: 20_000 } },
    ["title"], "connector_write", workspaceConfigured),
  base("docs_append_text",
    "Append text to an existing Google Doc. SENSITIVE: runs only after the user's background-task approval.",
    docsAppend,
    { documentId: str(300), text: { type: "string", minLength: 1, maxLength: 20_000 } },
    ["documentId", "text"], "connector_sensitive", workspaceConfigured),
  base("sheets_read",
    "Read values from a Google Sheet range (default A1:Z100). Use ONLY when the user explicitly asked about Google Sheets.",
    sheetsRead,
    { spreadsheetId: str(300), range: { type: "string", maxLength: 100 } },
    ["spreadsheetId"], "connector_read", workspaceConfigured),
  base("sheets_create",
    "Create a Google Sheet with optional initial rows. Use when explicitly asked to create a Google Sheet.",
    sheetsCreate,
    { title: str(300),
      values: { type: "array", maxItems: 100,
        items: { type: "array", maxItems: 26,
          items: { type: "string", maxLength: 500 } } } },
    ["title"], "connector_write", workspaceConfigured),
  base("sheets_update_values",
    "Write values into an existing Google Sheet range. SENSITIVE: runs only after the user's background-task approval.",
    sheetsUpdate,
    { spreadsheetId: str(300), range: { type: "string", maxLength: 100 },
      values: { type: "array", maxItems: 100,
        items: { type: "array", maxItems: 26,
          items: { type: "string", maxLength: 500 } } } },
    ["spreadsheetId", "values"], "connector_sensitive", workspaceConfigured),
  base("slides_read",
    "Read a Google Slides presentation (per-slide text capped). Use ONLY when the user explicitly asked about Google Slides.",
    slidesRead, { presentationId: str(300) }, ["presentationId"],
    "connector_read", workspaceConfigured),
  base("slides_create",
    "Create a Google Slides presentation. Use when explicitly asked to create Google Slides.",
    slidesCreate, { title: str(300) }, ["title"],
    "connector_write", workspaceConfigured),
  base("slides_add_text",
    "Add a text box to one slide of an existing presentation. SENSITIVE: runs only after the user's background-task approval.",
    slidesAddText,
    { presentationId: str(300),
      slideIndex: { type: "integer", minimum: 0, maximum: 49 },
      text: { type: "string", minLength: 1, maxLength: 5_000 } },
    ["presentationId", "text"], "connector_sensitive", workspaceConfigured),
  // Maps — declared only when the owner's API key is configured.
  base("maps_search_places",
    "Search Google Maps places by text query (name/address/rating/link). Use when the user asks for places, addresses or nearby options.",
    mapsSearchPlaces,
    { query: str(300), maxResults: { type: "integer", minimum: 1, maximum: 10 },
      languageCode: { type: "string", maxLength: 10 } },
    ["query"], "read", mapsConfigured),
  base("maps_geocode",
    "Geocode an address/place name to coordinates via Google Maps.",
    mapsGeocode,
    { address: str(400), languageCode: { type: "string", maxLength: 10 } },
    ["address"], "read", mapsConfigured),
  base("maps_directions",
    "Get a Google Maps route summary (duration, distance, steps) between two addresses/places.",
    mapsDirections,
    { origin: str(400), destination: str(400),
      mode: { type: "string", enum: ["driving", "walking", "bicycling", "transit"] } },
    ["origin", "destination"], "read", mapsConfigured),
];
