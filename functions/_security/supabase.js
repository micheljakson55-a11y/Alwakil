// Supabase Auth verification for Fateen accounts (email OTP first).
// Identity is ALWAYS derived server-side from a verified JWT:
//  - RS256/ES256: signature verified locally against the project JWKS
//    (/.well-known/jwks.json), iss/aud/exp/sub checked.
//  - HS256 or unknown kid: verified by asking Supabase GET /auth/v1/user
//    with the token (the Auth server validates it).
// A user id from a request body is never trusted.
import { envString } from "./flags.js";

export function supabaseConfig(env) {
  const url = envString(env, "SUPABASE_URL").replace(/\/+$/, "");
  const anonKey = envString(env, "SUPABASE_ANON_KEY") ||
    envString(env, "SUPABASE_PUBLISHABLE_KEY");
  const serviceKey = envString(env, "SUPABASE_SERVICE_ROLE_KEY") ||
    envString(env, "SUPABASE_SECRET_KEY");
  let valid = false;
  try {
    const u = new URL(url);
    valid = u.protocol === "https:" && /\.supabase\.co$/.test(u.hostname);
  } catch { valid = false; }
  return { url: valid ? url : "", anonKey, serviceKey,
    configured: Boolean(valid && anonKey) };
}

function unb64url(text) {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function decodeJwt(token) {
  if (typeof token !== "string" || token.length > 8192) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    return {
      header: JSON.parse(new TextDecoder().decode(unb64url(parts[0]))),
      claims: JSON.parse(new TextDecoder().decode(unb64url(parts[1]))),
      signingInput: `${parts[0]}.${parts[1]}`,
      signature: unb64url(parts[2]),
    };
  } catch { return null; }
}

const jwksCache = new Map(); // url -> {at, keys}
async function fetchJwks(url, fetchImpl) {
  const hit = jwksCache.get(url);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.keys;
  const res = await fetchImpl(`${url}/auth/v1/.well-known/jwks.json`);
  if (!res.ok) throw new Error("jwks_unavailable");
  const body = await res.json();
  const keys = Array.isArray(body?.keys) ? body.keys : [];
  jwksCache.set(url, { at: Date.now(), keys });
  return keys;
}

async function verifyAsymmetric(cfg, jwt, fetchImpl) {
  const alg = jwt.header.alg;
  const keys = await fetchJwks(cfg.url, fetchImpl);
  const jwk = keys.find((k) => !jwt.header.kid || k.kid === jwt.header.kid);
  if (!jwk) return false;
  const params = alg === "RS256"
    ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
    : { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("jwk", jwk, params, false, ["verify"]);
  return crypto.subtle.verify(params, key, jwt.signature,
    new TextEncoder().encode(jwt.signingInput));
}

// Returns { id, email } for a verified user token, else null.
// fetchImpl injectable for tests.
export async function verifySupabaseUser(env, token, fetchImpl = fetch) {
  const cfg = supabaseConfig(env);
  if (!cfg.configured || !token) return null;
  const jwt = decodeJwt(token);
  if (!jwt) return null;
  const c = jwt.claims;
  const now = Math.floor(Date.now() / 1000);
  if (typeof c.sub !== "string" || !c.sub) return null;
  if (typeof c.exp !== "number" || c.exp <= now) return null;
  if (c.iss !== `${cfg.url}/auth/v1`) return null;
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes("authenticated")) return null;
  try {
    if (jwt.header.alg === "RS256" || jwt.header.alg === "ES256") {
      if (!(await verifyAsymmetric(cfg, jwt, fetchImpl))) return null;
    } else {
      // HS256 etc: only the Auth server can validate.
      const res = await fetchImpl(`${cfg.url}/auth/v1/user`, {
        headers: { apikey: cfg.anonKey, Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return null;
      const user = await res.json();
      if (!user || user.id !== c.sub) return null;
      return { id: user.id, email: typeof user.email === "string" ? user.email : "" };
    }
  } catch { return null; }
  return { id: c.sub, email: typeof c.email === "string" ? c.email : "" };
}

export function bearerToken(request) {
  const h = request.headers.get("authorization") || "";
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1] : "";
}

// PostgREST call as the signed-in user (RLS applies) or, with
// service:true, as service_role (server-only, bypasses RLS).
export async function supabaseRest(env, token, path, init = {}, fetchImpl = fetch) {
  const cfg = supabaseConfig(env);
  const key = init.service ? cfg.serviceKey : cfg.anonKey;
  if (!cfg.configured || !key) throw new Error("supabase_not_configured");
  const headers = {
    apikey: key,
    Authorization: `Bearer ${init.service ? key : token}`,
    "Content-Type": "application/json",
    ...(init.headers || {}),
  };
  return fetchImpl(`${cfg.url}${path}`, { ...init, headers, service: undefined });
}
