// Shared helpers for provider adapters.
//
// Every adapter throws ProviderError with a client-safe `.status`,
// `.code` and `.message`. Raw upstream bodies are never forwarded:
// they can contain project ids, quota details, or other internals,
// and must never leak an API key.
//
// Provider-pressure metadata (all optional, all sanitised numbers /
// tokens — never keys, account ids, or upstream prose):
//   .retryAfterSeconds  provider-directed wait before retrying THIS
//                       provider+model (Retry-After / reset headers)
//   .providerId/.model  which route hit the limit
//   .freeTier           true when the exhausted route is a free tier
//   .limitKind          "rate_limit" | "quota" | "concurrency"
//   .rateLimit          { limitRequests, remainingRequests,
//                         limitTokens, remainingTokens } when the
//                         provider publishes those counters

// A retry wait longer than a day is not actionable guidance; clamp
// so a bogus header cannot park a route (or the user) forever.
export const MAX_RETRY_AFTER_SECONDS = 86_400;

const TOKEN_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MODEL_RE = /^[A-Za-z0-9@][A-Za-z0-9@._:/-]{0,127}$/;
const LIMIT_KINDS = new Set(["rate_limit", "quota", "concurrency"]);

export function sanitiseRetryAfterSeconds(value) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil(n));
}

function sanitiseRateLimit(rateLimit) {
  if (!rateLimit || typeof rateLimit !== "object") return undefined;
  const out = {};
  for (const key of ["limitRequests", "remainingRequests", "limitTokens", "remainingTokens"]) {
    const n = Number(rateLimit[key]);
    if (Number.isFinite(n) && n >= 0) out[key] = Math.floor(n);
  }
  return Object.keys(out).length ? out : undefined;
}

export class ProviderError extends Error {
  // meta: { retryAfterSeconds, providerId, model, freeTier,
  //         limitKind, rateLimit } — every field validated here so
  // no adapter can accidentally attach a secret or raw body text.
  constructor(status, code, message, upstreamStatus, meta = {}) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.code = code;
    // Allow the metadata object as the 4th argument for call sites
    // that have no upstream status token.
    if (upstreamStatus && typeof upstreamStatus === "object") {
      meta = upstreamStatus;
      upstreamStatus = undefined;
    }
    // Sanitised upstream status token only (e.g. "INVALID_ARGUMENT"),
    // never the upstream message/body: enough to tell a malformed
    // payload from a context-size rejection in logs, nothing more.
    if (typeof upstreamStatus === "string" && TOKEN_RE.test(upstreamStatus)) {
      this.upstreamStatus = upstreamStatus;
    }
    const m = meta && typeof meta === "object" ? meta : {};
    const retryAfterSeconds = sanitiseRetryAfterSeconds(m.retryAfterSeconds);
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
    if (typeof m.providerId === "string" && TOKEN_RE.test(m.providerId)) {
      this.providerId = m.providerId;
    }
    if (typeof m.model === "string" && MODEL_RE.test(m.model)) {
      this.model = m.model;
    }
    if (typeof m.freeTier === "boolean") this.freeTier = m.freeTier;
    if (LIMIT_KINDS.has(m.limitKind)) {
      this.limitKind = m.limitKind;
    } else if (code === "provider_quota_exceeded") {
      // A wait of an hour or more is a quota window (daily/hourly
      // free allowance), not a per-minute rate limit.
      this.limitKind = (this.retryAfterSeconds ?? 0) >= 3600 ? "quota" : "rate_limit";
    } else if (code === "provider_busy") {
      this.limitKind = "concurrency";
    }
    const rateLimit = sanitiseRateLimit(m.rateLimit);
    if (rateLimit) this.rateLimit = rateLimit;
  }

  // Client/log-safe shape: only the sanitised fields above. This is
  // what JSON.stringify(err) produces, so serialising an error can
  // never leak a key or an upstream body by accident.
  toJSON() {
    const out = { status: this.status, code: this.code, message: this.message };
    for (const key of ["retryAfterSeconds", "providerId", "model",
      "freeTier", "limitKind", "rateLimit", "upstreamStatus"]) {
      if (this[key] !== undefined) out[key] = this[key];
    }
    return out;
  }
}

export function isAbortError(err) {
  return err?.name === "AbortError" || err?.name === "TimeoutError";
}

// Combine the caller's signal (client disconnect / router attempt
// timeout) with an overall timeout, when the runtime supports it.
export function combinedSignal(signal, timeoutMs) {
  const signals = [];
  if (signal) signals.push(signal);
  if (timeoutMs && typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
    signals.push(AbortSignal.timeout(timeoutMs));
  }
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  return signals[0];
}

// ------------------------------------------- Retry-After / reset parsing
// Providers signal free-tier pressure in incompatible header dialects:
//   Retry-After: 30 | <HTTP-date>          (Cloudflare, Anthropic, …)
//   retry-after-ms: 30000                  (some OpenAI-compat APIs)
//   x-ratelimit-reset-requests: 2m59.56s   (Groq / OpenAI durations)
//   x-ratelimit-reset-tokens: 7.66s
//   x-ratelimit-reset: <epoch s|ms>        (various)
//   ratelimit-reset: 30                    (IETF draft, delta-seconds)
//   anthropic-ratelimit-*-reset: <ISO ts>  (Anthropic)
// Only the resulting wait in seconds is kept; header values
// themselves (and any other headers) are never forwarded.

function headerValue(headers, name) {
  if (!headers) return undefined;
  try {
    if (typeof headers.get === "function") {
      const v = headers.get(name);
      return v == null ? undefined : String(v);
    }
  } catch { /* fall through to plain-object handling */ }
  if (headers instanceof Map) {
    for (const [k, v] of headers) {
      if (String(k).toLowerCase() === name) return String(v);
    }
    return undefined;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0]).toLowerCase() === name) {
        return String(pair[1]);
      }
    }
    return undefined;
  }
  if (typeof headers === "object") {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === name) return String(headers[k]);
    }
  }
  return undefined;
}

// Compound duration ("1h2m3.5s", "500ms", Google RetryInfo "30s") to
// seconds, or undefined when the value is not exactly that shape.
export function parseDurationSeconds(value) {
  if (typeof value !== "string") return undefined;
  const s = value.trim().toLowerCase();
  if (!s || s.length > 40) return undefined;
  const parts = [...s.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)];
  if (!parts.length || parts.map((p) => p[0]).join("") !== s.replace(/\s+/g, "")) {
    return undefined;
  }
  const factor = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86_400 };
  return parts.reduce((sum, p) => sum + Number(p[1]) * factor[p[2]], 0);
}

// One header value -> wait seconds from `now`. Handles delta-seconds,
// durations, HTTP-dates / ISO timestamps, and epoch s/ms resets.
function resetValueToSeconds(raw, now) {
  if (raw == null) return undefined;
  const s = String(raw).trim();
  if (!s || s.length > 80) return undefined;
  const duration = parseDurationSeconds(s);
  if (duration !== undefined) return sanitiseRetryAfterSeconds(duration);
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    // Epoch resets dwarf any plausible delta: >1e12 is epoch ms,
    // >1e9 epoch s (a >31-year delta-seconds is never intended).
    if (n > 1e12) return sanitiseRetryAfterSeconds((n - now) / 1000);
    if (n > 1e9) return sanitiseRetryAfterSeconds(n - now / 1000);
    return sanitiseRetryAfterSeconds(n);
  }
  // Only date-shaped values (HTTP-date / ISO timestamp) reach
  // Date.parse, which otherwise accepts junk like "-5".
  const when = /(?:GMT|UTC|T\d|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b)/.test(s)
    ? Date.parse(s) : NaN;
  if (Number.isFinite(when)) {
    return sanitiseRetryAfterSeconds(Math.max(0, (when - now) / 1000));
  }
  return undefined;
}

const RESET_HEADERS = [
  "x-ratelimit-reset-requests",
  "x-ratelimit-reset-tokens",
  "x-ratelimit-reset",
  "x-rate-limit-reset",
  "ratelimit-reset",
  "x-ratelimit-reset-after",
  "anthropic-ratelimit-requests-reset",
  "anthropic-ratelimit-tokens-reset",
  "anthropic-ratelimit-input-tokens-reset",
  "anthropic-ratelimit-output-tokens-reset",
];

// Provider-directed wait in seconds, or undefined when the provider
// gave no usable signal. An explicit Retry-After wins; otherwise
// the latest reset wins (requests AND tokens must both refill).
export function parseRetryAfterSeconds(headers, now = Date.now()) {
  const explicit = resetValueToSeconds(headerValue(headers, "retry-after"), now);
  if (explicit !== undefined) return explicit;
  const explicitMs = headerValue(headers, "retry-after-ms");
  if (explicitMs != null && /^\d+(?:\.\d+)?$/.test(String(explicitMs).trim())) {
    return sanitiseRetryAfterSeconds(Number(explicitMs) / 1000);
  }
  let latest;
  for (const name of RESET_HEADERS) {
    const seconds = resetValueToSeconds(headerValue(headers, name), now);
    if (seconds !== undefined && (latest === undefined || seconds > latest)) {
      latest = seconds;
    }
  }
  return latest;
}

// Published limit counters (numbers only) for clear free-limit
// metadata. Absent/garbage counters are simply omitted.
export function parseRateLimitHeaders(headers) {
  const num = (...names) => {
    for (const name of names) {
      const raw = headerValue(headers, name);
      if (raw != null && /^\d+$/.test(String(raw).trim())) return Number(raw);
    }
    return undefined;
  };
  return sanitiseRateLimit({
    limitRequests: num("x-ratelimit-limit-requests",
      "anthropic-ratelimit-requests-limit"),
    remainingRequests: num("x-ratelimit-remaining-requests",
      "anthropic-ratelimit-requests-remaining"),
    limitTokens: num("x-ratelimit-limit-tokens",
      "anthropic-ratelimit-tokens-limit",
      "anthropic-ratelimit-input-tokens-limit"),
    remainingTokens: num("x-ratelimit-remaining-tokens",
      "anthropic-ratelimit-tokens-remaining",
      "anthropic-ratelimit-input-tokens-remaining"),
  });
}

// Best-effort extraction of ONLY machine-readable pressure signals
// from an error body: a status token (Google: error.status,
// OpenAI-compat: error.code/type) and a retry delay (Google
// RetryInfo retryDelay "30s", numeric retry_after fields). The
// human-readable message is never read out.
export async function upstreamErrorInfoOf(response) {
  try {
    const json = await response.clone().json();
    const token = json?.error?.status || json?.error?.code || json?.error?.type;
    const info = {};
    if (typeof token === "string" && TOKEN_RE.test(token)) info.upstreamStatus = token;
    let retryAfterSeconds;
    const details = json?.error?.details;
    if (Array.isArray(details)) {
      for (const d of details) {
        const parsed = parseDurationSeconds(
          typeof d?.retryDelay === "string" ? d.retryDelay : "");
        if (parsed !== undefined) {
          retryAfterSeconds = sanitiseRetryAfterSeconds(parsed);
          break;
        }
      }
    }
    if (retryAfterSeconds === undefined) {
      const numeric = json?.error?.retry_after_seconds ??
        json?.error?.retry_after ?? json?.error?.metadata?.retry_after_seconds;
      if (typeof numeric === "number") {
        retryAfterSeconds = sanitiseRetryAfterSeconds(numeric);
      }
    }
    if (retryAfterSeconds !== undefined) info.retryAfterSeconds = retryAfterSeconds;
    return info;
  } catch {
    return {};
  }
}

export async function upstreamStatusOf(response) {
  return (await upstreamErrorInfoOf(response)).upstreamStatus;
}

// Map an upstream HTTP failure to a safe ProviderError. The upstream
// error body/message is deliberately never forwarded verbatim.
// meta: { headers, now, retryAfterSeconds, providerId, model,
//         freeTier, limitKind, rateLimit } — headers are parsed for
// Retry-After/reset + limit counters and then discarded.
export function mapHttpError(status, upstreamStatus, meta = {}) {
  const m = meta && typeof meta === "object" ? meta : {};
  const fromHeaders = m.headers
    ? parseRetryAfterSeconds(m.headers, m.now ?? Date.now())
    : undefined;
  const retryAfterSeconds = sanitiseRetryAfterSeconds(
    m.retryAfterSeconds ?? fromHeaders);
  const rateLimit = sanitiseRateLimit(m.rateLimit) ??
    (m.headers ? parseRateLimitHeaders(m.headers) : undefined);
  const err = mapHttpErrorInner(status);
  if (typeof upstreamStatus === "string" && TOKEN_RE.test(upstreamStatus)) {
    err.upstreamStatus = upstreamStatus;
  }
  // Re-attach through the constructor's validation rules by building
  // a probe: keeps every sanitiser in exactly one place.
  const probe = new ProviderError(err.status, err.code, err.message, undefined, {
    retryAfterSeconds,
    providerId: m.providerId,
    model: m.model,
    freeTier: m.freeTier,
    limitKind: m.limitKind,
    rateLimit,
  });
  for (const key of ["retryAfterSeconds", "providerId", "model",
    "freeTier", "limitKind", "rateLimit"]) {
    if (probe[key] !== undefined) err[key] = probe[key];
  }
  return err;
}

// One-call adapter helper for a non-ok upstream Response: reads only
// the sanitised body signals + pressure headers, cancels the body,
// and returns the safe ProviderError to throw.
export async function providerErrorFromResponse(response, meta = {}) {
  const info = await upstreamErrorInfoOf(response);
  try {
    await response.body?.cancel();
  } catch {
    /* ignore */
  }
  return mapHttpError(response.status, info.upstreamStatus, {
    ...meta,
    headers: meta.headers ?? response.headers,
    // Explicit header guidance (parsed in mapHttpError) outranks a
    // body retry delay, so only pass the body value as a fallback
    // when no header signal exists.
    retryAfterSeconds: meta.retryAfterSeconds ??
      (parseRetryAfterSeconds(response.headers, meta.now ?? Date.now()) ??
        info.retryAfterSeconds),
  });
}

function mapHttpErrorInner(status) {
  if (status === 429) {
    // Deliberately generic: an upstream (often free-tier) limit is
    // our capacity problem to route around, never a limit shown to
    // the user — their points are the only intended user limit.
    // The precise wait lives in retryAfterSeconds metadata for
    // circuit/backoff/monitoring, not in this message.
    return new ProviderError(
      429,
      "provider_quota_exceeded",
      "Fateen is handling a lot of requests right now. Please try again in a moment."
    );
  }
  if (status === 413) {
    // Payload too large (e.g. Groq TPM/context on a long main-chat
    // history): same recovery as a shape rejection — the router
    // retries trimmed / moves to the next provider instead of
    // surfacing a generic 502 for every route.
    return new ProviderError(
      400,
      "provider_rejected_request",
      "The AI provider rejected this request. Check the message and any attachments, then try again."
    );
  }
  if (status === 400 || status === 422) {
    return new ProviderError(
      400,
      "provider_rejected_request",
      "The AI provider rejected this request. Check the message and any attachments, then try again."
    );
  }
  if (status === 401 || status === 403) {
    // Almost always a missing/invalid/restricted server API key.
    return new ProviderError(
      503,
      "provider_not_configured",
      "The AI provider is not configured correctly on the server."
    );
  }
  if (status === 404) {
    return new ProviderError(
      503,
      "provider_model_unavailable",
      "The requested AI model is not available from the provider."
    );
  }
  if (status === 408 || status === 504) {
    return new ProviderError(
      504,
      "provider_timeout",
      "The AI provider took too long to respond. Please try again."
    );
  }
  if (status >= 500) {
    return new ProviderError(
      502,
      "provider_unavailable",
      "The AI provider is temporarily unavailable. Please try again."
    );
  }
  return new ProviderError(
    502,
    "provider_error",
    "The AI provider returned an unexpected error. Please try again."
  );
}

// -------------------------------------- per provider+model concurrency
// Capacity for many users on scarce (mostly free) routes: cap
// concurrent upstream calls per provider+model, queue briefly, and
// schedule fairly per user so one heavy user cannot starve others
// or convert everyone's requests into upstream 429s.
//
// - Global cap per provider+model (free routes low, paid routes
//   higher: paid capacity is the backbone when enabled).
// - Per-user cap within a route (default 1 concurrent + a bounded
//   queue) keyed by an opaque fairnessKey/userKey. The raw key is
//   hashed before storage and never appears in stats/errors. When
//   no key is supplied each request is its own bucket (fairness
//   needs the caller to identify the user; see
//   docs/provider-capacity.md for the wiring point).
// - Fair scheduling: a freed slot goes to the queued user with the
//   fewest active calls on this route (oldest waiter breaks ties),
//   not simply to whoever flooded the queue first.
// - A waiter that aborts or times out is removed and NEVER runs
//   later (no duplicated upstream request); a full queue sheds
//   immediately as retryable provider_busy so the router falls back
//   to another route instead of piling on or failing the user.
// Best-effort per isolate, like the router circuit breaker.

export const PROVIDER_CONCURRENCY_DEFAULT = 2;
export const PAID_PROVIDER_CONCURRENCY_DEFAULT = 8;
export const PROVIDER_CONCURRENCY_PER_USER_DEFAULT = 1;
export const PROVIDER_QUEUE_TIMEOUT_MS_DEFAULT = 8_000;
export const PROVIDER_QUEUE_MAX_DEFAULT = 16;
export const PROVIDER_QUEUE_MAX_PER_USER_DEFAULT = 4;

const PROVIDER_QUEUES = new Map();
let anonBucketCounter = 0;

export function providerQueueKey(providerId, model, credentialSlot) {
  return `${providerId}:${credentialSlot || "primary"}:${model || "default"}`;
}

// FNV-1a hash: fairness buckets need stability, not the raw user id.
export function fairnessBucket(fairnessKey) {
  if (fairnessKey == null || fairnessKey === "") {
    // Globally unique: a per-isolate counter collides in the DO.
    return `anon:${globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${++anonBucketCounter}-${Math.random().toString(36).slice(2)}`}`;
  }
  const text = String(fairnessKey);
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `u:${hash.toString(36)}`;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

// Operator tuning (plain env vars, clamped). Paid routes get a
// higher default concurrency; every limit can be overridden per
// call (tests) or per deployment (env).
export function providerPressureLimits(env, overrides = {}) {
  const paid = overrides.paid === true || overrides.freeTier === false;
  return {
    maxConcurrent: clampInt(
      overrides.maxConcurrent ?? (paid
        ? env?.ALWAKIL_PAID_PROVIDER_CONCURRENCY
        : env?.ALWAKIL_PROVIDER_CONCURRENCY),
      paid ? PAID_PROVIDER_CONCURRENCY_DEFAULT
        : PROVIDER_CONCURRENCY_DEFAULT, 1, 32),
    maxConcurrentPerUser: clampInt(
      overrides.maxConcurrentPerUser ??
        env?.ALWAKIL_PROVIDER_CONCURRENCY_PER_USER,
      PROVIDER_CONCURRENCY_PER_USER_DEFAULT, 1, 8),
    queueTimeoutMs: clampInt(
      overrides.queueTimeoutMs ?? env?.ALWAKIL_PROVIDER_QUEUE_TIMEOUT_MS,
      PROVIDER_QUEUE_TIMEOUT_MS_DEFAULT, 0, 60_000),
    maxQueue: clampInt(
      overrides.maxQueue ?? env?.ALWAKIL_PROVIDER_QUEUE_MAX,
      PROVIDER_QUEUE_MAX_DEFAULT, 0, 256),
    maxQueuePerUser: clampInt(
      overrides.maxQueuePerUser ?? env?.ALWAKIL_PROVIDER_QUEUE_MAX_PER_USER,
      PROVIDER_QUEUE_MAX_PER_USER_DEFAULT, 0, 32),
  };
}

function busyError(providerId, model, meta) {
  return new ProviderError(
    503,
    "provider_busy",
    "Fateen is handling a lot of requests right now. Please try again in a moment.",
    undefined,
    { providerId, model, freeTier: meta?.freeTier, limitKind: "concurrency" }
  );
}

function abortReason(signal) {
  return signal?.reason ||
    new DOMException("The request was aborted.", "AbortError");
}

// Acquire one slot for providerId+model. Resolves an idempotent
// release function. Rejects with the abort reason when `signal`
// fires while queued, or ProviderError(provider_busy) on queue
// timeout / full queue (global or per-user).
export function acquireProviderSlot(providerId, model, {
  signal, env, maxConcurrent, maxConcurrentPerUser, queueTimeoutMs,
  maxQueue, maxQueuePerUser, freeTier, paid, fairnessKey, userKey, credentialSlot,
} = {}) {
  const limits = providerPressureLimits(env, {
    maxConcurrent, maxConcurrentPerUser, queueTimeoutMs, maxQueue,
    maxQueuePerUser, freeTier, paid,
  });
  const key = providerQueueKey(providerId, model, credentialSlot);
  const bucket = fairnessBucket(fairnessKey ?? userKey);
  let entry = PROVIDER_QUEUES.get(key);
  if (!entry) {
    entry = { active: 0, waiters: [], activeByUser: new Map(), seq: 0 };
    PROVIDER_QUEUES.set(key, entry);
  }
  entry.maxConcurrent = limits.maxConcurrent;
  entry.maxConcurrentPerUser = limits.maxConcurrentPerUser;
  const activeOf = (b) => entry.activeByUser.get(b) || 0;
  const cleanupEntry = () => {
    if (entry.active === 0 && entry.waiters.length === 0 &&
        PROVIDER_QUEUES.get(key) === entry) {
      PROVIDER_QUEUES.delete(key);
    }
  };
  const grant = (b) => {
    entry.active += 1;
    entry.activeByUser.set(b, activeOf(b) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      // A test reset may have detached this entry; never drive a
      // fresh entry's counters negative on a stale release.
      if (PROVIDER_QUEUES.get(key) !== entry) return;
      entry.active = Math.max(0, entry.active - 1);
      const left = activeOf(b) - 1;
      if (left > 0) entry.activeByUser.set(b, left);
      else entry.activeByUser.delete(b);
      pump();
      cleanupEntry();
    };
    release.report = () => {};
    release.coordinated = false;
    return release;
  };
  const pump = () => {
    while (entry.active < entry.maxConcurrent && entry.waiters.length) {
      // Fair pick: fewest active calls for that user on this route,
      // then oldest waiter. A user at their per-user cap is skipped
      // while others wait, but never blocks the whole queue.
      let bestIdx = -1;
      for (let i = 0; i < entry.waiters.length; i++) {
        const w = entry.waiters[i];
        if (w.settled) continue;
        if (activeOf(w.bucket) >= entry.maxConcurrentPerUser) continue;
        if (bestIdx === -1 ||
            activeOf(w.bucket) < activeOf(entry.waiters[bestIdx].bucket) ||
            (activeOf(w.bucket) === activeOf(entry.waiters[bestIdx].bucket) &&
             w.seq < entry.waiters[bestIdx].seq)) {
          bestIdx = i;
        }
      }
      if (bestIdx === -1) break;
      const [waiter] = entry.waiters.splice(bestIdx, 1);
      waiter.settled = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.signal?.removeEventListener?.("abort", waiter.onAbort);
      waiter.resolve(grant(waiter.bucket));
    }
    // Drop settled waiters (aborted/timed out) so stats stay true.
    if (entry.waiters.some((w) => w.settled)) {
      entry.waiters = entry.waiters.filter((w) => !w.settled);
    }
  };

  if (signal?.aborted) { cleanupEntry(); return Promise.reject(abortReason(signal)); }
  if (entry.active < limits.maxConcurrent &&
      entry.waiters.length === 0 &&
      activeOf(bucket) < limits.maxConcurrentPerUser) {
    return Promise.resolve(grant(bucket));
  }
  const queuedForUser = entry.waiters
    .filter((w) => !w.settled && w.bucket === bucket).length;
  if (entry.waiters.length >= limits.maxQueue ||
      queuedForUser >= limits.maxQueuePerUser) {
    cleanupEntry();
    return Promise.reject(busyError(providerId, model, { freeTier }));
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve, reject, settled: false, timer: null, signal,
      onAbort: null, bucket, seq: entry.seq++,
    };
    const settle = (fn, value) => {
      if (waiter.settled) return;
      waiter.settled = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      signal?.removeEventListener?.("abort", waiter.onAbort);
      const idx = entry.waiters.indexOf(waiter);
      if (idx !== -1) entry.waiters.splice(idx, 1);
      cleanupEntry();
      fn(value);
    };
    waiter.onAbort = () => settle(reject, abortReason(signal));
    signal?.addEventListener?.("abort", waiter.onAbort, { once: true });
    if (limits.queueTimeoutMs > 0) {
      waiter.timer = setTimeout(
        () => settle(reject, busyError(providerId, model, { freeTier })),
        limits.queueTimeoutMs);
      // Deliberately ref'd: this timer is the only thing that can
      // settle the queued promise. unref() lets Node's event loop
      // drain first, cancelling the waiter (and, under node --test,
      // the rest of the file) instead of shedding it as busy.
    }
    entry.waiters.push(waiter);
    // A slot may be free while this user was over their per-user
    // cap at grant-check time only because others were queued;
    // pump keeps scheduling fair and work-conserving.
    pump();
  });
}

export async function withProviderSlot(providerId, model, opts, fn) {
  const release = await acquireProviderSlot(providerId, model, opts);
  try {
    return await fn();
  } finally {
    release();
  }
}

// Monitoring shape: counts only, never user keys or secrets.
export function providerQueueStats(providerId, model, credentialSlot) {
  const entry = PROVIDER_QUEUES.get(providerQueueKey(providerId, model, credentialSlot));
  if (!entry) return { active: 0, queued: 0, users: 0, maxConcurrent: null };
  const queuedUsers = new Set(
    entry.waiters.filter((w) => !w.settled).map((w) => w.bucket));
  return {
    active: entry.active,
    queued: entry.waiters.filter((w) => !w.settled).length,
    users: new Set([...entry.activeByUser.keys(), ...queuedUsers]).size,
    maxConcurrent: entry.maxConcurrent ?? null,
  };
}

export function resetProviderQueuesForTests() {
  for (const entry of PROVIDER_QUEUES.values()) {
    for (const waiter of entry.waiters) {
      if (waiter.settled) continue;
      waiter.settled = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.signal?.removeEventListener?.("abort", waiter.onAbort);
      waiter.reject(new DOMException("Queue reset.", "AbortError"));
    }
    entry.waiters.length = 0;
    entry.active = 0;
    entry.activeByUser.clear();
  }
  PROVIDER_QUEUES.clear();
}

// ------------------------------------------------- message sanitising
// Providers reject (HTTP 400, provider_rejected_request) histories
// that do not alternate user/assistant, start with an assistant turn,
// or carry empty turns — and free-tier fallbacks also reject contexts
// that are simply too large. A background step is ONE user message
// whose checkpoint grows every step, and a fallback finish appends a
// tool-digest user turn after a user turn, so both shapes occur in
// practice. Sanitising/trimming here keeps every adapter's payload
// valid instead of relying on each caller to remember.

// Head+tail truncation: instructions/objective live at the head of a
// background-step message and the current step at its tail, so both
// ends survive and only the accumulated middle is elided.
export function truncateMiddleText(text, maxChars) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return s;
  if (maxChars <= 40) return s.slice(0, Math.max(0, maxChars));
  const marker = "\n…[context trimmed to fit the provider]…\n";
  const keep = maxChars - marker.length;
  const head = Math.ceil(keep * 0.55);
  return s.slice(0, head) + marker + s.slice(s.length - (keep - head));
}

// Normalise to alternating user/assistant turns starting with user:
// drop empty/non-string turns and leading assistant turns, merge
// consecutive same-role turns. Returns the input array unchanged
// (same reference) when it is already valid, so callers/tests that
// rely on pass-through identity for ordinary chats keep it.
export function sanitizeChatMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let valid = list.length > 0;
  for (let i = 0; i < list.length && valid; i++) {
    const m = list[i];
    valid =
      (m?.role === "user" || m?.role === "assistant") &&
      typeof m.content === "string" &&
      m.content.trim() !== "" &&
      m.role === (i % 2 === 0 ? "user" : "assistant");
  }
  if (valid) return list;
  const out = [];
  for (const m of list) {
    if (m?.role !== "user" && m?.role !== "assistant") continue;
    if (typeof m.content !== "string" || m.content.trim() === "") continue;
    if (out.length === 0 && m.role !== "user") continue; // leading assistant
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += `\n\n${m.content}`;
    else out.push({ role: m.role, content: m.content });
  }
  return out;
}

// Shrink a history for a retry after provider_rejected_request (or
// for a smaller-context fallback): sanitise, then elide the middle of
// the largest turns until the total fits. The newest turn keeps its
// head and tail, so the actual request/current step survives.
export function trimMessagesForRetry(messages, { budgetChars = 24_000 } = {}) {
  const out = sanitizeChatMessages(messages).map((m) => ({ ...m }));
  let total = out.reduce((n, m) => n + m.content.length, 0);
  // Drop oldest whole turns first (keeping at least the newest pair
  // shape valid: the remainder must still start with user).
  while (total > budgetChars && out.length > 2) {
    const dropped = out.splice(0, 2); // one user+assistant pair
    total -= dropped.reduce((n, m) => n + m.content.length, 0);
  }
  while (total > budgetChars && out.length > 0) {
    const largest = out.reduce((a, m) => (m.content.length > a.content.length ? m : a), out[0]);
    if (largest.content.length <= 200) break;
    const target = Math.max(200, largest.content.length - (total - budgetChars));
    const before = largest.content.length;
    largest.content = truncateMiddleText(largest.content, target);
    total -= before - largest.content.length;
    if (largest.content.length >= before) break;
  }
  return out;
}

export function isProviderRejectedError(err) {
  return err?.code === "provider_rejected_request";
}

// Parse an SSE byte stream, yielding one event block at a time.
// Shared by streaming adapters.
export async function* sseEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const eventText = buffer.slice(0, sep);
        const sepLen = buffer.slice(sep).match(/^\r?\n\r?\n/)[0].length;
        buffer = buffer.slice(sep + sepLen);
        yield eventText;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) yield buffer;
  } finally {
    try {
      // If the consumer stopped early (client disconnect, router
      // timeout), cancel the upstream body instead of leaving it open.
      await reader.cancel();
    } catch {
      /* ignore */
    }
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

// Extract the joined `data:` payload of one SSE event block, or null
// when the block is a comment/keep-alive with no data lines.
export function sseData(eventText) {
  const dataLines = eventText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
  if (dataLines.length === 0) return null;
  return dataLines.join("\n");
}
