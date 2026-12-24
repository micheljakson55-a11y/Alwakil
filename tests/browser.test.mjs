import test from "node:test";
import assert from "node:assert/strict";
import { enabledTools, disabledToolNames, executeTool, toolRegistry, geminiFunctionDeclarations } from "../functions/_tools/index.js";
import { isPrivateIp, isConsequential, assertPublicUrl } from "../browser-service/server.mjs";

const env = { BROWSER_RUNTIME_URL: "https://browser.example.com", BROWSER_RUNTIME_TOKEN: "secret-token" };

test("browser tools hidden until runtime configured", () => {
  assert.ok(!enabledTools({}).some((t) => t.name.startsWith("browser_")));
  assert.ok(disabledToolNames({}).includes("browser_open"));
  assert.ok(!geminiFunctionDeclarations({}).some((t) => t.name.startsWith("browser_")));
  const names = enabledTools(env).map((t) => t.name);
  for (const n of ["browser_open","browser_inspect","browser_click","browser_type","browser_scroll","browser_screenshot","browser_close"])
    assert.ok(names.includes(n), n);
});

test("browser adapter calls runtime with auth, results return", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, json: async () => ({ sessionId: "sess-123456", url: "https://example.com/", title: "Example", text: "hi", elements: [] }) };
  };
  const r = await executeTool(toolRegistry, { name: "browser_open", args: { url: "https://example.com" }, env, fetchImpl });
  assert.equal(r.sessionId, "sess-123456");
  assert.equal(calls[0].url, "https://browser.example.com/sessions");
  assert.equal(calls[0].opts.headers.authorization, "Bearer secret-token");
  await assert.rejects(
    () => executeTool(toolRegistry, { name: "browser_open", args: { url: "http://127.0.0.1/admin" }, env, fetchImpl }),
    (e) => e.code === "ssrf_blocked");
});

test("runtime approval error propagates, never faked", async () => {
  const fetchImpl = async () => ({ ok: false, status: 403,
    json: async () => ({ code: "approval_required", error: "blocked" }) });
  await assert.rejects(
    () => executeTool(toolRegistry, { name: "browser_click", args: { sessionId: "sess-123456", selector: "#buy" }, env, fetchImpl }),
    (e) => e.code === "approval_required");
});

test("service SSRF + consequential guards", async () => {
  assert.equal(isPrivateIp("10.0.0.5"), true);
  assert.equal(isPrivateIp("8.8.8.8"), false);
  assert.equal(isConsequential({ text: "اشتر الآن" }), true);
  assert.equal(isConsequential({ type: "submit" }), true);
  assert.equal(isConsequential({ text: "التالي" }), false);
  await assert.rejects(() => assertPublicUrl("file:///etc/passwd"));
  await assert.rejects(() => assertPublicUrl("http://192.168.1.1/"));
});

// ------------------------------------------------- V2.1 resilience

const fastEnv = { ...env, BROWSER_RETRY_BASE_MS: "1" };
const okJson = (body = { sessionId: "sess-123456", url: "https://example.com/", title: "Example", text: "hi" }) =>
  ({ ok: true, status: 200, json: async () => body });
const errJson = (status, code, error = "boom") =>
  ({ ok: false, status, json: async () => ({ code, error }) });

test("429 quota/rate-limit preserved as 429 + code, never retried", async () => {
  for (const code of ["browser_quota_exhausted", "rate_limited", "too_many_sessions", "action_limit"]) {
    let calls = 0;
    const fetchImpl = async () => { calls++; return errJson(429, code, "limit hit"); };
    // browser_inspect is a retryable op for transient errors — a
    // 429 must still go straight through with no retry.
    await assert.rejects(
      () => executeTool(toolRegistry, {
        name: "browser_inspect", args: { sessionId: "sess-123456" }, env: fastEnv, fetchImpl,
      }),
      (e) => e.status === 429 && e.code === code &&
        /daily browser quota may be exhausted/.test(e.message) &&
        /Do not retry/.test(e.message),
      code
    );
    assert.equal(calls, 1, code);
  }
  // 429 without a code defaults to browser_quota_exhausted.
  const fetchImpl = async () => ({ ok: false, status: 429, json: async () => ({}) });
  await assert.rejects(
    () => executeTool(toolRegistry, {
      name: "browser_open", args: { url: "https://example.com" }, env: fastEnv, fetchImpl,
    }),
    (e) => e.status === 429 && e.code === "browser_quota_exhausted"
  );
});

test("transient 502/503/unreachable retried (max 2) for inspect/scroll/screenshot/close", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString("base64");
  const cases = [
    ["browser_inspect", { sessionId: "sess-123456" }, okJson()],
    ["browser_scroll", { sessionId: "sess-123456", direction: "down" }, okJson()],
    ["browser_screenshot", { sessionId: "sess-123456" },
      okJson({ sessionId: "sess-123456", mimeType: "image/png", sizeBytes: 9, base64: png })],
    ["browser_close", { sessionId: "sess-123456" }, okJson({ closed: true })],
  ];
  for (const [name, args, success] of cases) {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      if (calls === 1) return errJson(503, "browser_runtime_error");
      if (calls === 2) throw new Error("socket hang up"); // unreachable
      return success;
    };
    const r = await executeTool(toolRegistry, { name, args, env: fastEnv, fetchImpl });
    assert.equal(calls, 3, name);
    assert.ok(r, name);
  }
});

test("transient retries stop after 2 and preserve the last status", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return errJson(503, "browser_runtime_error", "still down"); };
  await assert.rejects(
    () => executeTool(toolRegistry, {
      name: "browser_inspect", args: { sessionId: "sess-123456" }, env: fastEnv, fetchImpl,
    }),
    (e) => e.status === 503 && /still down/.test(e.message)
  );
  assert.equal(calls, 3); // 1 attempt + 2 retries, no more
});

test("open/click/type never auto-retried, even on transient errors", async () => {
  const cases = [
    ["browser_open", { url: "https://example.com" }],
    ["browser_click", { sessionId: "sess-123456", selector: "#go" }],
    ["browser_type", { sessionId: "sess-123456", selector: "#q", text: "hi" }],
  ];
  for (const [name, args] of cases) {
    for (const fail of [
      async () => errJson(502, "browser_runtime_error"),
      async () => { throw new Error("unreachable"); },
    ]) {
      let calls = 0;
      const fetchImpl = async (...a) => { calls++; return fail(...a); };
      await assert.rejects(
        () => executeTool(toolRegistry, { name, args, env: fastEnv, fetchImpl }),
        (e) => e.status === 502,
        name
      );
      assert.equal(calls, 1, name);
    }
  }
});

test("403/validation/not-configured never retried and keep their status", async () => {
  const cases = [
    [403, "approval_required"],
    [400, "invalid_selector"],
    [404, "session_expired"],
    [503, "browser_not_configured"], // 503 but not transient
    [401, "unauthorized"],
  ];
  for (const [status, code] of cases) {
    let calls = 0;
    const fetchImpl = async () => { calls++; return errJson(status, code); };
    await assert.rejects(
      () => executeTool(toolRegistry, {
        name: "browser_inspect", args: { sessionId: "sess-123456" }, env: fastEnv, fetchImpl,
      }),
      (e) => e.status === status && e.code === code,
      code
    );
    assert.equal(calls, 1, code);
  }
});

test("caller abort propagates as AbortError and is not retried", async () => {
  const controller = new AbortController();
  let calls = 0;
  const fetchImpl = async (url, opts) => {
    calls++;
    controller.abort();
    throw Object.assign(new Error("aborted"), { name: "AbortError" });
  };
  await assert.rejects(
    () => executeTool(toolRegistry, {
      name: "browser_inspect", args: { sessionId: "sess-123456" },
      env: fastEnv, fetchImpl, signal: controller.signal,
    }),
    (e) => e.name === "AbortError" && e.code !== "browser_runtime_unreachable"
  );
  assert.equal(calls, 1);
});
