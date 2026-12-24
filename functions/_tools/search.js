export class ToolError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const webSearchTool = {
  name: "web_search", risk: "read",
  description: "Search the web for current information. Not enabled yet.",
  inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 300 } }, required: ["query"] },
  isConfigured: () => false,
  validate(args) {
    const q = args && typeof args.query === "string" ? args.query.trim() : "";
    if (!q || q.length > 300) throw new ToolError(400, "invalid_args", "query is required (max 300 chars).");
    return { query: q };
  },
  async handler() { throw new ToolError(503, "tool_not_configured", "Web search is not enabled yet."); },
};
