// OpenRouter fallback adapter (OpenAI-compatible API).
// Key: OPENROUTER_API_KEY server secret, optional — absent = skipped.
// Model: openrouter/free (router over free models), override with
// OPENROUTER_MODEL, e.g. a specific ":free" model id.

import { createOpenAiCompatProvider } from "./openai-compat.js";

export const OPENROUTER_DEFAULT_MODEL = "openrouter/free";

export const openRouterProvider = createOpenAiCompatProvider({
  id: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1",
  apiKeyEnv: "OPENROUTER_API_KEY",
  defaultModel: OPENROUTER_DEFAULT_MODEL,
  modelEnv: "OPENROUTER_MODEL",
  maxTokensField: "max_tokens",
  // Optional attribution headers OpenRouter uses for app rankings.
  extraHeaders: {
    "HTTP-Referer": "https://alwakil.pages.dev",
    "X-Title": "Alwakil",
  },
});

export default openRouterProvider;
