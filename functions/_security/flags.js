// Env feature flags for the Phase 1 hardening. Every flag is OFF unless
// the owner sets it in Cloudflare Pages -> Settings -> Variables, so a
// deploy of this code changes nothing until a flag is turned on.
//
//   REQUIRE_SESSION=1  /api/chat needs a signed guest session cookie
//   STRICT_ORIGIN=1    /api/chat refuses requests without an Origin header
//   DEBUG_TASKS=1      responses keep internal task metadata (debug only)
//   LOG_CHAT=0         turns the one-line JSON request log off (on by default;
//                      logs are only kept if Workers Logs is enabled)

export function flagOn(env, name) {
  const raw = env?.[name];
  if (raw === true) return true;
  if (raw === undefined || raw === null) return false;
  return /^(1|true|yes|on)$/i.test(String(raw).trim());
}

export function flagOff(env, name) {
  const raw = env?.[name];
  if (raw === false) return true;
  if (raw === undefined || raw === null) return false;
  return /^(0|false|no|off)$/i.test(String(raw).trim());
}

// Non-empty secret/string env value, trimmed (dashboard pastes often
// carry whitespace or quotes).
export function envString(env, name) {
  const raw = env?.[name];
  if (raw === undefined || raw === null) return "";
  return String(raw).trim().replace(/^["']|["']$/g, "").trim();
}

export function envInt(env, name, fallback, min, max) {
  const n = Number(env?.[name]);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function clientIp(request) {
  // cf-connecting-ip is set by Cloudflare at the edge and cannot be
  // spoofed when the request really passes through Cloudflare. The
  // fallbacks only matter for local development.
  return (
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

export const SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Robots-Tag": "noindex",
  "Cache-Control": "no-store",
};

export function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

export function errorResponse(status, code, message, extraHeaders = {}) {
  return jsonResponse({ error: { code, message } }, status, extraHeaders);
}

// Origin policy shared by every /api endpoint.
//  - A present Origin must match this deployment's origin.
//  - With STRICT_ORIGIN=1 a missing Origin is refused too (browsers always
//    send Origin on POST, so only scripts/curl are affected).
// Returns null when allowed, or an error Response.
export function originCheck(request, env) {
  const origin = request.headers.get("origin");
  if (!origin) {
    if (flagOn(env, "STRICT_ORIGIN") && request.method !== "GET" && request.method !== "HEAD") {
      return errorResponse(403, "origin_required", "Requests must come from the Fteen app.");
    }
    return null;
  }
  let same = false;
  try {
    same = new URL(origin).origin === new URL(request.url).origin;
  } catch {
    same = false;
  }
  return same
    ? null
    : errorResponse(403, "cross_origin_forbidden", "Cross-origin requests are not allowed.");
}
