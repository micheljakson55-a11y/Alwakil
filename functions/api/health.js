// GET /api/health — owner-only health summary.
//
// Auth: OWNER_DASHBOARD_TOKEN (server secret, min 24 chars) sent as
// "Authorization: Bearer <token>" or "x-fateen-owner-token". Without
// the secret configured the endpoint is dormant: 503
// owner_dashboard_not_configured, and /api/config reports
// ownerDashboard:false so the UI can say so honestly. The token is
// never stored by the app beyond the browser session the owner
// typed it in, and never appears in logs or responses.
import { checkRateLimit, errorResponse, jsonResponse } from "../_db.js";
import { envString } from "../_security/flags.js";
import { ownerDashboardConfigured, ownerHealthSummary } from "../_health.js";

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function onRequest({ request, env }) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(405, "method_not_allowed", "Only GET is supported.",
      { Allow: "GET, HEAD" });
  }
  const rate = checkRateLimit(request, "owner-health",
    { max: 30, windowMs: 60_000 });
  if (!rate.allowed) {
    return errorResponse(429, "rate_limited", "Too many requests.",
      { "Retry-After": String(rate.retryAfterSeconds) });
  }
  if (!ownerDashboardConfigured(env)) {
    return errorResponse(503, "owner_dashboard_not_configured",
      "Owner dashboard is not configured. Set OWNER_DASHBOARD_TOKEN (a long random secret) in Cloudflare Pages variables and redeploy.");
  }
  const expected = envString(env, "OWNER_DASHBOARD_TOKEN");
  const bearer = /^Bearer\s+(\S+)$/i
    .exec((request.headers.get("authorization") || "").trim())?.[1] || "";
  const presented = bearer ||
    (request.headers.get("x-fateen-owner-token") || "").trim();
  if (!timingSafeEqual(presented, expected)) {
    return errorResponse(401, "owner_unauthorized",
      "Owner token required.");
  }
  return jsonResponse(await ownerHealthSummary(env));
}
