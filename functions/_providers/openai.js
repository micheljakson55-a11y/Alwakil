// OpenAI provider adapter — STUB, not wired up.
//
// This file exists so the provider abstraction is real from day one:
// chat.js only talks to the registry in ./index.js, and adding OpenAI
// later means implementing this adapter and registering it there.
// Until then every call throws a clear "not configured" error, and no
// OpenAI model id is in the allowlist, so clients cannot reach this.
//
// To implement later:
//   1. Add an OPENAI_API_KEY secret to the Cloudflare Pages project
//      (server-side only, same rule as GEMINI_API_KEY).
//   2. Implement generate()/stream() against the OpenAI API
//      (Responses API or Chat Completions, streaming via SSE),
//      translating { role, content } messages and base64 attachments
//      (image_url / input_file parts) to OpenAI's format.
//   3. Map upstream errors to ProviderError with safe messages, like
//      gemini.js does — never forward raw upstream bodies or the key.
//   4. Add the OpenAI model ids to `models` below and register this
//      provider in ./index.js.

import { ProviderError } from "./gemini.js";

function notConfigured() {
  return new ProviderError(
    503,
    "provider_not_configured",
    "The OpenAI provider is not configured on this server.",
    undefined,
    { providerId: "openai", freeTier: false }
  );
}

export const openaiProvider = {
  id: "openai",
  // Intentionally empty: no OpenAI model is selectable until this
  // adapter is implemented and registered in ./index.js.
  models: [],

  isConfigured(env) {
    return Boolean(env?.OPENAI_API_KEY);
  },

  async generate() {
    throw notConfigured();
  },

  // eslint-disable-next-line require-yield
  async *stream() {
    throw notConfigured();
  },
};

export default openaiProvider;
