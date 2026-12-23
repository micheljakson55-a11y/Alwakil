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
// Gemini is the primary provider and the only client-selectable one.
// Groq and OpenRouter are server-side fallbacks (see router.js): they
// expose no selectable models, their keys are optional, and they are
// tried only when Gemini fails retryably before producing text.
// claude.js and openai.js remain stubs, deliberately not registered.

import { geminiProvider } from "./gemini.js";
import { FALLBACK_PROVIDERS, PRIMARY_PROVIDER } from "./router.js";

export { ProviderError } from "./shared.js";
export {
  buildProviderChain,
  generateWithFallback,
  isRetryableProviderError,
  streamWithFallback,
} from "./router.js";

const PROVIDERS = [PRIMARY_PROVIDER, ...FALLBACK_PROVIDERS];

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
    role: p === PRIMARY_PROVIDER ? "primary" : "fallback",
  }));
}
