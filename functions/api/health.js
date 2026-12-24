// GET /api/health — public liveness + owner health summary.
//
// No token presented: minimal public { ok, service } for uptime
// monitors (no names, counts or flags). With a token presented
// ("Authorization: Bearer" or "x-fateen-owner-token") it serves the
// owner summary behind OWNER_DASHBOARD_TOKEN (server secret, min 32
// chars); unconfigured -> 503 owner_dashboard_not_configured, and
// /api/config reports ownerDashboard:false so the UI says so
// honestly. The token never appears in logs or responses.
import { checkRateLimit, errorResponse, jsonResponse } from "../_db.js";
import { envString } from "../_security/flags.js";
import { ownerDashboardConfigured, ownerHealthSummary } from "../_health.js";

async function timingSafeEqual(a, b) {
  // Hash first: comparison time must not leak token length.
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a || ""))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b || ""))),
  ]);
  const va = new Uint8Array(ha), vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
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
  const bearer = /^Bearer\s+(\S+)$/i
    .exec((request.headers.get("authorization") || "").trim())?.[1] || "";
  const presented = bearer ||
    (request.headers.get("x-fateen-owner-token") || "").trim();
  if (!presented) return jsonResponse({ ok: true, service: "fteen" });
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).host !== new URL(request.url).host) {
        return errorResponse(403, "origin_required",
          "Requests must come from the Fteen app.");
      }
    } catch { return errorResponse(403, "origin_required",
      "Requests must come from the Fteen app."); }
  }
  if (!ownerDashboardConfigured(env)) {
    return errorResponse(503, "owner_dashboard_not_configured",
      "Owner dashboard is not configured. Set OWNER_DASHBOARD_TOKEN (a long random secret, 32+ chars) in Cloudflare Pages variables and redeploy.");
  }
  const expected = envString(env, "OWNER_DASHBOARD_TOKEN");
  if (!(await timingSafeEqual(presented, expected))) {
    return errorResponse(401, "owner_unauthorized",
      "Owner token required.", { "WWW-Authenticate": "Bearer" });
  }
  return jsonResponse(await ownerHealthSummary(env));
}
