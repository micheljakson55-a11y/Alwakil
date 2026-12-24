// Tool errors carry a client-safe status/code/message, mirroring
// ProviderError in _providers/shared.js. `retryable` tells the agent
// orchestrator whether one automatic retry is worthwhile (network
// blips, upstream 429/5xx, timeouts) — validation, SSRF, approval and
// disabled-tool failures are never retryable: retrying them unchanged
// would fail identically, or worse, re-attempt a blocked request.

export class ToolError extends Error {
  constructor(status, code, message, { retryable = false } = {}) {
    super(message);
    this.name = "ToolError";
    this.status = status;
    this.code = code;
    this.retryable = Boolean(retryable);
  }
}

export function isRetryableToolError(err) {
  if (!err) return false;
  if (err.retryable === true) return true;
  if (err.name === "AbortError" || err.name === "TimeoutError") return false;
  return err.status === 429 || (err.status >= 502 && err.status <= 504);
}
