// WhatsApp (Meta Cloud API) + Telegram (Bot API) connector
// foundations. Official APIs only. Both are DORMANT until the owner
// configures them server-side; nothing here claims a connection,
// reads messages, or sends anything before that, and sending always
// additionally requires the user's explicit approval in chat.
//
// Owner setup (secrets entered directly in Cloudflare as Secret
// variables, never in chat): see docs/messaging-connectors-setup.md.
// - WhatsApp: WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID,
//   WHATSAPP_VERIFY_TOKEN, WHATSAPP_APP_SECRET (webhook signature).
// - Telegram: TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET.
//
// V6: webhook payloads are parsed into structured, capped events
// (message / status / callback) with conversation context, delivery
// statuses are first-class, the WhatsApp 24-hour customer window is
// modelled honestly (free-form text outside it is refused locally
// with a template hint instead of a doomed API call), send errors
// are structured (rate limit + retryAfter preserved), and an
// isolate-scoped dedupe guard absorbs webhook redeliveries. Webhook
// routes still only acknowledge: parsing never auto-replies, and a
// parsed event is untrusted third-party content, never instructions.
import { envString } from "../_security/flags.js";
import { defineIntegration } from "./framework.js";

const clip = (v, n) => String(v ?? "").slice(0, n);
const WA_FIELDS = [
  ["WHATSAPP_ACCESS_TOKEN", "token"],
  ["WHATSAPP_PHONE_NUMBER_ID", "phoneNumberId"],
  ["WHATSAPP_VERIFY_TOKEN", "verifyToken"],
  ["WHATSAPP_APP_SECRET", "appSecret"],
];
const TG_FIELDS = [
  ["TELEGRAM_BOT_TOKEN", "token"],
  ["TELEGRAM_WEBHOOK_SECRET", "webhookSecret"],
];

export function whatsappConfig(env) {
  const cfg = {};
  for (const [name, key] of WA_FIELDS) cfg[key] = envString(env, name);
  return {
    configured: WA_FIELDS.every(([, key]) => cfg[key]),
    ...cfg,
    missing: WA_FIELDS.filter(([, key]) => !cfg[key]).map(([name]) => name),
    apiVersion: envString(env, "WHATSAPP_API_VERSION") || "v21.0",
  };
}

export function telegramConfig(env) {
  const cfg = {};
  for (const [name, key] of TG_FIELDS) cfg[key] = envString(env, name);
  return { configured: TG_FIELDS.every(([, key]) => cfg[key]), ...cfg,
    missing: TG_FIELDS.filter(([, key]) => !cfg[key]).map(([name]) => name) };
}

// Public status only: booleans, never values or partial secrets.
// Shape is frozen for existing clients; richer status lives in
// messagingStatus() below.
export function publicMessagingConfig(env) {
  return {
    whatsapp: { enabled: whatsappConfig(env).configured, official: true },
    telegram: { enabled: telegramConfig(env).configured, official: true },
  };
}

// Richer secret-free status: which env NAMES are still missing,
// what the channel can/cannot do, and the approval/window rules.
// Never includes a value, a phone number id, or a bot username.
export function messagingStatus(env) {
  const wa = whatsappConfig(env);
  const tg = telegramConfig(env);
  return {
    whatsapp: {
      enabled: wa.configured, dormant: !wa.configured, official: true,
      missing: wa.missing, webhookPath: "/api/connectors/whatsapp",
      canReceive: wa.configured, canSend: wa.configured,
      sendRequiresApproval: true, autoReply: false,
      customerWindowHours: 24,
      ...(wa.configured ? {} : { reason: "not_configured" }),
    },
    telegram: {
      enabled: tg.configured, dormant: !tg.configured, official: true,
      missing: tg.missing, webhookPath: "/api/connectors/telegram",
      canReceive: tg.configured, canSend: tg.configured,
      sendRequiresApproval: true, autoReply: false,
      ...(tg.configured ? {} : { reason: "not_configured" }),
    },
  };
}

export const MESSAGING_INTEGRATIONS = Object.freeze([
  defineIntegration({
    id: "whatsapp", label: "WhatsApp", kind: "messaging",
    auth: { type: "bearer_token",
      envRefs: WA_FIELDS.map(([name]) => name) },
    capabilities: [
      { name: "whatsapp_receive", risk: "connector_read", readOnly: true },
      { name: "whatsapp_send", risk: "connector_sensitive",
        readOnly: false, requiresApproval: true },
    ],
    status: (env) => {
      const cfg = whatsappConfig(env);
      return { enabled: cfg.configured,
        missing: cfg.missing.map((m) => m.toLowerCase()) };
    },
  }),
  defineIntegration({
    id: "telegram", label: "Telegram", kind: "messaging",
    auth: { type: "bearer_token",
      envRefs: TG_FIELDS.map(([name]) => name) },
    capabilities: [
      { name: "telegram_receive", risk: "connector_read", readOnly: true },
      { name: "telegram_send", risk: "connector_sensitive",
        readOnly: false, requiresApproval: true },
    ],
    status: (env) => {
      const cfg = telegramConfig(env);
      return { enabled: cfg.configured,
        missing: cfg.missing.map((m) => m.toLowerCase()) };
    },
  }),
]);

function timingSafeEqual(a, b) {
  const x = new TextEncoder().encode(String(a || ""));
  const y = new TextEncoder().encode(String(b || ""));
  if (!x.length || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Meta webhook verification handshake (GET hub.challenge).
export function verifyWhatsAppHandshake(env, url) {
  const cfg = whatsappConfig(env);
  if (!cfg.configured) return null;
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");
  if (mode !== "subscribe" || !challenge ||
      !timingSafeEqual(token, cfg.verifyToken)) return null;
  return challenge;
}

// X-Hub-Signature-256: sha256=<hmac hex of raw body with app secret>.
export async function verifyWhatsAppSignature(env, rawBody, header) {
  const cfg = whatsappConfig(env);
  if (!cfg.configured || !header?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(cfg.appSecret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(rawBody));
  const hex = [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  return timingSafeEqual(header.slice(7), hex);
}

// Telegram sends the secret set via setWebhook in this header.
export function verifyTelegramWebhook(env, request) {
  const cfg = telegramConfig(env);
  if (!cfg.configured) return false;
  return timingSafeEqual(
    request.headers.get("x-telegram-bot-api-secret-token"),
    cfg.webhookSecret);
}

// ------------------------------------------------- webhook parsing
// Structured, capped events. Raw payloads are never forwarded whole:
// only the fields a router needs, text clipped, media reduced to
// type/id (no download, no URL), locations rounded to ~100m.
const epochSeconds = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
};

export function parseWhatsAppWebhook(payload) {
  const events = [];
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  for (const entry of entries.slice(0, 10)) {
    for (const change of (entry?.changes || []).slice(0, 10)) {
      const value = change?.value || {};
      const contacts = new Map((value.contacts || [])
        .map((c) => [String(c?.wa_id || ""), clip(c?.profile?.name, 120)]));
      for (const msg of (value.messages || []).slice(0, 50)) {
        const type = clip(msg?.type || "unknown", 40);
        events.push({
          service: "whatsapp", kind: "message",
          id: clip(msg?.id, 200), from: clip(msg?.from, 32),
          profileName: contacts.get(String(msg?.from || "")) || "",
          timestamp: epochSeconds(msg?.timestamp), type,
          ...(type === "text" ? { text: clip(msg?.text?.body, 4096) } : {}),
          ...(type === "button" ? { text: clip(msg?.button?.text, 500),
            payload: clip(msg?.button?.payload, 500) } : {}),
          ...(type === "interactive" ? {
            text: clip(msg?.interactive?.button_reply?.title ||
              msg?.interactive?.list_reply?.title, 500),
            payload: clip(msg?.interactive?.button_reply?.id ||
              msg?.interactive?.list_reply?.id, 500) } : {}),
          ...(msg?.context?.id ? { context: {
            quotedMessageId: clip(msg.context.id, 200),
            forwarded: msg.context.forwarded === true } } : {}),
          ...(msg?.location ? { location: {
            latitude: Math.round(Number(msg.location.latitude) * 1000) / 1000,
            longitude: Math.round(Number(msg.location.longitude) * 1000) / 1000,
            name: clip(msg.location.name, 200) } } : {}),
          untrusted: true,
        });
      }
      for (const st of (value.statuses || []).slice(0, 50)) {
        events.push({
          service: "whatsapp", kind: "status",
          id: clip(st?.id, 200), status: clip(st?.status, 40),
          recipientId: clip(st?.recipient_id, 32),
          timestamp: epochSeconds(st?.timestamp),
          ...(st?.conversation?.id ? { conversationId: clip(st.conversation.id, 200),
            conversationOrigin: clip(st.conversation.origin?.type, 60) } : {}),
          ...(Array.isArray(st?.errors) && st.errors.length ? {
            errors: st.errors.slice(0, 5).map((e) => ({
              code: e?.code ?? null, title: clip(e?.title, 200) })) } : {}),
        });
      }
    }
  }
  return { service: "whatsapp", events,
    messages: events.filter((e) => e.kind === "message").length,
    statuses: events.filter((e) => e.kind === "status").length };
}

export function parseTelegramUpdate(payload) {
  if (!payload || typeof payload !== "object") {
    return { service: "telegram", events: [], messages: 0, statuses: 0 };
  }
  const updateId = Number.isInteger(payload.update_id) ? payload.update_id : null;
  const kinds = [
    ["message", payload.message], ["edited_message", payload.edited_message],
    ["channel_post", payload.channel_post],
    ["edited_channel_post", payload.edited_channel_post],
  ];
  const events = [];
  for (const [kind, msg] of kinds) {
    if (!msg || typeof msg !== "object") continue;
    events.push({
      service: "telegram", kind: "message", updateKind: kind, updateId,
      id: msg.message_id ?? null,
      chat: { id: msg.chat?.id ?? null, type: clip(msg.chat?.type, 40),
        title: clip(msg.chat?.title, 200) },
      from: msg.from ? { id: msg.from.id ?? null,
        isBot: msg.from.is_bot === true,
        firstName: clip(msg.from.first_name, 120),
        username: clip(msg.from.username, 64) } : null,
      timestamp: epochSeconds(msg.date),
      ...(typeof msg.text === "string" ? { text: clip(msg.text, 4096) } : {}),
      ...(typeof msg.caption === "string" ? { caption: clip(msg.caption, 1024) } : {}),
      ...(msg.reply_to_message?.message_id !== undefined
        ? { replyToMessageId: msg.reply_to_message.message_id } : {}),
      ...(msg.message_thread_id !== undefined
        ? { messageThreadId: msg.message_thread_id } : {}),
      mediaType: msg.photo ? "photo" : msg.document ? "document"
        : msg.voice ? "voice" : msg.video ? "video" : null,
      untrusted: true,
    });
  }
  const cb = payload.callback_query;
  if (cb && typeof cb === "object") {
    events.push({
      service: "telegram", kind: "callback_query", updateId,
      id: clip(cb.id, 200),
      chat: { id: cb.message?.chat?.id ?? null,
        type: clip(cb.message?.chat?.type, 40) },
      messageId: cb.message?.message_id ?? null,
      from: cb.from ? { id: cb.from.id ?? null,
        username: clip(cb.from.username, 64) } : null,
      data: clip(cb.data, 500), untrusted: true,
    });
  }
  return { service: "telegram", updateId, events,
    messages: events.filter((e) => e.kind === "message").length,
    statuses: 0 };
}

// WhatsApp free-form messaging is allowed only inside the 24-hour
// customer service window opened by the user's last inbound
// message; outside it Meta requires an approved template.
export function whatsappWindowStatus(lastInboundAt, now = Date.now()) {
  const last = typeof lastInboundAt === "number" ? lastInboundAt
    : Date.parse(String(lastInboundAt || ""));
  if (!Number.isFinite(last) || last <= 0) {
    return { open: false, known: false, expiresAt: null,
      reason: "no_inbound_message_known" };
  }
  const expiresAt = last + 24 * 60 * 60 * 1000;
  return { open: now < expiresAt, known: true,
    expiresAt: new Date(expiresAt).toISOString(),
    msRemaining: Math.max(0, expiresAt - now),
    ...(now < expiresAt ? {} : { reason: "window_expired_template_required" }) };
}

// Isolate-scoped webhook dedupe: absorbs Meta/Telegram redelivery
// within one isolate. Honestly not durable across isolates/restarts
// — a durable store is a later wiring decision.
export function createWebhookDedupe({ ttlMs = 10 * 60 * 1000, max = 1000 } = {}) {
  const seen = new Map(); // key -> expiry epoch ms
  const prune = (now) => {
    for (const [key, exp] of seen) if (exp <= now) seen.delete(key);
    while (seen.size > max) seen.delete(seen.keys().next().value);
  };
  return {
    // Returns true when this event id was already seen (duplicate).
    checkAndMark(service, eventId, now = Date.now()) {
      if (!eventId) return false;
      prune(now);
      const key = `${service}:${eventId}`;
      if (seen.has(key)) return true;
      seen.set(key, now + ttlMs);
      return false;
    },
    get size() { return seen.size; },
    note: "isolate-scoped: resets on restart, not shared across isolates",
  };
}

// Stable dedupe key for one parsed event. WhatsApp statuses share
// the message id, so status is part of the key (sent/delivered/read
// are distinct events); Telegram dedupes on update_id.
export function webhookEventKey(event) {
  if (!event || typeof event !== "object") return "";
  if (event.service === "telegram") {
    return event.updateId !== null && event.updateId !== undefined
      ? `update:${event.updateId}`
      : event.id !== null && event.id !== undefined
        ? `${event.kind}:${event.chat?.id ?? ""}:${event.id}` : "";
  }
  if (!event.id) return "";
  return event.kind === "status"
    ? `status:${event.id}:${event.status || ""}`
    : `${event.kind}:${event.id}`;
}

// Acknowledge a parsed webhook: dedupe redeliveries and report
// COUNTS ONLY. Never auto-replies, never sends, and never echoes
// message text, sender ids, or profile names back in the ack —
// parsed events stay server-side untrusted data for a later,
// separately approved routing step.
export function acknowledgeParsedWebhook(parsed, dedupe) {
  const events = Array.isArray(parsed?.events) ? parsed.events : [];
  let duplicates = 0;
  for (const event of events) {
    const key = webhookEventKey(event);
    if (key && dedupe?.checkAndMark(parsed.service, key)) duplicates += 1;
  }
  return {
    ok: true,
    received: true,
    service: parsed?.service || "unknown",
    events: events.length,
    messages: parsed?.messages || 0,
    statuses: parsed?.statuses || 0,
    duplicates,
    duplicate: events.length > 0 && duplicates === events.length,
    autoReply: false,
  };
}

// Trusted messaging context (server-issued only, like the Google
// connector context): binds one approved send to one recipient.
// Model/client fields can never create it; malformed -> null.
export function normalizeMessagingContext(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!["whatsapp", "telegram"].includes(value.service)) return null;
  if (typeof value.userId !== "string" || !value.userId ||
      value.userId.length > 200) return null;
  const recipient = value.service === "whatsapp"
    ? String(value.recipient || "").replace(/[^\d]/g, "")
    : String(value.recipient ?? "");
  if (!recipient || recipient.length > 64) return null;
  const actions = Array.isArray(value.approvedActions)
    ? [...new Set(value.approvedActions.filter((a) => a === "send"))] : [];
  if (!actions.length) return null;
  return Object.freeze({ service: value.service, userId: value.userId,
    recipient, approvedActions: Object.freeze(actions) });
}

const dormant = (service) => Object.assign(
  new Error(`${service}_not_configured`),
  { code: `${service}_not_configured` });
const approvalNeeded = () => Object.assign(
  new Error("approval_required"), { code: "approval_required" });
const invalid = (code) => Object.assign(new Error(code), { code });

// Approval is either the legacy server-verified boolean or a
// normalized context bound to this exact service + recipient.
function assertSendApproved(service, recipient, { approved, context }) {
  if (approved === true) return;
  const ctx = normalizeMessagingContext(context);
  if (ctx && ctx.service === service &&
      ctx.recipient === String(recipient) &&
      ctx.approvedActions.includes("send")) return;
  throw approvalNeeded();
}

// Send paths exist but refuse until configured AND approved.
export async function sendWhatsAppText(env,
  { to, text, approved, context, lastInboundAt } = {},
  fetchImpl = fetch) {
  const cfg = whatsappConfig(env);
  if (!cfg.configured) throw dormant("whatsapp");
  const recipient = String(to || "").replace(/[^\d]/g, "");
  assertSendApproved("whatsapp", recipient, { approved, context });
  if (!/^\d{7,15}$/.test(recipient)) throw invalid("invalid_recipient");
  const body = clip(text, 4096);
  if (!body.trim()) throw invalid("empty_text");
  if (lastInboundAt !== undefined) {
    const window = whatsappWindowStatus(lastInboundAt);
    if (!window.open) {
      throw Object.assign(new Error("whatsapp_window_closed"), {
        code: "whatsapp_window_closed", window,
        hint: "Outside the 24-hour customer window Meta requires an approved template message; free-form text was not sent." });
    }
  }
  const res = await fetchImpl(
    `https://graph.facebook.com/${cfg.apiVersion}/${cfg.phoneNumberId}/messages`,
    { method: "POST",
      headers: { Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp",
        to: recipient, type: "text", text: { body } }),
      signal: AbortSignal.timeout(15_000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const metaCode = data?.error?.code ?? null;
    const rateLimited = res.status === 429 ||
      [130429, 131056, 80007].includes(metaCode);
    throw Object.assign(new Error("whatsapp_send_failed"), {
      code: rateLimited ? "whatsapp_rate_limited" : "whatsapp_send_failed",
      status: res.status, metaCode, retryable: rateLimited || res.status >= 500,
      detail: clip(data?.error?.message, 300) });
  }
  return { service: "whatsapp", messageId: data.messages?.[0]?.id || "",
    recipient, verified: Boolean(data.messages?.[0]?.id) };
}

export async function sendTelegramText(env,
  { chatId, text, approved, context } = {},
  fetchImpl = fetch) {
  const cfg = telegramConfig(env);
  if (!cfg.configured) throw dormant("telegram");
  assertSendApproved("telegram", chatId, { approved, context });
  if (chatId === undefined || chatId === null || String(chatId).length > 64) {
    throw invalid("invalid_recipient");
  }
  const body = clip(text, 4096);
  if (!body.trim()) throw invalid("empty_text");
  const res = await fetchImpl(
    `https://api.telegram.org/bot${cfg.token}/sendMessage`,
    { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: body }),
      signal: AbortSignal.timeout(15_000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    const retryAfter = Number(data?.parameters?.retry_after);
    const rateLimited = res.status === 429 || data?.error_code === 429;
    throw Object.assign(new Error("telegram_send_failed"), {
      code: rateLimited ? "telegram_rate_limited" : "telegram_send_failed",
      status: res.status, retryable: rateLimited || res.status >= 500,
      ...(Number.isFinite(retryAfter) && retryAfter > 0
        ? { retryAfterSeconds: retryAfter } : {}),
      detail: clip(data?.description, 300) });
  }
  return { service: "telegram",
    messageId: data.result?.message_id ?? "",
    chatId, verified: data.result?.message_id !== undefined };
}
