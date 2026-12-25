// Approval / permission policy gate for tools.
//
// Permission levels (tool.permission.level, falling back to tool.risk):
//   "read"     — reads public data only (web_search, fetch_page). Allowed.
//   "artifact" — produces content returned to the user, persists
//                nothing server-side (create_file). Allowed.
//   "browser"  — real browser runtime. Read-only ops (open / inspect /
//                scroll / screenshot / close) are allowed; click/type
//                are gated per-element by classifyBrowserAction below,
//                enforced in _tools/browser.js after a preflight
//                inspect of the live page (the runtime's own guard is
//                a second layer, not the only one).
//   "code"     — sandboxed code execution. Allowed within its limits.
//   "write" / "external" / "execute" / "spend" — side effects in the
//                real world. Requires approval.
//   "disabled" — adapter exists but is not wired up. Denied here and
//                reported as not configured by executeTool.
//
// Side-effect tools need a server-issued, single-use approval grant
// bound to user + tool + exact args hash + expiry (issue/consume
// below). A client-sent {approved:true}, model args, or chat text
// ("yes, send it") can never create or satisfy a grant: issuance is
// a server-side call from an approval surface (approval UI / task
// approval / operator API), and consumption happens in
// executePreparedTool immediately before the handler, exactly once.
// No approval UI is wired yet, so in production nothing issues
// grants and needs_approval tools stay honestly unavailable — the
// same applies to a consequential browser click/type, which the
// element gate below still refuses (a grant does not bypass it:
// the target element is not part of the bound args).
//
// Layered policies (./policy.js) compose with this gate by maximum
// severity: deny in any layer wins, require_approval escalates even
// a read tool, and an allow rule never lowers severity.

// connector_write / connector_sensitive are allowed at this layer
// only because the handler gate re-checks server-side context the
// model cannot supply: explicit per-request manage approval, and for
// sensitive actions the user's approved background-task record.
import { evaluateToolPolicy, sha256Hex, toolArgsHash } from "./policy.js";

const ALLOWED_LEVELS = new Set(["read", "artifact", "browser", "code", "connector_read", "connector_write", "connector_sensitive", "schedule_write"]);

export function toolPermissionLevel(tool) {
  return tool?.permission?.level || tool?.risk || "external";
}

export function evaluateApproval({ tool, args, browserElement, pageUrl, policies, userId } = {}) {
  if (!tool) return { decision: "deny", reason: "unknown_tool" };
  const level = toolPermissionLevel(tool);
  if (level === "disabled") {
    return { decision: "deny", reason: "tool_disabled" };
  }
  // Layered policy, deny-wins: a deny in any layer beats every
  // allow/require_approval and the built-in gate. require_approval
  // is remembered and applied after the browser-element gate (which
  // it cannot weaken either).
  const policy = evaluateToolPolicy({
    toolName: tool.name, level, userId, policies,
  });
  if (policy.decision === "deny") {
    return { decision: "deny", reason: policy.reason, policy };
  }
  // When the caller already knows the target element (browser.js
  // preflight), a consequential click/type needs approval even
  // though the browser level is otherwise allowed.
  if (level === "browser" && browserElement !== undefined) {
    const verdict = classifyBrowserAction(tool.name, args, browserElement, pageUrl);
    if (!verdict.allowed) {
      return {
        decision: "needs_approval",
        reason: "approval_required",
        browserAction: verdict,
        approvalRequest: { tool: tool.name, risk: tool.risk || level, level, args },
      };
    }
  }
  if (policy.decision === "needs_approval") {
    return {
      decision: "needs_approval",
      reason: policy.reason,
      policy,
      approvalRequest: { tool: tool.name, risk: tool.risk || level, level, args },
    };
  }
  if (ALLOWED_LEVELS.has(level) && !tool.permission?.requiresApproval) {
    return { decision: "allow", reason: level === "read" ? "read_only" : level === "browser" ? "browser_runtime_gated" : level === "code" ? "sandboxed_code" : level.startsWith("connector_") ? "connector_explicit_request_gate" : level === "schedule_write" ? "schedule_explicit_request_gate" : "artifact_only", ...(policy.decision ? { policy } : {}) };
  }
  return {
    decision: "needs_approval",
    reason: "approval_unavailable",
    // What an approval UI shows the user. Args are the
    // already-validated copy; the UI must display them verbatim,
    // and the grant it issues binds to their exact hash.
    approvalRequest: { tool: tool.name, risk: tool.risk || level, level, args },
  };
}

// ------------------------------------------------ browser action gate
//
// Stronger than a label regex: the decision is structural first and
// lexical second, and it fails closed on anything it cannot prove
// benign.
//
//   1. Unknown element (the selector is not in the runtime's inspect
//      list for the current page) -> approval. The model may only
//      click/type elements it has actually seen inspected.
//   2. Form submission: type=submit/image, a <button> with no type
//      (defaults to submit inside a form), type=reset, or a
//      form-associated control -> approval, whatever its label says.
//      A benign-looking "OK" submit button is still a submission.
//   3. Credential / payment / account fields and actions (password,
//      email, tel, one-time-code, card fields; login / sign-up /
//      account / checkout / payment / order / delete / logout /
//      unsubscribe / confirm / send / publish targets, by element
//      type, autocomplete, name/id/selector, label or href path)
//      -> approval. Typing a card-number-shaped value is blocked
//      even into a plain text field.
//   4. Progression controls ("continue", "next", "proceed", Arabic
//      equivalents) -> approval: they advance a form/checkout flow
//      whose earlier steps may already hold user data.
//   5. What remains allowed is provably read-only: a plain http(s)
//      link to a non-consequential path, a type=button control with
//      a benign label (tabs, expanders, pagination-free navigation),
//      and typing into a plain text/search/textarea field that is
//      not credential/payment/account-shaped.
//
// Element shape is the runtime inspect contract:
//   { selector, tag, type, text, href? }  (name/id/autocomplete/role/
//   form are honoured when a runtime provides them, never required).

const READ_ONLY_BROWSER_TOOLS = new Set([
  "browser_open", "browser_inspect", "browser_scroll",
  "browser_screenshot", "browser_close",
]);

// Lexical signals, English + Arabic, matched on normalised text with
// separators folded to spaces so "place-order", "place_order" and
// "placeOrder" (camelCase split) all hit.
const CONSEQUENTIAL_WORDS = [
  "submit", "send", "publish", "post now", "confirm", "approve",
  "buy", "purchase", "checkout", "check out", "pay", "payment",
  "order", "place order", "book now", "reserve", "donate",
  "delete", "remove", "erase", "destroy", "unsubscribe",
  "login", "log in", "sign in", "sign up", "signup", "register",
  "create account", "account", "password", "reset password",
  "logout", "log out", "sign out", "verify", "authorize", "authorise",
  "accept", "agree", "subscribe", "join now", "apply now",
  "save changes", "update profile", "transfer", "withdraw",
  "إرسال", "ارسال", "تأكيد", "تاكيد", "شراء", "اشتر", "ادفع", "دفع",
  "طلب", "احجز", "حذف", "احذف", "إزالة", "تسجيل الدخول", "تسجيل",
  "إنشاء حساب", "حساب", "كلمة المرور", "خروج", "نشر", "انشر",
  "موافقة", "أوافق", "اشتراك", "تحويل", "سحب", "تقديم الطلب",
];
const PROGRESSION_WORDS = [
  "continue", "next", "proceed", "go ahead", "step 2", "step 3",
  "متابعة", "تابع", "التالي", "استمرار", "أكمل", "اكمل",
];
const SENSITIVE_FIELD_WORDS = [
  "password", "passwd", "otp", "one time", "verification code",
  "card", "credit", "debit", "cvv", "cvc", "iban", "account number",
  "routing", "ssn", "national id", "email", "e mail", "username",
  "user name", "phone", "mobile", "كلمة المرور", "رمز التحقق",
  "بطاقة", "البريد", "الجوال", "الهاتف", "رقم الحساب",
];
const SENSITIVE_AUTOCOMPLETE = /^(current-password|new-password|one-time-code|cc-|username|email|tel|bday|street-address|postal-code)/;
const CONSEQUENTIAL_PATH = /(^|\/)(checkout|check-out|payment|pay|billing|order|orders|cart|account|login|log-in|signin|sign-in|signup|sign-up|register|password|delete|remove|logout|log-out|unsubscribe|confirm|authorize|oauth|subscribe|apply|booking|reserve)(\/|$)/i;

function normalizeSignal(value) {
  return String(value || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasSignal(haystack, words) {
  const padded = ` ${haystack} `;
  return words.some((w) => {
    const needle = normalizeSignal(w);
    // Latin words match on word boundaries (so "order" does not hit
    // "border"); Arabic has no case/boundary convention here, so a
    // substring match is the safer direction.
    if (/^[a-z0-9 ]+$/.test(needle)) return padded.includes(` ${needle} `) ||
      padded.includes(` ${needle}s `);
    return haystack.includes(needle);
  });
}

function looksLikeCardNumber(text) {
  const digits = String(text || "").replace(/[\s-]/g, "");
  if (!/^\d{13,19}$/.test(digits)) return false;
  // Luhn check: a real card number, not just a long order id.
  let sum = 0, dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d; dbl = !dbl;
  }
  return sum % 10 === 0;
}

const deny = (reason) => ({ allowed: false, decision: "needs_approval", reason });
const allow = (reason) => ({ allowed: true, decision: "allow", reason });

// classifyBrowserAction(toolName, args, element, pageUrl)
//   -> { allowed, decision, reason }
// element === null/undefined means "not found in inspect" for
// click/type (fail closed); read-only tools ignore it.
export function classifyBrowserAction(toolName, args = {}, element, pageUrl) {
  if (READ_ONLY_BROWSER_TOOLS.has(toolName)) return allow("read_only");
  if (toolName !== "browser_click" && toolName !== "browser_type") {
    return deny("unknown_browser_tool");
  }
  if (!element || typeof element !== "object") return deny("unknown_element");

  const tag = String(element.tag || "").toLowerCase();
  const type = String(element.type || "").toLowerCase();
  const role = String(element.role || "").toLowerCase();
  const autocomplete = String(element.autocomplete || "").toLowerCase();
  const label = normalizeSignal(element.text || element.label || element.ariaLabel || "");
  const identity = normalizeSignal(
    [args.selector, element.selector, element.name, element.id].filter(Boolean).join(" ")
  );
  const href = typeof element.href === "string" ? element.href : "";

  // Credential/payment/account field identity applies to both verbs.
  if (type === "password" || SENSITIVE_AUTOCOMPLETE.test(autocomplete) ||
      hasSignal(identity, SENSITIVE_FIELD_WORDS) ||
      hasSignal(label, SENSITIVE_FIELD_WORDS)) {
    return deny("sensitive_field");
  }
  if (href) {
    let path = href;
    try { path = new URL(href, pageUrl || "https://example.invalid/").pathname; } catch { /* keep raw */ }
    if (CONSEQUENTIAL_PATH.test(path)) return deny("consequential_target");
    if (!/^https?:\/\//i.test(href) && !href.startsWith("/") && !href.startsWith("#")) {
      return deny("non_http_target"); // javascript:, data:, tel:, mailto: …
    }
  }
  if (hasSignal(label, CONSEQUENTIAL_WORDS) || hasSignal(identity, CONSEQUENTIAL_WORDS)) {
    return deny("consequential_action");
  }
  if (hasSignal(label, PROGRESSION_WORDS) || hasSignal(identity, PROGRESSION_WORDS)) {
    return deny("form_progression");
  }

  if (toolName === "browser_type") {
    if (looksLikeCardNumber(args.text)) return deny("payment_value");
    if (["email", "tel", "password", "number", "date", "hidden", "file", "checkbox", "radio"].includes(type)) {
      return deny("sensitive_field");
    }
    const typeable = tag === "textarea" ||
      (tag === "input" && ["", "text", "search", "url"].includes(type));
    // contentEditable / unknown widgets: cannot prove typing is inert.
    if (!typeable) return deny("unknown_element");
    return allow("plain_text_field");
  }

  // browser_click, structural rules first.
  if (type === "submit" || type === "image" || type === "reset") {
    return deny("form_submit");
  }
  if (element.form || element.formId || element.inForm) return deny("form_submit");
  if (tag === "button" && type === "") return deny("form_submit"); // default type=submit
  if (tag === "input" && type !== "button") return deny("form_submit");
  if (tag === "a") {
    if (!href) return deny("unknown_element"); // JS-driven anchor: unprovable
    return allow("plain_link");
  }
  if ((tag === "button" && type === "button") || role === "tab" || role === "button") {
    if (!label) return deny("unknown_element"); // unlabelled control
    return allow("benign_button");
  }
  return deny("unknown_element");
}

// ------------------------------------------------- approval grants
//
// One grant = permission for ONE execution of ONE tool with ONE exact
// argument set by ONE user, until expiry:
//
//   issueApprovalGrant(store, { userId, tool, args, source, ttlMs? })
//     -> { grantId, nonce, userId, tool, argsHash, expiresAt }
//   consumeApprovalGrant(store, { grantId, nonce, userId, tool, args })
//     -> { ok: true, grant } | { ok: false, reason }
//
// The stored record keeps only sha256(nonce); the nonce itself is
// returned once to the issuing surface and must travel back through
// trusted server-side context (executePreparedTool's `approval`
// option), never through model args or chat text. `source` is an
// allowlist of server-side approval surfaces — "chat_text", "model"
// and client flags are rejected at issuance, so conversational text
// can never mint a grant. A failed consume (wrong user/tool/args/
// nonce) does NOT burn the grant; only a successful consume marks it
// used, before the handler runs, so a handler failure or retry
// cannot reuse it.
//
// Store contract: { save(record), load(id), markConsumed(id, atIso) }
// markConsumed returns false when the record was already consumed.
// The memory store is exact within one isolate (check-and-set with
// no await between). KV has no compare-and-swap, so the KV store is
// exact sequentially and best-effort under truly concurrent consumes
// of the same grant across isolates — the same documented limit as
// the rest of this codebase's KV state; a Durable Object / D1 row
// would be the hard-guarantee upgrade.

export const APPROVAL_GRANT_SOURCES = new Set([
  "approval_ui", "task_approval", "operator_api",
]);
export const APPROVAL_GRANT_DEFAULT_TTL_MS = 15 * 60 * 1000;
const APPROVAL_GRANT_MAX_TTL_MS = 24 * 60 * 60 * 1000;

const grantId = () => globalThis.crypto?.randomUUID
  ? globalThis.crypto.randomUUID()
  : `grant-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;

function randomNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Length-safe, non-short-circuiting compare for hash strings.
function hashesEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function createMemoryApprovalStore() {
  const records = new Map();
  return {
    async save(record) { records.set(record.id, { ...record }); },
    async load(id) {
      const record = records.get(id);
      return record ? { ...record } : null;
    },
    // No await between check and set: atomic within the isolate.
    async markConsumed(id, atIso) {
      const record = records.get(id);
      if (!record || record.consumedAt) return false;
      record.consumedAt = atIso;
      return true;
    },
  };
}

export function createKvApprovalStore(kv) {
  if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") {
    throw new TypeError("createKvApprovalStore needs a KV binding");
  }
  const key = (id) => `approval-grant:${id}`;
  const load = async (id) => {
    const raw = await kv.get(key(id));
    if (raw == null) return null;
    if (typeof raw === "object") return raw;
    try { return JSON.parse(raw); } catch { return null; }
  };
  return {
    async save(record) {
      const ttlSeconds = Math.max(60, Math.ceil(
        (Date.parse(record.expiresAt) - Date.now()) / 1000) + 60);
      await kv.put(key(record.id), JSON.stringify(record),
        { expirationTtl: ttlSeconds });
    },
    load,
    async markConsumed(id, atIso) {
      const record = await load(id);
      if (!record || record.consumedAt) return false;
      await kv.put(key(id),
        JSON.stringify({ ...record, consumedAt: atIso }),
        { expirationTtl: 3600 });
      return true;
    },
  };
}

export async function issueApprovalGrant(store, {
  userId, tool, args, source, ttlMs, now = Date.now(),
} = {}) {
  if (!store || typeof store.save !== "function") {
    throw new TypeError("issueApprovalGrant needs an approval store");
  }
  if (typeof userId !== "string" || !userId || userId.length > 200) {
    throw new TypeError("approval grant needs a userId");
  }
  if (typeof tool !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(tool)) {
    throw new TypeError("approval grant needs a valid tool name");
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new TypeError("approval grant needs exact args object");
  }
  if (!APPROVAL_GRANT_SOURCES.has(source)) {
    // Chat text / model output / client flags are not approval.
    throw new TypeError(
      `approval grant source must be one of: ${[...APPROVAL_GRANT_SOURCES].join(", ")}`);
  }
  const ttl = Math.min(APPROVAL_GRANT_MAX_TTL_MS, Math.max(1000,
    Number.isFinite(ttlMs) ? Math.floor(ttlMs)
      : APPROVAL_GRANT_DEFAULT_TTL_MS));
  const nonce = randomNonce();
  const record = {
    id: grantId(),
    userId,
    tool,
    argsHash: await toolArgsHash(args),
    nonceHash: await sha256Hex(nonce),
    source,
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttl).toISOString(),
    consumedAt: null,
  };
  await store.save(record);
  return {
    grantId: record.id, nonce, userId, tool,
    argsHash: record.argsHash, expiresAt: record.expiresAt,
  };
}

export async function consumeApprovalGrant(store, {
  grantId: id, nonce, userId, tool, args, now = Date.now(),
} = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!store || typeof store.load !== "function" ||
      typeof store.markConsumed !== "function") return fail("invalid");
  if (typeof id !== "string" || !id ||
      typeof nonce !== "string" || !nonce) return fail("invalid");
  let record;
  try {
    record = await store.load(id);
  } catch {
    return fail("store_unavailable");
  }
  if (!record) return fail("not_found");
  if (record.consumedAt) return fail("reused");
  if (!record.expiresAt || Date.parse(record.expiresAt) <= now) {
    return fail("expired");
  }
  // Binding: exact user + tool + args hash + nonce. Any mismatch is
  // one opaque reason — do not leak which field differed.
  let argsHash;
  try {
    argsHash = await toolArgsHash(args ?? {});
  } catch {
    return fail("mismatch");
  }
  const nonceHash = await sha256Hex(nonce);
  if (record.userId !== userId || record.tool !== tool ||
      !hashesEqual(record.argsHash, argsHash) ||
      !hashesEqual(record.nonceHash, nonceHash)) {
    return fail("mismatch");
  }
  let marked;
  try {
    marked = await store.markConsumed(id, new Date(now).toISOString());
  } catch {
    return fail("store_unavailable");
  }
  if (!marked) return fail("reused");
  return {
    ok: true,
    grant: {
      grantId: record.id, userId: record.userId, tool: record.tool,
      argsHash: record.argsHash, expiresAt: record.expiresAt,
    },
  };
}
