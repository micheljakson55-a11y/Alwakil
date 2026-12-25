// Optional structured-log sink (2026-12-25, OFF unless LOG_SINK_URL).
//
// Every /api/chat request already prints one JSON line (./log.js) to
// Workers Logs, which Cloudflare Logpush can export as-is. When the
// owner sets LOG_SINK_URL (https only), the same line is also POSTed
// as JSON to that collector (Logtail/Axiom/Better Stack HTTP intake, a
// Worker, an R2-backed endpoint...), wrapped with ts + service so it is
// Logpush-shaped. LOG_SINK_TOKEN is sent as a Bearer token when set;
// LOG_SINK_SAMPLE (0..1, default 1) samples ok lines — errors are
// always sent. Fire-and-forget with a 3 s timeout: a slow or broken
// sink never delays or fails a chat. The line never contains message
// text, tool args/results, IPs, cookies or keys (see ./log.js).

const SINK_TIMEOUT_MS = 3_000;

export function logSinkConfig(env) {
  const raw = typeof env?.LOG_SINK_URL === "string" ? env.LOG_SINK_URL.trim() : "";
  if (!raw) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const sample = Number(env?.LOG_SINK_SAMPLE);
  return {
    url: url.toString(),
    token: typeof env?.LOG_SINK_TOKEN === "string" ? env.LOG_SINK_TOKEN.trim() : "",
    sample: Number.isFinite(sample) && sample >= 0 && sample <= 1 ? sample : 1,
  };
}

export function toSinkRecord(line, { service = "fteen-chat", now = Date.now() } = {}) {
  return { ts: new Date(now).toISOString(), service, ...line };
}

// Returns a promise that always resolves (true = delivered).
export async function shipLogLine(env, line, { fetchImpl = globalThis.fetch, random = Math.random, now } = {}) {
  const cfg = logSinkConfig(env);
  if (!cfg || !line || typeof line !== "object") return false;
  const isError = line.outcome && line.outcome !== "ok";
  if (!isError && cfg.sample < 1 && random() >= cfg.sample) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SINK_TIMEOUT_MS);
  try {
    const res = await fetchImpl(cfg.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
      },
      body: JSON.stringify(toSinkRecord(line, { now: now ?? Date.now() })),
      signal: ctrl.signal,
      redirect: "error",
    });
    return Boolean(res?.ok);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
