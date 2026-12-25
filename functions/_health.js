// Owner health monitoring: provider outcomes, task/schedule state,
// and feedback — aggregates only in KV, never message text.
//
// Provider events are recorded from the chat log line (provider,
// outcome, error code, latency). The owner summary is served only
// behind OWNER_DASHBOARD_TOKEN (see functions/api/health.js); with
// no token configured the dashboard is dormant and says so.
import { envString, flagOn } from "./_security/flags.js";
import { googleConfig } from "./_connectors/google.js";
import { supabaseConfig } from "./_security/supabase.js";

const PROVIDERS = ["gemini", "cloudflare-ai", "groq", "openrouter", "meta", "claude", "openai"];
const dayKey = (date = new Date()) => date.toISOString().slice(0, 10);

function kvOf(env) {
  const kv = env?.FATEEN_KV;
  return kv && typeof kv.get === "function" && typeof kv.put === "function"
    ? kv : null;
}
async function getJson(kv, key) {
  try {
    const raw = await kv.get(key);
    if (raw == null) return null;
    return typeof raw === "object" ? raw : JSON.parse(raw);
  } catch { return null; }
}

// Best-effort: health recording must never break chat. Read-modify-
// write counters can undercount under concurrency (KV has no CAS);
// the dashboard labels them as observed counts, not billing truth.
export async function recordProviderOutcome(env, line, { sampleOkRate = 0.1 } = {}) {
  const kv = kvOf(env);
  if (!kv || !line || !PROVIDERS.includes(line.provider)) return;
  if (line.outcome !== "ok" && line.outcome !== "error") return;
  // KV write budget: errors always recorded; successes sampled
  // (default 1-in-10, scaled) so monitoring cannot exhaust the free
  // KV write quota. Counts are observed estimates, labelled as such.
  const rate = Math.min(1, Math.max(0.01, sampleOkRate));
  if (line.outcome === "ok" && Math.random() >= rate) return;
  const weight = line.outcome === "ok" ? Math.round(1 / rate) : 1;
  const day = dayKey();
  const key = `health:provider:${day}:${line.provider}`;
  try {
    const current = (await getJson(kv, key)) || {
      provider: line.provider, day, ok: 0, error: 0,
      latencyMsTotal: 0, samples: 0,
      lastOkAt: null, lastErrorAt: null, lastErrorCode: null,
    };
    const now = new Date().toISOString();
    if (line.outcome === "ok") {
      current.ok += weight;
      current.lastOkAt = now;
    } else {
      current.error += 1;
      current.lastErrorAt = now;
      current.lastErrorCode = typeof line.error_code === "string"
        ? line.error_code.slice(0, 80) : "error";
    }
    if (Number.isFinite(line.latency_ms)) {
      current.latencyMsTotal += Math.max(0, Math.floor(line.latency_ms)) * weight;
      current.samples += weight;
    }
    current.updatedAt = now;
    await kv.put(key, JSON.stringify(current),
      { expirationTtl: 35 * 24 * 60 * 60 });
  } catch { /* monitoring never breaks the request */ }
}

async function scanPrefix(kv, prefix, cap = 1000) {
  const records = [];
  let cursor;
  let truncated = false;
  while (records.length < cap) {
    let page;
    try { page = await kv.list({
      prefix, limit: Math.min(1000, cap - records.length),
      ...(cursor ? { cursor } : {}),
    }); } catch { return { records, truncated: true, storageError: true }; }
    const keys = (Array.isArray(page?.keys) ? page.keys : [])
      .map((k) => (typeof k === "string" ? k : k?.name))
      .filter((k) => typeof k === "string" && k.startsWith(prefix));
    for (const key of keys) {
      const record = await getJson(kv, key);
      if (record && typeof record === "object") records.push({ key, record });
    }
    if (page?.list_complete || !page?.cursor) break;
    cursor = page.cursor;
    if (records.length >= cap) truncated = true;
  }
  return { records, truncated };
}

function countBy(records, field) {
  const counts = {};
  for (const { record } of records) {
    const value = typeof record[field] === "string" ? record[field] : "unknown";
    counts[value] = (counts[value] || 0) + 1;
  }
  return counts;
}

export function ownerDashboardConfigured(env) {
  return envString(env, "OWNER_DASHBOARD_TOKEN").length >= 32;
}

export async function ownerHealthSummary(env, { now = Date.now() } = {}) {
  const kv = kvOf(env);
  const today = dayKey(new Date(now));
  const yesterday = dayKey(new Date(now - 86_400_000));
  const providersConfigured = {
    gemini: Boolean(envString(env, "GEMINI_API_KEY")),
    "cloudflare-ai": Boolean(env?.AI?.run ||
      (envString(env, "CLOUDFLARE_ACCOUNT_ID") &&
       envString(env, "CLOUDFLARE_API_TOKEN"))),
    groq: Boolean(envString(env, "GROQ_API_KEY")),
    openrouter: Boolean(envString(env, "OPENROUTER_API_KEY")),
    meta: Boolean(envString(env, "MODEL_API_KEY") ||
      envString(env, "META_MODEL_API_KEY")),
    claude: Boolean(envString(env, "CLAUDE_API_KEY") ||
      envString(env, "ANTHROPIC_API_KEY")),
    openai: Boolean(envString(env, "OPENAI_API_KEY")),
  };
  const summary = {
    generatedAt: new Date(now).toISOString(),
    storageConfigured: Boolean(kv),
    config: {
      sessionRequired: flagOn(env, "REQUIRE_SESSION"),
      strictOrigin: flagOn(env, "STRICT_ORIGIN"),
      turnstileConfigured: Boolean(envString(env, "TURNSTILE_SITE_KEY") &&
        envString(env, "TURNSTILE_SECRET_KEY")),
      backgroundTokenConfigured: Boolean(envString(env, "FATEEN_BACKGROUND_TOKEN")),
      accountsConfigured: supabaseConfig(env).configured,
      googleConnectorsConfigured:
        googleConfig(env, "https://alwakil.pages.dev/").configured,
      browserConfigured: Boolean(envString(env, "BROWSER_RUNTIME_URL") && envString(env, "BROWSER_RUNTIME_TOKEN")),
      queueConfigured: Boolean(env?.TASK_QUEUE),
    },
    providers: PROVIDERS.map((provider) => ({
      provider, configured: providersConfigured[provider],
      registered: provider !== "openai",
      today: null, yesterday: null,
    })),
    lastChat: null,
    tasks: { total: 0, byStatus: {}, truncated: false, stuckRunning: 0 },
    schedules: { total: 0, byStatus: {}, dueNow: 0, truncated: false },
    feedback: { total: 0, byCategory: {}, recent: [], truncated: false },
    warnings: [
      ...(!ownerDashboardConfigured(env) ? ["owner_dashboard_token_missing"] : []),
      ...(googleConfig(env, "https://alwakil.pages.dev/").configured
        ? ["verify_cloudflare_secret_types", "google_testing_refresh_expiry"] : []),
      ...(supabaseConfig(env).configured ? ["verify_supabase_service_role_secret_type"] : []),
    ],
    notes: [
      "Provider counts are observed chat outcomes (successes sampled 1-in-10 and scaled; errors exact); concurrent writes can undercount.",
      "Task/schedule/feedback scans are capped at 1000 records each.",
    ],
  };
  if (!kv) return summary;

  for (const entry of summary.providers) {
    entry.today = await getJson(kv,
      `health:provider:${today}:${entry.provider}`);
    entry.yesterday = await getJson(kv,
      `health:provider:${yesterday}:${entry.provider}`);
    for (const bucket of [entry.today, entry.yesterday]) {
      if (bucket && bucket.samples > 0) {
        bucket.avgLatencyMs = Math.round(bucket.latencyMsTotal / bucket.samples);
      }
    }
  }
  // Derived from provider buckets (no extra KV write per chat).
  summary.lastChat = summary.providers
    .map((e) => e.today).filter((b) => b && b.updatedAt)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .map((b) => ({ at: b.updatedAt, provider: b.provider,
      lastOkAt: b.lastOkAt, lastErrorAt: b.lastErrorAt,
      lastErrorCode: b.lastErrorCode }))[0] || null;

  const tasks = await scanPrefix(kv, "task:");
  summary.tasks = {
    total: tasks.records.length,
    byStatus: countBy(tasks.records, "status"),
    truncated: tasks.truncated,
    stuckRunning: tasks.records.filter(({ record }) =>
      record.status === "running" &&
      Date.parse(record.updatedAt || "") < now - 15 * 60_000).length,
    awaitingApproval: tasks.records.filter(({ record }) =>
      record.status === "awaiting_approval").length,
    failedRecent: tasks.records
      .filter(({ record }) => record.status === "failed")
      .sort((a, b) => String(b.record.updatedAt || "")
        .localeCompare(String(a.record.updatedAt || "")))
      .slice(0, 10)
      .map(({ record }) => ({
        status: record.status,
        updatedAt: record.updatedAt || null,
        errorCode: record.error?.code || null,
      })),
  };

  const schedules = await scanPrefix(kv, "schedule:");
  summary.schedules = {
    total: schedules.records.length,
    byStatus: countBy(schedules.records, "status"),
    dueNow: schedules.records.filter(({ record }) =>
      record.status === "active" &&
      Date.parse(record.nextRunAt || "") <= now).length,
    truncated: schedules.truncated,
  };

  const feedback = await scanPrefix(kv, "feedback:");
  const feedbackRecords = feedback.records
    .filter(({ key }) => !key.startsWith("feedback-rate"));
  summary.feedback = {
    total: feedbackRecords.length,
    byCategory: countBy(feedbackRecords, "category"),
    truncated: feedback.truncated,
    // Owner-only endpoint: showing the message is the point of the
    // feedback inbox. No guest id is included.
    recent: feedbackRecords
      .sort((a, b) => String(b.record.createdAt || "")
        .localeCompare(String(a.record.createdAt || "")))
      .slice(0, 20)
      .map(({ record }) => ({
        category: record.category || "general",
        lang: record.lang || "ar",
        message: String(record.message || "").slice(0, 2000),
        createdAt: record.createdAt || null,
      })),
  };
  return summary;
}
