// OpenRouter adapter. Zero-spend + privacy by construction:
// exact reviewed :free allowlist only (no dynamic openrouter/free
// router, no aliases, no contributor variants), provider routing
// restricted to ZDR endpoints that deny data collection, and a
// hard zero max price. No paid fallback array and no plugins are
// ever sent. Sensitive content never reaches this provider (the
// router's privacy gate excludes it before chain construction).
import { createOpenAiCompatProvider } from "./openai-compat.js";
import { OPENROUTER_DEFAULT_MODEL, OPENROUTER_FREE_MODELS } from "./catalog.js";

export { OPENROUTER_DEFAULT_MODEL };
export const openRouterProvider = createOpenAiCompatProvider({
  id: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1",
  apiKeyEnv: "OPENROUTER_API_KEY",
  defaultModel: OPENROUTER_DEFAULT_MODEL,
  modelEnv: "OPENROUTER_MODEL",
  maxTokensField: "max_tokens",
  allowedModels: OPENROUTER_FREE_MODELS,
  freeTier: true,
  extraHeaders: {
    "HTTP-Referer": "https://alwakil.pages.dev",
    "X-Title": "Fteen",
  },
  extraPayload: {
    provider: {
      zdr: true,
      data_collection: "deny",
      max_price: { prompt: 0, completion: 0 },
      require_parameters: true,
    },
  },
});
export default openRouterProvider;
