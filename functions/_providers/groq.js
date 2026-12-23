// Groq fallback adapter (OpenAI-compatible API).
// Key: GROQ_API_KEY server secret, optional — absent means skipped.
// Model: openai/gpt-oss-120b (free tier), override with GROQ_MODEL.

import { createOpenAiCompatProvider } from "./openai-compat.js";

export const GROQ_DEFAULT_MODEL = "openai/gpt-oss-120b";

export const groqProvider = createOpenAiCompatProvider({
  id: "groq",
  baseUrl: "https://api.groq.com/openai/v1",
  apiKeyEnv: "GROQ_API_KEY",
  defaultModel: GROQ_DEFAULT_MODEL,
  modelEnv: "GROQ_MODEL",
  // Groq's current field name (max_tokens is deprecated there).
  maxTokensField: "max_completion_tokens",
});

export default groqProvider;
