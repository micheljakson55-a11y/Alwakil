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
// Only Gemini is wired up today. claude.js and openai.js are stubs that
// throw "not configured"; they are deliberately NOT registered here and
// expose no model ids, so no client request can reach them. To enable
// one later: implement the adapter, give it real model ids, add its API
// key as a server-side secret, and add it to PROVIDERS below.

import { geminiProvider, ProviderError } from "./gemini.js";

export { ProviderError };

const PROVIDERS = [geminiProvider];

export const DEFAULT_MODEL = "gemini-flash-lite-latest";

// The model allowlist is derived from the registered providers, so a
// model is selectable exactly when a wired-up adapter serves it.
export const MODEL_ALLOWLIST = PROVIDERS.flatMap((p) => p.models);

export function isAllowedModel(model) {
  return MODEL_ALLOWLIST.includes(model);
}

// Returns the adapter serving `model`, or null if none does.
export function getProviderForModel(model) {
  return PROVIDERS.find((p) => p.models.includes(model)) || null;
}

export function listProviders() {
  return PROVIDERS.map((p) => ({ id: p.id, models: [...p.models] }));
}
