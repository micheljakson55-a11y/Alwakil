// Cloudflare Workers AI adapter.
// Preferred: Pages/Workers AI binding `env.AI` (no key in code).
// Fallback: REST with CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN.
// Only exact @cf/ model ids from the catalogue allowlist can run;
// AI Gateway catalogue ids (anthropic/..., openai/...) are rejected
// so zero-spend mode can never silently bill a third-party model.
import {
  ProviderError, combinedSignal, isAbortError, mapHttpError,
  providerErrorFromResponse, sanitizeChatMessages, sseData, sseEvents,
} from "./shared.js";
import {
  CLOUDFLARE_AI_DEFAULT_MODEL, CLOUDFLARE_AI_MODELS, allowlistedModel,
} from "./catalog.js";

export function cloudflareAiConfigured(env) {
  return Boolean(env?.AI?.run ||
    (typeof env?.CLOUDFLARE_ACCOUNT_ID === "string" &&
     env.CLOUDFLARE_ACCOUNT_ID.trim() &&
     typeof env?.CLOUDFLARE_API_TOKEN === "string" &&
     env.CLOUDFLARE_API_TOKEN.trim()));
}

function resolveModel(env, requested) {
  if (CLOUDFLARE_AI_MODELS.includes(requested)) return requested;
  return allowlistedModel(env, "CLOUDFLARE_AI_MODEL",
    CLOUDFLARE_AI_MODELS, CLOUDFLARE_AI_DEFAULT_MODEL);
}

function payload({ systemPrompt, messages, stream }) {
  return {
    messages: [
      ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
      ...sanitizeChatMessages(messages)
        .map((m) => ({ role: m.role, content: m.content })),
    ],
    max_tokens: 4096,
    temperature: 0.7,
    stream: Boolean(stream),
  };
}

// Workers AI shapes vary by model/transport: {response}, OpenAI
// choices, or result.response. Extract text only.
export function extractCloudflareText(json) {
  if (!json || typeof json !== "object") return "";
  if (typeof json.response === "string") return json.response;
  if (typeof json.result?.response === "string") return json.result.response;
  const choice = json.choices?.[0];
  const content = choice?.message?.content ?? choice?.delta?.content ??
    choice?.text;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p) => typeof p?.text === "string" ? p.text : "").join("");
  }
  return "";
}

async function callBinding(env, model, body, signal) {
  // Binding has no AbortSignal parameter; race it so router
  // first-chunk timeouts and client disconnects still bound waiting.
  const run = env.AI.run(model, body);
  if (!signal) return run;
  return Promise.race([
    run,
    new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason || new DOMException("Aborted", "AbortError"));
      else signal.addEventListener("abort", () =>
        reject(signal.reason || new DOMException("Aborted", "AbortError")),
        { once: true });
    }),
  ]);
}

async function callRest(env, model, body, signal, fetchImpl) {
  const account = env.CLOUDFLARE_ACCOUNT_ID.trim();
  const token = env.CLOUDFLARE_API_TOKEN.trim();
  const doFetch = fetchImpl || fetch;
  let response;
  try {
    response = await doFetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${model}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        signal: combinedSignal(signal, body.stream ? 120_000 : 60_000),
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
    throw await providerErrorFromResponse(response, {
      providerId: "cloudflare-ai", model, freeTier: true,
    });
  }
  return response;
}

function guard(opts) {
  if (opts.attachments?.length) {
    throw new ProviderError(422, "attachments_unsupported",
      "This AI provider cannot analyze attached files.");
  }
  if (!cloudflareAiConfigured(opts.env)) {
    throw new ProviderError(503, "provider_not_configured",
      "Cloudflare Workers AI is not configured on the server.");
  }
  const model = resolveModel(opts.env, opts.model);
  if (!CLOUDFLARE_AI_MODELS.includes(model)) {
    throw new ProviderError(503, "provider_model_unavailable",
      "The requested AI model is not on the server allowlist.");
  }
  return model;
}

export const cloudflareAiProvider = {
  id: "cloudflare-ai",
  models: [],
  defaultModel: CLOUDFLARE_AI_DEFAULT_MODEL,
  resolveModel,
  isConfigured: cloudflareAiConfigured,

  async generate(opts) {
    const model = guard(opts);
    const body = payload({ ...opts, stream: false });
    let json;
    try {
      if (opts.env?.AI?.run) {
        json = await callBinding(opts.env, model, body, opts.signal);
      } else {
        const response = await callRest(opts.env, model, body,
          opts.signal, opts.fetchImpl);
        json = await response.json();
      }
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (isAbortError(err)) {
        if (opts.signal?.aborted) throw err;
        throw new ProviderError(504, "provider_timeout",
          "The AI provider took too long to respond. Please try again.");
      }
      // Binding errors carry no HTTP status; quota exhaustion is the
      // common free-plan failure and is retryable on the next route.
      const msg = String(err?.message || "");
      if (/quota|neuron|rate|429|capacity/i.test(msg)) {
        // Binding errors carry no headers, so no retryAfterSeconds
        // is invented; the free-tier limit metadata still applies.
        throw new ProviderError(429, "provider_quota_exceeded",
          "Fateen is handling a lot of requests right now. Please try again in a moment.",
          undefined,
          { providerId: "cloudflare-ai", model, freeTier: true });
      }
      throw new ProviderError(502, "provider_unavailable",
        "The AI provider is temporarily unavailable. Please try again.");
    }
    const text = extractCloudflareText(json);
    if (!text) {
      throw new ProviderError(502, "provider_empty_response",
        "The AI provider returned an empty response. Please try again.");
    }
    return { text };
  },

  async *stream(opts) {
    const model = guard(opts);
    const body = payload({ ...opts, stream: true });
    let streamBody;
    try {
      if (opts.env?.AI?.run) {
        const result = await callBinding(opts.env, model, body, opts.signal);
        // Some models ignore stream:true and return a full object.
        if (result && typeof result === "object" &&
            typeof result.getReader !== "function" &&
            !(result instanceof ReadableStream)) {
          const text = extractCloudflareText(result);
          if (text) yield text;
          return;
        }
        streamBody = result;
      } else {
        const response = await callRest(opts.env, model, body,
          opts.signal, opts.fetchImpl);
        streamBody = response.body;
      }
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (isAbortError(err)) {
        if (opts.signal?.aborted) throw err;
        throw new ProviderError(504, "provider_timeout",
          "The AI provider took too long to respond. Please try again.");
      }
      const msg = String(err?.message || "");
      if (/quota|neuron|rate|429|capacity/i.test(msg)) {
        // Binding errors carry no headers, so no retryAfterSeconds
        // is invented; the free-tier limit metadata still applies.
        throw new ProviderError(429, "provider_quota_exceeded",
          "Fateen is handling a lot of requests right now. Please try again in a moment.",
          undefined,
          { providerId: "cloudflare-ai", model, freeTier: true });
      }
      throw new ProviderError(502, "provider_unavailable",
        "The AI provider is temporarily unavailable. Please try again.");
    }
    if (!streamBody || typeof streamBody.getReader !== "function") {
      throw new ProviderError(502, "provider_bad_response",
        "The AI provider returned an unreadable response. Please try again.");
    }
    try {
      for await (const eventText of sseEvents(streamBody)) {
        const data = sseData(eventText);
        if (data === null || data === "[DONE]") continue;
        let json;
        try { json = JSON.parse(data); } catch { continue; }
        if (json?.error) throw mapHttpError(
          typeof json.error.code === "number" ? json.error.code : 502,
          undefined,
          { providerId: "cloudflare-ai", model, freeTier: true });
        const text = extractCloudflareText(json);
        if (text) yield text;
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
export default cloudflareAiProvider;
