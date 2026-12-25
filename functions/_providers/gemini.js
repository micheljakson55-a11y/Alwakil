// Gemini provider adapter for Fteen.
//
// Adapter interface (shared by every provider in this folder):
//   {
//     id: string,
//     models: string[],                       // model ids this adapter serves
//     isConfigured(env): boolean,             // required secrets present?
//     generate(opts): Promise<{ text }>,      // non-streaming completion
//     stream(opts): AsyncGenerator<string>,   // yields text chunks
//   }
// where opts = { env, model, systemPrompt, messages, attachments, signal,
//                fetchImpl? }
//   messages:    [{ role: "user" | "assistant", content: string }]
//   attachments: [{ mimeType, data (base64), name? }]  (attached to the
//                last user message)
//   fetchImpl:   injectable for tests; defaults to global fetch.
//
// Errors thrown by adapters carry `.status` (HTTP status to return to the
// client), `.code` (stable machine-readable code) and a safe `.message`.
// Raw upstream bodies are never forwarded: they can contain project ids,
// quota details, or other internals, and must never leak the API key.

import {
  ProviderError,
  combinedSignal,
  isAbortError,
  mapHttpError,
  providerErrorFromResponse,
  sanitizeChatMessages,
  sseData,
  sseEvents,
} from "./shared.js";

const API_BASE = "https://generativelanguage.googleapis.com/v1beta";

// Client-selectable model ids. These are the ids the app (and stored
// user preferences) send; they stay stable for backwards compatibility.
export const GEMINI_MODELS = ["gemini-flash-lite-latest", "gemini-2.5-flash"];

// Upstream model each client id actually calls. Floating "-latest"
// aliases are hot-swapped by Google with every release, so production
// pins an explicit stable model code instead.
//   gemini-3.5-flash-lite: stable (GA 21 Jul 2026), the model the
//   gemini-flash-lite-latest alias served at the time of pinning.
//   Source: https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite
// gemini-2.5-flash is deprecated upstream and auto-routes to a flash-lite
// bucket (ai.google.dev deprecations, checked 2026-12-25), so the client
// id now pins gemini-3.6-flash (stable, free tier, function calling) —
// a distinct quota bucket. Rotation failure falls through safely.
// Override without a code change: GEMINI_MODEL (replaces the default /
// fast model) and GEMINI_MODEL_FLASH (replaces gemini-2.5-flash).
export const PINNED_GEMINI_MODELS = {
  "gemini-flash-lite-latest": "gemini-3.5-flash-lite",
  "gemini-2.5-flash": "gemini-3.6-flash",
};
const MODEL_ENV_OVERRIDES = {
  "gemini-flash-lite-latest": "GEMINI_MODEL",
  "gemini-2.5-flash": "GEMINI_MODEL_FLASH",
};
const MODEL_CODE_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/i;

export function resolveGeminiModel(model, env) {
  const envName = MODEL_ENV_OVERRIDES[model];
  const override = envName && env?.[envName] != null ? String(env[envName]).trim() : "";
  if (override && MODEL_CODE_RE.test(override)) return override;
  return PINNED_GEMINI_MODELS[model] || model;
}

export { ProviderError };

// Build the Gemini request payload from the provider-neutral inputs.
// Exported for tests.
export function buildGeminiPayload({ systemPrompt, messages, attachments = [] }) {
  // Alternating user/model turns starting with user, no empty turns:
  // anything else is a deterministic Gemini 400.
  const contents = sanitizeChatMessages(messages).map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));

  if (attachments.length > 0) {
    // Attach files to the last user message so the model sees them in
    // the context of the question being asked about them.
    for (let i = contents.length - 1; i >= 0; i--) {
      if (contents[i].role === "user") {
        for (const a of attachments) {
          contents[i].parts.push({
            inlineData: { mimeType: a.mimeType, data: a.data },
          });
        }
        break;
      }
    }
  }

  const payload = {
    contents,
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: 4096,
    },
    // safetySettings intentionally omitted: Gemini's defaults apply.
    // Do not weaken them without a deliberate product decision.
  };
  if (systemPrompt) {
    payload.systemInstruction = { parts: [{ text: systemPrompt }] };
  }
  return payload;
}

// Extract plain text from one Gemini response object (a full
// generateContent response, or one SSE chunk of a streaming response).
// Returns "" when the chunk carries no text. Throws ProviderError when
// the prompt/response was blocked. Exported for tests.
export function extractGeminiText(json) {
  if (!json || typeof json !== "object") return "";

  const blockReason = json.promptFeedback?.blockReason;
  if (blockReason) {
    throw new ProviderError(
      422,
      "content_blocked",
      "The request was blocked by the AI provider's safety filters. Try rephrasing it."
    );
  }

  const candidate = json.candidates?.[0];
  if (!candidate) return "";

  if (
    candidate.finishReason === "SAFETY" ||
    candidate.finishReason === "PROHIBITED_CONTENT"
  ) {
    throw new ProviderError(
      422,
      "content_blocked",
      "The response was blocked by the AI provider's safety filters. Try rephrasing your message."
    );
  }

  const parts = candidate.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .join("");
}

// Map an upstream HTTP failure to a safe ProviderError (shared
// mapping; kept under this name for existing imports/tests).
export const mapGeminiHttpError = mapHttpError;

async function callGemini({ env, model, payload, stream, signal, fetchImpl, apiKeyOverride }) {
  const apiKey = apiKeyOverride || env?.GEMINI_API_KEY;
  if (!apiKey) {
    throw new ProviderError(
      503,
      "provider_not_configured",
      "The AI provider is not configured on the server (missing GEMINI_API_KEY)."
    );
  }

  const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  const upstream = resolveGeminiModel(model, env);
  const url = `${API_BASE}/models/${encodeURIComponent(upstream)}:${method}`;
  const doFetch = fetchImpl || fetch;

  let response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Key goes in a header, never in the URL, so it cannot end up
        // in request logs or error messages that echo the URL.
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(payload),
      signal: combinedSignal(signal, stream ? 120_000 : 60_000),
    });
  } catch (err) {
    if (isAbortError(err)) {
      // Client disconnect or our timeout. Distinguish by whether the
      // caller's own signal fired.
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
    // Sanitised status token + Retry-After/reset pressure metadata
    // only; the body itself is never forwarded to the client. The
    // free key and the paid Pro key report different freeTier truth.
    throw await providerErrorFromResponse(response, {
      providerId: "gemini", model: upstream, freeTier: !apiKeyOverride,
    });
  }
  return response;
}

// Pro premium Gemini: separate paid key (GEMINI_PRO_API_KEY) so the
// free-tier key is never presented as the paid model. Dormant until
// the owner adds it. GEMINI_PRO_MODEL overrides the model id.
export const DEFAULT_GEMINI_PRO_MODEL = "gemini-2.5-pro";
export function geminiProApiKey(env) {
  const key = env?.GEMINI_PRO_API_KEY || "";
  return typeof key === "string" ? key.trim() : "";
}
export function resolveGeminiProModel(env) {
  const override = typeof env?.GEMINI_PRO_MODEL === "string" ? env.GEMINI_PRO_MODEL.trim() : "";
  return override && MODEL_CODE_RE.test(override) ? override : DEFAULT_GEMINI_PRO_MODEL;
}

export const geminiProvider = {
  id: "gemini",
  models: GEMINI_MODELS,

  isConfigured(env) {
    return Boolean(env?.GEMINI_API_KEY);
  },

  async generate({ env, model, systemPrompt, messages, attachments, signal, fetchImpl, apiKeyOverride }) {
    const payload = buildGeminiPayload({ systemPrompt, messages, attachments });
    const response = await callGemini({
      env, model, payload, stream: false, signal, fetchImpl, apiKeyOverride,
    });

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

    const text = extractGeminiText(json);
    if (!text) {
      throw new ProviderError(
        502,
        "provider_empty_response",
        "The AI provider returned an empty response. Please try again."
      );
    }
    return { text };
  },

  async *stream({ env, model, systemPrompt, messages, attachments, signal, fetchImpl, apiKeyOverride }) {
    const payload = buildGeminiPayload({ systemPrompt, messages, attachments });
    const response = await callGemini({
      env, model, payload, stream: true, signal, fetchImpl, apiKeyOverride,
    });

    if (!response.body) {
      throw new ProviderError(
        502,
        "provider_bad_response",
        "The AI provider returned an unreadable response. Please try again."
      );
    }

    try {
      for await (const eventText of sseEvents(response.body)) {
        const data = sseData(eventText);
        if (data === null || data === "[DONE]") continue;
        let json;
        try {
          json = JSON.parse(data);
        } catch {
          throw new ProviderError(
            502,
            "provider_bad_response",
            "The AI provider sent an unreadable streaming response."
          );
        }
        const text = extractGeminiText(json);
        if (text) yield text;
      }
    } catch (err) {
      if (err instanceof ProviderError) throw err;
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
        "provider_stream_failed",
        "The connection to the AI provider was interrupted. Please try again."
      );
    }
  },
};

export default geminiProvider;
