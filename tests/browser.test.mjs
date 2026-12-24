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
