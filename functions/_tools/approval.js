// Approval / permission policy gate for tools.
//
// Permission levels (tool.permission.level, falling back to tool.risk):
//   "read"     — reads public data only (web_search, fetch_page). Allowed.
//   "artifact" — produces content returned to the user, persists
//                nothing server-side (create_file). Allowed.
//   "write" / "external" / "execute" / "spend" — side effects in the
//                real world. Requires approval.
//   "disabled" — adapter exists but is not wired up. Denied here and
//                reported as not configured by executeTool.
//
// Side-effect tools need a server-issued, single-use approval bound to
// user + tool + exact args (needs auth + a database — see the D1/KV
// adapter notes in _agent/storage.js). A client-sent {approved:true}
// would be forgeable, so NOTHING satisfies the gate today: approval
// input is accepted in the signature for the future verifier and is
// deliberately ignored until that verifier exists.

const ALLOWED_LEVELS = new Set(["read", "artifact", "browser", "code"]);

export function toolPermissionLevel(tool) {
  return tool?.permission?.level || tool?.risk || "external";
}

export function evaluateApproval({ tool, args } = {}) {
  if (!tool) return { decision: "deny", reason: "unknown_tool" };
  const level = toolPermissionLevel(tool);
  if (level === "disabled") {
    return { decision: "deny", reason: "tool_disabled" };
  }
  if (ALLOWED_LEVELS.has(level) && !tool.permission?.requiresApproval) {
    return { decision: "allow", reason: level === "read" ? "read_only" : level === "browser" ? "browser_runtime_gated" : level === "code" ? "sandboxed_code" : "artifact_only" };
  }
  return {
    decision: "needs_approval",
    reason: "approval_unavailable",
    // What a future approval UI would show the user. Args are the
    // already-validated copy; the UI must display them verbatim.
    approvalRequest: { tool: tool.name, risk: tool.risk || level, level, args },
  };
}
