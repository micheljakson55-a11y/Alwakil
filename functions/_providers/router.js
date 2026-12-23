// Provider router: Gemini primary, Groq then OpenRouter as fallbacks.
//
// Fallback rules (deliberately conservative):
// - A provider is only tried when its API key is configured; absent
//   keys are skipped silently, so any subset works.
// - Fallback happens only on retryable failures BEFORE any text has
//   been produced: quota/429, 5xx, unreachable, timeout (including a
//   first-chunk timeout), model unavailable, bad/empty response, or a
//   misconfigured key on that provider.
// - Non-retryable failures stop immediately: content blocked (422)
//   and provider-rejected requests (400) would fail the same way —
//   or worse, succeed by evading a safety decision — elsewhere.
// - Once streaming has produced its first chunk, there is NO
//   fallback: switching providers mid-answer would corrupt the reply.
//   Mid-stream failures surface in-band, as before.
// - Attachments are Gemini-only. With attachments the chain is just
//   Gemini; files are never silently dropped to a text-only provider.

import { ProviderError, isAbortError } from "./shared.js";
import { geminiProvider } from "./gemini.js";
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
export function buildProviderChain(env, { primaryModel, hasAttachments } = {}) {
  const chain = [];
  if (geminiProvider.isConfigured(env)) {
    chain.push({ provider: geminiProvider, model: primaryModel });
  }
  if (hasAttachments) return chain; // Gemini-only, see header.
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
  for (const { provider, model } of chain) {
    const attempt = attemptSignal(opts.signal);
    try {
      const { text } = await provider.generate({
        ...opts,
        model,
        signal: attempt.signal,
      });
      return { text, providerId: provider.id, model };
    } catch (err) {
      if (opts.signal?.aborted) throw err;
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

  for (const { provider, model } of chain) {
    const attempt = attemptSignal(opts.signal);
    const iterator = provider
      .stream({ ...opts, model, signal: attempt.signal })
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
