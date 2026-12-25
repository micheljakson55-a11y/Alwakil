// Gemini function-calling transport for the agent orchestrator.
//
// Reuses the plain-chat payload builder and error mapping from
// _providers so attachments, safety blocking and safe error messages
// behave identically; adds tools/toolConfig and parses functionCall
// parts. Model content parts are preserved verbatim when appended
// back to `contents` — Gemini may attach thoughtSignature fields to
// functionCall parts and rejects histories that drop them.

import { buildGeminiPayload, extractGeminiText, resolveGeminiModel } from "../_providers/gemini.js";
import { sanitizeContents } from "./context.js";
import {
  ProviderError,
  combinedSignal,
  isAbortError,
  mapHttpError,
  upstreamStatusOf,
} from "../_providers/shared.js";

export { ProviderError };

const API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const MODEL_CALL_TIMEOUT_MS = 60_000;

// Build one generateContent payload. Pass `contents` to continue a
// tool loop; otherwise contents are built from messages/attachments.
export function buildAgentPayload({
  systemPrompt,
  messages,
  attachments = [],
  contents,
  functionDeclarations = [],
  toolMode = "AUTO",
}) {
  const payload = contents
    ? {
        // Alternating turns, paired function calls/responses, no
        // empty parts — invalid shapes are a deterministic 400.
        contents: sanitizeContents(contents),
        generationConfig: { temperature: 0.7, maxOutputTokens: 4096 },
        ...(systemPrompt
          ? { systemInstruction: { parts: [{ text: systemPrompt }] } }
          : {}),
      }
    : buildGeminiPayload({ systemPrompt, messages, attachments });

  if (functionDeclarations.length > 0) {
    payload.tools = [{ functionDeclarations }];
    // AUTO: model decides. NONE: forced final answer, no more tools.
    payload.toolConfig = { functionCallingConfig: { mode: toolMode } };
  }
  return payload;
}

// Parse one generateContent response into text + function calls.
// Throws ProviderError(content_blocked) via extractGeminiText.
export function parseGeminiAgentResponse(json) {
  const text = extractGeminiText(json);
  const candidate = json?.candidates?.[0];
  const parts = Array.isArray(candidate?.content?.parts)
    ? candidate.content.parts
    : [];
  const functionCalls = parts
    .filter((p) => p?.functionCall?.name)
    .map((p) => ({
      name: p.functionCall.name,
      args:
        p.functionCall.args && typeof p.functionCall.args === "object"
          ? p.functionCall.args
          : {},
      ...(p.functionCall.id ? { id: p.functionCall.id } : {}),
    }));
  // V6 usage accounting: provider-reported tokens when present,
  // null otherwise (the ledger then estimates and labels it).
  const meta = json?.usageMetadata;
  const count = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  const usage = meta && typeof meta === "object"
    ? {
        inputTokens: count(meta.promptTokenCount),
        outputTokens: count(meta.candidatesTokenCount) + count(meta.thoughtsTokenCount),
        totalTokens: count(meta.totalTokenCount),
        cachedInputTokens: count(meta.cachedContentTokenCount),
      }
    : null;
  return {
    text,
    functionCalls,
    usage: usage && (usage.inputTokens || usage.outputTokens) ? usage : null,
    finishReason: candidate?.finishReason || null,
    // Verbatim model turn to append to contents before tool results.
    modelContent: parts.length > 0 ? { role: "model", parts } : null,
  };
}

export async function callGeminiAgent({
  env,
  model,
  payload,
  signal,
  fetchImpl,
  timeoutMs = MODEL_CALL_TIMEOUT_MS,
  apiKeyOverride,
}) {
  const apiKey = apiKeyOverride || env?.GEMINI_API_KEY;
  if (!apiKey) {
    throw new ProviderError(
      503,
      "provider_not_configured",
      "The AI provider is not configured on the server (missing GEMINI_API_KEY)."
    );
  }
  const url = `${API_BASE}/models/${encodeURIComponent(resolveGeminiModel(model, env))}:generateContent`;
  const doFetch = fetchImpl || fetch;

  let response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Header only, never the URL (logs) — same rule as _providers.
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(payload),
      signal: combinedSignal(signal, timeoutMs),
    });
  } catch (err) {
    if (isAbortError(err)) {
      if (signal?.aborted) throw err;
      throw new ProviderError(
        504,
        "provider_timeout",
        "The AI provider took too long to respond. Please try again."
      );
    }
    throw new ProviderError(
      502,
      "provider_unreachable",
      "Could not reach the AI provider. Please try again."
    );
  }

  if (!response.ok) {
    const upstreamStatus = await upstreamStatusOf(response);
    try {
      await response.body?.cancel();
    } catch {
      /* ignore */
    }
    throw mapHttpError(response.status, upstreamStatus);
  }

  let json;
  try {
    json = await response.json();
  } catch {
    throw new ProviderError(
      502,
      "provider_bad_response",
      "The AI provider returned an unreadable response. Please try again."
    );
  }
  return parseGeminiAgentResponse(json);
}
