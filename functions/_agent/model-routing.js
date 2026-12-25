// Agent model routing (2026-12-25): cheap model for simple chat, a
// stronger model only for multi-step / tool-heavy work. Configured by
// env and OFF by default — with neither variable set every request
// keeps the requested model (default gemini-flash-lite-latest, pinned
// to gemini-3.5-flash-lite in ../_providers/gemini.js).
//
//   AGENT_MODEL_COMPLEX  Gemini model code for complex requests
//                        (classifyRequest complexity "complex", score
//                        >= 2, or the chat's heavy/background flag).
//   AGENT_MODEL_SIMPLE   optional Gemini model code for simple chat
//                        (leave unset to keep the default).
//
// The paid Pro route (resolveGeminiProModel) still wins when it
// applies; a model the client explicitly chose is never overridden.

const GEMINI_CODE_RE = /^gemini-[a-z0-9][a-z0-9._-]{0,80}$/i;

function envModel(env, name) {
  const v = typeof env?.[name] === "string" ? env[name].trim() : "";
  return GEMINI_CODE_RE.test(v) ? v : "";
}

export function isComplexRequest(classification, heavy = false) {
  if (heavy) return true;
  if (!classification || typeof classification !== "object") return false;
  return classification.complexity === "complex" || (Number(classification.score) || 0) >= 2;
}

export function routeAgentModel({ env, requestedModel, defaultModel, classification, heavy = false } = {}) {
  if (requestedModel && defaultModel && requestedModel !== defaultModel) {
    return { model: requestedModel, route: "requested" };
  }
  const complex = isComplexRequest(classification, heavy);
  const configured = envModel(env, complex ? "AGENT_MODEL_COMPLEX" : "AGENT_MODEL_SIMPLE");
  if (configured) return { model: configured, route: complex ? "complex" : "simple" };
  return { model: requestedModel || defaultModel, route: "default" };
}
