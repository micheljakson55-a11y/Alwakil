// Claude (Anthropic) provider adapter — STUB, not wired up.
//
// This file exists so the provider abstraction is real from day one:
// chat.js only talks to the registry in ./index.js, and adding Claude
// later means implementing this adapter and registering it there.
// Until then every call throws a clear "not configured" error, and no
// Claude model id is in the allowlist, so clients cannot reach this.
//
// To implement later:
//   1. Add a CLAUDE_API_KEY secret to the Cloudflare Pages project
//      (server-side only, same rule as GEMINI_API_KEY).
//   2. Implement generate()/stream() against the Anthropic Messages API
//      (POST https://api.anthropic.com/v1/messages, streaming via SSE),
//      translating { role, content } messages and base64 attachments
//      (image/document content blocks) to Anthropic's format.
//   3. Map upstream errors to ProviderError with safe messages, like
//      gemini.js does — never forward raw upstream bodies or the key.
//   4. Add the Claude model ids to `models` below and register this
//      provider in ./index.js.

import { ProviderError } from "./gemini.js";

function notConfigured() {
  return new ProviderError(
    503,
    "provider_not_configured",
    "The Claude provider is not configured on this server."
  );
}

export const claudeProvider = {
  id: "claude",
  // Intentionally empty: no Claude model is selectable until this
  // adapter is implemented and registered in ./index.js.
  models: [],

  isConfigured(env) {
    return Boolean(env?.CLAUDE_API_KEY);
  },

  async generate() {
    throw notConfigured();
  },

  // eslint-disable-next-line require-yield
  async *stream() {
    throw notConfigured();
  },
};

export default claudeProvider;
