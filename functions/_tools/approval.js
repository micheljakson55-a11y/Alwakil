// Approval policy gate. Side-effect tools need server-issued, single-use
// approval bound to user+tool+args (needs auth/DB) — a client-sent
// {approved:true} is forgeable, so nothing satisfies the gate today.
export function evaluateApproval({ tool }) {
  if (!tool) return { decision: "deny", reason: "unknown_tool" };
  if (tool.risk === "read") return { decision: "allow", reason: "read_only" };
  return { decision: "needs_approval", reason: "approval_unavailable",
    approvalRequest: { tool: tool.name, risk: tool.risk } };
}
