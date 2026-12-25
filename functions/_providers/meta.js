// Meta Model API adapter (Muse Ember / Spark / Wonder).
// Dormant by default: a key alone never spends. The router only
// includes Meta when FTEEN_PAID_MODELS_ENABLED=1 (zero-spend off).
// Standard mode only; contributor/training variants are not in the
// allowlist and cannot be selected by env override.
import { createOpenAiCompatProvider } from "./openai-compat.js";
import { META_ECONOMY_MODEL, META_MODELS } from "./catalog.js";

export const metaProvider = createOpenAiCompatProvider({
  id: "meta",
  baseUrl: "https://api.meta.ai/v1",
  apiKeyEnvs: ["MODEL_API_KEY", "META_MODEL_API_KEY"],
  defaultModel: META_ECONOMY_MODEL,
  modelEnv: "META_MODEL",
  maxTokensField: "max_completion_tokens",
  allowedModels: META_MODELS,
  freeTier: false,
});
export default metaProvider;
