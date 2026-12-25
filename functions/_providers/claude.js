// Claude (Anthropic) provider adapter — Pro premium model.
//
// Dormant until the owner adds a paid key (CLAUDE_API_KEY or
// ANTHROPIC_API_KEY) as a server secret. The router only puts this
// provider in the chain for Pro-entitled heavy work; free users and
// ordinary replies stay on the economical Gemini chain. Model is
// server-fixed (CLAUDE_MODEL override), never client-selectable.
//
// Anthropic Messages API: POST https://api.anthropic.com/v1/messages
// with x-api-key + anthropic-version headers; system prompt is a
// top-level field; streaming is SSE content_block_delta events.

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

const API_URL = "https://api.anthropic.com/v1/messages";
export const DEFAULT_CLAUDE_MODEL = "claude-sonnet-4-5";
const MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/i;

export function claudeApiKey(env) {
  const key = env?.CLAUDE_API_KEY || env?.ANTHROPIC_API_KEY || "";
  return typeof key === "string" ? key.trim() : "";
}

export function resolveClaudeModel(env) {
  const override = typeof env?.CLAUDE_MODEL === "string" ? env.CLAUDE_MODEL.trim() : "";
  return override && MODEL_RE.test(override) ? override : DEFAULT_CLAUDE_MODEL;
}

export function buildClaudePayload({ env, model, systemPrompt, messages, attachments = [], stream = false }) {
  const clean = sanitizeChatMessages(messages);
  const out = clean.map((m) => ({ role: m.role, content: m.content }));
  if (attachments.length && out.length) {
    const last = out[out.length - 1];
    const blocks = [{ type: "text", text: last.content }];
    for (const a of attachments) {
      if (typeof a?.mimeType === "string" && a.mimeType.startsWith("image/")) {
        blocks.push({ type: "image",
          source: { type: "base64", media_type: a.mimeType, data: a.data } });
      } else if (a?.mimeType === "application/pdf") {
        blocks.push({ type: "document",
          source: { type: "base64", media_type: "application/pdf", data: a.data } });
      }
    }
    last.content = blocks;
  }
  return {
    model: model || resolveClaudeModel(env),
    max_tokens: 4096,
    ...(systemPrompt ? { system: systemPrompt } : {}),
    messages: out,
    ...(stream ? { stream: true } : {}),
  };
}

export function extractClaudeText(json) {
  if (!json || typeof json !== "object") return "";
  if (json.stop_reason === "refusal") {
    throw new ProviderError(422, "content_blocked",
      "The response was blocked by the AI provider's safety filters. Try rephrasing your message.");
  }
  const blocks = Array.isArray(json.content) ? json.content : [];
  return blocks
    .map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : ""))
    .join("");
}

async function callClaude({ env, payload, stream, signal, fetchImpl }) {
  const apiKey = claudeApiKey(env);
  if (!apiKey) {
    throw new ProviderError(503, "provider_not_configured",
      "The Claude provider is not configured on this server.");
  }
  const doFetch = fetchImpl || fetch;
  let response;
  try {
    response = await doFetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(payload),
      signal: combinedSignal(signal, stream ? 120_000 : 60_000),
    });
  } catch (err) {
    if (isAbortError(err)) {
      if (signal?.aborted) throw err;
      throw new ProviderError(504, "provider_timeout",
        "The AI provider took too long to respond. Please try again.");
    }
    throw new ProviderError(502, "provider_unreachable",
      "Could not reach the AI provider. Please try again.");
  }
  if (!response.ok) {
    // Anthropic sends retry-after + anthropic-ratelimit-*-reset on
    // 429/529; parse them into retryAfterSeconds, discard the rest.
    throw await providerErrorFromResponse(response, {
      providerId: "claude", model: payload.model, freeTier: false,
    });
  }
  return response;
}

export const claudeProvider = {
  id: "claude",
  models: [],
  resolveModel(env) { return resolveClaudeModel(env); },
  isConfigured(env) { return Boolean(claudeApiKey(env)); },

  async generate(opts) {
    const payload = buildClaudePayload({ ...opts, stream: false });
    const response = await callClaude({ ...opts, payload, stream: false });
    let json;
    try { json = await response.json(); } catch {
      throw new ProviderError(502, "provider_bad_response",
        "The AI provider returned an unreadable response. Please try again.");
    }
    const text = extractClaudeText(json);
    if (!text) {
      throw new ProviderError(502, "provider_empty_response",
        "The AI provider returned an empty response. Please try again.");
    }
    return { text };
  },

  async *stream(opts) {
    const payload = buildClaudePayload({ ...opts, stream: true });
    const response = await callClaude({ ...opts, payload, stream: true });
    if (!response.body) {
      throw new ProviderError(502, "provider_bad_response",
        "The AI provider returned an unreadable response. Please try again.");
    }
    try {
      for await (const eventText of sseEvents(response.body)) {
        const data = sseData(eventText);
        if (!data || data === "[DONE]") continue;
        let json;
        try { json = JSON.parse(data); } catch { continue; }
        if (json.type === "error") {
          throw mapHttpError(
            json.error?.type === "overloaded_error" ? 529 : 502,
            typeof json.error?.type === "string" ? json.error.type : undefined,
            { providerId: "claude",
              model: opts.model || resolveClaudeModel(opts.env),
              freeTier: false });
        }
        if (json.type === "content_block_delta" &&
            json.delta?.type === "text_delta" &&
            typeof json.delta.text === "string" && json.delta.text) {
          yield json.delta.text;
        }
      }
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (isAbortError(err)) {
        if (opts.signal?.aborted) throw err;
        throw new ProviderError(504, "provider_timeout",
          "The AI provider took too long to respond. Please try again.");
      }
      throw new ProviderError(502, "provider_stream_failed",
        "The connection to the AI provider was interrupted. Please try again.");
    }
  },
};

export default claudeProvider;
