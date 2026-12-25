// OpenAI-compatible chat-completions adapter factory.
//
// Groq and OpenRouter both expose the OpenAI Chat Completions shape:
//   POST {baseUrl}/chat/completions
//   Authorization: Bearer <key>
//   { model, messages: [{role, content}], stream, temperature, ... }
// Streaming replies are SSE: data: {"choices":[{"delta":{"content":…}}]}
// terminated by data: [DONE]. Keep-alive comment lines (": ...") may
// appear and are ignored.
//
// These providers are FALLBACKS only (see router.js): their model ids
// are fixed server-side and are never client-selectable, and they do
// not receive attachments — file analysis stays on Gemini, which is
// the only adapter here that accepts inline files. If attachments are
// passed anyway, the adapter refuses rather than silently dropping
// the user's files.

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

export function buildCompatPayload({ model, systemPrompt, messages, stream, maxTokensField, extraPayload, maxTokens }) {
  const payload = {
    model,
    messages: [
      ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
      // Some free-tier models reject consecutive same-role turns or a
      // leading assistant turn with a 400; normalise like Gemini.
      ...sanitizeChatMessages(messages).map((m) => ({ role: m.role, content: m.content })),
    ],
    stream: Boolean(stream),
    temperature: 0.7,
  };
  // Free-tier TPM budgets (Groq: 8,000 tokens/min) count the
  // requested output reserve: a 4,096 reserve plus a long main-chat
  // history structurally exceeds TPM and every fallback fails.
  // Callers on fallback routes pass a smaller maxTokens.
  const reserve = Number(maxTokens);
  payload[maxTokensField || "max_tokens"] =
    Number.isFinite(reserve) && reserve > 0
      ? Math.min(4096, Math.max(256, Math.floor(reserve))) : 4096;
  if (extraPayload && typeof extraPayload === "object") Object.assign(payload, extraPayload);
  return payload;
}

// Text from a non-streaming chat-completions response. Throws on a
// content-filter finish; returns "" when there is no usable text.
export function extractCompatText(json) {
  const choice = json?.choices?.[0];
  if (!choice) return "";
  if (choice.finish_reason === "content_filter") {
    throw new ProviderError(
      422,
      "content_blocked",
      "The response was blocked by the AI provider's safety filters. Try rephrasing your message."
    );
  }
  const content = choice.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

// Text delta from one streaming chunk; "" for role-only/reasoning/
// finish chunks. Throws on in-band error events and content filters.
export function extractCompatDelta(json, errorMeta = {}) {
  if (json?.error) {
    const status =
      typeof json.error.code === "number"
        ? json.error.code
        : typeof json.error.status === "number"
          ? json.error.status
          : 502;
    // In-band errors have no response headers of their own; the
    // caller passes the route metadata (+ any rate-limit headers
    // the 200 response carried) so a mid-stream 429 still reports
    // retryAfterSeconds/freeTier without forwarding the body.
    const retryAfterSeconds =
      typeof json.error.retry_after_seconds === "number"
        ? json.error.retry_after_seconds
        : typeof json.error.metadata?.retry_after_seconds === "number"
          ? json.error.metadata.retry_after_seconds
          : undefined;
    throw mapHttpError(status, undefined,
      { ...errorMeta, retryAfterSeconds: retryAfterSeconds ?? errorMeta.retryAfterSeconds });
  }
  const choice = json?.choices?.[0];
  if (!choice) return "";
  if (choice.finish_reason === "content_filter") {
    throw new ProviderError(
      422,
      "content_blocked",
      "The response was blocked by the AI provider's safety filters. Try rephrasing your message."
    );
  }
  const content = choice.delta?.content;
  return typeof content === "string" ? content : "";
}

export function createOpenAiCompatProvider({
  id,
  baseUrl,
  apiKeyEnv,
  apiKeyEnvs,
  defaultModel,
  modelEnv,
  maxTokensField,
  extraHeaders,
  allowedModels,
  extraPayload,
  freeTier,
}) {
  const keyEnvs = apiKeyEnvs?.length ? apiKeyEnvs : [apiKeyEnv];
  const apiKeyOf = (env) => {
    for (const name of keyEnvs) {
      const value = typeof env?.[name] === "string" ? env[name].trim() : "";
      if (value) return value;
    }
    return "";
  };
  function resolveModel(env, requestedModel) {
    // The router passes the resolved model; env override lets the
    // operator swap free-tier models without a code change. Client
    // input never reaches this: fallback models are not selectable.
    if (allowedModels?.length) {
      if (allowedModels.includes(requestedModel)) return requestedModel;
      const override = typeof env?.[modelEnv] === "string" ? env[modelEnv].trim() : "";
      return allowedModels.includes(override) ? override : defaultModel;
    }
    if (typeof requestedModel === "string" && requestedModel) return requestedModel;
    const override = typeof env?.[modelEnv] === "string" ? env[modelEnv].trim() : "";
    if (override && override.length <= 200 && !/\s/.test(override)) return override;
    return defaultModel;
  }

  async function call({ env, model, systemPrompt, messages, attachments, stream, signal, fetchImpl, maxTokens }) {
    if (attachments && attachments.length > 0) {
      throw new ProviderError(
        422,
        "attachments_unsupported",
        "This AI provider cannot analyze attached files."
      );
    }
    const apiKey = apiKeyOf(env);
    if (!apiKey) {
      throw new ProviderError(
        503,
        "provider_not_configured",
        `The AI provider is not configured on the server (missing ${keyEnvs[0]}).`
      );
    }
    const resolvedModel = resolveModel(env, model);
    if (allowedModels?.length && !allowedModels.includes(resolvedModel)) {
      throw new ProviderError(503, "provider_model_unavailable",
        "The requested AI model is not on the server allowlist.");
    }
    const payload = buildCompatPayload({
      model: resolvedModel,
      systemPrompt,
      messages,
      stream,
      maxTokensField,
      maxTokens,
      extraPayload: typeof extraPayload === "function"
        ? extraPayload({ env, model: resolvedModel }) : extraPayload,
    });
    const doFetch = fetchImpl || fetch;
    let response;
    try {
      response = await doFetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          ...(extraHeaders || {}),
        },
        body: JSON.stringify(payload),
        signal: combinedSignal(signal, stream ? 120_000 : 60_000),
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
    // Route metadata for error reporting: Groq/OpenRouter free
    // routes vs paid Meta must not be conflated in limit errors.
    const errorMeta = {
      providerId: id, model: resolvedModel,
      freeTier: freeTier === true,
      headers: response.headers,
    };
    if (!response.ok) {
      throw await providerErrorFromResponse(response, errorMeta);
    }
    return { response, errorMeta };
  }

  return {
    id,
    // Fallback-only: no client-selectable models (see index.js).
    models: [],
    defaultModel,
    resolveModel,

    isConfigured(env) {
      return Boolean(apiKeyOf(env));
    },

    async generate(opts) {
      const { response, errorMeta } = await call({ ...opts, stream: false });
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
      if (json?.error) throw extractCompatDelta(json, errorMeta); // throws mapped error
      const text = extractCompatText(json);
      if (!text) {
        throw new ProviderError(
          502,
          "provider_empty_response",
          "The AI provider returned an empty response. Please try again."
        );
      }
      return { text };
    },

    async *stream(opts) {
      const { response, errorMeta } = await call({ ...opts, stream: true });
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
          const text = extractCompatDelta(json, errorMeta);
          if (text) yield text;
        }
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        if (isAbortError(err)) {
          if (opts.signal?.aborted) throw err;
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
}
