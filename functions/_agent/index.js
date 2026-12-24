// Agent layer: Gemini function-calling orchestrator + task storage.
// Tools live in ../_tools; chat.js is the HTTP/SSE integration.

export {
  runAgent,
  AgentError,
  MAX_STEPS,
  MAX_TOOL_CALLS,
  DEFAULT_AGENT_TIMEOUT_MS,
  callSignature,
  toolErrorHint,
} from "./orchestrator.js";
export {
  agentReasoningGuide,
  composeAgentSystemPrompt,
  FINAL_ANSWER_NUDGES,
} from "./prompt.js";
export {
  prepareHistory,
  compactContents,
  sanitizeContents,
  contentsSize,
  toolDigest,
  HISTORY_BUDGET_CHARS,
  CONTENTS_BUDGET_CHARS,
} from "./context.js";
export {
  buildAgentPayload,
  parseGeminiAgentResponse,
  callGeminiAgent,
} from "./gemini.js";
export {
  LocalTaskStore,
  createTaskStore,
  detectStorageBindings,
} from "./storage.js";
