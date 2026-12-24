// /api/connectors/whatsapp — official Meta Cloud API webhook.
// Dormant (503) until the owner configures it. GET = Meta verify
// handshake; POST = signature-verified event intake. Events are
// acknowledged only; no auto-reply or sending happens here.
import { errorResponse, jsonResponse } from "../../_security/flags.js";
import {
  verifyWhatsAppHandshake, verifyWhatsAppSignature, whatsappConfig,
} from "../../_connectors/messaging.js";

export async function handleWhatsAppWebhook({ request, env }) {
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
  // Verified event: acknowledge. Routing into chat/tasks is a later,
  // separately approved step; never auto-send from a webhook.
  return jsonResponse({ ok: true, received: true });
}

export function onRequest(context) { return handleWhatsAppWebhook(context); }
