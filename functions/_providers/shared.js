// Shared helpers for provider adapters.
//
// Every adapter throws ProviderError with a client-safe `.status`,
// `.code` and `.message`. Raw upstream bodies are never forwarded:
// they can contain project ids, quota details, or other internals,
// and must never leak an API key.

export class ProviderError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.code = code;
  }
}

export function isAbortError(err) {
  return err?.name === "AbortError" || err?.name === "TimeoutError";
}

// Combine the caller's signal (client disconnect / router attempt
// timeout) with an overall timeout, when the runtime supports it.
export function combinedSignal(signal, timeoutMs) {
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

// Map an upstream HTTP failure to a safe ProviderError. The upstream
// error body/message is deliberately never forwarded verbatim.
export function mapHttpError(status) {
  if (status === 429) {
    return new ProviderError(
      429,
      "provider_quota_exceeded",
      "The AI provider's quota or rate limit has been reached. Please try again later."
    );
  }
  if (status === 400 || status === 422) {
    return new ProviderError(
      400,
      "provider_rejected_request",
      "The AI provider rejected this request. Check the message and any attachments, then try again."
    );
  }
  if (status === 401 || status === 403) {
    // Almost always a missing/invalid/restricted server API key.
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
  if (status === 408 || status === 504) {
    return new ProviderError(
      504,
      "provider_timeout",
      "The AI provider took too long to respond. Please try again."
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

// Parse an SSE byte stream, yielding one event block at a time.
// Shared by streaming adapters.
export async function* sseEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const eventText = buffer.slice(0, sep);
        const sepLen = buffer.slice(sep).match(/^\r?\n\r?\n/)[0].length;
        buffer = buffer.slice(sep + sepLen);
        yield eventText;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) yield buffer;
  } finally {
    try {
      // If the consumer stopped early (client disconnect, router
      // timeout), cancel the upstream body instead of leaving it open.
      await reader.cancel();
    } catch {
      /* ignore */
    }
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

// Extract the joined `data:` payload of one SSE event block, or null
// when the block is a comment/keep-alive with no data lines.
export function sseData(eventText) {
  const dataLines = eventText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
  if (dataLines.length === 0) return null;
  return dataLines.join("\n");
}
