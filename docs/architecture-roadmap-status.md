# Fteen architecture roadmap status (2026-12-25)

Implemented: exact approval requests + UI + server-only grant envelope for background tasks; provider-neutral IR; Groq second tool engine (OpenRouter tools disabled until verified); skills packs; bounded subagents; MCP Streamable HTTP read-only client (dormant without MCP_SERVERS_JSON); D1 memory substrate adapter with KV fallback; plan drift contract test; Browser Run primary/fallback decision; config capability surface.

Evals: baseline 527 tests; architecture tests cover IR, second-engine tool execution, skills, subagents, approvals, MCP gate, memory substrate, drift. Live model quality/capacity still requires device/provider probes; free shared quota remains binding.

Owner blockers: create/bind D1 `FTEEN_DB` and run schema before D1 memory activates; configure MCP servers/auth before MCP activates; verify OpenRouter tool models before setting FTEEN_OPENROUTER_TOOLS_VERIFIED=1; paid capacity/budget for many-user guarantee; Google verification/CASA and manager-scope reconnect for public connector launch.
