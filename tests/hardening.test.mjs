/* Phase 1 hardening: bot protection (Turnstile + signed guest session +
   strict origin + KV daily quota), internals stripped from client
   responses, structured request logging, pinned model versions.
   Every feature is OFF by default; these tests prove both the default
   (unchanged) behaviour and each flag. No network. */
import { test } from "node:test";
import assert from "node:assert/strict";

import { onRequest as chat } from "../functions/api/chat.js";
import { onRequest as sessionEndpoint } from "../functions/api/session.js";
import { onRequest as configEndpoint } from "../functions/api/config.js";
import {
  SESSION_COOKIE, signSessionToken, verifySessionToken, newSessionPayload,
} from "../functions/_security/session.js";
import { checkDailyQuota, quotaDay } from "../functions/_security/quota.js";
import { createChatLog } from "../functions/_security/log.js";
import { resolveGeminiModel } from "../functions/_providers/gemini.js";

const ORIGIN = "https://alwakil.pages.dev";
let ipSeq = 0;
const nextIp = () => `203.0.113.${(ipSeq = (ipSeq % 250) + 1)}`;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
}
const geminiReply = (parts) =>
  jsonResponse({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] });
const geminiFunctionCall = (name, args) =>
  geminiReply([{ functionCall: { name, args }, thoughtSignature: "sig" }]);

function chatReq(body, { origin = ORIGIN, cookie, ip = nextIp() } = {}) {
  const headers = { "content-type": "application/json", "cf-connecting-ip": ip };
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  return new Request(`${ORIGIN}/api/chat`, {
    method: "POST", headers,
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body }),
  });
}

async function withFetch(impl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try { return await fn(); } finally { globalThis.fetch = original; }
}

async function withLogs(fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => { lines.push(args.join(" ")); };
  try { await fn(lines); } finally { console.log = original; }
  return lines;
}

function sseEvents(text) {
  return text.split("\n\n").map((b) => b.replace(/^data: /, "").trim()).filter(Boolean)
    .map((d) => (d === "[DONE]" ? d : JSON.parse(d)));
}

function fakeKv() {
  const map = new Map();
  return {
    map,
    async get(key) { return map.has(key) ? map.get(key) : null; },
    async put(key, value, opts) { map.set(key, value); this.lastOpts = opts; },
  };
}

async function sessionCookie(secret, payload = newSessionPayload()) {
  return `${SESSION_COOKIE}=${await signSessionToken(secret, payload)}`;
}

const okGemini = async (url) => {
  if (String(url).includes("generativelanguage.googleapis.com")) return geminiReply([{ text: "Hello!" }]);
  throw new Error(`unexpected fetch ${url}`);
};

// ------------------------------------------------------------ /api/config

test("config: everything off by default, nothing secret exposed", async () => {
  const res = await configEndpoint({ request: new Request(`${ORIGIN}/api/config`), env: { GEMINI_API_KEY: "k", SESSION_SECRET: "sess-secret-value", TURNSTILE_SECRET_KEY: "ts-secret-value" } });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.turnstileSiteKey, null);
  assert.equal(data.sessionRequired, false);
  assert.equal(data.dailyLimit, null);
  assert.equal(data.billing.plans.free.pointsPerDay, 30);
  assert.equal(data.billing.plans.pro.pointsPerMonth, 6000);
  assert.equal(data.billing.plans.pro.dailyCap, 400);
  assert.equal(data.billing.plans.pro.priceSar, 59);
  assert.equal(data.billing.checkout.enabled, false);
  assert.equal(data.billing.premiumModels.enabled, false);
  assert.deepEqual(data.accounts, { enabled: false });
  assert.equal(data.ownerDashboard, false);
  const raw = JSON.stringify(data);
  assert.ok(!raw.includes("secret-value"));
});

test("config: exposes the public site key and flags when set", async () => {
  const env = { TURNSTILE_SITE_KEY: " 0x4AAAA-site ", REQUIRE_SESSION: "1", RATE_LIMIT: fakeKv(), DAILY_LIMIT: "30" };
  const data = await (await configEndpoint({ request: new Request(`${ORIGIN}/api/config`), env })).json();
  assert.equal(data.turnstileSiteKey, "0x4AAAA-site");
  assert.equal(data.sessionRequired, true);
  assert.equal(data.dailyLimit, 30);
  assert.equal(data.billing.plans.free.pointsPerDay, 30);
  assert.equal(data.billing.checkout.enabled, false);
});

// ------------------------------------------------------------ /api/session

function sessionReq(body = {}, headers = {}) {
  return new Request(`${ORIGIN}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": nextIp(), ...headers },
    body: JSON.stringify(body),
  });
}

test("session: not configured without SESSION_SECRET", async () => {
  const res = await sessionEndpoint({ request: sessionReq(), env: {} });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "session_not_configured");
});

test("session: issues a signed HttpOnly cookie (no Turnstile configured)", async () => {
  const res = await sessionEndpoint({ request: sessionReq(), env: { SESSION_SECRET: "secret-1" } });
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie");
  assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=`));
  for (const attr of ["HttpOnly", "SameSite=Strict", "Secure", "Path=/api", "Max-Age="]) {
    assert.ok(cookie.includes(attr), `missing ${attr}`);
  }
  const token = cookie.split(";")[0].split("=")[1];
  const payload = await verifySessionToken("secret-1", token);
  assert.ok(payload && payload.sid);
  assert.equal(await verifySessionToken("other-secret", token), null);
});

test("session: Turnstile token verified server-side when TURNSTILE_SECRET_KEY set", async () => {
  const env = { SESSION_SECRET: "secret-1", TURNSTILE_SECRET_KEY: "ts-secret" };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), secret: init.body.get("secret"), response: init.body.get("response") });
    return jsonResponse({ success: init.body.get("response") === "good-token" });
  };
  await withFetch(fetchImpl, async () => {
    const bad = await sessionEndpoint({ request: sessionReq({ turnstileToken: "bad-token" }), env });
    assert.equal(bad.status, 403);
    assert.equal((await bad.json()).error.code, "turnstile_failed");
    assert.equal(bad.headers.get("set-cookie"), null);

    const missing = await sessionEndpoint({ request: sessionReq({}), env });
    assert.equal(missing.status, 403);

    const good = await sessionEndpoint({ request: sessionReq({ turnstileToken: "good-token" }), env });
    assert.equal(good.status, 200);
    assert.ok(good.headers.get("set-cookie"));
  });
  assert.equal(calls.length, 2, "missing token never reaches Cloudflare");
  assert.equal(calls[0].url, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
  assert.equal(calls[0].secret, "ts-secret");
});

test("session: Turnstile outage fails closed", async () => {
  const env = { SESSION_SECRET: "secret-1", TURNSTILE_SECRET_KEY: "ts-secret" };
  await withFetch(async () => { throw new Error("down"); }, async () => {
    const res = await sessionEndpoint({ request: sessionReq({ turnstileToken: "t" }), env });
    assert.equal(res.status, 403);
  });
});

test("session: cross-origin refused", async () => {
  const res = await sessionEndpoint({
    request: sessionReq({}, { origin: "https://evil.example" }),
    env: { SESSION_SECRET: "s" },
  });
  assert.equal(res.status, 403);
});

// ------------------------------------------------------------ /api/chat gates

test("chat: default (no flags) still answers without Origin, cookie or KV", async () => {
  await withFetch(okGemini, async () => {
    const res = await chat({ request: chatReq({ stream: false }, { origin: null }), env: { GEMINI_API_KEY: "k" } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).text, "Hello!");
  });
});

test("chat: STRICT_ORIGIN=1 refuses a missing Origin, allows same-origin", async () => {
  const env = { GEMINI_API_KEY: "k", STRICT_ORIGIN: "1" };
  await withFetch(okGemini, async () => {
    const noOrigin = await chat({ request: chatReq({ stream: false }, { origin: null }), env });
    assert.equal(noOrigin.status, 403);
    assert.equal((await noOrigin.json()).error.code, "origin_required");
    const same = await chat({ request: chatReq({ stream: false }), env });
    assert.equal(same.status, 200);
    const cross = await chat({ request: chatReq({ stream: false }, { origin: "https://evil.example" }), env });
    assert.equal(cross.status, 403);
  });
});

test("chat: REQUIRE_SESSION=1 needs a valid, unexpired, untampered cookie", async () => {
  const env = { GEMINI_API_KEY: "k", REQUIRE_SESSION: "1", SESSION_SECRET: "sess-secret" };
  await withFetch(okGemini, async () => {
    const none = await chat({ request: chatReq({ stream: false }), env });
    assert.equal(none.status, 401);
    assert.equal((await none.json()).error.code, "session_required");

    const good = await chat({ request: chatReq({ stream: false }, { cookie: await sessionCookie("sess-secret") }), env });
    assert.equal(good.status, 200);

    const forged = await chat({ request: chatReq({ stream: false }, { cookie: await sessionCookie("wrong-secret") }), env });
    assert.equal(forged.status, 401);

    const valid = await sessionCookie("sess-secret");
    const tampered = valid.slice(0, -3) + (valid.endsWith("AAA") ? "BBB" : "AAA");
    const bad = await chat({ request: chatReq({ stream: false }, { cookie: tampered }), env });
    assert.equal(bad.status, 401);

    const expiredPayload = { v: 1, sid: "x", iat: 1, exp: Math.floor(Date.now() / 1000) - 10 };
    const expired = await chat({ request: chatReq({ stream: false }, { cookie: await sessionCookie("sess-secret", expiredPayload) }), env });
    assert.equal(expired.status, 401);
  });
});

test("chat: REQUIRE_SESSION without SESSION_SECRET fails closed (503)", async () => {
  const res = await chat({ request: chatReq({ stream: false }), env: { GEMINI_API_KEY: "k", REQUIRE_SESSION: "true" } });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "session_not_configured");
});

test("chat: session issued by /api/session is accepted by /api/chat", async () => {
  const env = { GEMINI_API_KEY: "k", REQUIRE_SESSION: "1", SESSION_SECRET: "end-to-end" };
  const issued = await sessionEndpoint({ request: sessionReq(), env });
  const cookie = issued.headers.get("set-cookie").split(";")[0];
  await withFetch(okGemini, async () => {
    const res = await chat({ request: chatReq({ stream: false }, { cookie }), env });
    assert.equal(res.status, 200);
  });
});

// ------------------------------------------------------------ daily quota

test("quota: no RATE_LIMIT binding -> not enforced (previous behaviour)", async () => {
  const r = await checkDailyQuota({}, { ip: "1.2.3.4", sid: "s" });
  assert.deepEqual(r, { enforced: false, allowed: true });
});

test("quota: per-session DAILY_LIMIT and per-IP limit with KV", async () => {
  const kv = fakeKv();
  const env = { RATE_LIMIT: kv, DAILY_LIMIT: "2" };
  const now = Date.UTC(2026, 11, 24, 12, 0, 0);
  assert.equal((await checkDailyQuota(env, { ip: "9.9.9.9", sid: "a" }, now)).allowed, true);
  assert.equal((await checkDailyQuota(env, { ip: "9.9.9.9", sid: "a" }, now)).allowed, true);
  const third = await checkDailyQuota(env, { ip: "9.9.9.9", sid: "a" }, now);
  assert.equal(third.allowed, false);
  assert.equal(third.scope, "session");
  assert.ok(third.retryAfterSeconds > 0 && third.retryAfterSeconds <= 86_400);
  // Another session on the same IP still has room (IP limit is 4 x 2 = 8).
  assert.equal((await checkDailyQuota(env, { ip: "9.9.9.9", sid: "b" }, now)).allowed, true);
  assert.equal(kv.lastOpts.expirationTtl, 2 * 24 * 60 * 60);
  assert.ok([...kv.map.keys()].every((k) => k.startsWith(`q:${quotaDay(now)}:`)));
  // No session: the IP bucket alone applies (DAILY_IP_LIMIT).
  const ipEnv = { RATE_LIMIT: fakeKv(), DAILY_IP_LIMIT: "1" };
  assert.equal((await checkDailyQuota(ipEnv, { ip: "8.8.8.8" }, now)).allowed, true);
  const blocked = await checkDailyQuota(ipEnv, { ip: "8.8.8.8" }, now);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.scope, "ip");
});

test("quota: day rolls over at midnight Riyadh (UTC+3)", () => {
  assert.equal(quotaDay(Date.UTC(2026, 11, 24, 20, 59)), "2026-12-24");
  assert.equal(quotaDay(Date.UTC(2026, 11, 24, 21, 1)), "2026-12-25");
});

test("quota: KV failure fails closed", async () => {
  const env = { RATE_LIMIT: { async get() { throw new Error("kv down"); }, async put() {} } };
  const r = await checkDailyQuota(env, { ip: "1.1.1.1" });
  assert.equal(r.allowed, false);
  assert.equal(r.degraded, true);
});

test("chat: IP anti-abuse cap returns 429 rate_limited", async () => {
  const env = { GEMINI_API_KEY: "k", RATE_LIMIT: fakeKv(), DAILY_IP_LIMIT: "1" };
  const ip = "198.51.100.7";
  await withFetch(okGemini, async () => {
    const first = await chat({ request: chatReq({ stream: false }, { ip }), env });
    assert.equal(first.status, 200);
    const second = await chat({ request: chatReq({ stream: false }, { ip }), env });
    assert.equal(second.status, 429);
    assert.equal((await second.json()).error.code, "rate_limited");
    assert.ok(Number(second.headers.get("retry-after")) > 0);
  });
});

// ------------------------------------------------------------ internals stripped

const INTERNAL_KEYS = [
  "toolsAvailable", "maxSteps", "persistence", "detectedStorageBindings",
  "loopGuard", "context", "modelRetries", "browserCleanup", "stepsUsed", "toolCalls",
  "createdAt", "updatedAt", "provider", "model",
];

function toolThenAnswer() {
  let calls = 0;
  return async (url) => {
    if (!String(url).includes("generativelanguage.googleapis.com")) throw new Error(`unexpected ${url}`);
    calls++;
    return calls === 1
      ? geminiFunctionCall("create_file", { filename: "hi.txt", format: "txt", content: "hello" })
      : geminiReply([{ text: "Done." }]);
  };
}

test("strip: streaming events carry no internal task metadata by default", async () => {
  await withFetch(toolThenAnswer(), async () => {
    const res = await chat({ request: chatReq({}), env: { GEMINI_API_KEY: "k" } });
    const body = await res.text();
    assert.ok(!body.includes("toolsAvailable"));
    assert.ok(!body.includes("maxSteps"));
    assert.ok(!body.includes("browserCleanup"));
    const events = sseEvents(body).filter((e) => e !== "[DONE]");
    const plan = events.find((e) => e.event === "plan");
    assert.equal(plan.tools, undefined, "plan does not list available tools");
    assert.equal(plan.plan, undefined);
    const verify = events.find((e) => e.event === "step" && e.phase === "verify");
    assert.equal(verify.checks, undefined);
    // What the app renders is still there.
    const tool = events.find((e) => e.event === "tool" && e.status === "started");
    assert.equal(tool.tool, "create_file");
    assert.equal(tool.task.tool, "create_file");
    const art = events.find((e) => e.event === "artifact");
    assert.equal(art.artifact.name, "hi.txt");
    assert.equal(art.artifact.content, "hello\n");
    const done = events.find((e) => e.event === "done");
    assert.equal(done.task.status, "completed");
    assert.ok(done.task.steps.every((s) => Object.keys(s).sort().join() === "label,status"));
    const text = events.filter((e) => typeof e.text === "string").map((e) => e.text).join("");
    assert.equal(text, "Done.");
  });
});

test("strip: non-streaming task is the public subset; DEBUG_TASKS=1 keeps internals", async () => {
  await withFetch(toolThenAnswer(), async () => {
    const data = await (await chat({ request: chatReq({ stream: false }), env: { GEMINI_API_KEY: "k" } })).json();
    for (const k of INTERNAL_KEYS) assert.equal(data.task[k], undefined, `leaked ${k}`);
    assert.deepEqual(Object.keys(data.task).filter((k) => !["id", "status", "step", "tool", "message", "steps", "title", "browserUsage", "error"].includes(k)), []);
    assert.equal(data.task.status, "completed");
    assert.equal(data.artifacts[0].name, "hi.txt");
  });
  await withFetch(toolThenAnswer(), async () => {
    const data = await (await chat({ request: chatReq({ stream: false }), env: { GEMINI_API_KEY: "k", DEBUG_TASKS: "1" } })).json();
    assert.equal(data.task.persistence, "local");
    assert.ok(Array.isArray(data.task.toolsAvailable));
  });
});

test("strip: fallback event does not list fallback providers", async () => {
  await withFetch(async (url) => {
    const u = String(url);
    if (u.includes("generativelanguage.googleapis.com")) return jsonResponse({ error: {} }, 429);
    if (u.includes("api.groq.com")) {
      return new Response('data: {"choices":[{"delta":{"content":"Fallback."}}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } });
    }
    throw new Error(`unexpected ${u}`);
  }, async () => {
    const res = await chat({ request: chatReq({}), env: { GEMINI_API_KEY: "k", GROQ_API_KEY: "g" } });
    const body = await res.text();
    assert.match(body, /"status":"fallback"/);
    assert.match(body, /Fallback\./);
    assert.ok(!body.includes('"fallback":['));
  });
});

// ------------------------------------------------------------ structured logs

test("log: exactly one JSON line per request, names only, no user content or keys", async () => {
  const SECRET_TEXT = "my-private-question-7731";
  const lines = await withLogs(async () => {
    await withFetch(toolThenAnswer(), async () => {
      const res = await chat({
        request: chatReq({ messages: [{ role: "user", content: SECRET_TEXT }], memory: "my name is Secretname" }),
        env: { GEMINI_API_KEY: "AIzaSECRETKEY123" },
      });
      await res.text(); // stream must finish before the line is written
    });
  });
  const chatLines = lines.filter((l) => l.includes('"evt":"chat"'));
  assert.equal(chatLines.length, 1);
  const entry = JSON.parse(chatLines[0]);
  assert.equal(entry.mode, "agent");
  assert.equal(entry.stream, true);
  assert.equal(entry.provider, "gemini");
  assert.equal(entry.model, "gemini-3.5-flash-lite");
  assert.deepEqual(entry.tools, ["create_file"]);
  assert.ok(entry.steps >= 2);
  assert.ok(typeof entry.taskId === "string" && entry.taskId.length > 0);
  assert.ok(Number.isFinite(entry.latency_ms));
  assert.equal(entry.status, 200);
  assert.equal(entry.outcome, "ok");
  assert.equal(entry.error_code, null);
  for (const forbidden of [SECRET_TEXT, "Secretname", "AIzaSECRETKEY123", "hello", "hi.txt", "203.0.113."]) {
    assert.ok(!chatLines[0].includes(forbidden), `log leaked ${forbidden}`);
  }
});

test("log: errors carry the error code; gate refusals are logged too", async () => {
  const lines = await withLogs(async () => {
    await withFetch(async () => jsonResponse({ error: {} }, 429), async () => {
      const res = await chat({ request: chatReq({ stream: false }), env: { GEMINI_API_KEY: "k" } });
      assert.equal(res.status, 429);
    });
    const refused = await chat({ request: chatReq({}), env: { GEMINI_API_KEY: "k", REQUIRE_SESSION: "1", SESSION_SECRET: "s" } });
    assert.equal(refused.status, 401);
  });
  const entries = lines.filter((l) => l.includes('"evt":"chat"')).map((l) => JSON.parse(l));
  assert.equal(entries.length, 2);
  assert.equal(entries[0].outcome, "error");
  assert.equal(entries[0].error_code, "provider_quota_exceeded");
  assert.equal(entries[0].status, 429);
  assert.equal(entries[1].error_code, "session_required");
  assert.equal(entries[1].status, 401);
});

test("log: LOG_CHAT=0 silences the line; finish is idempotent", async () => {
  const out = [];
  const log = createChatLog({ LOG_CHAT: "0" }, { sink: (l) => out.push(l) });
  log.event({ taskId: "t1", event: "tool", status: "started", tool: "web_search", argsPreview: "secret query" });
  const line = log.finish({ status: 200 });
  assert.equal(out.length, 0);
  assert.deepEqual(line.tools, ["web_search"]);
  assert.ok(!JSON.stringify(line).includes("secret query"));
  assert.equal(log.finish({ status: 500 }), null);

  const out2 = [];
  const log2 = createChatLog({}, { sink: (l) => out2.push(l) });
  log2.finish({ status: 200 });
  log2.finish({ status: 200 });
  assert.equal(out2.length, 1);
});

test("log: client cancel mid-stream is logged once as cancelled", async () => {
  let release;
  const hang = new Promise((r) => { release = r; });
  const lines = await withLogs(async () => {
    await withFetch(async (url, init) => {
      const u = String(url);
      if (u.includes("generativelanguage.googleapis.com")) {
        // First call asks for a tool, second hangs until aborted.
        if (!globalThis.__hardeningCalled) {
          globalThis.__hardeningCalled = true;
          return geminiFunctionCall("create_file", { filename: "a.txt", format: "txt", content: "x" });
        }
        await new Promise((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
          hang.then(resolve);
        });
        return geminiReply([{ text: "late" }]);
      }
      throw new Error(`unexpected ${u}`);
    }, async () => {
      const res = await chat({ request: chatReq({}), env: { GEMINI_API_KEY: "k" } });
      const reader = res.body.getReader();
      await reader.read();
      await reader.cancel();
      release();
      await new Promise((r) => setTimeout(r, 20));
    });
  });
  delete globalThis.__hardeningCalled;
  const entries = lines.filter((l) => l.includes('"evt":"chat"')).map((l) => JSON.parse(l));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].outcome, "cancelled");
});

// ------------------------------------------------------------ pinned models

test("models: floating alias is pinned server-side; env override wins", async () => {
  assert.equal(resolveGeminiModel("gemini-flash-lite-latest", {}), "gemini-3.5-flash-lite");
  assert.equal(resolveGeminiModel("gemini-2.5-flash", {}), "gemini-3.6-flash"); // deprecated upstream, pinned to distinct bucket v63
  assert.equal(resolveGeminiModel("gemini-flash-lite-latest", { GEMINI_MODEL: " gemini-3.1-flash-lite " }), "gemini-3.1-flash-lite");
  assert.equal(resolveGeminiModel("gemini-2.5-flash", { GEMINI_MODEL_FLASH: "gemini-3.6-flash" }), "gemini-3.6-flash");
  // Junk override is ignored rather than put into a URL.
  assert.equal(resolveGeminiModel("gemini-flash-lite-latest", { GEMINI_MODEL: "../evil?x=1" }), "gemini-3.5-flash-lite");

  const urls = [];
  await withFetch(async (url) => { urls.push(String(url)); return geminiReply([{ text: "ok" }]); }, async () => {
    // Agent path and plain-chat path both call the pinned model.
    await chat({ request: chatReq({ stream: false }), env: { GEMINI_API_KEY: "k" } });
    await chat({ request: chatReq({ stream: false, agent: false }), env: { GEMINI_API_KEY: "k" } });
  });
  assert.equal(urls.length, 2);
  for (const u of urls) {
    assert.match(u, /\/models\/gemini-3\.5-flash-lite:/);
    assert.ok(!u.includes("latest"));
  }
});

// ------------------------------------------- V4 endpoints behind Phase 1
// /api/tasks and /api/memories (V4) honour the same flags as /api/chat;
// the tasks-worker authenticates to /api/chat with FATEEN_BACKGROUND_TOKEN.
import { onRequest as tasksEndpoint } from "../functions/api/tasks.js";
import { onRequest as memoriesEndpoint } from "../functions/api/memories.js";
import { toPublicStoredTask, isBackgroundWorker } from "../functions/_security/gate.js";

const V4_GUEST = "guest-hardening-0001";
function storeKv() {
  const store = new Map();
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
  };
}
function v4Req(path, { method = "GET", body, origin = ORIGIN, cookie, auth, ip = nextIp() } = {}) {
  const headers = { "cf-connecting-ip": ip };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  if (auth) headers.authorization = auth;
  return new Request(`${ORIGIN}${path}`, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test("v4 gates: default (no flags) unchanged for /api/tasks and /api/memories", async () => {
  const env = { FATEEN_KV: storeKv() };
  await withLogs(async () => {
    let res = await tasksEndpoint({ env, request: v4Req("/api/tasks", {
      method: "POST", origin: null, body: { guestId: V4_GUEST, prompt: "Plan a trip" } }) });
    assert.equal(res.status, 201);
    res = await memoriesEndpoint({ env, request: v4Req(`/api/memories?guestId=${V4_GUEST}`, { origin: null }) });
    assert.equal(res.status, 200);
  });
});

test("v4 gates: STRICT_ORIGIN and REQUIRE_SESSION apply to tasks and memories", async () => {
  const secret = "s".repeat(40);
  const env = { FATEEN_KV: storeKv(), STRICT_ORIGIN: "1", REQUIRE_SESSION: "1", SESSION_SECRET: secret };
  await withLogs(async () => {
    let res = await tasksEndpoint({ env, request: v4Req("/api/tasks", {
      method: "POST", origin: null, body: { guestId: V4_GUEST, prompt: "x" } }) });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "origin_required");
    res = await memoriesEndpoint({ env, request: v4Req(`/api/memories?guestId=${V4_GUEST}`) });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, "session_required");
    const cookie = await sessionCookie(secret, newSessionPayload(Date.now(), { gid: V4_GUEST }));
    res = await memoriesEndpoint({ env, request: v4Req(`/api/memories?guestId=${V4_GUEST}`, { cookie }) });
    assert.equal(res.status, 200);
    res = await tasksEndpoint({ env, request: v4Req("/api/tasks", {
      method: "POST", cookie, body: { guestId: V4_GUEST, prompt: "x" } }) });
    assert.equal(res.status, 201);
  });
});

test("v4 gates: task creation counts against the IP anti-abuse cap", async () => {
  const env = { FATEEN_KV: storeKv(), RATE_LIMIT: fakeKv(), DAILY_IP_LIMIT: "1" };
  const ip = "198.51.100.77";
  await withLogs(async () => {
    let res = await tasksEndpoint({ env, request: v4Req("/api/tasks", {
      method: "POST", ip, body: { guestId: V4_GUEST, prompt: "one" } }) });
    assert.equal(res.status, 201);
    res = await tasksEndpoint({ env, request: v4Req("/api/tasks", {
      method: "POST", ip, body: { guestId: V4_GUEST, prompt: "two" } }) });
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.code, "rate_limited");
    res = await tasksEndpoint({ env, request: v4Req(`/api/tasks?guestId=${V4_GUEST}`, { ip }) });
    assert.equal(res.status, 200, "reads are not charged");
  });
});

test("v4 strip: /api/tasks hides worker leases and idempotency keys unless DEBUG_TASKS", async () => {
  const raw = {
    id: "t1", userId: V4_GUEST, guestId: V4_GUEST, title: "x", status: "running",
    lease: { owner: "w1", expiresAt: "2026-01-01" },
    steps: [{ label: "a", status: "completed", result: "r", idempotencyKey: "k", lastError: "chat_api_500" }],
    plan: [{ label: "a", status: "completed", idempotencyKey: "k" }],
    checkpoint: { stepIndex: 1, results: [{ label: "a", result: "r", idempotencyKey: "k" }] },
  };
  const pub = toPublicStoredTask(raw, {});
  assert.equal(pub.lease, undefined);
  assert.equal(pub.userId, undefined);
  assert.equal(pub.steps[0].idempotencyKey, undefined);
  assert.equal(pub.steps[0].lastError, undefined);
  assert.equal(pub.steps[0].result, "r");
  assert.equal(pub.checkpoint.results[0].idempotencyKey, undefined);
  assert.equal(raw.lease.owner, "w1", "input not mutated");
  assert.equal(toPublicStoredTask(raw, { DEBUG_TASKS: "1" }), raw);

  const kv = storeKv();
  await kv.put(`task:${V4_GUEST}:t1`, JSON.stringify(raw));
  await kv.put(`task-index:${V4_GUEST}`, JSON.stringify(["t1"]));
  await withLogs(async () => {
    const res = await tasksEndpoint({ env: { FATEEN_KV: kv },
      request: v4Req(`/api/tasks?guestId=${V4_GUEST}&id=t1`) });
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.ok(!body.includes("idempotencyKey") && !body.includes('"lease"'), body);
  });
});

test("v4 log: one JSON line per storage request, no guestId or content", async () => {
  const env = { FATEEN_KV: storeKv() };
  const lines = await withLogs(async () => {
    await memoriesEndpoint({ env, request: v4Req("/api/memories", {
      method: "POST", body: { guestId: V4_GUEST, text: "I live in Jeddah near the corniche" } }) });
  });
  const logs = lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  assert.equal(logs.length, 1);
  assert.equal(logs[0].evt, "memories");
  assert.equal(logs[0].status, 201);
  const raw = lines.join("\n");
  assert.ok(!raw.includes(V4_GUEST) && !raw.includes("Jeddah"));
  const quiet = await withLogs(async () => {
    await memoriesEndpoint({ env: { ...env, LOG_CHAT: "0" },
      request: v4Req(`/api/memories?guestId=${V4_GUEST}`) });
  });
  assert.equal(quiet.length, 0);
});

test("v4 worker: background token exempts the worker's /api/chat call from origin/session gates only", async () => {
  const token = "bg-token-1234567890";
  const kv = storeKv();
  const env = {
    GEMINI_API_KEY: "test-key", FATEEN_KV: kv,
    STRICT_ORIGIN: "1", REQUIRE_SESSION: "1",
    SESSION_SECRET: "s".repeat(40), FATEEN_BACKGROUND_TOKEN: token,
  };
  // Phase A Step 1: a background call must carry the claimed task/step
  // identity and match a verified running task record in KV.
  let seq = 0;
  const workerReq = (auth, origin = null) => {
    seq += 1;
    const taskId = `worker-task-${seq}`;
    const key = `fateen-task:${taskId}:step:step-1`;
    const now = Date.now();
    kv.store.set(`task:${V4_GUEST}:${taskId}`, JSON.stringify({
      id: taskId, userId: V4_GUEST, guestId: V4_GUEST, status: "running",
      currentStep: 0,
      plan: [{ id: "step-1", label: "step", status: "running", idempotencyKey: key }],
      lease: { owner: "w1", claimedAt: new Date(now - 1000).toISOString(),
        expiresAt: new Date(now + 120000).toISOString() },
    }));
    return new Request(`${ORIGIN}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": nextIp(),
        "x-fateen-task-id": taskId, "idempotency-key": key,
        ...(auth ? { authorization: auth } : {}), ...(origin ? { origin } : {}) },
      body: JSON.stringify({ stream: false, background: true, guestId: V4_GUEST,
        messages: [{ role: "user", content: "step" }] }),
    });
  };
  assert.equal(isBackgroundWorker(workerReq(`Bearer ${token}`), env), true);
  assert.equal(isBackgroundWorker(workerReq("Bearer wrong"), env), false);
  assert.equal(isBackgroundWorker(workerReq(`Bearer ${token}`), {}), false, "no token configured -> never a worker");
  await withLogs(() => withFetch(okGemini, async () => {
    let res = await chat({ env, request: workerReq(`Bearer ${token}`) });
    assert.equal(res.status, 200);
    res = await chat({ env, request: workerReq("Bearer wrong") });
    assert.equal(res.status, 401);
    res = await chat({ env, request: workerReq(`Bearer ${token}`, "https://evil.example") });
    assert.equal(res.status, 403, "a cross-origin Origin is refused even for the worker");
  }));
});

test("v5 quota: an auto-created background task cannot bypass points/IP caps", async () => {
  const env = { GEMINI_API_KEY: "k", FATEEN_KV: storeKv(), RATE_LIMIT: fakeKv(), DAILY_IP_LIMIT: "1" };
  const ip = "198.51.100.88";
  const send = () => chat({ env, request: new Request(`${ORIGIN}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": ip },
    body: JSON.stringify({ guestId: V4_GUEST, messages: [{ role: "user",
      content: "Research the best laptops, compare prices from several sources, and create a detailed report" }] }),
  }) });
  await withLogs(async () => {
    let res = await send();
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.backgroundTask?.id, "became a background task");
    assert.equal(data.backgroundTask.userId, undefined, "stored-record internals stripped");
    res = await send();
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.code, "rate_limited");
  });
});

test("v5.1.1 bound session: mismatch 403, unbound 401 on storage, renewal keeps sid", async () => {
  const secret = "s".repeat(40);
  const env = { FATEEN_KV: storeKv(), REQUIRE_SESSION: "1", SESSION_SECRET: secret };
  await withLogs(async () => {
    const other = await sessionCookie(secret, newSessionPayload(Date.now(), { gid: "guest-other-0002" }));
    let res = await memoriesEndpoint({ env, request: v4Req(`/api/memories?guestId=${V4_GUEST}`, { cookie: other }) });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "guest_mismatch");
    const unbound = await sessionCookie(secret);
    res = await memoriesEndpoint({ env, request: v4Req(`/api/memories?guestId=${V4_GUEST}`, { cookie: unbound }) });
    assert.equal(res.status, 401);
    // Issue bound session, then renew: same sid, still bound.
    const issued = await sessionEndpoint({ request: sessionReq({ guestId: V4_GUEST }), env: { SESSION_SECRET: secret } });
    assert.equal(issued.status, 200);
    const c1 = issued.headers.get("set-cookie").split(";")[0];
    const renewed = await sessionEndpoint({ request: sessionReq({ guestId: V4_GUEST }, { cookie: c1 }), env: { SESSION_SECRET: secret } });
    const c2 = renewed.headers.get("set-cookie").split(";")[0];
    const decode = (c) => JSON.parse(Buffer.from(c.split("=")[1].split(".")[0], "base64url").toString());
    assert.equal(decode(c1).gid, V4_GUEST);
    assert.equal(decode(c2).sid, decode(c1).sid);
    res = await memoriesEndpoint({ env, request: v4Req(`/api/memories?guestId=${V4_GUEST}`, { cookie: c2 }) });
    assert.equal(res.status, 200);
    // Invalid guestId at issuance is rejected.
    const bad = await sessionEndpoint({ request: sessionReq({ guestId: "x" }), env: { SESSION_SECRET: secret } });
    assert.equal(bad.status, 400);
  });
});

test("v5.1.1 rotation: previous secret accepted, new secret issues", async () => {
  const env = { GEMINI_API_KEY: "k", REQUIRE_SESSION: "1",
    SESSION_SECRET: "new-secret", SESSION_SECRET_PREVIOUS: "old-secret" };
  await withFetch(okGemini, async () => {
    const old = await chat({ request: chatReq({ stream: false }, { cookie: await sessionCookie("old-secret") }), env });
    assert.equal(old.status, 200);
    const wrong = await chat({ request: chatReq({ stream: false }, { cookie: await sessionCookie("neither") }), env });
    assert.equal(wrong.status, 401);
  });
});

test("session regression: valid cookie renews same identity without Turnstile; rebind/forged require it", async () => {
  const secret = "s".repeat(40);
  const env = { SESSION_SECRET: secret, TURNSTILE_SECRET_KEY: "ts-secret" };
  let verifyCalls = 0;
  await withFetch(async () => { verifyCalls += 1; return jsonResponse({ success: false }); }, async () => {
    const old = await sessionCookie(secret, newSessionPayload(Date.now(), { gid: "guest-old-000001" }));
    const rebound = await sessionEndpoint({
      request: sessionReq({ guestId: "guest-new-000001" }, { cookie: old }), env,
    });
    assert.equal(rebound.status, 403, "rebind to a new identity needs fresh Turnstile");
    const renewed = await sessionEndpoint({ request: sessionReq({ guestId: "guest-old-000001" }, { cookie: old }), env });
    assert.equal(renewed.status, 200, "same-identity renewal needs no fresh challenge");
    const cookie = renewed.headers.get("set-cookie").split(";")[0];
    const payload = JSON.parse(Buffer.from(cookie.split("=")[1].split(".")[0], "base64url").toString());
    assert.equal(payload.gid, "guest-old-000001");
    assert.equal(verifyCalls, 0, "rebind without a token fails before siteverify");

    const forged = await sessionCookie("wrong-secret", newSessionPayload(Date.now(), { gid: "guest-old-000001" }));
    const refused = await sessionEndpoint({
      request: sessionReq({ guestId: "guest-new-000001" }, { cookie: forged }), env,
    });
    assert.equal(refused.status, 403, "forged cookie gets no exemption");
  });
});

test("chat client regression: auth refusal renews once and resends same payload", async () => {
  const { readFile } = await import("node:fs/promises");
  const app = await readFile(new URL("../app.js", import.meta.url), "utf8");
  assert.match(app, /code !== "session_required" && code !== "guest_mismatch"/);
  assert.match(app, /sessionRenewalPromise/, "renewal is single-flight");
  assert.match(app, /return ensureSession\(true, signal\)\.then\(send\)/,
    "exact payload is resent once after renewal");
});
