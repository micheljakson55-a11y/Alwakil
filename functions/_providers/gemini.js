// Gemini provider adapter for Alwakil.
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

const API_BASE = "https://generativelanguage.googleapis.com/v1beta";

export const GEMINI_MODELS = ["gemini-flash-lite-latest", "gemini-2.5-flash"];

export class ProviderError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.code = code;
  }
}

function isAbortError(err) {
  return err?.name === "AbortError" || err?.name === "TimeoutError";
}

// Combine the caller's signal (client disconnect) with an overall timeout,
// when the runtime supports it. Falls back to whichever signal exists.
function combinedSignal(signal, timeoutMs) {
  const signals = [];
  if (signal) signals.push(signal);
  if (timeoutMs && typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
    signals.push(AbortSignal.timeout(timeoutMs));
  }
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  return signals[0];
}

// Build the Gemini request payload from the provider-neutral inputs.
// Exported for tests.
export function buildGeminiPayload({ systemPrompt, messages, attachments = [] }) {
  const contents = messages.map((m) => ({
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

// Map an upstream HTTP failure to a safe ProviderError. We deliberately
// do not forward the upstream error body or message verbatim.
// Exported for tests.
export function mapGeminiHttpError(status) {
  if (status === 429) {
    return new ProviderError(
      429,
      "provider_quota_exceeded",
      "The AI provider's quota or rate limit has been reached. Please try again later."
    );
  }
  if (status === 400) {
    return new ProviderError(
      400,
      "provider_rejected_request",
      "The AI provider rejected this request. Check the message and any attachments, then try again."
    );
  }
  if (status === 401 || status === 403) {
    // Almost always a missing/invalid/restricted server API key.
    // Report it as a server configuration problem, without details.
    return new ProviderError(
      503,
      "provider_not_configured",
      "The AI provider is not configured correctly on the server."
    );
  }
  if (status === 404) {
    return new ProviderError(
      503,
      "provider_model_unavailable",
      "The requested AI model is not available from the provider."
    );
  }
  if (status >= 500) {
    return new ProviderError(
      502,
      "provider_unavailable",
      "The AI provider is temporarily unavailable. Please try again."
    );
  }
  return new ProviderError(
    502,
    "provider_error",
    "The AI provider returned an unexpected error. Please try again."
  );
}

async function callGemini({ env, model, payload, stream, signal, fetchImpl }) {
  const apiKey = env?.GEMINI_API_KEY;
  if (!apiKey) {
    throw new ProviderError(
      503,
      "provider_not_configured",
      "The AI provider is not configured on the server (missing GEMINI_API_KEY)."
    );
  }

  const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  const url = `${API_BASE}/models/${encodeURIComponent(model)}:${method}`;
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
    // Drain/cancel the body so the connection can be reused; never
    // forward its contents to the client.
    try {
      await response.body?.cancel();
    } catch {
      /* ignore */
    }
    throw mapGeminiHttpError(response.status);
  }
  return response;
}

export const geminiProvider = {
  id: "gemini",
  models: GEMINI_MODELS,

  isConfigured(env) {
    return Boolean(env?.GEMINI_API_KEY);
  },

  async generate({ env, model, systemPrompt, messages, attachments, signal, fetchImpl }) {
    const payload = buildGeminiPayload({ systemPrompt, messages, attachments });
    const response = await callGemini({
      env, model, payload, stream: false, signal, fetchImpl,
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

  async *stream({ env, model, systemPrompt, messages, attachments, signal, fetchImpl }) {
    const payload = buildGeminiPayload({ systemPrompt, messages, attachments });
    const response = await callGemini({
      env, model, payload, stream: true, signal, fetchImpl,
    });

    if (!response.body) {
      throw new ProviderError(
        502,
        "provider_bad_response",
        "The AI provider returned an unreadable response. Please try again."
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    // Parse one SSE event block ("data: {...}" lines) into text.
    const textFromEvent = (eventText) => {
      const dataLines = eventText
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim());
      if (dataLines.length === 0) return "";
      const data = dataLines.join("\n");
      if (data === "[DONE]") return "";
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
      return extractGeminiText(json);
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // SSE events are separated by a blank line.
        let sep;
        while ((sep = buffer.search(/\r?\n\r?\n/)) !== -1) {
          const eventText = buffer.slice(0, sep);
          const sepLen = buffer.slice(sep).match(/^\r?\n\r?\n/)[0].length;
          buffer = buffer.slice(sep + sepLen);
          const text = textFromEvent(eventText);
          if (text) yield text;
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const text = textFromEvent(buffer);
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
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
  },
};

export default geminiProvider;
