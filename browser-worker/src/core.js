// Fateen browser runtime on Cloudflare Browser Run (@cloudflare/playwright).
// Same HTTP API as browser-service/server.mjs:
//   GET  /health
//   POST /sessions {url}
//   POST /sessions/:id/inspect|click|type|scroll|screenshot|close
// Bearer auth with BROWSER_RUNTIME_TOKEN. Sessions are real Browser Run
// sessions: acquire() once, then connect(sessionId) per action, so state
// (page, cookies) survives across Worker requests. The sessionId handed
// to the caller is an HMAC-signed token carrying the Browser Run session
// id, expiry and action count — Workers keep no reliable in-memory
// state, so limits travel with the token. Page content is untrusted.
import { assertPublicHttpUrl } from "../../functions/_tools/ssrf.js";

const NAV_TIMEOUT_MS = 20_000;
const CONSEQUENTIAL = /(submit|purchase|buy|checkout|pay|payment|order|delete|remove account|sign up|register|اشتر|ادفع|شراء|طلب|حذف|تسجيل|إرسال الطلب)/i;

export function isConsequential({ text = "", type = "", name = "", id = "" } = {}) {
  return type === "submit" || type === "password" ||
    CONSEQUENTIAL.test(`${text} ${name} ${id}`);
}

function err(status, code, message) {
  const e = new Error(message); e.status = status; e.code = code; return e;
}
function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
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
  const [body, sig, ...rest] = String(token || "").split(".");
  if (!body || !sig || rest.length) throw err(400, "invalid_session_id", "Invalid browser session ID. Use the exact sessionId returned by browser_open.");
  const want = await hmac(secret, body);
  let given;
  try { given = unb64url(sig); } catch { throw err(400, "invalid_session_id", "Invalid browser session ID. Use the exact sessionId returned by browser_open."); }
  let diff = given.length ^ want.length;
  for (let i = 0; i < Math.min(given.length, want.length); i++) diff |= given[i] ^ want[i];
  if (diff) throw err(400, "invalid_session_id", "Invalid browser session ID. Use the exact sessionId returned by browser_open.");
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(unb64url(body))); }
  catch { throw err(400, "invalid_session_id", "Invalid browser session ID. Use the exact sessionId returned by browser_open."); }
  if (!payload.sid || !/^[\w-]+$/.test(payload.sid))
    throw err(400, "invalid_session_id", "Invalid browser session ID. Use the exact sessionId returned by browser_open.");
  if (Date.now() > payload.exp)
    throw err(404, "session_expired", "Browser session expired. Open a new session with browser_open.");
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

// --- page helpers (mirror browser-service) -----------------------------
async function inspect(page) {
  const data = await page.evaluate(() => {
    const els = [...document.querySelectorAll("a,button,input,textarea,select,[role=button]")]
      .slice(0, 60).map((el, i) => {
        if (!el.id) el.id = `fateen-el-${i}`;
        return {
          selector: `#${CSS.escape(el.id)}`,
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute("type") || "",
          text: (el.innerText || el.value || el.placeholder || el.getAttribute("aria-label") || "").trim().slice(0, 120),
          href: el.href || undefined,
        };
      });
    return { title: document.title, text: document.body?.innerText?.slice(0, 8000) || "", elements: els };
  });
  return { url: page.url(), ...data, untrusted: true };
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
    return { text: (el.innerText || el.value || "").trim().slice(0, 200),
      type: el.getAttribute("type") || "", name: el.getAttribute("name") || "", id: el.id || "" };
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
  const limits = (env) => ({
    maxSessions: Number(env.MAX_SESSIONS || 3),
    maxActions: Number(env.MAX_ACTIONS_PER_SESSION || 40),
    ttlMs: Number(env.SESSION_TTL_MS || 5 * 60_000),
  });

  async function withPage(env, sid, fn) {
    let browser;
    try { browser = await deps.connect(env.BROWSER, sid); }
    catch { throw err(400, "invalid_session_id", "Invalid browser session ID. Use the exact sessionId returned by browser_open."); }
    try {
      const context = browser.contexts()[0] || await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await guardRequests(context);
      const page = context.pages()[0] || await context.newPage();
      page.setDefaultTimeout?.(NAV_TIMEOUT_MS);
      return await fn(page, context, browser);
    } finally {
      // connect() session: close() disconnects, session stays alive.
      await browser.close().catch(() => {});
    }
  }

  async function terminate(env, sid) {
    // Explicit session delete via the binding's devtools endpoint;
    // falls back to idle expiry (keep_alive) if unsupported.
    try {
      const res = await env.BROWSER.fetch(`http://fake.host/v1/devtools/browser/${sid}`, { method: "DELETE" });
      return res.ok;
    } catch { return false; }
  }

  const actions = {
    inspect: (page) => inspect(page),
    click: async (page, body) => {
      const info = await elementInfo(page, body.selector);
      if (!info) throw err(404, "element_not_found", "Element not found.");
      if (isConsequential(info))
        throw err(403, "approval_required", "Consequential action blocked: needs explicit user approval (not available yet). Do not claim it was done.");
      await page.click(body.selector, { timeout: NAV_TIMEOUT_MS });
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      assertPublicHttpUrl(page.url());
      return inspect(page);
    },
    type: async (page, body) => {
      const info = await elementInfo(page, body.selector);
      if (!info) throw err(404, "element_not_found", "Element not found.");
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
      return { url: page.url(), mimeType: "image/png", sizeBytes: buf.length, base64: toBase64(buf) };
    },
  };

  return async function handle(request, env) {
    try {
      const url = new URL(request.url);
      const parts = url.pathname.split("/").filter(Boolean);
      if (request.method === "GET" && url.pathname === "/health") {
        let sessions = null;
        if (env.BROWSER && deps.sessions)
          sessions = await deps.sessions(env.BROWSER).then((s) => s.length).catch(() => null);
        return json(200, { ok: true, runtime: "cloudflare-browser-run",
          configured: Boolean(env.BROWSER_RUNTIME_TOKEN && env.BROWSER), sessions });
      }
      if (!(await authed(request, env))) return json(401, { code: "unauthorized", error: "Unauthorized." });
      if (!env.BROWSER) return json(503, { code: "browser_not_configured", error: "Browser binding missing." });
      const raw = await request.text();
      if (raw.length > 100_000) throw err(413, "too_large", "Body too large.");
      const body = raw ? JSON.parse(raw) : {};
      const { maxSessions, maxActions, ttlMs } = limits(env);

      if (request.method === "POST" && parts.length === 1 && parts[0] === "sessions") {
        const target = assertPublicHttpUrl(body.url).toString();
        if (deps.sessions) {
          const open = await deps.sessions(env.BROWSER).catch(() => []);
          if (open.length >= maxSessions)
            throw err(429, "too_many_sessions", "Browser session limit reached.");
        }
        const { sessionId: sid } = await deps.acquire(env.BROWSER, { keep_alive: ttlMs });
        const payload = { sid, exp: Date.now() + ttlMs, actions: 0 };
        try {
          const result = await withPage(env, sid, async (page) => {
            await page.goto(target, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
            return inspect(page);
          });
          return json(200, { sessionId: await signSession(env.BROWSER_RUNTIME_TOKEN, payload), ...result });
        } catch (e) {
          await terminate(env, sid);
          if (e.code) throw e;
          throw err(502, "navigation_failed", `Navigation failed: ${e.message}`);
        }
      }

      if (request.method === "POST" && parts.length === 3 && parts[0] === "sessions") {
        const payload = await verifySession(env.BROWSER_RUNTIME_TOKEN, decodeURIComponent(parts[1]));
        const action = parts[2];
        if (action === "close") {
          const closed = await terminate(env, payload.sid);
          let remaining = null;
          if (deps.sessions)
            remaining = await deps.sessions(env.BROWSER)
              .then((list) => list.some((x) => (x.sessionId || x.id) === payload.sid)).catch(() => null);
          return json(200, { closed, terminated: closed && remaining !== true, sessionStillListed: remaining });
        }
        if (!actions[action]) return json(404, { code: "not_found", error: "Not found." });
        if (++payload.actions > maxActions)
          throw err(429, "action_limit", "Browser action limit reached; close and reopen.");
        const result = await withPage(env, payload.sid, (page) => actions[action](page, body));
        return json(200, { sessionId: await signSession(env.BROWSER_RUNTIME_TOKEN, payload), ...result });
      }
      return json(404, { code: "not_found", error: "Not found." });
    } catch (e) {
      return json(e.status || 500, { code: e.code || "browser_error", error: e.message });
    }
  };
}
