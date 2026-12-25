// Shared payment-webhook receiver. Verifies over the RAW body,
// normalizes, and applies the entitlement change exactly once.
// Unconfigured providers refuse (503) — nothing is granted.
import { errorResponse, jsonResponse } from "../../../_security/flags.js";
import {
  applyWebhookEvent, normalizeWebhookEvent, verifyWebhook,
} from "../../../_billing/subscriptions.js";

export function webhookHandler(providerId) {
  return async function onRequest({ request, env }) {
    if (request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Only POST is supported.",
        { Allow: "POST" });
    }
    const raw = await request.text().catch(() => "");
    if (!raw || raw.length > 262_144) {
      return errorResponse(400, "invalid_webhook", "Invalid webhook body.");
    }
    const valid = await verifyWebhook(env, providerId, raw, request.headers);
    if (!valid) {
      return errorResponse(401, "invalid_signature", "Webhook signature verification failed.");
    }
    let body;
    try { body = JSON.parse(raw); } catch {
      return errorResponse(400, "invalid_webhook", "Webhook body must be JSON.");
    }
    const event = normalizeWebhookEvent(providerId, body);
    if (!event) return jsonResponse({ ok: true, ignored: true });
    const result = await applyWebhookEvent(env, providerId, event);
    if (!result.ok) {
      return errorResponse(503, "billing_unavailable", "Billing storage is unavailable. Retry.");
    }
    return jsonResponse({ ok: true, deduped: Boolean(result.deduped) });
  };
}
