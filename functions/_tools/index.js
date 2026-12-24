import { evaluateApproval } from "./approval.js";
import { webSearchTool, ToolError } from "./search.js";
export { ToolError, evaluateApproval };
const stubs = ["execute_task", "place_order"].map((name) => ({
  name, risk: name === "place_order" ? "spend" : "external",
  description: "Not enabled yet.", inputSchema: { type: "object" },
  isConfigured: () => false, validate: (a) => a || {},
  async handler() { throw new ToolError(503, "tool_not_configured", name + " is not enabled yet."); },
}));
export function createToolRegistry(defs) {
  const map = new Map(defs.map((d) => [d.name, d]));
  return { get: (n) => map.get(n), list: () => [...map.values()] };
}
export const toolRegistry = createToolRegistry([webSearchTool, ...stubs]);
export function enabledTools(env) { return toolRegistry.list().filter((t) => t.isConfigured(env)); }
export async function executeTool(registry, { name, args, env }) {
  const tool = registry.get(name);
  if (!tool) throw new ToolError(400, "unknown_tool", "Unknown tool.");
  if (!tool.isConfigured(env)) throw new ToolError(503, "tool_not_configured", name + " is not enabled yet.");
  const clean = tool.validate(args);
  const gate = evaluateApproval({ tool, args: clean });
  if (gate.decision !== "allow") throw new ToolError(403, gate.reason, "Approval required and not available yet.");
  return tool.handler(clean, { env });
}
export function agentCapabilityNote(env) {
  const live = enabledTools(env).map((t) => t.name);
  return live.length ? `Tools actually available: ${live.join(", ")}.`
    : "No external tools are available yet: you cannot browse, order, book, send, or execute actions. Say so honestly and help plan/prepare instead.";
}
