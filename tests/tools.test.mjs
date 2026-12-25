// Tool registry contract: free read/artifact tools are enabled by
// default (kill-switch env vars turn them off), browser/code/execute/
// order adapters stay honestly disabled, and the approval gate refuses
// side-effect tools. No network: handlers under test never fetch.
import test from "node:test";
import assert from "node:assert/strict";
import {
  enabledTools,
  disabledToolNames,
  executeTool,
  createToolRegistry,
  toolRegistry,
} from "../functions/_tools/index.js";

test("enabled by default: web_search, fetch_page, create_file", () => {
  assert.deepEqual(
    enabledTools({}).map((t) => t.name),
    ["web_search", "fetch_page", "create_file", "create_project", "write_code", "execute_code", "read_execution_output", "inspect_errors", "run_tests", "export_project", "get_weather", "convert_currency", "lookup_reference"]
  );
  // Kill switches turn each one off; all off = no tools declared.
  assert.deepEqual(
    enabledTools({ ALWAKIL_WEB_SEARCH: "false" }).map((t) => t.name),
    ["fetch_page", "create_file", "create_project", "write_code", "execute_code", "read_execution_output", "inspect_errors", "run_tests", "export_project", "get_weather", "convert_currency", "lookup_reference"]
  );
  assert.deepEqual(
    enabledTools({
      ALWAKIL_WEB_SEARCH: "false",
      ALWAKIL_FETCH_PAGE: "false",
      ALWAKIL_CREATE_FILE: "false",
      ALWAKIL_CODE_EXECUTION: "false",
      ALWAKIL_PUBLIC_DATA: "false",
    }),
    []
  );
});

test("disabled adapters refuse honestly with 503", async () => {
  for (const name of ["execute_task", "place_order"]) {
    assert.ok(disabledToolNames({}).includes(name), `${name} disabled`);
    await assert.rejects(
      () => executeTool(toolRegistry, { name, args: {}, env: {} }),
      (e) => e.status === 503 && e.code === "tool_not_configured"
    );
  }
  // A kill-switched search is likewise not configured, never faked.
  await assert.rejects(
    () =>
      executeTool(toolRegistry, {
        name: "web_search",
        args: { query: "x" },
        env: { ALWAKIL_WEB_SEARCH: "false" },
      }),
    (e) => e.status === 503 && e.code === "tool_not_configured"
  );
});

test("unknown tool, approval gate, read tool execution", async () => {
  await assert.rejects(
    () => executeTool(createToolRegistry([]), { name: "nope", env: {} }),
    (e) => e.code === "unknown_tool"
  );
  const fakeWrite = {
    name: "w",
    risk: "write",
    isConfigured: () => true,
    validate: (a) => a,
    handler: async () => ({}),
  };
  await assert.rejects(
    () => executeTool(createToolRegistry([fakeWrite]), { name: "w", args: {}, env: {} }),
    (e) => e.status === 403
  );
  const fakeRead = {
    name: "r",
    risk: "read",
    isConfigured: () => true,
    validate: (a) => a,
    handler: async () => ({ ok: true }),
  };
  assert.deepEqual(
    await executeTool(createToolRegistry([fakeRead]), { name: "r", args: {}, env: {} }),
    { ok: true }
  );
});
