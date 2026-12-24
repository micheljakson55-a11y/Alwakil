// Safe server-side GET for tools: SSRF-validated initial URL and every
// redirect hop, one overall deadline, streamed size cap, no cookies,
// no credentials. Used by web_search and fetch_page only.

import { ToolError } from "./errors.js";
import { assertPublicHttpUrl } from "./ssrf.js";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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

async function readCapped(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    const bytes = new TextEncoder().encode(text);
    return {
      text: bytes.length > maxBytes ? new TextDecoder().decode(bytes.slice(0, maxBytes)) : text,
      bytes: Math.min(bytes.length, maxBytes),
      truncated: bytes.length > maxBytes,
    };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        const keep = value.slice(0, value.byteLength - (bytes - maxBytes));
        text += decoder.decode(keep, { stream: true });
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  return { text, bytes: Math.min(bytes, maxBytes), truncated };
}

// GET `rawUrl` following at most maxRedirects redirects, revalidating
// each hop against the SSRF rules. Returns
// { url (final), status, contentType, text, bytes, truncated }.
// Non-2xx (after redirects) throws ToolError with retryable set for
// 429/5xx. Caller aborts propagate as AbortError.
export async function safeFetchText(rawUrl, opts = {}) {
  const {
    fetchImpl,
    signal,
    timeoutMs = 10_000,
    maxBytes = 1_500_000,
    maxRedirects = 5,
    headers = {},
    accept = "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
  } = opts;
  const doFetch = fetchImpl || fetch;
  const deadlineSignal = combinedSignal(signal, timeoutMs);

  let url = assertPublicHttpUrl(rawUrl);
  for (let hop = 0; ; hop++) {
    let response;
    try {
      response = await doFetch(url.toString(), {
        method: "GET",
        redirect: "manual",
        headers: {
          Accept: accept,
          "Accept-Language": "ar,en;q=0.8",
          "User-Agent": "FateenBot/1.0 (+https://alwakil.pages.dev)",
          ...headers,
        },
        signal: deadlineSignal,
      });
    } catch (err) {
      if (err?.name === "AbortError" || err?.name === "TimeoutError") {
        if (signal?.aborted) throw err;
        throw new ToolError(504, "fetch_timeout", "Fetching that page took too long.", {
          retryable: true,
        });
      }
      throw new ToolError(502, "fetch_unreachable", "Could not reach that page.", {
        retryable: true,
      });
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      if (!location) {
        throw new ToolError(502, "fetch_bad_redirect", "That page redirected without a destination.");
      }
      if (hop >= maxRedirects) {
        throw new ToolError(502, "fetch_too_many_redirects", "That page redirected too many times.");
      }
      // Resolve relative redirects, then revalidate the target from
      // scratch — a public URL must not bounce us to a private one.
      let next;
      try {
        next = new URL(location, url).toString();
      } catch {
        throw new ToolError(502, "fetch_bad_redirect", "That page redirected to an invalid URL.");
      }
      url = assertPublicHttpUrl(next);
      continue;
    }

    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      const retryable = response.status === 429 || response.status >= 500;
      throw new ToolError(
        retryable ? 502 : 400,
        "fetch_http_error",
        `That page returned HTTP ${response.status}.`,
        { retryable }
      );
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    const { text, bytes, truncated } = await readCapped(response, maxBytes);
    return { url: url.toString(), status: response.status, contentType, text, bytes, truncated };
  }
}
