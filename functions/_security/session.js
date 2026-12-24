// Signed guest sessions + Cloudflare Turnstile verification.
//
// A guest session is an HMAC-SHA256 signed cookie (SESSION_SECRET):
//   fateen_sid = base64url(JSON {v,sid,iat,exp}) "." base64url(sig)
// It carries no personal data: sid is a random id used only for the
// per-session daily quota, and gid (when present) binds the cookie to
// the device guestId whose tasks/memories it may access. POST
// /api/session issues it, after a
// successful Turnstile check when TURNSTILE_SECRET_KEY is set.
// /api/chat requires it only when REQUIRE_SESSION=1.

import { envString } from "./flags.js";

export const SESSION_COOKIE = "fateen_sid";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const DOMAIN = "fateen-guest-session-v1";
const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(text) {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error("bad base64url");
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw", enc.encode(`${DOMAIN}:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]
  );
}

export function sessionSecret(env) {
  // Dedicated secret preferred; domain-separated derivation from an
  // existing server secret keeps signed sessions working before the
  // owner sets SESSION_SECRET. Setting it rotates all sessions.
  return envString(env, "SESSION_SECRET") || envString(env, "FATEEN_BACKGROUND_TOKEN") ||
    envString(env, "GEMINI_API_KEY");
}
export function previousSessionSecret(env) {
  return envString(env, "SESSION_SECRET_PREVIOUS");
}

export async function signSessionToken(secret, payload) {
  const body = enc.encode(JSON.stringify(payload));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), body));
  return `${b64url(body)}.${b64url(sig)}`;
}

// Returns the payload when the token is authentic and unexpired, else null.
export async function verifySessionToken(secret, token, now = Date.now()) {
  if (!secret || typeof token !== "string" || token.length > 1024) return null;
  const dot = token.indexOf(".");
  if (dot < 1) return null;
  try {
    const body = unb64url(token.slice(0, dot));
    const sig = unb64url(token.slice(dot + 1));
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), sig, body);
    if (!ok) return null;
    const payload = JSON.parse(dec.decode(body));
    if (!payload || payload.v !== 1 || typeof payload.sid !== "string" || !payload.sid) return null;
    if (payload.gid !== undefined &&
        (typeof payload.gid !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(payload.gid))) return null;
    if (typeof payload.exp !== "number" || payload.exp * 1000 <= now) return null;
    return payload;
  } catch {
    return null;
  }
}

export function newSessionPayload(now = Date.now(), { gid, sid } = {}) {
  const iat = Math.floor(now / 1000);
  const payload = { v: 1, sid: sid || crypto.randomUUID(), iat, exp: iat + SESSION_TTL_SECONDS };
  if (gid) payload.gid = gid;
  return payload;
}

export function readCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

export function sessionCookieHeader(token, request) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; Path=/api; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; SameSite=Strict${secure}`;
}

// The verified session for this request, or null (no secret, no
// cookie, bad signature, or expired).
export async function sessionFromRequest(request, env) {
  const secret = sessionSecret(env);
  if (!secret) return null;
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  return (await verifySessionToken(secret, token)) ||
    (previousSessionSecret(env) ? verifySessionToken(previousSessionSecret(env), token) : null);
}

// Cloudflare Turnstile server-side check. Never throws: returns
// { success, codes }. The secret is only sent to Cloudflare.
export async function verifyTurnstile({ secret, token, ip, fetchImpl, timeoutMs = 8_000 }) {
  if (typeof token !== "string" || !token || token.length > 2048) {
    return { success: false, codes: ["missing-input-response"] };
  }
  const form = new FormData();
  form.append("secret", secret);
  form.append("response", token);
  if (ip && ip !== "unknown") form.append("remoteip", ip);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await (fetchImpl || fetch)(TURNSTILE_VERIFY_URL, {
      method: "POST",
      body: form,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => null);
    return {
      success: Boolean(res.ok && data && data.success === true),
      codes: Array.isArray(data?.["error-codes"]) ? data["error-codes"].slice(0, 5) : [],
    };
  } catch {
    return { success: false, codes: ["verify-unreachable"] };
  } finally {
    clearTimeout(timer);
  }
}
