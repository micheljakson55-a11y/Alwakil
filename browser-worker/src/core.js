// Fteen browser runtime on Cloudflare Browser Run (@cloudflare/playwright).
// Same HTTP API as browser-service/server.mjs:
//   GET  /health
//   GET  /usage                         (auth, isolate-scoped counters)
//   POST /sessions {url}
//   POST /sessions/:id/inspect|click|type|scroll|screenshot|close
// Bearer auth with BROWSER_RUNTIME_TOKEN. Sessions are real Browser Run
// sessions: acquire() once, then connect(sessionId) per action, so state
// (page, cookies) survives across Worker requests. The sessionId handed
// to the caller is an HMAC-signed token carrying the Browser Run session
// id, expiry and action count — Workers keep no reliable in-memory
// state, so limits travel with the token. Page content is untrusted.
//
// V2.1 session lifetime: SESSION_INACTIVITY_MS (default 60s, the Browser
// Run default idle close) is both the acquire() keep_alive and the
// token lifetime; the token expiry slides forward on every action, so
// an actively used session lives on while an idle one dies quickly and
// stops burning the daily browser-minute quota. Expired sessions listed
// by Browser Run are terminated opportunistically on authed requests.
// V6 lifecycle/isolation/recovery:
// - Owner binding: when the adapter passes ownerId (verified account
//   or guest owner, server-side only), the signed token carries only
//   an HMAC of it and every later action must present the same
//   owner; a mismatch is 403 session_owner_mismatch and the session
//   is NOT terminated (the real owner may still be using it).
// - Monotonic actions: this isolate remembers the highest action
//   count seen per session, so replaying an older token cannot reset
//   the action limit. Close/limit/expiry revoke the session in this
//   isolate; token reuse then fails 410 session_closed (cross-isolate
//   revocation still relies on termination + token expiry, honestly).
// - Structured recovery: session errors carry
//   recovery:{action, sessionState, retryable} (reopen / reinspect /
//   wait / close_and_reopen / none) and successes carry a session
//   lifecycle object {state, actions, maxActions, expiresAt,
//   isolated, ownerBound}.
// - DOM + visual fallback: inspect returns structured DOM (headings,
//   element role/name/autocomplete/form/visibility/rect, truncation)
//   and, when the DOM is empty (canvas/JS shell), an explicit
//   fallback:{visualRecommended:true, nextTool:"browser_screenshot"}
//   instead of pretending the page was read. Screenshots carry
//   visual metadata (viewport, size). Password values never leave.
// Quota/rate-limit failures from acquire() are surfaced immediately
// with a clear code — never retried or backed off inside the Worker,
// because retrying only burns more quota.
import { assertPublicHttpUrl } from "../../functions/_tools/ssrf.js";

const NAV_TIMEOUT_MS = 20_000;
const DEFAULT_INACTIVITY_MS = 60_000;
// Browser Run keep_alive ceiling is 20 minutes; clamp config to it so a
// typo cannot pin a session (and the quota) open far beyond intent.
const MAX_INACTIVITY_MS = 20 * 60_000;
const MAX_CLEANUP_PER_REQUEST = 20;
const CONSEQUENTIAL = /(submit|purchase|buy|checkout|pay|payment|order|delete|remove account|sign up|register|اشتر|ادفع|شراء|طلب|حذف|تسجيل|إرسال الطلب)/i;

export function isConsequential({ text = "", type = "", name = "", id = "" } = {}) {
  return type === "submit" || type === "password" ||
    CONSEQUENTIAL.test(`${text} ${name} ${id}`);
}

function err(status, code, message, extra) {
  const e = new Error(message); e.status = status; e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}
function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

// Config values arrive as strings from wrangler vars; accept only a
// finite positive number, otherwise fall back, then clamp to range.
function configInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// --- signed session token ---------------------------------------------
const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...bytes))
  .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const unb64url = (s) => Uint8Array.from(
  atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

export async function signSession(secret, payload) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  return `${body}.${b64url(await hmac(secret, body))}`;
}

export async function verifySession(secret, token) {
  const invalid = () => err(400, "invalid_session_id", "Invalid browser session ID. Use the exact sessionId returned by browser_open.");
  const [body, sig, ...rest] = String(token || "").split(".");
  if (!body || !sig || rest.length) throw invalid();
  const want = await hmac(secret, body);
  let given;
  try { given = unb64url(sig); } catch { throw invalid(); }
  let diff = given.length ^ want.length;
  for (let i = 0; i < Math.min(given.length, want.length); i++) diff |= given[i] ^ want[i];
  if (diff) throw invalid();
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(unb64url(body))); }
  catch { throw invalid(); }
  if (!payload.sid || !/^[\w-]+$/.test(payload.sid)) throw invalid();
  if (payload.own !== undefined &&
      (typeof payload.own !== "string" || !/^[\w-]{8,64}$/.test(payload.own)))
    throw invalid();
  if (!Number.isFinite(payload.exp) ||
      !Number.isInteger(payload.actions) || payload.actions < 0) throw invalid();
  if (Date.now() > payload.exp) {
    // Signature is valid, so the caller may safely terminate this
    // exact session; carry the payload on the error for that cleanup.
    throw err(404, "session_expired",
      "Browser session expired. Open a new session with browser_open.",
      { payload, recovery: { action: "reopen", sessionState: "expired",
        retryable: false } });
  }
  return payload;
}

async function authed(request, env) {
  const token = env.BROWSER_RUNTIME_TOKEN || "";
  if (!token) return false;
  const given = await crypto.subtle.digest("SHA-256", enc.encode(request.headers.get("authorization") || ""));
  const want = await crypto.subtle.digest("SHA-256", enc.encode(`Bearer ${token}`));
  const a = new Uint8Array(given), b = new Uint8Array(want);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// --- Browser Run session-list timestamps -------------------------------
// sessions() entries are documented as {sessionId, startTime} (epoch
// ms), but parse defensively: seconds, numeric strings and ISO strings
// all occur in the wild, and unknown shapes must never cause a live
// session to be terminated.
function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0)
    return value < 1e10 ? value * 1000 : value; // seconds vs ms
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n < 1e10 ? n * 1000 : n;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}
function firstTimestamp(entry, fields) {
  for (const field of fields) {
    const ts = parseTimestamp(entry?.[field]);
    if (ts !== null) return ts;
  }
  return null;
}

// --- acquire() failure mapping -----------------------------------------
// Distinguish an exhausted daily quota (retrying is pointless until it
// resets) from a transient rate/concurrent-session limit. Either way
// the Worker makes exactly one acquire attempt: no retry, no backoff.
export function mapAcquireError(e) {
  const text = `${e?.code || ""} ${e?.status || e?.statusCode || ""} ${e?.message || e || ""}`.toLowerCase();
  if (/quota|browser[- ]minutes?|daily[^.]*\b(limit|usage|quota)\b|usage limit|allowance|insufficient (credit|balance|quota)|payment required|\b402\b/.test(text))
    return err(429, "browser_quota_exhausted",
      "Browser quota exhausted: the daily Browser Run allowance is used up. Do not retry the browser now; use web_search/fetch_page instead if they can answer.",
      { retryable: false });
  if (/\b429\b|rate.?limit|too many|concurrent|session limit|throttl/.test(text))
    return err(429, "rate_limited",
      "Browser rate limit reached (too many concurrent or recent browser sessions). Wait for a session to close or idle out before opening another; do not retry immediately.",
      { retryable: false });
  return err(502, "browser_acquire_failed", "Could not acquire a browser session.", { retryable: false });
}

// --- page helpers (mirror browser-service) -----------------------------
async function inspect(page) {
  const data = await page.evaluate(() => {
    const all = [...document.querySelectorAll(
      "a,button,input,textarea,select,[role=button],[role=tab],[role=link]")];
    const els = all.slice(0, 60).map((el, i) => {
      if (!el.id) el.id = `fateen-el-${i}`;
      const type = el.getAttribute("type") || "";
      const rect = el.getBoundingClientRect?.();
      const style = globalThis.getComputedStyle?.(el);
      const visible = Boolean(rect && rect.width > 0 && rect.height > 0 &&
        style?.visibility !== "hidden" && style?.display !== "none");
      // Never surface a field's current value for credential-shaped
      // inputs; placeholders/labels are enough to identify them.
      const sensitive = type === "password" ||
        /password|card|cvv|otp|secret/i.test(
          `${el.getAttribute("name") || ""} ${el.id} ${el.getAttribute("autocomplete") || ""}`);
      return {
        selector: `#${CSS.escape(el.id)}`,
        tag: el.tagName.toLowerCase(),
        type,
        role: el.getAttribute("role") || "",
        name: el.getAttribute("name") || "",
        id: el.id,
        autocomplete: el.getAttribute("autocomplete") || "",
        ariaLabel: (el.getAttribute("aria-label") || "").slice(0, 120),
        inForm: Boolean(el.closest?.("form")),
        disabled: Boolean(el.disabled),
        visible,
        rect: rect ? { x: Math.round(rect.x), y: Math.round(rect.y),
          width: Math.round(rect.width), height: Math.round(rect.height) } : null,
        text: (el.innerText ||
          (sensitive ? "" : el.value) ||
          el.placeholder || el.getAttribute("aria-label") || "")
          .trim().slice(0, 120),
        href: el.href || undefined,
      };
    });
    const headings = [...document.querySelectorAll("h1,h2,h3")]
      .slice(0, 20).map((h) => ({
        level: Number(h.tagName.slice(1)),
        text: (h.innerText || "").trim().slice(0, 200),
      })).filter((h) => h.text);
    const text = document.body?.innerText?.slice(0, 8000) || "";
    return {
      title: document.title, text, elements: els,
      dom: {
        headings,
        interactiveTotal: all.length,
        interactiveReturned: els.length,
        truncated: all.length > els.length,
        textLength: text.length,
        hasCanvas: Boolean(document.querySelector("canvas")),
      },
    };
  });
  const domEmpty = !String(data.text || "").trim() &&
    !(data.elements || []).length;
  return { url: page.url(), ...data, untrusted: true,
    ...(domEmpty ? { fallback: {
      dom: "empty", visualRecommended: true,
      nextTool: "browser_screenshot",
      reason: data.dom?.hasCanvas
        ? "Page renders via canvas; DOM text/elements are empty."
        : "DOM text and interactive elements are empty (JS shell or blocked render).",
    } } : { fallback: { dom: "structured", visualRecommended: false } }) };
}

async function guardRequests(context) {
  // Best-effort per-connection route guard: block subresource/navigation
  // requests to non-public URLs while this Worker is connected.
  await context.route("**/*", async (route) => {
    try { assertPublicHttpUrl(route.request().url()); await route.continue(); }
    catch { await route.abort("blockedbyclient"); }
  }).catch(() => {});
}

async function elementInfo(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const type = el.getAttribute("type") || "";
    return { text: (el.innerText ||
        (type === "password" ? "" : el.value) || "").trim().slice(0, 200),
      type, name: el.getAttribute("name") || "", id: el.id || "",
      role: el.getAttribute("role") || "",
      autocomplete: el.getAttribute("autocomplete") || "",
      inForm: Boolean(el.closest?.("form")) };
  }, selector);
}

function toBase64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

// deps: { acquire, connect, sessions } from @cloudflare/playwright
// (injected so tests can mock the browser).
export function createHandler(deps) {
  // Per-isolate state only: usage counters, last-seen activity per
  // session, and in-flight guards. All of it resets when the isolate
  // restarts and is never shared across isolates — /usage says so.
  const usage = {
    startedAt: new Date().toISOString(),
    totalExecutionMs: 0, successfulOps: 0, failedOps: 0, rateLimitEvents: 0,
  };
  // sid -> { seen, actions, ownerHash, revokedUntil, closed }
  const sessionState = new Map();
  const stateFor = (sid) => {
    let st = sessionState.get(sid);
    if (!st) {
      st = { seen: 0, actions: 0, ownerHash: null, revokedUntil: 0,
        closed: false };
      sessionState.set(sid, st);
    }
    return st;
  };
  const touch = (sid, patch = {}) => {
    const st = stateFor(sid);
    st.seen = Date.now();
    Object.assign(st, patch);
    return st;
  };
  const revoke = (sid, inactivityMs) => touch(sid, {
    closed: true, revokedUntil: Date.now() + Math.max(inactivityMs, 60_000) });
  async function ownerHash(env, ownerId) {
    if (typeof ownerId !== "string" || !ownerId || ownerId.length > 200)
      return null;
    return b64url(await hmac(env.BROWSER_RUNTIME_TOKEN,
      `fateen-browser-owner:${ownerId}`)).slice(0, 32);
  }
  const lifecycle = (payload, lim, state = "active") => ({
    state, actions: payload.actions, maxActions: lim.maxActions,
    expiresAt: new Date(payload.exp).toISOString(),
    inactivityMs: lim.inactivityMs, isolated: true,
    ownerBound: Boolean(payload.own),
  });
  const openingUrls = new Set(); // URLs with an acquire in flight
  const activeSids = new Set(); // sids with an action in flight

  const limits = (env) => ({
    maxSessions: configInt(env.MAX_SESSIONS, 3, 1, 100),
    maxActions: configInt(env.MAX_ACTIONS_PER_SESSION, 40, 1, 1000),
    // SESSION_TTL_MS is the pre-V2.1 name, honoured only when the new
    // var is absent so old deployments keep their configured value.
    inactivityMs: configInt(
      env.SESSION_INACTIVITY_MS ?? env.SESSION_TTL_MS,
      DEFAULT_INACTIVITY_MS, 1_000, MAX_INACTIVITY_MS),
  });

  function pruneLastSeen(now, inactivityMs) {
    for (const [sid, st] of sessionState) {
      const keepUntil = Math.max(st.seen + inactivityMs, st.revokedUntil);
      if (now > keepUntil) sessionState.delete(sid);
    }
    // Hard cap so the map cannot grow without bound in a long-lived isolate.
    while (sessionState.size > 200)
      sessionState.delete(sessionState.keys().next().value);
  }
  function knownActiveCount(now, inactivityMs) {
    pruneLastSeen(now, inactivityMs);
    return [...sessionState.values()].filter((st) => !st.closed).length;
  }

  async function withPage(env, sid, fn) {
    let browser;
    try { browser = await deps.connect(env.BROWSER, sid); }
    catch {
      // Token was authentic (verified by caller / just acquired) but
      // the Browser Run session is gone: structured reopen recovery,
      // not a validation error.
      throw err(404, "session_not_found",
        "Browser session no longer exists. Open a new session with browser_open.",
        { recovery: { action: "reopen", sessionState: "gone",
          retryable: false } });
    }
    try {
      const context = browser.contexts()[0] || await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await guardRequests(context);
      const page = context.pages()[0] || await context.newPage();
      page.setDefaultTimeout?.(NAV_TIMEOUT_MS);
      return await fn(page, context, browser);
    } finally {
      // connect() session: close() disconnects, session stays alive
      // until it idles out (keep_alive) or is terminated.
      await browser.close().catch(() => {});
    }
  }

  async function terminate(env, sid) {
    if (!/^[\w-]+$/.test(String(sid || ""))) return false;
    // Explicit session delete via the binding's devtools endpoint;
    // falls back to idle expiry (keep_alive) if unsupported.
    try {
      const res = await env.BROWSER.fetch(
        `http://fake.host/v1/devtools/browser/${encodeURIComponent(sid)}`, { method: "DELETE" });
      return Boolean(res?.ok);
    } catch { return false; }
  }

  // Is a listed session provably idle past the inactivity window?
  //  - an explicit expiry / last-activity field in the past, or
  //  - this isolate saw it, and not within the window, or
  //  - unknown to this isolate and started before the window (the
  //    documented list shape has only startTime; a session this
  //    isolate is actively sliding is protected by lastSeen above,
  //    and the current request's session is excluded by the caller).
  // A session with a live connection, an unparseable/future timestamp,
  // or recent known activity is never terminated.
  function isExpiredListed(entry, now, inactivityMs, excludeSid) {
    const sid = entry?.sessionId || entry?.id;
    if (!sid || sid === excludeSid || entry.connectionId) return false;
    if (!/^[\w-]+$/.test(String(sid))) return false;
    const expiresAt = firstTimestamp(entry,
      ["expiresAt", "expireTime", "expiryTime", "expires_at", "endTime"]);
    if (expiresAt !== null && expiresAt <= now) return true;
    const lastActivity = firstTimestamp(entry,
      ["lastActivityAt", "lastActivity", "lastUsedAt", "lastSeenAt", "last_activity_at"]);
    if (lastActivity !== null) return now - lastActivity >= inactivityMs;
    const known = sessionState.get(sid);
    // A closed session was already terminated when it closed; only
    // re-terminate via cleanup once it is also idle-expired.
    if (known) return now - known.seen >= inactivityMs;
    const start = firstTimestamp(entry,
      ["startTime", "startedAt", "createdAt", "start_time", "created_at"]);
    if (start === null || start > now) return false;
    return now - start >= inactivityMs;
  }

  // Opportunistic cleanup on authed requests: list once, terminate the
  // expired, and hand back the remaining list so callers can reuse it
  // for the concurrency check / active count instead of listing again.
  // Cleanup failures never fail the request itself.
  async function cleanupExpired(env, lim, excludeSid = null) {
    if (!env.BROWSER || !deps.sessions) return { remaining: null };
    const list = await deps.sessions(env.BROWSER).catch(() => null);
    if (!Array.isArray(list)) return { remaining: null };
    const now = Date.now();
    const expired = list
      .filter((entry) => isExpiredListed(entry, now, lim.inactivityMs, excludeSid))
      .slice(0, MAX_CLEANUP_PER_REQUEST);
    const terminated = new Set();
    await Promise.allSettled(expired.map(async (entry) => {
      const sid = entry.sessionId || entry.id;
      if (await terminate(env, sid)) {
        terminated.add(sid); revoke(sid, lim.inactivityMs);
      }
    }));
    pruneLastSeen(now, lim.inactivityMs);
    return { remaining: list.filter((entry) => !terminated.has(entry?.sessionId || entry?.id)) };
  }

  // One browser op = one open / action / close request. Track its wall
  // time and outcome; 429s additionally count as rate-limit events.
  // Health, usage, auth failures and unknown routes are not ops.
  async function trackOp(fn) {
    const started = Date.now();
    try {
      const res = await fn();
      if (res.status >= 400) {
        usage.failedOps++;
        if (res.status === 429) usage.rateLimitEvents++;
      } else usage.successfulOps++;
      return res;
    } catch (e) {
      usage.failedOps++;
      if (e?.status === 429) usage.rateLimitEvents++;
      throw e;
    } finally {
      usage.totalExecutionMs += Math.max(0, Date.now() - started);
    }
  }

  const actions = {
    inspect: (page) => inspect(page),
    click: async (page, body) => {
      const info = await elementInfo(page, body.selector);
      if (!info) throw err(404, "element_not_found",
        "Element not found; the page may have changed. Re-inspect before acting.",
        { recovery: { action: "reinspect", sessionState: "active",
          retryable: false } });
      if (isConsequential(info))
        throw err(403, "approval_required", "Consequential action blocked: needs explicit user approval (not available yet). Do not claim it was done.");
      await page.click(body.selector, { timeout: NAV_TIMEOUT_MS });
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      assertPublicHttpUrl(page.url());
      return inspect(page);
    },
    type: async (page, body) => {
      const info = await elementInfo(page, body.selector);
      if (!info) throw err(404, "element_not_found",
        "Element not found; the page may have changed. Re-inspect before acting.",
        { recovery: { action: "reinspect", sessionState: "active",
          retryable: false } });
      if (isConsequential(info) || /password|card|cvv|otp/i.test(`${info.name} ${info.id}`))
        throw err(403, "approval_required", "Credential/payment fields are blocked. Never enter credentials.");
      await page.fill(body.selector, String(body.text || ""));
      return { ok: true, url: page.url() };
    },
    scroll: async (page, body) => {
      const px = Math.min(5000, Math.max(100, Number(body.pixels || 800))) * (body.direction === "up" ? -1 : 1);
      await page.mouse.wheel(0, px);
      return inspect(page);
    },
    screenshot: async (page) => {
      const buf = new Uint8Array(await page.screenshot({ type: "png" }));
      let viewport = null;
      try { viewport = page.viewportSize?.() || null; } catch { /* optional */ }
      return { url: page.url(), mimeType: "image/png", sizeBytes: buf.length,
        base64: toBase64(buf),
        visual: { kind: "screenshot", mimeType: "image/png",
          sizeBytes: buf.length, viewport, untrusted: true } };
    },
  };

  return async function handle(request, env) {
    try {
      const url = new URL(request.url);
      const parts = url.pathname.split("/").filter(Boolean);
      if (request.method === "GET" && url.pathname === "/health") {
        // Public liveness only; configured/session detail stays
        // behind the runtime token (/usage).
        return json(200, { ok: true, service: "fteen-browser" });
      }
      if (!(await authed(request, env))) return json(401, { code: "unauthorized", error: "Unauthorized." });

      if (request.method === "GET" && url.pathname === "/usage") {
        const lim = limits(env);
        const { remaining } = await cleanupExpired(env, lim);
        return json(200, {
          ok: true,
          activeSessions: remaining ? remaining.length
            : knownActiveCount(Date.now(), lim.inactivityMs),
          totalExecutionMs: usage.totalExecutionMs,
          successfulOps: usage.successfulOps,
          failedOps: usage.failedOps,
          rateLimitEvents: usage.rateLimitEvents,
          startedAt: usage.startedAt,
          trackedSessions: sessionState.size,
          revokedSessions: [...sessionState.values()]
            .filter((st) => st.closed).length,
          note: "isolate-scoped: counters live in this Worker isolate's memory, reset when it restarts, and do not aggregate across isolates",
        });
      }

      const isOpen = request.method === "POST" && parts.length === 1 && parts[0] === "sessions";
      const isAction = request.method === "POST" && parts.length === 3 && parts[0] === "sessions";
      if (!isOpen && !isAction) return json(404, { code: "not_found", error: "Not found." });

      return await trackOp(async () => {
        if (!env.BROWSER) throw err(503, "browser_not_configured", "Browser binding missing.");
        const raw = await request.text();
        if (raw.length > 100_000) throw err(413, "too_large", "Body too large.");
        let body = {};
        if (raw) {
          try { body = JSON.parse(raw); }
          catch { throw err(400, "invalid_json", "Request body must be JSON."); }
          if (!body || typeof body !== "object" || Array.isArray(body))
            throw err(400, "invalid_json", "Request body must be a JSON object.");
        }
        const lim = limits(env);

        if (isOpen) {
          const target = assertPublicHttpUrl(body.url).toString();
          // Avoid launches: a duplicate open for a URL already being
          // opened in this isolate is rejected instead of acquiring a
          // second browser session for the same page.
          if (openingUrls.has(target))
            throw err(409, "duplicate_open",
              "A browser session for this URL is already opening; wait for that sessionId instead of launching another browser.",
              { retryable: false, recovery: { action: "wait",
                sessionState: "opening", retryable: false } });
          openingUrls.add(target);
          try {
            const { remaining } = await cleanupExpired(env, lim);
            const active = remaining ? remaining.length
              : knownActiveCount(Date.now(), lim.inactivityMs);
            if (active >= lim.maxSessions)
              throw err(429, "too_many_sessions",
                `Browser session limit reached (${lim.maxSessions} concurrent). Close a session or wait for one to idle out.`,
                { retryable: false, recovery: { action: "close_or_wait",
                  sessionState: "limit", retryable: false } });
            // Exactly one acquire attempt — quota/rate errors surface
            // immediately, with no retry or backoff in the Worker.
            let sid;
            try {
              ({ sessionId: sid } = await deps.acquire(env.BROWSER, { keep_alive: lim.inactivityMs }));
            } catch (e) { throw mapAcquireError(e); }
            if (!sid || !/^[\w-]+$/.test(String(sid))) {
              if (sid) await terminate(env, sid);
              throw err(502, "browser_acquire_failed", "Could not acquire a browser session.", { retryable: false });
            }
            const own = await ownerHash(env, body.ownerId);
            touch(sid, { actions: 0, ownerHash: own, closed: false,
              revokedUntil: 0 });
            const payload = { sid, exp: Date.now() + lim.inactivityMs,
              actions: 0, ...(own ? { own } : {}) };
            try {
              const result = await withPage(env, sid, async (page) => {
                await page.goto(target, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
                return inspect(page);
              });
              // Inactivity window starts when the caller can act.
              payload.exp = Date.now() + lim.inactivityMs;
              touch(sid, { expiresAt: payload.exp });
              return json(200, {
                sessionId: await signSession(env.BROWSER_RUNTIME_TOKEN, payload),
                session: lifecycle(payload, lim), ...result });
            } catch (e) {
              await terminate(env, sid);
              revoke(sid, lim.inactivityMs);
              if (e.code) throw e;
              throw err(502, "navigation_failed", `Navigation failed: ${String(e.message || e).slice(0, 300)}`);
            }
          } finally {
            openingUrls.delete(target);
          }
        }

        // Session action / close.
        let payload;
        try {
          payload = await verifySession(env.BROWSER_RUNTIME_TOKEN, decodeURIComponent(parts[1]));
        } catch (e) {
          if (e.code === "session_expired" && e.payload?.sid) {
            // Token is authentic but idle-expired: free the browser
            // session now instead of leaving it to burn quota —
            // unless a newer token slid this session past this
            // token's expiry, in which case only this stale token
            // is dead and the live session must not be killed.
            const known = sessionState.get(e.payload.sid);
            if (!known?.expiresAt || known.expiresAt <= e.payload.exp) {
              await cleanupExpired(env, lim);
              await terminate(env, e.payload.sid);
              sessionState.delete(e.payload.sid);
            }
          }
          throw e;
        }
        const action = parts[2];
        if (activeSids.has(payload.sid))
          throw err(409, "session_busy",
            "Another action is already running on this browser session; wait for it to finish.",
            { retryable: false, recovery: { action: "wait",
              sessionState: "busy", retryable: false } });
        activeSids.add(payload.sid);
        try {
          const known = sessionState.get(payload.sid);
          if (known?.closed && known.revokedUntil > Date.now()) {
            throw err(410, "session_closed",
              "Browser session is closed. Open a new session with browser_open.",
              { recovery: { action: "reopen", sessionState: "closed",
                retryable: false } });
          }
          // Owner isolation: a bound session only answers its owner.
          // Mismatch never terminates the session.
          const presentedOwn = await ownerHash(env, body.ownerId);
          const boundOwn = payload.own || known?.ownerHash || null;
          if (boundOwn && presentedOwn !== boundOwn) {
            throw err(403, "session_owner_mismatch",
              "Browser session belongs to a different owner context.",
              { recovery: { action: "none", sessionState: "isolated",
                retryable: false } });
          }
          await cleanupExpired(env, lim, payload.sid);
          if (action === "close") {
            const closed = await terminate(env, payload.sid);
            revoke(payload.sid, lim.inactivityMs);
            let remaining = null;
            if (deps.sessions)
              remaining = await deps.sessions(env.BROWSER)
                .then((list) => Array.isArray(list) &&
                  list.some((x) => (x.sessionId || x.id) === payload.sid)).catch(() => null);
            return json(200, { closed,
              terminated: closed && remaining !== true,
              sessionStillListed: remaining,
              session: lifecycle(payload, lim, "closed") });
          }
          if (!actions[action]) return json(404, { code: "not_found", error: "Not found." });
          // Monotonic count: replaying an older token cannot reset
          // the limit within this isolate.
          payload.actions = Math.max(payload.actions,
            sessionState.get(payload.sid)?.actions || 0);
          if (++payload.actions > lim.maxActions) {
            await terminate(env, payload.sid);
            revoke(payload.sid, lim.inactivityMs);
            throw err(429, "action_limit",
              "Browser action limit reached; close and reopen.",
              { retryable: false, recovery: {
                action: "close_and_reopen", sessionState: "limit",
                retryable: false } });
          }
          touch(payload.sid, { actions: payload.actions,
            ownerHash: payload.own || null });
          let result;
          try {
            result = await withPage(env, payload.sid, (page) => actions[action](page, body));
          } catch (e) {
            if (e.code === "session_not_found" ||
                e.code === "invalid_session_id") {
              revoke(payload.sid, lim.inactivityMs);
            } else if (e.code) {
              // The session is still alive and this attempt is
              // activity: slide the expiry and hand back a refreshed
              // token (with the incremented action count) so a failed
              // action cannot strand the caller with a dying token.
              payload.exp = Date.now() + lim.inactivityMs;
              touch(payload.sid, { actions: payload.actions,
                expiresAt: payload.exp });
              e.sessionId = await signSession(env.BROWSER_RUNTIME_TOKEN, payload);
              e.session = lifecycle(payload, lim);
            }
            throw e;
          }
          // Slide the inactivity expiry on activity.
          payload.exp = Date.now() + lim.inactivityMs;
          touch(payload.sid, { actions: payload.actions,
                expiresAt: payload.exp });
          return json(200, {
            sessionId: await signSession(env.BROWSER_RUNTIME_TOKEN, payload),
            session: lifecycle(payload, lim), ...result });
        } finally {
          activeSids.delete(payload.sid);
        }
      });
    } catch (e) {
      const body = { code: e.code || "browser_error", error: e.message };
      if (e.sessionId) body.sessionId = e.sessionId;
      if (e.session) body.session = e.session;
      if (e.recovery) body.recovery = e.recovery;
      if (e.retryable !== undefined) body.retryable = e.retryable;
      return json(e.status || 500, body);
    }
  };
}
