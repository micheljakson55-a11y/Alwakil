// /api/connectors/telegram — official Telegram Bot API webhook.
// Dormant (503) until the owner configures it. POST only, verified
// by the secret-token header set via setWebhook. Events are
// acknowledged only; no auto-reply or sending happens here.
import { errorResponse, jsonResponse } from "../../_security/flags.js";
import {
  telegramConfig, verifyTelegramWebhook,
} from "../../_connectors/messaging.js";

export async function handleTelegramWebhook({ request, env }) {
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
  return jsonResponse({ ok: true, received: true });
}

export function onRequest(context) { return handleTelegramWebhook(context); }
