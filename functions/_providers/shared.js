// Shared helpers for provider adapters.
//
// Every adapter throws ProviderError with a client-safe `.status`,
// `.code` and `.message`. Raw upstream bodies are never forwarded:
// they can contain project ids, quota details, or other internals,
// and must never leak an API key.

export class ProviderError extends Error {
  constructor(status, code, message, upstreamStatus) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.code = code;
    // Sanitised upstream status token only (e.g. "INVALID_ARGUMENT"),
    // never the upstream message/body: enough to tell a malformed
    // payload from a context-size rejection in logs, nothing more.
    if (typeof upstreamStatus === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(upstreamStatus)) {
      this.upstreamStatus = upstreamStatus;
    }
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

// Best-effort extraction of ONLY a machine-readable upstream status
// token from an error body (Google: error.status, OpenAI-compat:
// error.code/type). The human-readable message is never read out.
export async function upstreamStatusOf(response) {
  try {
    const json = await response.clone().json();
    const token = json?.error?.status || json?.error?.code || json?.error?.type;
    return typeof token === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

// Map an upstream HTTP failure to a safe ProviderError. The upstream
// error body/message is deliberately never forwarded verbatim.
export function mapHttpError(status, upstreamStatus) {
  const err = mapHttpErrorInner(status);
  if (upstreamStatus) err.upstreamStatus = /^[A-Za-z0-9_.-]{1,64}$/.test(upstreamStatus) ? upstreamStatus : undefined;
  if (!err.upstreamStatus) delete err.upstreamStatus;
  return err;
}
function mapHttpErrorInner(status) {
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

// ------------------------------------------------- message sanitising
// Providers reject (HTTP 400, provider_rejected_request) histories
// that do not alternate user/assistant, start with an assistant turn,
// or carry empty turns — and free-tier fallbacks also reject contexts
// that are simply too large. A background step is ONE user message
// whose checkpoint grows every step, and a fallback finish appends a
// tool-digest user turn after a user turn, so both shapes occur in
// practice. Sanitising/trimming here keeps every adapter's payload
// valid instead of relying on each caller to remember.

// Head+tail truncation: instructions/objective live at the head of a
// background-step message and the current step at its tail, so both
// ends survive and only the accumulated middle is elided.
export function truncateMiddleText(text, maxChars) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return s;
  if (maxChars <= 40) return s.slice(0, Math.max(0, maxChars));
  const marker = "\n…[context trimmed to fit the provider]…\n";
  const keep = maxChars - marker.length;
  const head = Math.ceil(keep * 0.55);
  return s.slice(0, head) + marker + s.slice(s.length - (keep - head));
}

// Normalise to alternating user/assistant turns starting with user:
// drop empty/non-string turns and leading assistant turns, merge
// consecutive same-role turns. Returns the input array unchanged
// (same reference) when it is already valid, so callers/tests that
// rely on pass-through identity for ordinary chats keep it.
export function sanitizeChatMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let valid = list.length > 0;
  for (let i = 0; i < list.length && valid; i++) {
    const m = list[i];
    valid =
      (m?.role === "user" || m?.role === "assistant") &&
      typeof m.content === "string" &&
      m.content.trim() !== "" &&
      m.role === (i % 2 === 0 ? "user" : "assistant");
  }
  if (valid) return list;
  const out = [];
  for (const m of list) {
    if (m?.role !== "user" && m?.role !== "assistant") continue;
    if (typeof m.content !== "string" || m.content.trim() === "") continue;
    if (out.length === 0 && m.role !== "user") continue; // leading assistant
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += `\n\n${m.content}`;
    else out.push({ role: m.role, content: m.content });
  }
  return out;
}

// Shrink a history for a retry after provider_rejected_request (or
// for a smaller-context fallback): sanitise, then elide the middle of
// the largest turns until the total fits. The newest turn keeps its
// head and tail, so the actual request/current step survives.
export function trimMessagesForRetry(messages, { budgetChars = 24_000 } = {}) {
  const out = sanitizeChatMessages(messages).map((m) => ({ ...m }));
  let total = out.reduce((n, m) => n + m.content.length, 0);
  // Drop oldest whole turns first (keeping at least the newest pair
  // shape valid: the remainder must still start with user).
  while (total > budgetChars && out.length > 2) {
    const dropped = out.splice(0, 2); // one user+assistant pair
    total -= dropped.reduce((n, m) => n + m.content.length, 0);
  }
  while (total > budgetChars && out.length > 0) {
    const largest = out.reduce((a, m) => (m.content.length > a.content.length ? m : a), out[0]);
    if (largest.content.length <= 200) break;
    const target = Math.max(200, largest.content.length - (total - budgetChars));
    const before = largest.content.length;
    largest.content = truncateMiddleText(largest.content, target);
    total -= before - largest.content.length;
    if (largest.content.length >= before) break;
  }
  return out;
}

export function isProviderRejectedError(err) {
  return err?.code === "provider_rejected_request";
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
