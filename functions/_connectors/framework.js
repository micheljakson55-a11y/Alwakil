// Integration framework + MCP adapter contract (V6 slice B/D).
//
// One descriptor shape for every external integration (Google
// services, WhatsApp/Telegram, the browser runtime, future MCP
// servers) so status, capability and approval metadata are declared
// once and rendered honestly everywhere:
//
//   { id, label, kind, auth: { type, scopes?, envRefs? },
//     capabilities: [{ name, risk, readOnly, requiresApproval }],
//     status(env) -> { enabled, dormant, missing: [names only] } }
//
// Honesty rules enforced here, not by convention:
// - A descriptor never carries a secret value. auth.envRefs are env
//   var NAMES; public status exposes booleans + missing names only.
// - A capability that is not wired up is dormant: enabled:false with
//   a reason. Nothing in this file performs network I/O, and the MCP
//   adapter below is a CONTRACT (validation + mapping) only — no MCP
//   transport is executed until a separately approved wiring slice
//   adds SSRF/auth/approval plumbing. mcpStatus() says so plainly.

const ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const CAP_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const RISKS = new Set([
  "read", "artifact", "browser", "code",
  "connector_read", "connector_write", "connector_sensitive",
  "schedule_write", "write", "external", "execute", "spend", "disabled",
]);
const AUTH_TYPES = new Set([
  "oauth2", "api_key", "bearer_token", "webhook_secret", "none",
]);

function bad(message) {
  return Object.assign(new Error(message), { code: "invalid_integration" });
}

export function defineIntegration(def) {
  if (!def || typeof def !== "object" || Array.isArray(def)) {
    throw bad("integration descriptor must be an object");
  }
  if (!ID_RE.test(String(def.id || ""))) throw bad(`invalid integration id: ${def.id}`);
  if (typeof def.label !== "string" || !def.label.trim()) {
    throw bad(`integration ${def.id} needs a label`);
  }
  const auth = def.auth || { type: "none" };
  if (!AUTH_TYPES.has(auth.type)) throw bad(`integration ${def.id}: unknown auth type ${auth.type}`);
  // Secret VALUES are refused in descriptors: only env var names and
  // OAuth scope strings may be declared.
  for (const key of ["token", "secret", "password", "apiKey", "clientSecret", "value"]) {
    if (auth[key] !== undefined) {
      throw bad(`integration ${def.id}: auth.${key} must be an envRef name, never a value`);
    }
  }
  const envRefs = [...(auth.envRefs || [])];
  for (const ref of envRefs) {
    if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(String(ref))) {
      throw bad(`integration ${def.id}: envRef must be an env var NAME: ${ref}`);
    }
  }
  const scopes = [...(auth.scopes || [])].map(String);
  const capabilities = [...(def.capabilities || [])].map((cap) => {
    if (!cap || !CAP_NAME_RE.test(String(cap.name || ""))) {
      throw bad(`integration ${def.id}: invalid capability name ${cap?.name}`);
    }
    const risk = cap.risk || "external";
    if (!RISKS.has(risk)) throw bad(`integration ${def.id}: unknown risk ${risk}`);
    const readOnly = cap.readOnly === true;
    // A non-read capability defaults to approval-gated; a descriptor
    // must opt out explicitly, never by omission.
    const requiresApproval = cap.requiresApproval !== undefined
      ? cap.requiresApproval === true
      : !readOnly;
    return Object.freeze({ name: cap.name, risk, readOnly, requiresApproval });
  });
  const names = capabilities.map((c) => c.name);
  if (new Set(names).size !== names.length) {
    throw bad(`integration ${def.id}: duplicate capability`);
  }
  if (typeof def.status !== "function") {
    throw bad(`integration ${def.id} needs status(env)`);
  }
  return Object.freeze({
    id: def.id,
    label: def.label.trim(),
    kind: typeof def.kind === "string" && def.kind ? def.kind : "connector",
    auth: Object.freeze({
      type: auth.type,
      scopes: Object.freeze(scopes),
      envRefs: Object.freeze(envRefs),
    }),
    capabilities: Object.freeze(capabilities),
    status: def.status,
  });
}

export function createIntegrationRegistry(defs) {
  if (!Array.isArray(defs)) throw bad("registry expects an array");
  const map = new Map();
  for (const def of defs) {
    const descriptor = def?.capabilities && def?.status && Object.isFrozen(def)
      ? def : defineIntegration(def);
    if (map.has(descriptor.id)) throw bad(`duplicate integration: ${descriptor.id}`);
    map.set(descriptor.id, descriptor);
  }
  return Object.freeze({
    get: (id) => map.get(id),
    has: (id) => map.has(id),
    list: () => [...map.values()],
    // Public, secret-free status for every registered integration.
    publicStatus: (env) => [...map.values()].map((d) => integrationStatus(d, env)),
  });
}

// Secret-free public status. status(env) may return
// { enabled, missing: [env names], reason }; anything else it
// returns is dropped so a descriptor cannot leak values by accident.
export function integrationStatus(descriptor, env) {
  let raw = {};
  try { raw = descriptor.status(env) || {}; } catch { raw = {}; }
  const enabled = raw.enabled === true;
  const missing = Array.isArray(raw.missing)
    ? raw.missing.filter((m) => typeof m === "string" && /^[a-z0-9_]{1,64}$/i.test(m))
    : [];
  return {
    id: descriptor.id,
    label: descriptor.label,
    kind: descriptor.kind,
    enabled,
    dormant: !enabled,
    ...(enabled ? {} : { reason: typeof raw.reason === "string"
      ? raw.reason.slice(0, 120) : "not_configured" }),
    ...(missing.length ? { missing } : {}),
    auth: { type: descriptor.auth.type,
      ...(descriptor.auth.scopes.length ? { scopes: [...descriptor.auth.scopes] } : {}) },
    capabilities: descriptor.capabilities.map((c) => ({ ...c })),
  };
}

// ------------------------------------------------------------ MCP
// Model Context Protocol adapter CONTRACT. Supported protocol
// revisions are the published ones this contract was written
// against; an unknown revision is refused, never guessed at.
export const MCP_PROTOCOL_VERSIONS = Object.freeze([
  "2024-11-05", "2025-03-26", "2025-06-18",
]);
export const MCP_METHODS = Object.freeze([
  "initialize", "ping", "tools/list", "tools/call",
]);

// Validate an MCP server declaration. Returns
// { ok, errors, runnable, reason }. stdio servers cannot run inside
// Cloudflare Workers (no subprocess), so they validate as a
// declaration but are honestly not runnable here. Remote servers
// must be https (http only for loopback dev), carry no credentials
// in the URL, and reference secrets by env var name only.
export function validateMcpServerConfig(config) {
  const errors = [];
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { ok: false, errors: ["config must be an object"], runnable: false,
      reason: "invalid_config" };
  }
  if (!ID_RE.test(String(config.id || ""))) errors.push("id must be a slug");
  for (const key of ["token", "secret", "password", "apiKey", "authorization"]) {
    if (config[key] !== undefined || config.auth?.[key] !== undefined) {
      errors.push(`${key} must be referenced by env var name (auth.envRef), never a value`);
    }
  }
  const envRef = config.auth?.envRef;
  if (envRef !== undefined && !/^[A-Z][A-Z0-9_]{0,127}$/.test(String(envRef))) {
    errors.push("auth.envRef must be an env var NAME");
  }
  const transport = config.transport;
  let runnable = false;
  let reason = "transport_not_wired";
  if (transport === "stdio") {
    if (typeof config.command !== "string" || !config.command.trim()) {
      errors.push("stdio transport needs a command");
    }
    reason = "stdio_unavailable_in_workers";
  } else if (transport === "streamable-http" || transport === "http") {
    let url = null;
    try { url = new URL(String(config.url || "")); } catch { /* below */ }
    if (!url) errors.push("http transport needs a valid url");
    else {
      if (url.username || url.password) {
        errors.push("url must not embed credentials");
      }
      const loopback = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
      if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
        errors.push("http transport must be https (http only for loopback)");
      }
    }
    // Even a valid remote declaration is not executable until the
    // transport slice wires SSRF checks, auth and approval.
    runnable = false;
    reason = "transport_not_wired";
  } else {
    errors.push("transport must be streamable-http or stdio");
    reason = "invalid_config";
  }
  return { ok: errors.length === 0, errors, runnable,
    reason: errors.length ? "invalid_config" : reason };
}

// Dormant-honest MCP status: declarations may exist in
// MCP_SERVERS_JSON, but nothing executes yet.
export function mcpStatus(env) {
  let declared = 0;
  let valid = 0;
  const raw = typeof env?.MCP_SERVERS_JSON === "string" ? env.MCP_SERVERS_JSON : "";
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        declared = parsed.length;
        valid = parsed.filter((c) => validateMcpServerConfig(c).ok).length;
      }
    } catch { /* malformed declaration counts as none */ }
  }
  return {
    enabled: false, dormant: true, reason: "transport_not_wired",
    declaredServers: declared, validServers: valid,
    protocolVersions: [...MCP_PROTOCOL_VERSIONS],
    note: "MCP adapter contract only; no MCP server is contacted until transport, SSRF, auth and approval wiring lands.",
  };
}

// JSON-RPC 2.0 envelope for the allowlisted MCP methods.
export function buildMcpRequest(id, method, params = {}) {
  if (!MCP_METHODS.includes(method)) {
    throw Object.assign(new Error(`mcp method not allowed: ${method}`),
      { code: "mcp_method_not_allowed" });
  }
  if (typeof id !== "string" && typeof id !== "number") {
    throw Object.assign(new Error("mcp request id required"),
      { code: "mcp_invalid_request" });
  }
  return { jsonrpc: "2.0", id, method, params };
}

export function parseMcpResponse(payload, expectedId) {
  if (!payload || typeof payload !== "object" || payload.jsonrpc !== "2.0") {
    return { ok: false, code: "mcp_invalid_response" };
  }
  if (expectedId !== undefined && payload.id !== expectedId) {
    return { ok: false, code: "mcp_id_mismatch" };
  }
  if (payload.error) {
    return { ok: false, code: "mcp_error",
      error: { code: payload.error.code ?? null,
        message: String(payload.error.message || "").slice(0, 500) } };
  }
  if (!("result" in payload)) return { ok: false, code: "mcp_invalid_response" };
  return { ok: true, result: payload.result };
}

// Validate an initialize result before trusting a server's tools.
export function validateMcpInitialize(result) {
  const version = result?.protocolVersion;
  if (!MCP_PROTOCOL_VERSIONS.includes(version)) {
    return { ok: false, code: "mcp_protocol_unsupported",
      protocolVersion: typeof version === "string" ? version.slice(0, 40) : null };
  }
  return { ok: true, protocolVersion: version,
    tools: Boolean(result?.capabilities?.tools),
    server: { name: String(result?.serverInfo?.name || "").slice(0, 120),
      version: String(result?.serverInfo?.version || "").slice(0, 60) } };
}

const clip = (v, n) => String(v ?? "").slice(0, n);

// Map one MCP tool declaration to a Fteen tool definition shape.
// External MCP output is untrusted; a tool is approval-gated unless
// the server annotated it readOnlyHint AND the owner marked that
// server trustedReadOnly. isConfigured is always false in this
// slice (contract only) and the handler refuses honestly.
export function mcpToolToFteenTool(server, mcpTool) {
  const serverId = String(server?.id || "");
  const toolName = String(mcpTool?.name || "");
  if (!ID_RE.test(serverId) || !/^[A-Za-z0-9_.-]{1,80}$/.test(toolName)) {
    throw bad("invalid MCP server/tool name");
  }
  const name = `mcp_${serverId.replaceAll("-", "_")}_${
    toolName.toLowerCase().replace(/[^a-z0-9_]/g, "_")}`.slice(0, 64);
  const schema = mcpTool.inputSchema && typeof mcpTool.inputSchema === "object" &&
    !Array.isArray(mcpTool.inputSchema)
    ? mcpTool.inputSchema : { type: "object", properties: {} };
  const readOnly = mcpTool.annotations?.readOnlyHint === true &&
    server.trustedReadOnly === true;
  return {
    name,
    description: clip(mcpTool.description || `MCP tool ${toolName}`, 1000),
    risk: readOnly ? "connector_read" : "external",
    permission: { level: readOnly ? "connector_read" : "external",
      requiresApproval: !readOnly },
    untrustedOutput: true,
    inputSchema: { type: "object",
      properties: schema.properties && typeof schema.properties === "object"
        ? schema.properties : {},
      ...(Array.isArray(schema.required) ? { required: schema.required } : {}),
      additionalProperties: false },
    isConfigured: () => false,
    handler: async () => {
      throw Object.assign(
        new Error("MCP transport is not wired up yet; nothing was executed."),
        { code: "mcp_not_configured", status: 503 });
    },
    mcp: { serverId, toolName, readOnly },
  };
}

// Normalise an MCP tools/call result into capped, structured,
// explicitly untrusted content for the model.
export function normalizeMcpResult(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const items = content.slice(0, 20).map((item) => {
    if (item?.type === "text") return { type: "text", text: clip(item.text, 8000) };
    if (item?.type === "image" || item?.type === "audio") {
      // Binary payloads are never forwarded inline to the model.
      return { type: item.type, mimeType: clip(item.mimeType, 100),
        omitted: true, note: "binary content omitted" };
    }
    return { type: clip(item?.type || "unknown", 40), omitted: true };
  });
  let structured = null;
  if (result?.structuredContent !== undefined) {
    try {
      const text = JSON.stringify(result.structuredContent);
      structured = text.length <= 16000 ? result.structuredContent
        : { truncated: true, preview: text.slice(0, 16000) };
    } catch { structured = { truncated: true, preview: "" }; }
  }
  return { isError: result?.isError === true, content: items,
    ...(structured !== null ? { structuredContent: structured } : {}),
    truncated: content.length > 20, untrusted: true };
}
