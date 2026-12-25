// POST /api/session — issue a signed guest session cookie.
//
// Body: { "turnstileToken": "...", "guestId": "guest-<uuid>" }
// guestId binds the signed cookie to that device's tasks/memories;
// REQUIRE_SESSION routes reject any other guestId with that cookie.
// - Needs SESSION_SECRET; without it answers 503 session_not_configured
//   (and the app keeps working without sessions, as before).
// - When TURNSTILE_SECRET_KEY is set, the token must pass Cloudflare's
//   siteverify, otherwise 403 turnstile_failed.
// - Success: 200 { ok: true, expiresAt } + Set-Cookie fateen_sid
//   (HttpOnly, Secure, SameSite=Strict, Path=/api, 7 days).

import {
  clientIp, envString, errorResponse, jsonResponse, originCheck,
} from "../_security/flags.js";
import {
  newSessionPayload, sessionCookieHeader, sessionFromRequest, sessionSecret,
  signSessionToken, verifyTurnstile,
} from "../_security/session.js";
import { isValidGuestId } from "../_db.js";

// Small in-memory throttle per isolate (best effort): session minting
// is cheap but should not be hammered.
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 10;
const buckets = new Map();
function throttled(ip, now = Date.now()) {
  let b = buckets.get(ip);
  if (!b || now - b.start >= WINDOW_MS) {
    if (!b && buckets.size >= 10_000) buckets.delete(buckets.keys().next().value);
    b = { start: now, count: 0 };
    buckets.set(ip, b);
  }
  b.count += 1;
  return b.count > MAX_PER_WINDOW;
}

export async function onRequest({ request, env }) {
  const originError = originCheck(request, env);
  if (originError) return originError;
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Only POST is supported.", { Allow: "POST" });
  }
  const secret = sessionSecret(env);
  if (!secret) {
    return errorResponse(503, "session_not_configured", "Guest sessions are not configured on the server.");
  }
  const ip = clientIp(request);
  if (throttled(ip)) {
    return errorResponse(429, "rate_limited", "Too many requests. Please wait a moment and try again.", {
      "Retry-After": "60",
    });
  }

  let body = {};
  try {
    const raw = await request.text();
    if (raw.length > 8_192) return errorResponse(413, "payload_too_large", "Request body is too large.");
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return errorResponse(400, "invalid_request", "Request body must be valid JSON.");
  }

  // A still-valid signed cookie is already proof this browser passed
  // Turnstile when it was issued. Renewing/rebinding it must not demand
  // a fresh challenge: intermittent Turnstile failures after a working
  // reply were surfacing as "session expired" on the next message.
  // Origin + throttle above still apply; an absent/expired/forged
  // cookie gets no exemption.
  const existing = await sessionFromRequest(request, env);
  const requestedGid = body.guestId ?? null;
  if (requestedGid !== null && !isValidGuestId(requestedGid)) {
    return errorResponse(400, "invalid_request", '"guestId" is not a valid guest id.');
  }
  // Exemption only for renewing the SAME identity. Rebinding to a
  // different guest (or first-binding an unbound cookie) mints a new
  // points/fairness identity, so it needs a fresh Turnstile.
  const sameIdentity = existing && (!requestedGid || requestedGid === existing.gid);
  const turnstileSecret = envString(env, "TURNSTILE_SECRET_KEY");
  if (turnstileSecret && !sameIdentity) {
    const result = await verifyTurnstile({
      secret: turnstileSecret,
      token: body?.turnstileToken,
      ip,
    });
    if (!result.success) {
      return errorResponse(403, "turnstile_failed", "Human verification failed. Please refresh and try again.");
    }
  }

  const gid = requestedGid;
  // Renewal keeps the same sid (stable daily-quota identity) and gid
  // when the presented cookie is still valid for the same guest.
  const payload = newSessionPayload(Date.now(), {
    gid: gid || existing?.gid,
    sid: existing && (!gid || !existing.gid || existing.gid === gid) ? existing.sid : undefined,
  });
  const token = await signSessionToken(secret, payload);
  return jsonResponse(
    { ok: true, expiresAt: new Date(payload.exp * 1000).toISOString() },
    200,
    { "Set-Cookie": sessionCookieHeader(token, request) }
  );
}
