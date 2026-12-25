// /api/connectors/telegram — official Telegram Bot API webhook.
// Dormant (503) until the owner configures it. POST only, verified
// by the secret-token header set via setWebhook. Verified updates
// are parsed + deduped (by update_id) and acknowledged with counts
// only; no auto-reply or sending happens here, and message text /
// chat ids are never echoed in the ack.
import { errorResponse, jsonResponse } from "../../_security/flags.js";
import {
  acknowledgeParsedWebhook, createWebhookDedupe, parseTelegramUpdate,
  telegramConfig, verifyTelegramWebhook,
} from "../../_connectors/messaging.js";

// Isolate-scoped redelivery guard (honestly not durable across
// isolates; safe because ack has no side effects to duplicate).
const dedupe = createWebhookDedupe();

export async function handleTelegramWebhook({ request, env }, dedupeImpl = dedupe) {
  if (!telegramConfig(env).configured) {
    return errorResponse(503, "telegram_not_configured",
      "Telegram is not configured yet. Nothing is connected.");
  }
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "POST only.");
  }
  if (!verifyTelegramWebhook(env, request)) {
    return errorResponse(403, "webhook_verify_failed", "Verification failed.");
  }
  const raw = await request.text();
  if (raw.length > 256_000) {
    return errorResponse(413, "payload_too_large", "Payload too large.");
  }
  let payload = null;
  try { payload = JSON.parse(raw); } catch { payload = null; }
  if (!payload || typeof payload !== "object") {
    return jsonResponse({ ok: true, received: false,
      service: "telegram", events: 0, duplicates: 0, autoReply: false });
  }
  return jsonResponse(
    acknowledgeParsedWebhook(parseTelegramUpdate(payload), dedupeImpl));
}

export function onRequest(context) { return handleTelegramWebhook(context); }
