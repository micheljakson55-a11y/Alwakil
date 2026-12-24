// Disabled adapters: browser control, code execution, generic task
// execution and ordering. The registry knows their names, schemas and
// permission levels so the capability note (and any future approval
// UI) can describe them honestly, but they are NOT declared to the
// model as callable functions and their handlers always refuse.
//
// What each one needs before it may be enabled:
//   browser_action — a real browser service + per-action approval;
//                    never drive the user's own logged-in browser
//                    without explicit, scoped consent.
//   run_code       — an isolated sandbox (no network/secrets), CPU
//                    and output caps, approval for anything beyond
//                    pure computation.
//   execute_task   — authenticated user, approval bound to the exact
//                    action, audit log (D1) — see _agent/storage.js.
//   place_order    — all of the above plus payment handling, price /
//                    address confirmation shown verbatim, and a
//                    hard spend cap. Money never moves on model say-so.

import { ToolError } from "./errors.js";

function disabledTool({ name, description, risk, inputSchema, needs }) {
  return {
    name,
    description: `${description} NOT AVAILABLE yet: ${needs}`,
    risk,
    permission: { level: "disabled", requiresApproval: true },
    untrustedOutput: false,
    inputSchema,
    isConfigured: () => false,
    validate: (args) => args || {},
    async handler() {
      throw new ToolError(
        503,
        "tool_not_configured",
        `${name} is not enabled yet. ${needs} Offer to plan or prepare the work instead; do not claim it was done.`
      );
    },
  };
}

export const browserActionTool = disabledTool({
  name: "browser_action",
  description: "Control a web browser (navigate, click, type, extract).",
  risk: "external",
  needs: "No browser service is connected.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["navigate", "click", "type", "extract"] },
      url: { type: "string", maxLength: 2048 },
      selector: { type: "string", maxLength: 500 },
      text: { type: "string", maxLength: 2000 },
    },
    required: ["action"],
    additionalProperties: false,
  },
});

export const runCodeTool = disabledTool({
  name: "run_code",
  description: "Run code in a sandbox and return its output.",
  risk: "execute",
  needs: "No code sandbox is connected.",
  inputSchema: {
    type: "object",
    properties: {
      language: { type: "string", enum: ["javascript", "python"] },
      code: { type: "string", minLength: 1, maxLength: 20000 },
    },
    required: ["language", "code"],
    additionalProperties: false,
  },
});

export const executeTaskTool = disabledTool({
  name: "execute_task",
  description: "Execute a real-world task in a connected account or service.",
  risk: "external",
  needs: "No accounts are connected and there is no approval flow yet.",
  inputSchema: {
    type: "object",
    properties: {
      task: { type: "string", minLength: 1, maxLength: 2000 },
    },
    required: ["task"],
    additionalProperties: false,
  },
});

export const placeOrderTool = disabledTool({
  name: "place_order",
  description: "Place an order or booking that spends the user's money.",
  risk: "spend",
  needs: "Ordering and payment are not connected, and spending always needs explicit user approval of the exact item, price and address.",
  inputSchema: {
    type: "object",
    properties: {
      item: { type: "string", minLength: 1, maxLength: 500 },
      quantity: { type: "integer", minimum: 1, maximum: 100 },
      store: { type: "string", maxLength: 200 },
    },
    required: ["item"],
    additionalProperties: false,
  },
});

export const disabledTools = [
  browserActionTool,
  runCodeTool,
  executeTaskTool,
  placeOrderTool,
];
