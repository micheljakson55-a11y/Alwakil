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
import { envString } from "../_security/flags.js";

export function whatsappConfig(env) {
  const token = envString(env, "WHATSAPP_ACCESS_TOKEN");
  const phoneNumberId = envString(env, "WHATSAPP_PHONE_NUMBER_ID");
  const verifyToken = envString(env, "WHATSAPP_VERIFY_TOKEN");
  const appSecret = envString(env, "WHATSAPP_APP_SECRET");
  return {
    configured: Boolean(token && phoneNumberId && verifyToken && appSecret),
    token, phoneNumberId, verifyToken, appSecret,
    apiVersion: envString(env, "WHATSAPP_API_VERSION") || "v21.0",
  };
}

export function telegramConfig(env) {
  const token = envString(env, "TELEGRAM_BOT_TOKEN");
  const webhookSecret = envString(env, "TELEGRAM_WEBHOOK_SECRET");
  return { configured: Boolean(token && webhookSecret), token, webhookSecret };
}

// Public status only: booleans, never values or partial secrets.
export function publicMessagingConfig(env) {
  return {
    whatsapp: { enabled: whatsappConfig(env).configured, official: true },
    telegram: { enabled: telegramConfig(env).configured, official: true },
  };
}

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

const dormant = (service) => Object.assign(
  new Error(`${service}_not_configured`),
  { code: `${service}_not_configured` });
const approvalNeeded = () => Object.assign(
  new Error("approval_required"), { code: "approval_required" });

// Send paths exist but refuse until configured AND the caller passes
// a server-verified approval flag (never a model/client boolean).
export async function sendWhatsAppText(env, { to, text, approved } = {},
  fetchImpl = fetch) {
  const cfg = whatsappConfig(env);
  if (!cfg.configured) throw dormant("whatsapp");
  if (approved !== true) throw approvalNeeded();
  const res = await fetchImpl(
    `https://graph.facebook.com/${cfg.apiVersion}/${cfg.phoneNumberId}/messages`,
    { method: "POST",
      headers: { Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp",
        to: String(to || "").replace(/[^\d]/g, ""),
        type: "text", text: { body: String(text || "").slice(0, 4096) } }),
      signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw Object.assign(new Error("whatsapp_send_failed"),
    { code: "whatsapp_send_failed", status: res.status });
  const data = await res.json().catch(() => ({}));
  return { service: "whatsapp", messageId: data.messages?.[0]?.id || "" };
}

export async function sendTelegramText(env, { chatId, text, approved } = {},
  fetchImpl = fetch) {
  const cfg = telegramConfig(env);
  if (!cfg.configured) throw dormant("telegram");
  if (approved !== true) throw approvalNeeded();
  const res = await fetchImpl(
    `https://api.telegram.org/bot${cfg.token}/sendMessage`,
    { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId,
        text: String(text || "").slice(0, 4096) }),
      signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw Object.assign(new Error("telegram_send_failed"),
    { code: "telegram_send_failed", status: res.status });
  const data = await res.json().catch(() => ({}));
  return { service: "telegram",
    messageId: data.result?.message_id ?? "" };
}
