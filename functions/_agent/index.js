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
export {
  PlanError,
  STEP_STATUSES,
  DEFAULT_PLAN_LIMITS,
  objectiveFingerprint,
  normalizeObjective,
  normalizePlanSteps,
  validatePlanDag,
  readySteps,
  transitionStep,
  recoverPlan,
  checkpointFromPlan,
  verifyPlan,
  estimatePlanBudget,
  parallelToolBatches,
  createUsageLedger,
} from "./plan.js";
export {
  SPECIALIST_IDS,
  SPECIALISTS,
  normalizeSpecialist,
  getSpecialist,
  specialistPrompt,
  detectSpecialist,
  structuredSpecialistResult,
  SPECIALIST_RESULT_VERSION,
} from "./specialists.js";
export {
  classifyRequest,
  planSteps,
  detectConsequentialActions,
  detectLanguage,
  acknowledgement,
} from "./unified.js";
export {
  detectFileDeliverable,
  extractDeliverableCode,
  buildRescueArgsFromText,
  findPreviousDeliverable,
  createdFileMessage,
  buildInlineArtifact,
  normalizeForDetection,
} from "./file-deliverable.js";
