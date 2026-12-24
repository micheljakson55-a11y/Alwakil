// Fateen browser runtime — separate Playwright service.
// Deploy anywhere Node+Chromium run (see README.md). The Cloudflare
// backend calls it with Authorization: Bearer $BROWSER_RUNTIME_TOKEN.
// Sessions are isolated contexts, never the user's logged-in browser.
import http from "node:http";
import dns from "node:dns/promises";
import net from "node:net";
import { randomUUID, timingSafeEqual } from "node:crypto";

const PORT = Number(process.env.PORT || 8787);
const TOKEN = process.env.BROWSER_RUNTIME_TOKEN || "";
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 3);
const MAX_ACTIONS = Number(process.env.MAX_ACTIONS_PER_SESSION || 40);
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 5 * 60_000);
const NAV_TIMEOUT_MS = 20_000;

const sessions = new Map();
let browserPromise = null;

async function getBrowser() {
  if (!browserPromise) {
    browserPromise = (async () => {
      const { chromium } = await import("playwright-core");
      return chromium.launch({
        executablePath: process.env.CHROMIUM_PATH || undefined,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
    })();
  }
  return browserPromise;
}

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const s = ip.toLowerCase();
  return s === "::1" || s.startsWith("fe80") || s.startsWith("fc") ||
    s.startsWith("fd") || s.startsWith("::ffff:127.") || s.startsWith("::ffff:10.") ||
    s.startsWith("::ffff:192.168.");
}

export async function assertPublicUrl(raw) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol)) throw err(400, "ssrf_blocked", "Only http/https.");
  if (url.username || url.password) throw err(400, "ssrf_blocked", "Embedded credentials blocked.");
  if (url.port && !["80", "443"].includes(url.port)) throw err(400, "ssrf_blocked", "Only ports 80/443.");
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || !host.includes("."))
    throw err(400, "ssrf_blocked", "Private/local host blocked.");
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw err(400, "ssrf_blocked", "Private IP blocked.");
  } else {
    const addrs = await dns.lookup(host, { all: true }).catch(() => []);
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address)))
      throw err(400, "ssrf_blocked", "Host resolves to a private address or does not resolve.");
  }
  return url;
}

const CONSEQUENTIAL = /(submit|purchase|buy|checkout|pay|payment|order|delete|remove account|sign up|register|اشتر|ادفع|شراء|طلب|حذف|تسجيل|إرسال الطلب)/i;
export function isConsequential({ text = "", type = "", name = "", id = "" } = {}) {
  return type === "submit" || type === "password" ||
    CONSEQUENTIAL.test(`${text} ${name} ${id}`);
}

function err(status, code, message) { const e = new Error(message); e.status = status; e.code = code; return e; }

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
  await context.route("**/*", async (route) => {
    try { await assertPublicUrl(route.request().url()); await route.continue(); }
    catch { await route.abort("blockedbyclient"); }
  });
}

async function createSession(url) {
  if (sessions.size >= MAX_SESSIONS) throw err(429, "too_many_sessions", "Browser session limit reached.");
  await assertPublicUrl(url);
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await guardRequests(context);
  const page = await context.newPage();
  page.setDefaultTimeout(NAV_TIMEOUT_MS);
  const id = randomUUID();
  const session = { id, context, page, actions: 0, createdAt: Date.now(),
    timer: setTimeout(() => closeSession(id).catch(() => {}), SESSION_TTL_MS) };
  sessions.set(id, session);
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
  } catch (e) {
    await closeSession(id).catch(() => {});
    throw err(502, "navigation_failed", `Navigation failed: ${e.message}`);
  }
  return { sessionId: id, ...(await inspect(page)) };
}

async function closeSession(id) {
  const s = sessions.get(id);
  if (!s) return false;
  sessions.delete(id); clearTimeout(s.timer);
  await s.context.close().catch(() => {});
  return true;
}

function getSession(id) {
  const s = sessions.get(id);
  if (!s) throw err(404, "session_not_found", "Browser session not found or expired.");
  if (++s.actions > MAX_ACTIONS) throw err(429, "action_limit", "Browser action limit reached; close and reopen.");
  return s;
}

async function elementInfo(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    return { text: (el.innerText || el.value || "").trim().slice(0, 200),
      type: el.getAttribute("type") || "", name: el.getAttribute("name") || "", id: el.id || "" };
  }, selector);
}

const actions = {
  inspect: async (s) => inspect(s.page),
  click: async (s, body) => {
    const info = await elementInfo(s.page, body.selector);
    if (!info) throw err(404, "element_not_found", "Element not found.");
    if (isConsequential(info))
      throw err(403, "approval_required", "Consequential action blocked: needs explicit user approval (not available yet). Do not claim it was done.");
    await s.page.click(body.selector, { timeout: NAV_TIMEOUT_MS });
    await s.page.waitForLoadState("domcontentloaded").catch(() => {});
    return inspect(s.page);
  },
  type: async (s, body) => {
    const info = await elementInfo(s.page, body.selector);
    if (!info) throw err(404, "element_not_found", "Element not found.");
    if (isConsequential(info) || /password|card|cvv|otp/i.test(`${info.name} ${info.id}`))
      throw err(403, "approval_required", "Credential/payment fields are blocked. Never enter credentials.");
    await s.page.fill(body.selector, String(body.text || ""));
    return { ok: true, url: s.page.url() };
  },
  scroll: async (s, body) => {
    const px = Math.min(5000, Math.max(100, Number(body.pixels || 800))) * (body.direction === "up" ? -1 : 1);
    await s.page.mouse.wheel(0, px);
    return inspect(s.page);
  },
  screenshot: async (s) => {
    const buf = await s.page.screenshot({ type: "png" });
    return { url: s.page.url(), mimeType: "image/png", sizeBytes: buf.length,
      base64: buf.toString("base64") };
  },
  close: async (s) => ({ closed: await closeSession(s.id) }),
};

function authed(req) {
  if (!TOKEN) return false;
  const given = Buffer.from(req.headers.authorization || "");
  const want = Buffer.from(`Bearer ${TOKEN}`);
  return given.length === want.length && timingSafeEqual(given, want);
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const send = (status, obj) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.url === "/health") return send(200, { ok: true, sessions: sessions.size, configured: Boolean(TOKEN) });
      if (!authed(req)) return send(401, { code: "unauthorized", error: "Unauthorized." });
      let raw = "";
      for await (const chunk of req) { raw += chunk; if (raw.length > 100_000) throw err(413, "too_large", "Body too large."); }
      const body = raw ? JSON.parse(raw) : {};
      const parts = new URL(req.url, "http://x").pathname.split("/").filter(Boolean);
      if (req.method === "POST" && parts.length === 1 && parts[0] === "sessions")
        return send(200, await createSession(body.url));
      if (req.method === "POST" && parts.length === 3 && parts[0] === "sessions" && actions[parts[2]])
        return send(200, await actions[parts[2]](getSession(parts[1]), body));
      return send(404, { code: "not_found", error: "Not found." });
    } catch (e) {
      return send(e.status || 500, { code: e.code || "browser_error", error: e.message });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!TOKEN) { console.error("BROWSER_RUNTIME_TOKEN is required."); process.exit(1); }
  createServer().listen(PORT, () => console.log(`Fateen browser runtime on :${PORT}`));
  const shutdown = async () => {
    for (const id of [...sessions.keys()]) await closeSession(id).catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
}
