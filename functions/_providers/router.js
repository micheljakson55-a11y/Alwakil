// Provider router: Gemini primary, Groq then OpenRouter as fallbacks.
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
// - Attachments are Gemini-only. With attachments the chain is just
//   Gemini; files are never silently dropped to a text-only provider.

import {
  ProviderError,
  isAbortError,
  isProviderRejectedError,
  trimMessagesForRetry,
} from "./shared.js";

export { isProviderRejectedError };
import { geminiProvider, geminiProApiKey, resolveGeminiProModel } from "./gemini.js";
import { claudeProvider } from "./claude.js";
import { groqProvider } from "./groq.js";
import { openRouterProvider } from "./openrouter.js";

export const PRIMARY_PROVIDER = geminiProvider;
export const FALLBACK_PROVIDERS = [groqProvider, openRouterProvider];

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

// Ordered [{ provider, model }] attempts for this request. Only
// configured providers are included. `primaryModel` is the validated
// client-selected Gemini model; fallback models are server-fixed.
// tier: "free" (economical chain only) | "pro". heavy: the request
// is deep/long work where premium models earn their cost. Pro +
// heavy tries Claude, then Gemini Pro (separate paid key), then the
// economical chain — premium providers are dormant until the owner
// adds paid keys, and ordinary Pro replies stay economical so the
// subscription margin is not burned on small talk.
export function buildProviderChain(env, { primaryModel, hasAttachments, tier = "free", heavy = false } = {}) {
  const chain = [];
  if (tier === "pro" && heavy) {
    if (claudeProvider.isConfigured(env)) {
      chain.push({ provider: claudeProvider, model: claudeProvider.resolveModel(env), premium: true });
    }
    const proKey = geminiProApiKey(env);
    if (proKey) {
      chain.push({ provider: geminiProvider, model: resolveGeminiProModel(env),
        apiKeyOverride: proKey, premium: true });
    }
  }
  if (geminiProvider.isConfigured(env)) {
    chain.push({ provider: geminiProvider, model: primaryModel });
  }
  if (hasAttachments) {
    // Attachments: Gemini/Claude only, never dropped to text-only
    // fallbacks. Claude entries above already handle image/PDF.
    return chain.filter((e) => e.provider.id === "gemini" || e.provider.id === "claude");
  }
  for (const provider of FALLBACK_PROVIDERS) {
    if (provider.isConfigured(env)) {
      chain.push({ provider, model: provider.resolveModel(env) });
    }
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
