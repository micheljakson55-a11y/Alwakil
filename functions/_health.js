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
import { buildProviderChain, providerCapacitySnapshotAsync } from "./_providers/router.js";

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
    for (let i = 0; i < keys.length; i += 32) {
      const chunk = await Promise.all(keys.slice(i, i + 32)
        .map(async (key) => ({ key, record: await getJson(kv, key) })));
      for (const { key, record } of chunk) {
        if (record && typeof record === "object") records.push({ key, record });
      }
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
      providerCoordinatorConfigured: Boolean(env?.FTEEN_PROVIDER_COORDINATOR),
    },
    // Live in-isolate pressure/headroom (circuit, queue, outcomes);
    // owner-only summary, no secrets or user keys.
    capacity: await (async () => {
      try {
        return await providerCapacitySnapshotAsync(
          env, buildProviderChain(env, { tier: "pro", heavy: true }), now);
      } catch { return null; }
    })(),
    providers: PROVIDERS.map((provider) => ({
      provider, configured: providersConfigured[provider],
      registered: provider !== "openai",
      today: null, yesterday: null,
    })),
    lastChat: null,
    tasks: { total: 0, byStatus: {}, truncated: false, stuckRunning: 0 },
    schedules: { total: 0, byStatus: {}, dueNow: 0, truncated: false },
    feedback: { total: 0, byCategory: {}, recent: [], truncated: false },
    observability: { today: [], truncated: false },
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
      if (bucket) {
        const total = (bucket.ok || 0) + (bucket.error || 0);
        bucket.successRate = total ? round4(bucket.ok / total) : null;
        bucket.errorRate = total ? round4(bucket.error / total) : null;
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

  const metrics = await scanPrefix(kv, `health:metric:${today}:`, 200);
  summary.observability = {
    today: metrics.records.map(({ record }) => deriveMetricRates(record))
      .sort((a, b) => `${a.category}:${a.name}`
        .localeCompare(`${b.category}:${b.name}`)),
    truncated: metrics.truncated,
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

// ------------------------------------------------------------------
// V6 observability: bounded, content-free metrics + eval runner.
//
// Privacy/cardinality rules (enforced, not just documented):
//   - Only allowlisted categories/names and label keys are recorded.
//   - Label values are short slugs; free text, ids, emails and any
//     key that could carry message/memory content are dropped.
//   - Series count is capped; overflow folds into one "other" series
//     instead of growing memory/KV keys without bound.
// Aggregates are observed counts (sampled successes, KV read-modify-
// write races) — useful for health, never billing truth.
// ------------------------------------------------------------------

export const METRIC_CATEGORIES = new Set([
  "chat", "provider", "tool", "memory", "injection", "task",
  "schedule", "eval", "connector", "billing",
]);
const METRIC_LABEL_KEYS = new Set([
  "provider", "tool", "outcome", "risk", "source", "kind", "status",
  "selected", "specialist", "error_code",
]);
const LATENCY_BUCKETS_MS = [100, 250, 500, 1000, 2500, 5000, 10000, 30000];
const MAX_METRIC_SERIES = 200;

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function slug(value, max = 48) {
  const clean = String(value ?? "").toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, max);
  return clean || null;
}

export function sanitizeMetricEvent(event) {
  if (!event || typeof event !== "object") return null;
  const category = slug(event.category, 24);
  const name = slug(event.name, 48);
  if (!category || !METRIC_CATEGORIES.has(category) || !name) return null;
  const outcome = ["ok", "error", "flagged", "cancelled"].includes(event.outcome)
    ? event.outcome : "ok";
  const labels = {};
  for (const [key, value] of Object.entries(event.labels || {})) {
    if (!METRIC_LABEL_KEYS.has(key)) continue; // drops text/ids/PII keys
    const clean = slug(value, 48);
    if (clean) labels[key] = clean;
  }
  return {
    category, name, outcome, labels,
    latencyMs: Number.isFinite(event.latencyMs)
      ? Math.max(0, Math.min(600_000, Math.floor(event.latencyMs))) : null,
    value: Number.isFinite(event.value) ? event.value : null,
    errorCode: outcome === "error" ? slug(event.errorCode, 64) : null,
  };
}

function emptySeries(category, name, labels) {
  return {
    category, name, labels,
    count: 0, ok: 0, error: 0, flagged: 0, cancelled: 0,
    valueTotal: 0, valueSamples: 0,
    latencyMsTotal: 0, latencySamples: 0, latencyMaxMs: 0,
    latencyBuckets: Object.fromEntries(
      [...LATENCY_BUCKETS_MS.map(String), "inf"].map((b) => [b, 0])),
    lastErrorCode: null, updatedAt: null,
  };
}

function applyMetric(series, event, weight = 1) {
  series.count += weight;
  series[event.outcome] = (series[event.outcome] || 0) + weight;
  if (event.value !== null) {
    series.valueTotal += event.value * weight;
    series.valueSamples += weight;
  }
  if (event.latencyMs !== null) {
    series.latencyMsTotal += event.latencyMs * weight;
    series.latencySamples += weight;
    series.latencyMaxMs = Math.max(series.latencyMaxMs, event.latencyMs);
    const bucket = LATENCY_BUCKETS_MS.find((b) => event.latencyMs <= b);
    series.latencyBuckets[bucket ? String(bucket) : "inf"] += weight;
  }
  if (event.errorCode) series.lastErrorCode = event.errorCode;
  series.updatedAt = new Date().toISOString();
  return series;
}

export function deriveMetricRates(series) {
  if (!series || typeof series !== "object") return series;
  const count = series.count || 0;
  const latencySamples = series.latencySamples || 0;
  return {
    ...series,
    successRate: count ? round4((series.ok || 0) / count) : null,
    errorRate: count ? round4((series.error || 0) / count) : null,
    flaggedRate: count ? round4((series.flagged || 0) / count) : null,
    avgLatencyMs: latencySamples
      ? Math.round(series.latencyMsTotal / latencySamples) : null,
    avgValue: series.valueSamples
      ? round4(series.valueTotal / series.valueSamples) : null,
  };
}

// In-isolate registry: exact for this isolate, resets on recycle.
// Use recordMetricEvent() for the durable daily KV aggregate.
export function createMetricsRegistry({ maxSeries = MAX_METRIC_SERIES } = {}) {
  const series = new Map();
  let dropped = 0;
  return {
    record(event) {
      const clean = sanitizeMetricEvent(event);
      if (!clean) { dropped += 1; return null; }
      const labelKey = Object.entries(clean.labels).sort()
        .map(([k, v]) => `${k}=${v}`).join(",");
      let key = `${clean.category}:${clean.name}:${labelKey}`;
      if (!series.has(key) && series.size >= maxSeries) {
        key = `${clean.category}:other:`;
        clean.name = "other"; clean.labels = {};
      }
      if (!series.has(key)) {
        series.set(key, emptySeries(clean.category, clean.name, clean.labels));
      }
      return deriveMetricRates(applyMetric(series.get(key), clean));
    },
    snapshot() {
      return {
        series: [...series.values()].map(deriveMetricRates)
          .sort((a, b) => `${a.category}:${a.name}`
            .localeCompare(`${b.category}:${b.name}`)),
        dropped,
        cardinality: series.size,
      };
    },
    reset() { series.clear(); dropped = 0; },
  };
}

const sharedRegistry = createMetricsRegistry();
export function recordLocalMetric(event) {
  try { return sharedRegistry.record(event); } catch { return null; }
}
export function localMetricsSnapshot() {
  return sharedRegistry.snapshot();
}

// Durable daily aggregate in KV: health:metric:{day}:{category}:{name}
// Labels are intentionally not part of the KV key (cardinality and
// write budget); the in-isolate registry keeps label detail.
// Successes are sampled like provider outcomes; errors/flags exact.
export async function recordMetricEvent(env, event, {
  sampleOkRate = 0.1, random = Math.random,
} = {}) {
  const clean = sanitizeMetricEvent(event);
  recordLocalMetric(clean || event);
  const kv = kvOf(env);
  if (!kv || !clean) return { recorded: false, reason: kv ? "invalid_event" : "storage_not_configured" };
  const rate = Math.min(1, Math.max(0.01, sampleOkRate));
  if (clean.outcome === "ok" && random() >= rate) {
    return { recorded: false, reason: "sampled_out" };
  }
  const weight = clean.outcome === "ok" ? Math.round(1 / rate) : 1;
  const day = dayKey();
  const key = `health:metric:${day}:${clean.category}:${clean.name}`;
  try {
    const current = (await getJson(kv, key)) ||
      emptySeries(clean.category, clean.name, {});
    applyMetric(current, clean, weight);
    current.day = day;
    current.sampledOkRate = rate;
    await kv.put(key, JSON.stringify(current),
      { expirationTtl: 35 * 24 * 60 * 60 });
    return { recorded: true, key, weight };
  } catch {
    return { recorded: false, reason: "storage_failed" };
  }
}

// Simple SLO check over derived series, e.g.
// evaluateSlo(snapshot.series, { minSuccessRate: 0.95, maxAvgLatencyMs: 8000 })
export function evaluateSlo(seriesList, {
  minSuccessRate = 0.95, maxErrorRate = 0.05, maxAvgLatencyMs = null,
  minCount = 20,
} = {}) {
  const breaches = [];
  for (const raw of Array.isArray(seriesList) ? seriesList : []) {
    const s = deriveMetricRates(raw);
    if (!s || (s.count || 0) < minCount) continue;
    const id = `${s.category}:${s.name}`;
    if (s.successRate !== null && s.successRate < minSuccessRate) {
      breaches.push({ series: id, rule: "min_success_rate",
        observed: s.successRate, threshold: minSuccessRate });
    }
    if (s.errorRate !== null && s.errorRate > maxErrorRate) {
      breaches.push({ series: id, rule: "max_error_rate",
        observed: s.errorRate, threshold: maxErrorRate });
    }
    if (maxAvgLatencyMs !== null && s.avgLatencyMs !== null &&
        s.avgLatencyMs > maxAvgLatencyMs) {
      breaches.push({ series: id, rule: "max_avg_latency_ms",
        observed: s.avgLatencyMs, threshold: maxAvgLatencyMs });
    }
  }
  return { ok: breaches.length === 0, breaches };
}

// Runnable eval scenarios: each is { id, category, description,
// run } where run() returns { pass, details? } (sync or async) or
// throws. Results keep ids/categories/timing only — scenario bodies
// own any fixture text, so reports are safe to log/share. The
// concrete V6 scenarios live in tests/v6-evals.test.mjs and run
// with: node --test tests/v6-evals.test.mjs
export async function runEvalScenarios(scenarios, { now = Date.now } = {}) {
  const list = Array.isArray(scenarios) ? scenarios : [];
  const results = [];
  const registry = createMetricsRegistry();
  for (const scenario of list) {
    const started = now();
    let pass = false;
    let details = null;
    try {
      const outcome = await scenario.run();
      pass = outcome === true || outcome?.pass === true;
      details = typeof outcome?.details === "string"
        ? outcome.details.slice(0, 300) : null;
    } catch (error) {
      details = `threw: ${String(error?.code || error?.name || "error").slice(0, 80)}`;
    }
    const latencyMs = Math.max(0, now() - started);
    results.push({
      id: slug(scenario.id, 80) || "unnamed",
      category: slug(scenario.category, 40) || "eval",
      pass, latencyMs, ...(details ? { details } : {}),
    });
    registry.record({
      category: "eval", name: slug(scenario.category, 40) || "scenario",
      outcome: pass ? "ok" : "error",
      errorCode: pass ? null : "eval_failed", latencyMs,
    });
  }
  const passed = results.filter((r) => r.pass).length;
  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    passRate: results.length ? round4(passed / results.length) : null,
    results,
    metrics: registry.snapshot(),
  };
}
