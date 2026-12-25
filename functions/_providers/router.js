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

import { geminiProvider, geminiProApiKey, resolveGeminiProModel } from "./gemini.js";
import { claudeProvider } from "./claude.js";
import { groqProvider } from "./groq.js";
import { openRouterProvider } from "./openrouter.js";
import { metaProvider } from "./meta.js";
import { cloudflareAiProvider } from "./cloudflare-ai.js";
import {
  CLOUDFLARE_AI_DEFAULT_MODEL, CLOUDFLARE_AI_HEAVY_MODEL,
  GROQ_MODELS, META_ECONOMY_MODEL, META_HEAVY_MODEL, META_PRO_MODEL,
  OPENROUTER_FREE_MODELS, paidModelsEnabled,
} from "./catalog.js";

import {
  ProviderError, isAbortError, isProviderRejectedError,
  trimMessagesForRetry,
} from "./shared.js";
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
const CIRCUIT = new Map();
const CIRCUIT_FAILURES = 3;
const CIRCUIT_OPEN_MS = 60_000;
export function circuitOpen(providerId, model, now = Date.now()) {
  const entry = CIRCUIT.get(`${providerId}:${model}`);
  return Boolean(entry && entry.openUntil > now);
}
export function recordCircuit(providerId, model, ok, now = Date.now()) {
  const key = `${providerId}:${model}`;
  if (ok) { CIRCUIT.delete(key); return; }
  const entry = CIRCUIT.get(key) || { failures: 0, openUntil: 0 };
  entry.failures += 1;
  if (entry.failures >= CIRCUIT_FAILURES) {
    entry.openUntil = now + CIRCUIT_OPEN_MS;
    entry.failures = 0;
  }
  CIRCUIT.set(key, entry);
}
export function resetCircuitsForTests() { CIRCUIT.clear(); }

// Ordered [{ provider, model, premium?, free? }] attempts.
// Privacy: sensitive content never goes to Gemini Free or
// OpenRouter. EEA/CH/UK standard content never goes to Gemini Free.
// Zero-spend: paid providers (Meta/Claude/Gemini Pro) appear only
// when paidModelsEnabled(env) — a key alone never spends.
// Attachments: standard files may use Gemini Free outside blocked
// regions; sensitive files only paid Claude/Gemini Pro, otherwise
// the caller reports attachments_unavailable honestly.
export function buildProviderChain(env, {
  primaryModel, hasAttachments, tier = "free", heavy = false,
  privacy = null,
} = {}) {
  const paid = paidModelsEnabled(env);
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

  if (hasAttachments) {
    if (!sensitive && geminiFreeAllowed) {
      push(geminiProvider, primaryModel, { free: true });
      return chain;
    }
    if (paid && tier === "pro") {
      push(claudeProvider, claudeProvider.resolveModel(env), { premium: true });
      const proKey = geminiProApiKey(env);
      if (proKey) {
        chain.push({ provider: geminiProvider,
          model: resolveGeminiProModel(env), apiKeyOverride: proKey,
          premium: true });
      }
    }
    return chain;
  }

  if (paid && tier === "pro" && heavy) {
    push(metaProvider, META_HEAVY_MODEL, { premium: true });
    push(claudeProvider, claudeProvider.resolveModel(env), { premium: true });
    push(metaProvider, META_PRO_MODEL, { premium: true });
    const proKey = geminiProApiKey(env);
    if (proKey) {
      chain.push({ provider: geminiProvider,
        model: resolveGeminiProModel(env), apiKeyOverride: proKey,
        premium: true });
    }
  } else if (paid && tier === "pro") {
    // Ordinary Pro replies: cheapest paid Meta tier first.
    push(metaProvider, META_ECONOMY_MODEL, { premium: true });
  }

  if (geminiFreeAllowed) {
    push(geminiProvider, primaryModel, { free: true });
  }
  // Privacy-safe free core (ZDR/no-training routes).
  push(cloudflareAiProvider, heavy
    ? CLOUDFLARE_AI_HEAVY_MODEL : CLOUDFLARE_AI_DEFAULT_MODEL, { free: true });
  const groqFirst = groqProvider.resolveModel(env);
  for (const model of [groqFirst,
    ...GROQ_MODELS.filter((m) => m !== groqFirst)]) {
    push(groqProvider, model, { free: true });
  }
  if (heavy) {
    push(cloudflareAiProvider, CLOUDFLARE_AI_DEFAULT_MODEL, { free: true });
  }
  if (!nonStandard) {
    // Two exact free models: enough fallback without burning the
    // shared 50/day free-model budget on a long failure parade.
    const first = openRouterProvider.resolveModel(env);
    push(openRouterProvider, first, { free: true });
    const second = OPENROUTER_FREE_MODELS.find((m) => m !== first);
    if (second) push(openRouterProvider, second, { free: true });
  }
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

// Non-streaming: try each provider in order until one answers.
// Returns { text, providerId, model }. Throws the last error, or a
// non-retryable error immediately. Client aborts propagate as-is.
export async function generateWithFallback(chain, opts) {
  let lastError = null;
  let messages = opts.messages;
  let trimmedSameProviderRetry = false;
  for (let i = 0; i < chain.length; i++) {
    const { provider, model, apiKeyOverride } = chain[i];
    if (circuitOpen(provider.id, model) && i + 1 < chain.length) continue;
    // Fallback models (free tier) have smaller contexts than Gemini:
    // never hand them an untrimmed accumulated history.
    if (i > 0) messages = trimMessagesForRetry(messages, { budgetChars: 32_000 });
    const attempt = attemptSignal(opts.signal);
    try {
      const { text } = await provider.generate({
        ...opts,
        messages,
        model,
        apiKeyOverride,
        signal: attempt.signal,
      });
      recordCircuit(provider.id, model, true);
      return { text, providerId: provider.id, model };
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      if (isProviderRejectedError(err)) {
        const trimmed = trimMessagesForRetry(messages, { budgetChars: 24_000 });
        const shrank =
          trimmed.reduce((n, m) => n + m.content.length, 0) <
          (messages || []).reduce((n, m) => n + (m.content?.length || 0), 0) * 0.9;
        if (i + 1 < chain.length) {
          messages = trimmed; // next provider, smaller valid payload
          lastError = err;
          continue;
        }
        if (!trimmedSameProviderRetry && shrank && !opts.attachments?.length) {
          trimmedSameProviderRetry = true;
          messages = trimmed;
          i -= 1; // one trimmed retry on the same provider
          lastError = err;
          continue;
        }
        throw err;
      }
      if (!isRetryableProviderError(err)) throw err;
      recordCircuit(provider.id, model, false);
      lastError = err;
    } finally {
      attempt.cleanup();
    }
  }
  throw lastError || new ProviderError(
    503,
    "provider_not_configured",
    "No AI provider is configured on the server."
  );
}

// Streaming: pull the first chunk from each provider in order.
// Resolves { firstChunk, iterator, providerId, model } where iterator
// yields the remaining chunks. The attempt signal stays linked to the
// client for the life of the stream; the first-chunk timer does not.
export async function streamWithFallback(chain, opts) {
  const timeoutMs = opts.firstChunkTimeoutMs ?? firstChunkTimeoutMs(opts.env);
  let lastError = null;
  let messages = opts.messages;
  let trimmedSameProviderRetry = false;

  for (let i = 0; i < chain.length; i++) {
    const { provider, model, apiKeyOverride } = chain[i];
    if (circuitOpen(provider.id, model) && i + 1 < chain.length) continue;
    if (i > 0) messages = trimMessagesForRetry(messages, { budgetChars: 32_000 });
    const attempt = attemptSignal(opts.signal);
    const iterator = provider
      .stream({ ...opts, messages, model, apiKeyOverride, signal: attempt.signal })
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
        recordCircuit(provider.id, model, true);
        return {
          firstChunk: first.value,
          iterator: wrapIterator(iterator, attempt.cleanup),
          providerId: provider.id,
          model,
        };
      }
      // Stream ended with no text: retryable, try the next provider.
      attempt.cleanup();
      lastError = new ProviderError(
        502,
        "provider_empty_response",
        "The AI provider returned an empty response. Please try again."
      );
    } catch (err) {
      if (timer) clearTimeout(timer);
      // Best-effort upstream cancel; never block fallback on it.
      try {
        iterator.return?.()?.catch?.(() => {});
      } catch {
        /* ignore */
      }
      attempt.cleanup();
      if (opts.signal?.aborted) throw err;
      const failure = timedOut || (isAbortError(err) && attempt.signal.aborted)
        ? timeoutError()
        : err;
      if (isProviderRejectedError(failure)) {
        // Pre-first-chunk only (this whole loop is): next provider
        // with a trimmed history, or one trimmed same-provider retry.
        const trimmed = trimMessagesForRetry(messages, { budgetChars: 24_000 });
        const shrank =
          trimmed.reduce((n, m) => n + m.content.length, 0) <
          (messages || []).reduce((n, m) => n + (m.content?.length || 0), 0) * 0.9;
        if (i + 1 < chain.length) {
          messages = trimmed;
          lastError = failure;
          continue;
        }
        if (!trimmedSameProviderRetry && shrank && !opts.attachments?.length) {
          trimmedSameProviderRetry = true;
          messages = trimmed;
          i -= 1;
          lastError = failure;
          continue;
        }
        throw failure;
      }
      if (!isRetryableProviderError(failure)) throw failure;
      recordCircuit(provider.id, model, false);
      lastError = failure;
    }
  }
  throw lastError || new ProviderError(
    503,
    "provider_not_configured",
    "No AI provider is configured on the server."
  );
}

function wrapIterator(iterator, cleanup) {
  let cleaned = false;
  const done = () => {
    if (!cleaned) {
      cleaned = true;
      cleanup();
    }
  };
  return {
    async next() {
      try {
        const result = await iterator.next();
        if (result.done) done();
        return result;
      } catch (err) {
        done();
        throw err;
      }
    },
    async return(value) {
      try {
        return await iterator.return?.(value);
      } finally {
        done();
      }
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}
