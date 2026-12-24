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
// Side-effect tools need a server-issued, single-use approval bound to
// user + tool + exact args. A client-sent {approved:true} would be
// forgeable, so NOTHING satisfies the gate today: approval input is
// accepted in the signature for the future verifier and is
// deliberately ignored until that verifier exists. The same applies
// to a consequential browser click/type: it is refused with
// approval_required, never silently performed.

// connector_write / connector_sensitive are allowed at this layer
// only because the handler gate re-checks server-side context the
// model cannot supply: explicit per-request manage approval, and for
// sensitive actions the user's approved background-task record.
const ALLOWED_LEVELS = new Set(["read", "artifact", "browser", "code", "connector_read", "connector_write", "connector_sensitive", "schedule_write"]);

export function toolPermissionLevel(tool) {
  return tool?.permission?.level || tool?.risk || "external";
}

export function evaluateApproval({ tool, args, browserElement, pageUrl } = {}) {
  if (!tool) return { decision: "deny", reason: "unknown_tool" };
  const level = toolPermissionLevel(tool);
  if (level === "disabled") {
    return { decision: "deny", reason: "tool_disabled" };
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
  if (ALLOWED_LEVELS.has(level) && !tool.permission?.requiresApproval) {
    return { decision: "allow", reason: level === "read" ? "read_only" : level === "browser" ? "browser_runtime_gated" : level === "code" ? "sandboxed_code" : level.startsWith("connector_") ? "connector_explicit_request_gate" : level === "schedule_write" ? "schedule_explicit_request_gate" : "artifact_only" };
  }
  return {
    decision: "needs_approval",
    reason: "approval_unavailable",
    // What a future approval UI would show the user. Args are the
    // already-validated copy; the UI must display them verbatim.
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
