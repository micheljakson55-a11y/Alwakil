// Layered tool policies (deny-wins) + before/after tool hooks.
//
// This layer sits ABOVE the tool registry: prepareToolCall /
// executePreparedTool (./index.js) consult it for every call, on top
// of the built-in permission gate in ./approval.js. It never weakens
// that gate. The final decision is the maximum severity across the
// built-in gate, every policy layer, and every before-hook:
//
//     deny  >  needs_approval  >  allow
//
// Consequences, deliberately:
//   - A deny in ANY layer wins over an allow / require_approval in
//     every other layer, regardless of layer order ("deny-wins").
//   - An explicit allow rule documents intent but can never lower
//     severity: it cannot override a deny, a require_approval, the
//     built-in level gate, or the browser-element gate.
//   - The only thing that satisfies needs_approval is an exact,
//     single-use approval grant (see ./approval.js) bound to
//     user + tool + args hash. Chat text, model args and
//     client-sent flags are never approval.
//   - A malformed policy fails closed (deny), never open.
//
// Policy shape (server-side only; never built from model/chat input):
//   policies = [
//     { name: "system",  rules: [rule, ...] },
//     { name: "user",    rules: [rule, ...] },
//     { name: "session", rules: [rule, ...] },
//   ]
//   rule = {
//     id?: string,
//     effect: "allow" | "deny" | "require_approval",
//     tools?: string[],    // tool names, or ["*"]; absent = all tools
//     levels?: string[],   // permission levels; absent = all levels
//     userId?: string,     // absent = all users
//     userIds?: string[],
//   }
// A rule matches when every present matcher matches. A rule with no
// matchers matches everything (a layer-wide kill switch).

const EFFECTS = new Set(["allow", "deny", "require_approval"]);
export const POLICY_SEVERITY = { allow: 0, needs_approval: 1, deny: 2 };

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function stringList(value) {
  return Array.isArray(value) &&
    value.every((v) => typeof v === "string" && v.length > 0);
}

// Returns null when valid, otherwise a short problem string. Exported
// so callers/tests can validate operator-supplied layers up front;
// evaluation itself also fails closed on anything invalid.
export function validateToolPolicies(policies) {
  if (policies === undefined || policies === null) return null;
  if (!Array.isArray(policies)) return "policies must be an array of layers";
  for (const layer of policies) {
    if (!isPlainObject(layer) || typeof layer.name !== "string" ||
        !layer.name || !Array.isArray(layer.rules)) {
      return "each policy layer needs { name, rules[] }";
    }
    for (const rule of layer.rules) {
      if (!isPlainObject(rule) || !EFFECTS.has(rule.effect)) {
        return `layer "${layer.name}": rule effect must be allow|deny|require_approval`;
      }
      if (rule.tools !== undefined && !stringList(rule.tools)) {
        return `layer "${layer.name}": rule.tools must be string[]`;
      }
      if (rule.levels !== undefined && !stringList(rule.levels)) {
        return `layer "${layer.name}": rule.levels must be string[]`;
      }
      if (rule.userId !== undefined &&
          (typeof rule.userId !== "string" || !rule.userId)) {
        return `layer "${layer.name}": rule.userId must be a string`;
      }
      if (rule.userIds !== undefined && !stringList(rule.userIds)) {
        return `layer "${layer.name}": rule.userIds must be string[]`;
      }
    }
  }
  return null;
}

function ruleMatches(rule, { toolName, level, userId }) {
  if (rule.tools && !rule.tools.includes("*") &&
      !rule.tools.includes(toolName)) return false;
  if (rule.levels && !rule.levels.includes(level)) return false;
  const users = rule.userIds || (rule.userId ? [rule.userId] : null);
  if (users && (!userId || !users.includes(userId))) return false;
  return true;
}

// evaluateToolPolicy({ toolName, level, userId, policies })
//   -> { decision: "allow"|"needs_approval"|"deny"|null,
//        reason, layer?, ruleId?, effect? }
// decision null means "no rule matched": the built-in gate decides.
// Deny is returned as soon as any layer denies — later layers are
// still scanned only in the sense that order cannot resurrect it.
export function evaluateToolPolicy({ toolName, level, userId, policies } = {}) {
  if (policies === undefined || policies === null) {
    return { decision: null, reason: "no_policy" };
  }
  const problem = validateToolPolicies(policies);
  if (problem) {
    return { decision: "deny", reason: "policy_invalid", detail: problem };
  }
  let strongest = null;
  for (const layer of policies) {
    for (const rule of layer.rules) {
      if (!ruleMatches(rule, { toolName, level, userId })) continue;
      const decision = rule.effect === "require_approval"
        ? "needs_approval" : rule.effect;
      const verdict = {
        decision,
        reason: rule.effect === "deny" ? "policy_denied"
          : rule.effect === "require_approval"
            ? "policy_requires_approval" : "policy_allow",
        layer: layer.name,
        ruleId: typeof rule.id === "string" ? rule.id : null,
        effect: rule.effect,
      };
      if (decision === "deny") return verdict; // deny-wins, any layer
      if (!strongest ||
          POLICY_SEVERITY[decision] > POLICY_SEVERITY[strongest.decision]) {
        strongest = verdict;
      }
    }
  }
  return strongest || { decision: null, reason: "no_policy_match" };
}

// Operator kill-switch / escalation lists from env, as one "system"
// layer. Tokens are tool names, "*", or "level:<level>".
//   FTEEN_TOOL_DENY="gmail_send,level:spend"
//   FTEEN_TOOL_REQUIRE_APPROVAL="schedule_create"
// Empty/unset -> no layer (existing behaviour unchanged).
export function policiesFromEnv(env) {
  const parse = (raw) => String(raw || "")
    .split(",").map((t) => t.trim()).filter(Boolean);
  const rulesFor = (tokens, effect) => {
    const tools = tokens.filter((t) => !t.startsWith("level:"));
    const levels = tokens.filter((t) => t.startsWith("level:"))
      .map((t) => t.slice("level:".length)).filter(Boolean);
    const rules = [];
    if (tools.length) rules.push({ id: `env-${effect}-tools`, effect, tools });
    if (levels.length) rules.push({ id: `env-${effect}-levels`, effect, levels });
    return rules;
  };
  const rules = [
    ...rulesFor(parse(env?.FTEEN_TOOL_DENY), "deny"),
    ...rulesFor(parse(env?.FTEEN_TOOL_REQUIRE_APPROVAL), "require_approval"),
  ];
  return rules.length ? [{ name: "system", rules }] : [];
}

// ------------------------------------------------------------ hooks
//
// Hooks wrap handler execution in executePreparedTool:
//   before(ctx) — in order, before any approval grant is consumed
//     and before the handler. Return undefined/true/{decision:"allow"}
//     to continue, {decision:"require_approval"} to escalate, or
//     false/{decision:"deny", reason?} to block. Throwing fails
//     closed (deny, hook_failed): a broken guard must not wave a
//     consequential action through. A before-hook can only raise
//     severity, never lower a policy/built-in decision.
//   after(ctx) — in order, after the handler settles (success,
//     handler error, policy deny, approval refusal). Observation
//     only: its return value is ignored and a throw never masks the
//     real result/error (the side effect, if any, already happened);
//     throws are reported to onHookError when provided.
// ctx is frozen: { phase, tool, level, args, userId, decision,
//                  result?, error?, durationMs? } — args is the exact
// validated copy; hooks must not mutate it (frozen shallowly here,
// and the grant hash is computed from it after before-hooks run).

export function normalizeToolHooks(hooks) {
  if (hooks === undefined || hooks === null) {
    return { before: [], after: [], onHookError: null };
  }
  if (!isPlainObject(hooks)) {
    throw new TypeError("tool hooks must be { before?, after?, onHookError? }");
  }
  const list = (value, name) => {
    if (value === undefined) return [];
    const fns = Array.isArray(value) ? value : [value];
    if (!fns.every((f) => typeof f === "function")) {
      throw new TypeError(`tool hooks.${name} must be function(s)`);
    }
    return [...fns];
  };
  if (hooks.onHookError !== undefined &&
      typeof hooks.onHookError !== "function") {
    throw new TypeError("tool hooks.onHookError must be a function");
  }
  return {
    before: list(hooks.before, "before"),
    after: list(hooks.after, "after"),
    onHookError: hooks.onHookError || null,
  };
}

// Runs before-hooks; returns the strongest verdict they produced:
// { decision: "allow"|"needs_approval"|"deny", reason }.
export async function runBeforeHooks(hooks, ctx) {
  let strongest = { decision: "allow", reason: "hook_allow" };
  for (const hook of hooks.before) {
    let out;
    try {
      out = await hook(Object.freeze({ ...ctx, phase: "before" }));
    } catch {
      return { decision: "deny", reason: "hook_failed" };
    }
    if (out === undefined || out === null || out === true) continue;
    if (out === false) return { decision: "deny", reason: "hook_denied" };
    if (isPlainObject(out) && out.decision === "allow") continue;
    if (isPlainObject(out) && out.decision === "require_approval") {
      strongest = { decision: "needs_approval", reason: "hook_requires_approval" };
      continue;
    }
    if (isPlainObject(out) && out.decision === "deny") {
      return {
        decision: "deny",
        reason: typeof out.reason === "string" && /^[a-z0-9_]{1,64}$/.test(out.reason)
          ? out.reason : "hook_denied",
      };
    }
    // Unrecognised verdict shape: fail closed rather than guess.
    return { decision: "deny", reason: "hook_invalid_verdict" };
  }
  return strongest;
}

export async function runAfterHooks(hooks, ctx) {
  for (const hook of hooks.after) {
    try {
      await hook(Object.freeze({ ...ctx, phase: "after" }));
    } catch (err) {
      try { hooks.onHookError?.(err, ctx); } catch { /* observer only */ }
    }
  }
}

// ------------------------------------------------- canonical hashing
//
// Exact canonical JSON (keys sorted recursively, array order kept,
// non-JSON values rejected instead of coerced) so an approval grant's
// args hash can never alias two different argument sets. Same
// contract as _agent/manifest.js canonicalJson; kept local so the
// tool layer does not depend on the agent layer.
export function canonicalToolJson(value) {
  const seen = new Set();
  const encode = (v) => {
    if (v === null) return "null";
    if (typeof v === "string" || typeof v === "boolean") {
      return JSON.stringify(v);
    }
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new TypeError("canonicalToolJson: non-finite number");
      return JSON.stringify(v);
    }
    if (Array.isArray(v)) {
      if (seen.has(v)) throw new TypeError("canonicalToolJson: circular value");
      seen.add(v);
      try {
        return `[${v.map(encode).join(",")}]`;
      } finally {
        seen.delete(v);
      }
    }
    if (isPlainObject(v)) {
      if (seen.has(v)) throw new TypeError("canonicalToolJson: circular value");
      seen.add(v);
      try {
        const parts = Object.keys(v).sort().map((key) => {
          if (v[key] === undefined) {
            throw new TypeError(`canonicalToolJson: undefined value at "${key}"`);
          }
          return `${JSON.stringify(key)}:${encode(v[key])}`;
        });
        return `{${parts.join(",")}}`;
      } finally {
        seen.delete(v);
      }
    }
    throw new TypeError(`canonicalToolJson: unsupported type ${typeof v}`);
  };
  return encode(value);
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(String(text)));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Hash of the exact validated args a grant is bound to. The binding
// record separately carries userId + tool, so this hash only has to
// pin the arguments themselves.
export async function toolArgsHash(args) {
  return sha256Hex(canonicalToolJson(args ?? {}));
}
