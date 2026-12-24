import test from "node:test"; import assert from "node:assert/strict";
import { enabledTools, executeTool, createToolRegistry, ToolError } from "../functions/_tools/index.js";
test("no tools enabled, honest disabled search", async () => {
  assert.deepEqual(enabledTools({}), []);
  await assert.rejects(() => executeTool(createToolRegistry([]), { name: "nope", env: {} }), (e) => e.code === "unknown_tool");
  const { toolRegistry } = await import("../functions/_tools/index.js");
  await assert.rejects(() => executeTool(toolRegistry, { name: "web_search", args: { query: "x" }, env: {} }), (e) => e.status === 503);
  const fakeWrite = { name: "w", risk: "write", isConfigured: () => true, validate: (a) => a, handler: async () => ({}) };
  await assert.rejects(() => executeTool(createToolRegistry([fakeWrite]), { name: "w", args: {}, env: {} }), (e) => e.status === 403);
  const fakeRead = { name: "r", risk: "read", isConfigured: () => true, validate: (a) => a, handler: async () => ({ ok: true }) };
  assert.deepEqual(await executeTool(createToolRegistry([fakeRead]), { name: "r", args: {}, env: {} }), { ok: true });
});
