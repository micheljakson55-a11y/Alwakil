// /api/billing — points balance, plans and checkout (dormant until
// the owner configures a payment provider; see docs/subscriptions.md).
//   GET  -> { plan, points, costs, entitlements, subscription,
//             signedIn, checkout, premiumModels }
//   POST { action:"checkout", provider:"paddle"|"lemon"|"moyasar"|"tap" }
//        -> { url } | 401 sign_in_required | 503 checkout_not_configured
// Identity is server-derived (verified account JWT or signed guest
// session); a userId in the body is never trusted.
import { errorResponse, jsonResponse, originCheck } from "../_security/flags.js";
import { sessionFromRequest } from "../_security/session.js";
import { verifySupabaseUser, bearerToken } from "../_security/supabase.js";
import {
  billingIdentity, billingStatus, checkoutUrl, PLANS,
} from "../_billing/subscriptions.js";

export async function onRequest({ request, env }) {
  const originError = originCheck(request, env);
  if (originError) return originError;
  const session = await sessionFromRequest(request, env).catch(() => null);
  const identity = await billingIdentity(env, request, session);

  if (request.method === "GET" || request.method === "HEAD") {
    const status = await billingStatus(env, identity);
    return jsonResponse({
      ...status,
      plans: {
        free: { pointsPerDay: PLANS.free.pointsPerDay, priceSar: 0, priceUsd: 0 },
        pro: {
          pointsPerMonth: PLANS.pro.pointsPerMonth,
          dailyCap: PLANS.pro.dailyCap,
          priceSar: PLANS.pro.priceSar,
          priceUsd: PLANS.pro.priceUsd,
        },
      },
    });
  }

  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Only GET and POST are supported.",
      { Allow: "GET, HEAD, POST" });
  }

  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  if (body?.action !== "checkout") {
    return errorResponse(400, "invalid_request", 'Unknown action. Use "checkout".');
  }
  // Subscriptions belong to an account, never a guest device id.
  const user = await verifySupabaseUser(env, bearerToken(request)).catch(() => null);
  if (!user?.id) {
    return errorResponse(401, "sign_in_required",
      "Sign in first so your subscription follows your account.");
  }
  const provider = typeof body.provider === "string" ? body.provider : "paddle";
  const url = checkoutUrl(env, provider, { userId: user.id, email: user.email || "" });
  if (!url) {
    return errorResponse(503, "checkout_not_configured",
      "Paid plans are not open yet. No payment was taken.");
  }
  return jsonResponse({ url, provider });
}
