// Groq adapter (OpenAI-compatible). Production GPT-OSS models only;
// preview models are excluded by the catalogue allowlist. Free-plan
// limits are per model, so the router may try 120B then 20B.
import { createOpenAiCompatProvider } from "./openai-compat.js";
import { GROQ_DEFAULT_MODEL, GROQ_MODELS } from "./catalog.js";

export { GROQ_DEFAULT_MODEL };
export const groqProvider = createOpenAiCompatProvider({
  id: "groq",
  baseUrl: "https://api.groq.com/openai/v1",
  apiKeyEnv: "GROQ_API_KEY",
  defaultModel: GROQ_DEFAULT_MODEL,
  modelEnv: "GROQ_MODEL",
  maxTokensField: "max_completion_tokens",
  allowedModels: GROQ_MODELS,
  freeTier: true,
});
export default groqProvider;
