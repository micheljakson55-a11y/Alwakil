// Prepared adapters for additional providers — DORMANT by design.
//
// Checked 2026-12-25 against official docs (docs/free-model-apis.md):
// none of Cerebras, Mistral, NVIDIA NIM, or SambaNova offers a free
// tier whose terms permit production/commercial embedding in a
// customer-facing app (card trial credit, no free API, prototyping
// only, and preview/eval only respectively). GitHub Models retired
// 2026-07-30 and has no adapter.
//
// These adapters exist so evaluation is one key away, but the router
// only includes them when BOTH the provider key exists AND the owner
// explicitly sets FTEEN_EVAL_PROVIDERS_ENABLED=1. They are standard-
// class only: personal/sensitive content never routes here.
import { createOpenAiCompatProvider } from "./openai-compat.js";

export const EXTRA_PROVIDER_MODELS = {
  cerebras: ["gpt-oss-120b", "qwen-3.8-27b"],
  mistral: ["mistral-small-latest", "mistral-medium-latest"],
  nvidia: ["meta/llama-3.3-70b-instruct", "openai/gpt-oss-120b"],
  sambanova: ["gpt-oss-120b", "gemma-4-31B-it"],
};

export const cerebrasProvider = createOpenAiCompatProvider({
  id: "cerebras",
  baseUrl: "https://api.cerebras.ai/v1",
  apiKeyEnv: "CEREBRAS_API_KEY",
  defaultModel: EXTRA_PROVIDER_MODELS.cerebras[0],
  modelEnv: "CEREBRAS_MODEL",
  maxTokensField: "max_completion_tokens",
  allowedModels: EXTRA_PROVIDER_MODELS.cerebras,
  freeTier: true,
});
export const mistralProvider = createOpenAiCompatProvider({
  id: "mistral",
  baseUrl: "https://api.mistral.ai/v1",
  apiKeyEnv: "MISTRAL_API_KEY",
  defaultModel: EXTRA_PROVIDER_MODELS.mistral[0],
  modelEnv: "MISTRAL_MODEL",
  maxTokensField: "max_tokens",
  allowedModels: EXTRA_PROVIDER_MODELS.mistral,
  freeTier: true,
});
export const nvidiaProvider = createOpenAiCompatProvider({
  id: "nvidia",
  baseUrl: "https://integrate.api.nvidia.com/v1",
  apiKeyEnv: "NVIDIA_API_KEY",
  defaultModel: EXTRA_PROVIDER_MODELS.nvidia[0],
  modelEnv: "NVIDIA_MODEL",
  maxTokensField: "max_tokens",
  allowedModels: EXTRA_PROVIDER_MODELS.nvidia,
  freeTier: true,
});
export const sambanovaProvider = createOpenAiCompatProvider({
  id: "sambanova",
  baseUrl: "https://api.sambanova.ai/v1",
  apiKeyEnv: "SAMBANOVA_API_KEY",
  defaultModel: EXTRA_PROVIDER_MODELS.sambanova[0],
  modelEnv: "SAMBANOVA_MODEL",
  maxTokensField: "max_tokens",
  allowedModels: EXTRA_PROVIDER_MODELS.sambanova,
  freeTier: true,
});
export const EXTRA_PROVIDERS = [
  cerebrasProvider, mistralProvider, nvidiaProvider, sambanovaProvider,
];
export function extraProvidersEnabled(env) {
  return ["1", "true", "yes", "on"].includes(
    String(env?.FTEEN_EVAL_PROVIDERS_ENABLED ?? "").trim().toLowerCase());
}
