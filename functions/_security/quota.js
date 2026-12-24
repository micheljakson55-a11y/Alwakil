// Per-IP / per-session daily quota.
//
// With a KV namespace bound as RATE_LIMIT (Pages -> Settings -> Bindings)
// each accepted /api/chat request counts against:
//   - the guest session (when the request has a valid session cookie):
//     DAILY_LIMIT requests per day (default 50, matching the app's
//     on-device limit), and
//   - the client IP: DAILY_IP_LIMIT per day (default 4 x DAILY_LIMIT,
//     because many mobile users in KSA share one carrier IP).
// Days roll over at midnight Riyadh time (UTC+3).
//
// KV is eventually consistent and has no atomic increment, so counts
// are best-effort (a burst across regions can overshoot slightly);
// pair it with the Cloudflare WAF rate-limit rule for hard limits.
// Without the binding (or if KV errors) this is a no-op and only the
// in-memory per-minute limit in chat.js applies, exactly as before.

import { envInt } from "./flags.js";

const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;
const KEY_TTL_SECONDS = 2 * 24 * 60 * 60;

export function quotaDay(now = Date.now()) {
  return new Date(now + RIYADH_OFFSET_MS).toISOString().slice(0, 10);
}

function secondsUntilNextDay(now) {
  const local = now + RIYADH_OFFSET_MS;
  const next = Math.floor(local / 86_400_000 + 1) * 86_400_000;
  return Math.max(1, Math.ceil((next - local) / 1000));
}

export function quotaLimits(env) {
  const daily = envInt(env, "DAILY_LIMIT", 50, 1, 100_000);
  return {
    session: daily,
    ip: envInt(env, "DAILY_IP_LIMIT", daily * 4, 1, 1_000_000),
  };
}

function kv(env) {
  const b = env?.RATE_LIMIT || env?.FATEEN_KV;
  return b && typeof b.get === "function" && typeof b.put === "function" ? b : null;
}

// Returns { enforced, allowed, scope?, limit?, retryAfterSeconds? }.
// Counts the request when allowed.
export async function checkDailyQuota(env, { ip, sid }, now = Date.now()) {
  const store = kv(env);
  if (!store) return { enforced: false, allowed: true };
  const limits = quotaLimits(env);
  const day = quotaDay(now);
  const buckets = [];
  if (sid) buckets.push({ scope: "session", key: `q:${day}:s:${sid}`, limit: limits.session });
  if (ip && ip !== "unknown") buckets.push({ scope: "ip", key: `q:${day}:ip:${ip}`, limit: limits.ip });
  if (buckets.length === 0) return { enforced: true, allowed: true };
  try {
    const counts = await Promise.all(
      buckets.map(async (b) => Number.parseInt((await store.get(b.key)) || "0", 10) || 0)
    );
    for (let i = 0; i < buckets.length; i++) {
      if (counts[i] >= buckets[i].limit) {
        return {
          enforced: true,
          allowed: false,
          scope: buckets[i].scope,
          limit: buckets[i].limit,
          retryAfterSeconds: secondsUntilNextDay(now),
        };
      }
    }
    await Promise.all(
      buckets.map((b, i) =>
        store.put(b.key, String(counts[i] + 1), { expirationTtl: KEY_TTL_SECONDS })
      )
    );
    return { enforced: true, allowed: true };
  } catch {
    // KV outage or free-tier write cap: fail open (the in-memory limit
    // and the WAF rule still apply) rather than take chat down.
    return { enforced: false, allowed: true, degraded: true };
  }
}
