// Provider router: privacy/cost-gated chain (see catalog.js).
//
// Fallback rules (deliberately conservative):
// - A provider is only tried when its API key is configured; absent
//   keys are skipped silently, so any subset works.
// - Fallback happens only on retryable failures BEFORE any text has
//   been produced: quota/429, 5xx, unreachable, timeout (including a
//   first-chunk timeout), model unavailable, bad/empty response, or a
//   misconfigured key on that provider.
// - Content blocked (422) stops immediately: retrying elsewhere
//   would evade a safety decision.
// - Provider-rejected requests (400) are different: they are usually
//   payload shape/size (non-alternating turns, accumulated context
//   past a free-tier model's limit), which is deterministic — the
//   same payload fails identically on every worker retry. So a 400
//   moves to the NEXT provider with a trimmed/sanitised history, and
//   with no next provider retries the same provider once trimmed.
//   isRetryableProviderError stays false for 400 (callers use it for
//   quota-style decisions); this fallback is router-local.
// - Once streaming has produced its first chunk, there is NO
//   fallback: switching providers mid-answer would corrupt the reply.
//   Mid-stream failures surface in-band, as before.
// - Attachments are never silently dropped to a text-only provider.
//
// Capacity rules (many users; the user's points are the only
// intended user limit — an upstream free-tier limit must never
// surface as one):
// - Degrade gracefully across routes: circuit-open, queued-out, or
//   quota-exhausted routes are skipped/shed to the next route; the
//   user sees a generic busy error only when every route is out.
// - A provider-directed Retry-After/reset wait opens that
//   provider+model circuit immediately for that duration (capped).
// - Concurrent calls per provider+model are capped with a bounded,
//   per-user-fair FIFO queue (shared.js); queue timeout/full sheds
//   to the next route as provider_busy, never trips the circuit.
// - Between fallbacks, a SMALL retry-after (<=5s) earns a short
//   jittered pause (<=1s); a large one falls back immediately. The
//   same provider+model is never re-sent within one request (the
//   trimmed-payload 400 retry is a different, smaller request).
// - Paid routes are primary for Pro when paid models are enabled,
//   and become capacity fallback for every tier only when the
//   owner also sets FTEEN_PAID_CAPACITY_FALLBACK=1 (explicit spend
//   decision; zero-spend still wins). See docs/provider-capacity.md.

import { geminiProvider, geminiProApiKey, resolveGeminiModel, resolveGeminiProModel } from "./gemini.js";
import { claudeProvider } from "./claude.js";
import { groqProvider } from "./groq.js";
import { openRouterProvider } from "./openrouter.js";
import { metaProvider } from "./meta.js";
import { cloudflareAiProvider } from "./cloudflare-ai.js";
import { EXTRA_PROVIDERS, extraProvidersEnabled } from "./extra-providers.js";
import {
  CLOUDFLARE_AI_DEFAULT_MODEL, CLOUDFLARE_AI_HEAVY_MODEL,
  CLOUDFLARE_AI_MODELS, GEMINI_FREE_ROTATION_MODELS, GROQ_MODELS,
  META_ECONOMY_MODEL,
  META_HEAVY_MODEL, META_PRO_MODEL, OPENROUTER_FREE_MODELS,
  envFlagOn, paidModelsEnabled,
} from "./catalog.js";

import {
  ProviderError, isAbortError,
  isProviderRejectedError, providerQueueStats,
  sanitiseRetryAfterSeconds, trimMessagesForRetry,
} from "./shared.js";
import { acquireProviderSlot, coordinatedRouteSnapshot } from "./slots.js";
export { isProviderRejectedError };
export const PRIMARY_PROVIDER = geminiProvider;
export const FALLBACK_PROVIDERS = [
  cloudflareAiProvider, groqProvider, openRouterProvider,
];
export const ALL_PROVIDERS = [
  geminiProvider, cloudflareAiProvider, groqProvider,
  openRouterProvider, metaProvider, claudeProvider,
];

const RETRYABLE_CODES = new Set([
  "provider_quota_exceeded",
  "provider_unavailable",
  "provider_unreachable",
  "provider_timeout",
  "provider_model_unavailable",
  "provider_not_configured",
  "provider_bad_response",
  "provider_empty_response",
  "provider_stream_failed",
  "provider_error",
  // Local queue saturation: shed to the next route instead of
  // failing the user while another provider may be idle.
  "provider_busy",
]);

export function isRetryableProviderError(err) {
  if (!err || typeof err.code !== "string") return false;
  if (RETRYABLE_CODES.has(err.code)) return true;
  return err.status === 429 || (err.status >= 500 && err.status <= 599);
}

export function firstChunkTimeoutMs(env) {
  const raw = Number(env?.ALWAKIL_FIRST_CHUNK_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(120_000, Math.max(10, Math.floor(raw)));
  }
  return 30_000;
}

// In-isolate circuit breaker: after repeated retryable failures a
// provider+model is skipped briefly instead of burning scarce free
// quota / user latency on every request. Success closes it. This is
// best-effort per isolate; durable health aggregates live in KV via
// _health.js. Content-blocked and client aborts never trip it.
//
// Duration follows the provider when it tells us: an explicit
// Retry-After/reset wait opens the circuit immediately for that
// long (capped at CIRCUIT_MAX_OPEN_MS so one bogus header cannot
// park a route all day; a probe after the cap costs one request).
// Without guidance, the legacy rule applies: 3 failures -> 60s.
const CIRCUIT = new Map();
const CIRCUIT_FAILURES = 3;
const CIRCUIT_OPEN_MS = 60_000;
export const CIRCUIT_MAX_OPEN_MS = 6 * 3600_000;
export function credentialSlotOf(entry) { return entry?.apiKeyOverride ? "pro" : "primary"; }
export function resolvedModelOf(entry, env) {
  return entry?.provider?.id === "gemini" ? resolveGeminiModel(entry.model, env) : entry?.model;
}
export function routeKeyOf(entry, env) {
  return `${entry.provider.id}:${credentialSlotOf(entry)}:${resolvedModelOf(entry, env) || "default"}`;
}
export function circuitOpen(providerId, model, now = Date.now(), credentialSlot) {
  const entry = CIRCUIT.get(`${providerId}:${credentialSlot || "primary"}:${model}`);
  return Boolean(entry && entry.openUntil > now);
}
export function circuitRemainingMs(providerId, model, now = Date.now(), credentialSlot) {
  const entry = CIRCUIT.get(`${providerId}:${credentialSlot || "primary"}:${model}`);
  return entry ? Math.max(0, entry.openUntil - now) : 0;
}
export function circuitRetryAfterSeconds(providerId, model, now = Date.now(), credentialSlot) {
  const ms = circuitRemainingMs(providerId, model, now, credentialSlot);
  return ms > 0 ? Math.ceil(ms / 1000) : undefined;
}
export function recordCircuit(providerId, model, ok, now = Date.now(), err, credentialSlot) {
  const key = `${providerId}:${credentialSlot || "primary"}:${model}`;
  if (ok) { CIRCUIT.delete(key); return; }
  const entry = CIRCUIT.get(key) || { failures: 0, openUntil: 0 };
  const retryAfterSeconds = sanitiseRetryAfterSeconds(err?.retryAfterSeconds);
  if (retryAfterSeconds > 0) {
    // Provider-directed cooldown: honour it from the first signal,
    // and never shorten an already-longer open window.
    entry.openUntil = Math.max(entry.openUntil,
      now + Math.min(retryAfterSeconds * 1000, CIRCUIT_MAX_OPEN_MS));
    entry.failures = 0;
  } else {
    entry.failures += 1;
    if (entry.failures >= CIRCUIT_FAILURES) {
      entry.openUntil = Math.max(entry.openUntil, now + CIRCUIT_OPEN_MS);
      entry.failures = 0;
    }
  }
  if (typeof err?.code === "string") entry.code = err.code;
  if (typeof err?.limitKind === "string") entry.limitKind = err.limitKind;
  CIRCUIT.set(key, entry);
}

// Lightweight in-isolate outcome counters for headroom monitoring.
// Counts and timestamps only — no user keys, prompts, or secrets.
const OUTCOMES = new Map();
function recordOutcome(entry, kind, err) {
  const key = routeKeyOf(entry);
  const o = OUTCOMES.get(key) || {
    attempts: 0, successes: 0, failures: 0, quotaFailures: 0,
    busySheds: 0, circuitSkips: 0, lastSuccessAt: null,
    lastFailureAt: null, lastRetryAfterSeconds: null,
  };
  if (kind === "attempt") o.attempts += 1;
  if (kind === "success") { o.successes += 1; o.lastSuccessAt = Date.now(); }
  if (kind === "failure") {
    o.failures += 1;
    o.lastFailureAt = Date.now();
    if (err?.code === "provider_quota_exceeded") o.quotaFailures += 1;
    const wait = sanitiseRetryAfterSeconds(err?.retryAfterSeconds);
    if (wait !== undefined) o.lastRetryAfterSeconds = wait;
  }
  if (kind === "busy") o.busySheds += 1;
  if (kind === "circuit_skip") o.circuitSkips += 1;
  OUTCOMES.set(key, o);
}
export function resetCircuitsForTests() { CIRCUIT.clear(); OUTCOMES.clear(); ROTATION.clear(); }

// Per-provider model rotation (in-isolate): free limits are largely
// per model, so consecutive requests start on different models of
// the same provider instead of draining the first model's per-minute
// bucket while its siblings sit idle. Env-pinned models stay first.
const ROTATION = new Map();
export function rotateModels(key, models) {
  const list = [...models];
  if (list.length < 2) return list;
  const n = ROTATION.get(key) || 0;
  ROTATION.set(key, n + 1);
  const start = n % list.length;
  return [...list.slice(start), ...list.slice(0, start)];
}

function entryFreeTier(entry) {
  return entry?.free === true ? true
    : entry?.premium === true ? false : undefined;
}

// Fill missing route metadata on an adapter error (never overwrite
// the adapter's own resolved model / free-tier truth, never add
// anything beyond provider/model/freeTier tokens).
function enrichRouteMetadata(err, entry) {
  if (!err || typeof err !== "object") return err;
  if (err.providerId === undefined) err.providerId = entry.provider.id;
  if (err.model === undefined && typeof entry.model === "string") {
    err.model = entry.model;
  }
  const freeTier = entryFreeTier(entry);
  if (err.freeTier === undefined && freeTier !== undefined) {
    err.freeTier = freeTier;
  }
  return err;
}

// Fail-fast error when every route's circuit is open. The message
// stays generic (no free-limit shown to the user); the precise
// wait and limit kind ride the metadata for internal handling.
function circuitOpenError(entry, now = Date.now()) {
  const { provider, model } = entry;
  const circuit = CIRCUIT.get(routeKeyOf(entry));
  const quota = circuit?.code === "provider_quota_exceeded";
  return new ProviderError(
    quota ? 429 : 503,
    quota ? "provider_quota_exceeded" : "provider_unavailable",
    "Fateen is handling a lot of requests right now. Please try again in a moment.",
    undefined,
    {
      retryAfterSeconds: circuitRetryAfterSeconds(provider.id, resolvedModelOf(entry), now, credentialSlotOf(entry)),
      providerId: provider.id,
      model,
      resolvedModel: resolvedModelOf(entry),
      credentialSlot: credentialSlotOf(entry),
      freeTier: entryFreeTier(entry),
      limitKind: circuit?.limitKind,
    }
  );
}

// Final error after the chain is exhausted. If nothing was even
// attempted because every circuit is open, report the soonest
// reopening route (zero upstream calls); if attempts failed but a
// skipped route reopens sooner, fill in that wait only when the
// last error carries none of its own.
function finalProviderError(lastError, skipped) {
  if (!lastError && skipped.length) {
    const soonest = skipped.reduce((a, e) =>
      circuitRemainingMs(e.provider.id, resolvedModelOf(e), Date.now(), credentialSlotOf(e)) <
        circuitRemainingMs(a.provider.id, resolvedModelOf(a), Date.now(), credentialSlotOf(a)) ? e : a);
    return circuitOpenError(soonest);
  }
  if (lastError && lastError.retryAfterSeconds === undefined && skipped.length) {
    const waits = skipped
      .map((e) => circuitRetryAfterSeconds(e.provider.id, resolvedModelOf(e), Date.now(), credentialSlotOf(e)))
      .filter((v) => v > 0);
    if (waits.length) lastError.retryAfterSeconds = Math.min(...waits);
  }
  return lastError || new ProviderError(
    503,
    "provider_not_configured",
    "No AI provider is configured on the server."
  );
}

// Short jittered pause between fallbacks, only when the failed
// provider asked for a small wait: half-to-full of that wait,
// capped at 1s, so concurrent requests desynchronise instead of
// stampeding the next free route in lockstep. A large retry-after
// means "this route is done for a while" — fall back immediately,
// and never re-send the same route after waiting it out.
export const FALLBACK_BACKOFF_SMALL_RETRY_AFTER_SECONDS = 5;
export const FALLBACK_BACKOFF_MAX_MS = 1_000;
export function fallbackBackoffMs(err, random = Math.random) {
  const retryAfterSeconds = sanitiseRetryAfterSeconds(err?.retryAfterSeconds);
  if (!retryAfterSeconds ||
      retryAfterSeconds > FALLBACK_BACKOFF_SMALL_RETRY_AFTER_SECONDS) {
    return 0;
  }
  const cap = Math.min(retryAfterSeconds * 1000, FALLBACK_BACKOFF_MAX_MS);
  const r = typeof random === "function" ? Number(random()) : NaN;
  const jitter = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  return Math.round(cap * (0.5 + jitter * 0.5));
}

async function sleepBeforeFallback(ms, signal, sleepImpl) {
  if (!(ms > 0)) return;
  if (signal?.aborted) throw signal.reason;
  if (typeof sleepImpl === "function") return sleepImpl(ms, signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ||
        new DOMException("The request was aborted.", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    // Ref'd for the same reason as the queue timer in shared.js:
    // an unref'd sleep can let the event loop drain before the
    // fallback promise settles.
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function queueOpts(opts, entry, signal) {
  return {
    signal,
    env: opts.env,
    maxConcurrent: opts.maxConcurrent,
    maxConcurrentPerUser: opts.maxConcurrentPerUser,
    queueTimeoutMs: opts.queueTimeoutMs,
    maxQueue: opts.maxQueue,
    maxQueuePerUser: opts.maxQueuePerUser,
    freeTier: entryFreeTier(entry),
    paid: entry.premium === true,
    // Opaque per-user fairness bucket (hashed in shared.js). The
    // caller wires the signed-in/guest identity through opts.
    fairnessKey: opts.fairnessKey ?? opts.userKey,
    credentialSlot: credentialSlotOf(entry),
  };
}

// Headroom snapshot for monitoring/health wiring: per-route circuit
// + queue + outcome counters and a coarse pressure summary. No
// secrets, prompts, or user keys — safe to log or expose internally.
export function providerCapacitySnapshot(chain = [], now = Date.now()) {
  const routes = (Array.isArray(chain) ? chain : []).map((entry) => {
    const { provider, model } = entry;
    const open = circuitOpen(provider.id, resolvedModelOf(entry), now, credentialSlotOf(entry));
    const queue = providerQueueStats(provider.id, resolvedModelOf(entry), credentialSlotOf(entry));
    const outcomes = OUTCOMES.get(routeKeyOf(entry)) || {
      attempts: 0, successes: 0, failures: 0, quotaFailures: 0,
      busySheds: 0, circuitSkips: 0, lastSuccessAt: null,
      lastFailureAt: null, lastRetryAfterSeconds: null,
    };
    const saturated = queue.maxConcurrent != null &&
      queue.active >= queue.maxConcurrent && queue.queued > 0;
    return {
      providerId: provider.id,
      model,
      resolvedModel: resolvedModelOf(entry),
      credentialSlot: credentialSlotOf(entry),
      freeTier: entryFreeTier(entry) ?? null,
      premium: entry.premium === true,
      circuitOpen: open,
      retryAfterSeconds: open
        ? circuitRetryAfterSeconds(provider.id, resolvedModelOf(entry), now, credentialSlotOf(entry)) : null,
      queue,
      outcomes: { ...outcomes },
      headroom: open ? "circuit_open"
        : saturated ? "saturated"
        : queue.queued > 0 ? "queued" : "available",
    };
  });
  const available = routes.filter((r) => !r.circuitOpen).length;
  const circuitOpenCount = routes.length - available;
  const queued = routes.reduce((n, r) => n + r.queue.queued, 0);
  return {
    routes,
    summary: {
      routes: routes.length,
      availableRoutes: available,
      circuitOpenRoutes: circuitOpenCount,
      freeRoutes: routes.filter((r) => r.freeTier === true).length,
      paidRoutes: routes.filter((r) => r.premium).length,
      queuedRequests: queued,
      // healthy: every route open for business; degraded: serving
      // via fallback/queue; exhausted: no route can take work now.
      pressure: routes.length === 0 || available === 0 ? "exhausted"
        : circuitOpenCount > 0 || queued > 0 ? "degraded" : "healthy",
    },
  };
}

// Ordered [{ provider, model, premium?, free? }] attempts.
// Privacy: sensitive content never goes to Gemini Free or
// OpenRouter. EEA/CH/UK standard content never goes to Gemini Free.
// Zero-spend: paid providers (Meta/Claude/Gemini Pro) appear only
// when paidModelsEnabled(env) — a key alone never spends. Paid as
// capacity fallback for every tier additionally requires
// FTEEN_PAID_CAPACITY_FALLBACK=1, so enabling paid for Pro can
// never silently start spending on free-tier traffic; when it is
// on, paid routes sit AFTER the free chain and only serve when
// free capacity is exhausted (graceful degradation, not a visible
// free limit). Sensitive content's paid fallback is Claude/Gemini
// Pro only, matching the sensitive-route privacy rule.
// Attachments: standard files may use Gemini Free outside blocked
// regions; sensitive files only paid Claude/Gemini Pro, otherwise
// the caller reports attachments_unavailable honestly.
export function buildProviderChain(env, {
  primaryModel, hasAttachments, tier = "free", heavy = false,
  privacy = null,
} = {}) {
  const paid = paidModelsEnabled(env);
  const paidCapacityFallback = paid &&
    envFlagOn(env?.FTEEN_PAID_CAPACITY_FALLBACK);
  const sensitive = privacy?.dataClass === "sensitive";
  const nonStandard = sensitive || privacy?.dataClass === "personal";
  const geminiFreeAllowed = !sensitive &&
    privacy?.geminiFreeAllowed !== false;
  const chain = [];
  const push = (provider, model, extra = {}) => {
    if (provider.isConfigured(env) &&
        !chain.some((e) => e.provider.id === provider.id && e.model === model)) {
      chain.push({ provider, model, ...extra });
    }
  };
  const pushGeminiPro = () => {
    const proKey = geminiProApiKey(env);
    if (!proKey) return;
    const model = resolveGeminiProModel(env);
    if (!chain.some((e) => e.provider.id === "gemini" &&
        e.model === model && e.apiKeyOverride)) {
      chain.push({ provider: geminiProvider, model,
        apiKeyOverride: proKey, premium: true });
    }
  };
  // Paid capacity tail: cheapest paid route first (Meta economy,
  // text only), then Claude, then Gemini Pro. Attachments and
  // sensitive content skip Meta (no files / not a sensitive route).
  const pushPaidCapacityFallback = ({ attachments = false } = {}) => {
    if (!paidCapacityFallback) return;
    if (!attachments && !sensitive) {
      push(metaProvider, META_ECONOMY_MODEL, { premium: true });
    }
    push(claudeProvider, claudeProvider.resolveModel(env), { premium: true });
    pushGeminiPro();
  };

  if (hasAttachments) {
    if (!sensitive && geminiFreeAllowed) {
      push(geminiProvider, primaryModel, { free: true });
      for (const model of GEMINI_FREE_ROTATION_MODELS) {
        if (model !== primaryModel) push(geminiProvider, model, { free: true });
      }
      // Free Gemini exhausted -> paid file-capable routes instead
      // of a visible limit, when capacity fallback is enabled.
      pushPaidCapacityFallback({ attachments: true });
      return chain;
    }
    if (paid && (tier === "pro" || paidCapacityFallback)) {
      push(claudeProvider, claudeProvider.resolveModel(env), { premium: true });
      pushGeminiPro();
    }
    return chain;
  }

  if (paid && tier === "pro" && heavy) {
    push(metaProvider, META_HEAVY_MODEL, { premium: true });
    push(claudeProvider, claudeProvider.resolveModel(env), { premium: true });
    push(metaProvider, META_PRO_MODEL, { premium: true });
    pushGeminiPro();
  } else if (paid && tier === "pro") {
    // Ordinary Pro replies: cheapest paid Meta tier first.
    push(metaProvider, META_ECONOMY_MODEL, { premium: true });
  }

  if (geminiFreeAllowed) {
    push(geminiProvider, primaryModel, { free: true });
    // Separate per-model free quotas: the other reviewed Gemini
    // free models are real extra routes when the primary model's
    // minute/day bucket is exhausted (same privacy gate).
    for (const model of GEMINI_FREE_ROTATION_MODELS) {
      if (model !== primaryModel) push(geminiProvider, model, { free: true });
    }
  }
  // Privacy-safe free core (ZDR/no-training routes).
  const cfModels = heavy
    ? [CLOUDFLARE_AI_HEAVY_MODEL, CLOUDFLARE_AI_DEFAULT_MODEL, CLOUDFLARE_AI_MODELS[2]]
    : rotateModels("cloudflare-ai",
        [CLOUDFLARE_AI_DEFAULT_MODEL, CLOUDFLARE_AI_MODELS[2], CLOUDFLARE_AI_MODELS[3]]);
  push(cloudflareAiProvider, cfModels[0], { free: true });
  const groqPinned = typeof env?.GROQ_MODEL === "string" && env.GROQ_MODEL.trim();
  const groqOrder = groqPinned
    ? [groqProvider.resolveModel(env),
        ...GROQ_MODELS.filter((m) => m !== groqProvider.resolveModel(env))]
    : rotateModels("groq", GROQ_MODELS);
  for (const model of groqOrder) push(groqProvider, model, { free: true });
  // Deeper privacy-safe Cloudflare models before OpenRouter's small
  // shared daily budget is touched.
  for (const model of cfModels.slice(1)) {
    push(cloudflareAiProvider, model, { free: true });
  }
  if (!nonStandard) {
    // Rotated exact free models: upstream per-model 429s are
    // common on :free routes, so several models ride in the chain
    // and consecutive requests start on different ones. The shared
    // 50/day account budget still caps total attempts; circuits
    // stop re-burning a model that just refused.
    const orPinned = typeof env?.OPENROUTER_MODEL === "string" &&
      env.OPENROUTER_MODEL.trim();
    const orOrder = orPinned
      ? [openRouterProvider.resolveModel(env),
          ...OPENROUTER_FREE_MODELS.filter(
            (m) => m !== openRouterProvider.resolveModel(env))]
      : rotateModels("openrouter", OPENROUTER_FREE_MODELS);
    for (const model of orOrder.slice(0, 6)) {
      push(openRouterProvider, model, { free: true });
    }
  }
  if (!nonStandard && extraProvidersEnabled(env)) {
    // Evaluation-only routes (terms bar free production use):
    // key + explicit owner flag required, standard class only,
    // behind every production free route.
    for (const provider of EXTRA_PROVIDERS) {
      push(provider, provider.resolveModel(env), { free: true });
    }
  }
  pushPaidCapacityFallback();
  return chain;
}

// Per-attempt AbortController linked to the client signal, so a
// first-chunk timeout can cancel one provider without cancelling
// the whole request. cleanup() detaches the client listener.
function attemptSignal(clientSignal) {
  const controller = new AbortController();
  const onClientAbort = () => controller.abort(clientSignal.reason);
  if (clientSignal) {
    if (clientSignal.aborted) controller.abort(clientSignal.reason);
    else clientSignal.addEventListener("abort", onClientAbort, { once: true });
  }
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
    cleanup: () => clientSignal?.removeEventListener?.("abort", onClientAbort),
  };
}

function timeoutError() {
  return new ProviderError(
    504,
    "provider_timeout",
    "The AI provider took too long to respond. Please try again."
  );
}

// Shared trimmed-400 decision: next provider with a smaller valid
// payload, or one trimmed retry on the same provider when it is the
// last route. Returns "next" | "retry-same" | null (give up).
function trimmedRetryPlan(messages, opts, hasNext, alreadyRetried) {
  const trimmed = trimMessagesForRetry(messages, { budgetChars: 24_000 });
  const shrank =
    trimmed.reduce((n, m) => n + m.content.length, 0) <
    (messages || []).reduce((n, m) => n + (m.content?.length || 0), 0) * 0.9;
  if (hasNext) return { action: "next", messages: trimmed };
  if (!alreadyRetried && shrank && !opts.attachments?.length) {
    return { action: "retry-same", messages: trimmed };
  }
  return null;
}


// Per-route payload budgets for free fallbacks. Groq free TPM is
// 8,000 tokens/min: system prompt + history + the requested output
// reserve must fit inside it, so Groq gets a small history slice
// and a 1,024 output reserve. Sending it a 32-48k-char main-chat
// history with a 4,096 reserve failed every fallback identically
// (413/429) while Gemini was quota-exhausted — the recurring
// providers-busy error. Arabic averages ~2-3 chars/token, so
// 9,000 chars of history + system prompt stays within budget.
export function routePayloadBudget(providerId) {
  if (providerId === "groq") return { budgetChars: 9_000, maxTokens: 1024 };
  if (providerId === "openrouter") return { budgetChars: 20_000, maxTokens: 1536 };
  if (providerId === "cloudflare-ai" || providerId === "cloudflare") {
    return { budgetChars: 20_000, maxTokens: 1536 };
  }
  if (providerId === "cerebras" || providerId === "mistral" ||
      providerId === "nvidia" || providerId === "sambanova") {
    return { budgetChars: 20_000, maxTokens: 1536 };
  }
  return null;
}
function budgetedOpts(opts, entry, messages) {
  const budget = routePayloadBudget(entry.provider.id);
  if (!budget) return { messages, maxTokens: opts.maxTokens };
  return {
    messages: trimMessagesForRetry(messages, { budgetChars: budget.budgetChars }),
    maxTokens: Math.min(opts.maxTokens || budget.maxTokens, budget.maxTokens),
  };
}

// Non-streaming: try each provider in order until one answers.
// Returns { text, providerId, model }. Throws the last error, or a
// non-retryable error immediately. Client aborts propagate as-is.
// Circuit-open and duplicate routes are skipped without an upstream
// call; queue saturation sheds to the next route.
async function generateOnce(chain, opts) {
  let lastError = null;
  let messages = opts.messages;
  let trimmedSameProviderRetry = false;
  let pendingBackoffMs = 0;
  const attempted = new Set();
  const skipped = [];
  for (let i = 0; i < chain.length; i++) {
    const entry = chain[i];
    const { provider, model, apiKeyOverride } = entry;
    const routeKey = routeKeyOf(entry, opts.env); const resolvedModel = resolvedModelOf(entry, opts.env); const slot = credentialSlotOf(entry);
    // Never send the same provider+model twice in one request.
    if (attempted.has(routeKey)) continue;
    if (circuitOpen(provider.id, resolvedModel, Date.now(), slot)) {
      recordOutcome(entry, "circuit_skip");
      skipped.push(entry);
      continue;
    }
    // Fallback models (free tier) have smaller contexts than Gemini:
    // never hand them an untrimmed accumulated history.
    if (i > 0) messages = trimMessagesForRetry(messages, { budgetChars: 32_000 });
    if (pendingBackoffMs > 0) {
      await sleepBeforeFallback(pendingBackoffMs, opts.signal, opts.backoffSleep);
      pendingBackoffMs = 0;
    }
    attempted.add(routeKey);
    recordOutcome(entry, "attempt");
    const attempt = attemptSignal(opts.signal);
    let release = null;
    try {
      release = await acquireProviderSlot(
        provider.id, resolvedModel, queueOpts(opts, entry, attempt.signal));
      const budgeted = budgetedOpts(opts, entry, messages);
      const { text } = await provider.generate({
        ...opts,
        messages: budgeted.messages,
        maxTokens: budgeted.maxTokens,
        model,
        apiKeyOverride,
        signal: attempt.signal,
      });
      recordCircuit(provider.id, resolvedModel, true, Date.now(), undefined, slot);
      recordOutcome(entry, "success");
      release?.report?.({ ok: true });
      return { text, providerId: provider.id, model };
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      enrichRouteMetadata(err, entry);
      if (isProviderRejectedError(err)) {
        const plan = trimmedRetryPlan(
          messages, opts, i + 1 < chain.length, trimmedSameProviderRetry);
        if (plan?.action === "next") {
          messages = plan.messages;
          lastError = err;
          pendingBackoffMs = 0;
          continue;
        }
        if (plan?.action === "retry-same") {
          trimmedSameProviderRetry = true;
          messages = plan.messages;
          attempted.delete(routeKey); // different, smaller payload
          i -= 1;
          lastError = err;
          pendingBackoffMs = 0;
          continue;
        }
        throw err;
      }
      if (!isRetryableProviderError(err)) throw err;
      if (err.code === "provider_busy") {
        // Local saturation, not upstream failure: shed without
        // tripping the circuit for everyone else.
        recordOutcome(entry, "busy");
      } else {
        recordCircuit(provider.id, resolvedModel, false, Date.now(), err, slot);
        recordOutcome(entry, "failure", err);
        release?.report?.({ ok: false, code: err.code,
          retryAfterSeconds: err.retryAfterSeconds, limitKind: err.limitKind });
      }
      lastError = err;
      pendingBackoffMs = i + 1 < chain.length
        ? fallbackBackoffMs(err, opts.randomImpl) : 0;
    } finally {
      release?.();
      attempt.cleanup();
    }
  }
  throw finalProviderError(lastError, skipped);
}

// Streaming: pull the first chunk from each provider in order.
// Resolves { firstChunk, iterator, providerId, model } where iterator
// yields the remaining chunks. The attempt signal and the queue slot
// stay held for the life of the stream (a live stream is real
// upstream pressure); the first-chunk timer does not.
async function streamOnce(chain, opts) {
  const timeoutMs = opts.firstChunkTimeoutMs ?? firstChunkTimeoutMs(opts.env);
  let lastError = null;
  let messages = opts.messages;
  let trimmedSameProviderRetry = false;
  let pendingBackoffMs = 0;
  const attempted = new Set();
  const skipped = [];

  for (let i = 0; i < chain.length; i++) {
    const entry = chain[i];
    const { provider, model, apiKeyOverride } = entry;
    const routeKey = routeKeyOf(entry, opts.env); const resolvedModel = resolvedModelOf(entry, opts.env); const slot = credentialSlotOf(entry);
    if (attempted.has(routeKey)) continue;
    if (circuitOpen(provider.id, resolvedModel, Date.now(), slot)) {
      recordOutcome(entry, "circuit_skip");
      skipped.push(entry);
      continue;
    }
    if (i > 0) messages = trimMessagesForRetry(messages, { budgetChars: 32_000 });
    if (pendingBackoffMs > 0) {
      await sleepBeforeFallback(pendingBackoffMs, opts.signal, opts.backoffSleep);
      pendingBackoffMs = 0;
    }
    attempted.add(routeKey);
    recordOutcome(entry, "attempt");
    const attempt = attemptSignal(opts.signal);
    let release = null;
    try {
      release = await acquireProviderSlot(
        provider.id, resolvedModel, queueOpts(opts, entry, attempt.signal));
    } catch (err) {
      attempt.cleanup();
      if (opts.signal?.aborted) throw err;
      enrichRouteMetadata(err, entry);
      if (err?.code !== "provider_busy") throw err;
      recordOutcome(entry, "busy");
      lastError = err;
      pendingBackoffMs = 0;
      continue;
    }
    let slotHeld = true;
    const releaseSlot = (outcome) => {
      if (slotHeld) { slotHeld = false; release?.(outcome); }
    };
    const budgeted = budgetedOpts(opts, entry, messages);
    const iterator = provider
      .stream({ ...opts, messages: budgeted.messages,
        maxTokens: budgeted.maxTokens, model, apiKeyOverride,
        signal: attempt.signal })
      [Symbol.asyncIterator]();

    let timer = null;
    let timedOut = false;
    try {
      const first = await Promise.race([
        iterator.next(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            attempt.abort();
            reject(timeoutError());
          }, timeoutMs);
        }),
      ]);
      if (timer) clearTimeout(timer);

      if (!first.done && first.value) {
        // First chunk is not success: the coordinated outcome is
        // reported atomically with release when the stream actually
        // completes (ok), fails (failure), or is abandoned (neutral).
        return {
          firstChunk: first.value,
          iterator: wrapIterator(iterator, (outcome) => {
            attempt.cleanup();
            if (outcome?.ok === true) {
              recordCircuit(provider.id, resolvedModel, true, Date.now(), undefined, slot);
              recordOutcome(entry, "success");
            } else if (outcome?.ok === false) {
              recordCircuit(provider.id, model, false, Date.now(), outcome.err);
              recordOutcome(entry, "failure", outcome.err);
            }
            releaseSlot(outcome?.ok === undefined ? undefined
              : { ok: outcome.ok, code: outcome.err?.code,
                  retryAfterSeconds: outcome.err?.retryAfterSeconds,
                  limitKind: outcome.err?.limitKind });
          }),
          providerId: provider.id,
          model,
        };
      }
      // Stream ended with no text: retryable, try the next provider.
      attempt.cleanup();
      lastError = enrichRouteMetadata(new ProviderError(
        502,
        "provider_empty_response",
        "The AI provider returned an empty response. Please try again."
      ), entry);
      releaseSlot({ ok: false, code: lastError.code });
      recordCircuit(provider.id, model, false, Date.now(), lastError);
      recordOutcome(entry, "failure", lastError);
      pendingBackoffMs = 0;
    } catch (err) {
      if (timer) clearTimeout(timer);
      // Best-effort upstream cancel; never block fallback on it.
      try {
        iterator.return?.()?.catch?.(() => {});
      } catch {
        /* ignore */
      }
      attempt.cleanup();
      if (opts.signal?.aborted) { releaseSlot(); throw err; }
      const failure = timedOut || (isAbortError(err) && attempt.signal.aborted)
        ? timeoutError()
        : err;
      enrichRouteMetadata(failure, entry);
      // Coordinated outcome: retryable upstream failures trip the
      // DO circuit; provider-rejected (400/content) stays neutral.
      releaseSlot(isRetryableProviderError(failure) &&
        !isProviderRejectedError(failure) && failure.code !== "provider_busy"
        ? { ok: false, code: failure.code,
            retryAfterSeconds: failure.retryAfterSeconds,
            limitKind: failure.limitKind }
        : undefined);
      if (isProviderRejectedError(failure)) {
        // Pre-first-chunk only (this whole loop is): next provider
        // with a trimmed history, or one trimmed same-provider retry.
        const plan = trimmedRetryPlan(
          messages, opts, i + 1 < chain.length, trimmedSameProviderRetry);
        if (plan?.action === "next") {
          messages = plan.messages;
          lastError = failure;
          pendingBackoffMs = 0;
          continue;
        }
        if (plan?.action === "retry-same") {
          trimmedSameProviderRetry = true;
          messages = plan.messages;
          attempted.delete(routeKey);
          i -= 1;
          lastError = failure;
          pendingBackoffMs = 0;
          continue;
        }
        throw failure;
      }
      if (!isRetryableProviderError(failure)) throw failure;
      recordCircuit(provider.id, model, false, Date.now(), failure);
      recordOutcome(entry, "failure", failure);
      lastError = failure;
      pendingBackoffMs = i + 1 < chain.length
        ? fallbackBackoffMs(failure, opts.randomImpl) : 0;
    }
  }
  throw finalProviderError(lastError, skipped);
}

function wrapIterator(iterator, cleanup) {
  let cleaned = false;
  const done = (outcome) => {
    if (!cleaned) {
      cleaned = true;
      cleanup(outcome);
    }
  };
  return {
    async next() {
      try {
        const result = await iterator.next();
        if (result.done) done({ ok: true });
        return result;
      } catch (err) {
        done({ ok: false, err });
        throw err;
      }
    },
    async return(value) {
      try {
        return await iterator.return?.(value);
      } finally {
        done(); // client disconnect: neutral, never trips circuit
      }
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}


// Cross-isolate capacity snapshot: coordinator state when the DO
// binding exists, local snapshot otherwise. Owner/health use only.
export async function providerCapacitySnapshotAsync(env, chain = [], now = Date.now()) {
  const local = providerCapacitySnapshot(chain, now);
  if (!env?.FTEEN_PROVIDER_COORDINATOR) return { ...local, coordinated: false };
  const routes = await Promise.all(local.routes.map(async (route) => {
    try {
      const snap = await coordinatedRouteSnapshot(env, route.providerId, route.resolvedModel || route.model, route.credentialSlot);
      return snap ? { ...route, ...snap, providerId: route.providerId,
        model: route.model, freeTier: route.freeTier, premium: route.premium } : route;
    } catch { return { ...route, coordinatorError: true }; }
  }));
  const queued = routes.reduce((n, r) => n + (r.queue?.queued || 0), 0);
  const circuitOpenCount = routes.filter((r) => r.circuitOpen).length;
  return { routes, coordinated: true, summary: {
    routes: routes.length,
    availableRoutes: routes.length - circuitOpenCount,
    circuitOpenRoutes: circuitOpenCount,
    queued,
    pressure: routes.length && circuitOpenCount === routes.length ? "exhausted"
      : circuitOpenCount || queued ? "degraded" : "healthy",
  } };
}

// In-request wait-and-retry: per-minute free buckets (Groq TPM,
// Gemini RPM, OpenRouter upstream 429) refill within a minute, so
// erroring immediately on the second message of a conversation is
// the worst possible behaviour. When every route is minute-limited
// we wait inside the request (Pages Functions have no wall-clock
// limit for HTTP requests; the client shows its calm thinking
// state) and retry the chain as buckets refill. A provider
// Retry-After longer than the remaining budget (daily quota) is
// NOT waited out: the honest busy error surfaces immediately.
// Budget: opts.waitBudgetMs, else env FTEEN_PROVIDER_WAIT_MS, else 0
// (callers opt in; background/test paths stay fail-fast by default).
export function providerWaitBudgetMs(opts) {
  // Default 75s in production; unit tests (node --test) stay
  // fail-fast unless they pass an explicit budget + mock sleep.
  const inTests = Boolean(globalThis.process?.env?.NODE_TEST_CONTEXT);
  const raw = opts?.waitBudgetMs ?? opts?.env?.FTEEN_PROVIDER_WAIT_MS ??
    (inTests ? 0 : 75_000);
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(120_000, Math.floor(n));
}
const WAITABLE_CODES = new Set([
  "provider_quota_exceeded", "provider_busy", "provider_unavailable",
  "provider_unreachable", "provider_timeout", "provider_stream_failed",
]);
export function waitRetryDelayMs(err, remainingMs, pass, random = Math.random) {
  if (!err || !WAITABLE_CODES.has(err.code) || remainingMs <= 0) return 0;
  const retryAfter = sanitiseRetryAfterSeconds(err.retryAfterSeconds);
  if (retryAfter !== undefined && retryAfter > 0) {
    if (retryAfter * 1000 > remainingMs) return 0; // daily-scale: don't wait
    return Math.min(retryAfter * 1000 + 250, remainingMs);
  }
  const base = Math.min(15_000 * 2 ** pass, 45_000);
  const r = typeof random === "function" ? Number(random()) : NaN;
  const jitter = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  return Math.min(Math.round(base * (0.75 + jitter * 0.5)), remainingMs);
}
async function withWaitRetry(run, opts) {
  const budget = providerWaitBudgetMs(opts);
  if (!budget) return run();
  const started = Date.now();
  let waited = 0;
  for (let pass = 0; pass < 8; pass++) {
    try {
      return await run();
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      const remaining = budget - Math.max(Date.now() - started, waited);
      const delay = waitRetryDelayMs(err, remaining, pass, opts.randomImpl);
      if (!delay) throw err;
      waited += delay;
      await sleepBeforeFallback(delay, opts.signal,
        opts.waitSleep || opts.backoffSleep);
    }
  }
  return run();
}
// Text attachments are inlined into the last user message before
// any route runs (Hark #38: a .txt sent as Gemini inlineData never
// reached the model, and text-only providers silently dropped it,
// so the model claimed nothing was attached). Every provider can
// read plain text in the message; binary attachments (images, PDF)
// stay as attachments for file-capable routes. Inlining is capped
// and truncation is labelled in-band — never a silent drop. A text
// attachment that is not valid UTF-8 fails honestly instead of
// being forwarded as bytes no provider can read.
export const MAX_INLINE_TEXT_CHARS = 100_000;
export function inlineTextAttachments(messages, attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  const textFiles = list.filter((a) => a?.mimeType === "text/plain");
  if (!textFiles.length) return { messages, attachments: list, inlined: [] };
  const blocks = [];
  const inlined = [];
  for (const file of textFiles) {
    let text;
    try {
      const bytes = Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0));
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new ProviderError(
        400,
        "attachment_unreadable",
        "The attached text file could not be read as UTF-8 text. Please re-save it as UTF-8 and try again."
      );
    }
    const name = typeof file.name === "string" && file.name
      ? file.name.slice(0, 120) : "attached.txt";
    const truncated = text.length > MAX_INLINE_TEXT_CHARS;
    const shown = truncated ? text.slice(0, MAX_INLINE_TEXT_CHARS) : text;
    blocks.push(
      `[Attached file: ${name}]\n${shown}` +
      (truncated
        ? `\n[Truncated: only the first ${MAX_INLINE_TEXT_CHARS} characters of ${name} are shown.]`
        : "") +
      `\n[/Attached file: ${name}]`
    );
    inlined.push(name);
  }
  const next = (messages || []).map((m) => ({ ...m }));
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i].role === "user") {
      next[i] = {
        ...next[i],
        content: `${next[i].content}\n\n${blocks.join("\n\n")}`,
      };
      break;
    }
  }
  return {
    messages: next,
    attachments: list.filter((a) => a?.mimeType !== "text/plain"),
    inlined,
  };
}
function withInlinedText(opts) {
  if (!opts?.attachments?.length) return opts;
  const { messages, attachments } =
    inlineTextAttachments(opts.messages, opts.attachments);
  return { ...opts, messages, attachments };
}

export async function generateWithFallback(chain, opts) {
  const prepared = withInlinedText(opts);
  return withWaitRetry(() => generateOnce(chain, prepared), prepared);
}
export async function streamWithFallback(chain, opts) {
  // Safe: streamOnce resolves at the first chunk; a failure before
  // that has produced no visible text, so waiting/retrying cannot
  // corrupt a partial answer.
  const prepared = withInlinedText(opts);
  return withWaitRetry(() => streamOnce(chain, prepared), prepared);
}
