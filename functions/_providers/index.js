// Provider adapter registry.
//
// chat.js resolves a client-requested model id through this registry
// and only ever calls the adapter interface:
//
//   {
//     id: string,
//     models: string[],
//     isConfigured(env): boolean,
//     generate(opts): Promise<{ text }>,
//     stream(opts): AsyncGenerator<string>,
//   }
//   opts = { env, model, systemPrompt, messages, attachments, signal }
//
// Gemini is the only client-selectable provider. Cloudflare Workers
// AI, Groq, and OpenRouter are server-side free fallbacks; Meta and
// Claude are paid premium routes dormant under zero-spend. None of
// them expose selectable models. OpenAI remains an unregistered stub.

import { geminiProvider } from "./gemini.js";
import { ALL_PROVIDERS, FALLBACK_PROVIDERS, PRIMARY_PROVIDER } from "./router.js";

export {
  ProviderError, parseRetryAfterSeconds, providerQueueStats,
} from "./shared.js";
export {
  buildProviderChain,
  circuitRetryAfterSeconds,
  generateWithFallback,
  isRetryableProviderError,
  providerCapacitySnapshot,
  providerCapacitySnapshotAsync,
  streamWithFallback,
} from "./router.js";

const PROVIDERS = ALL_PROVIDERS;

export const DEFAULT_MODEL = "gemini-flash-lite-latest";

// Only Gemini models are client-selectable. Fallback models are fixed
// server-side (GROQ_MODEL / OPENROUTER_MODEL env overrides) and must
// never become selectable just because a fallback key exists.
export const MODEL_ALLOWLIST = [...geminiProvider.models];

export function isAllowedModel(model) {
  return MODEL_ALLOWLIST.includes(model);
}

// Returns the adapter serving a client-selectable `model`, or null.
export function getProviderForModel(model) {
  return geminiProvider.models.includes(model) ? geminiProvider : null;
}

export function listProviders() {
  return PROVIDERS.map((p) => ({
    id: p.id,
    models: [...p.models],
    role: p === PRIMARY_PROVIDER ? "primary"
      : FALLBACK_PROVIDERS.includes(p) ? "fallback" : "premium",
  }));
}
