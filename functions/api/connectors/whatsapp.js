// /api/connectors/whatsapp — official Meta Cloud API webhook.
// Dormant (503) until the owner configures it. GET = Meta verify
// handshake; POST = signature-verified event intake. Verified
// events are parsed + deduped and acknowledged with counts only;
// no auto-reply or sending happens here, and message text/sender
// ids are never echoed in the ack.
import { errorResponse, jsonResponse } from "../../_security/flags.js";
import {
  acknowledgeParsedWebhook, createWebhookDedupe, parseWhatsAppWebhook,
  verifyWhatsAppHandshake, verifyWhatsAppSignature, whatsappConfig,
} from "../../_connectors/messaging.js";

// Isolate-scoped redelivery guard (honestly not durable across
// isolates; safe because ack has no side effects to duplicate).
const dedupe = createWebhookDedupe();

export async function handleWhatsAppWebhook({ request, env }, dedupeImpl = dedupe) {
  if (!whatsappConfig(env).configured) {
    return errorResponse(503, "whatsapp_not_configured",
      "WhatsApp is not configured yet. Nothing is connected.");
  }
  if (request.method === "GET") {
    const challenge = verifyWhatsAppHandshake(env, new URL(request.url));
    if (challenge === null) {
      return errorResponse(403, "webhook_verify_failed", "Verification failed.");
    }
    return new Response(challenge,
      { status: 200, headers: { "Content-Type": "text/plain" } });
  }
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "GET or POST only.");
  }
  const raw = await request.text();
  if (raw.length > 256_000) {
    return errorResponse(413, "payload_too_large", "Payload too large.");
  }
  const ok = await verifyWhatsAppSignature(
    env, raw, request.headers.get("x-hub-signature-256"));
  if (!ok) return errorResponse(403, "webhook_signature_failed",
    "Signature verification failed.");
  let payload = null;
  try { payload = JSON.parse(raw); } catch { payload = null; }
  if (!payload || typeof payload !== "object") {
    // Verified sender, unparseable body: ack so Meta stops
    // redelivering something that can never become an event.
    return jsonResponse({ ok: true, received: false,
      service: "whatsapp", events: 0, duplicates: 0, autoReply: false });
  }
  return jsonResponse(
    acknowledgeParsedWebhook(parseWhatsAppWebhook(payload), dedupeImpl));
}

export function onRequest(context) { return handleWhatsAppWebhook(context); }
