// «يحتاج قرارك» decision cards.
//
// A card is created and stored server-side, bound to the signed
// session user. The client only ever sends cardId + optionId; it
// can never supply labels, actions, args, or a resume value.
//
// BEFORE summary (on the card): `summary` = what the agent
// found/prepared; each option carries `effect` = exactly what
// happens if it is chosen (scope/counts; irreversible flagged in
// the text by the creator). No vague buttons.
//
// AFTER summary: once decided, `outcome` = { status, text } — what
// was chosen, what actually happened with real results, what was
// left untouched, failures stated honestly. It is stored on the
// card and returned to the UI, which keeps it in chat history.
//
// Option kinds:
//   choice  — plain fork; deciding returns the stored resume value
//             so the conversation continues with that answer.
//   decline — safe keep/nothing-changes option.
//   action  — one exact consequential tool action, created only
//             server-side from the approval flow (never by the
//             model): carries approvalRequestId + tool + exact args,
//             executed through the precise single-use grant
//             machinery in approval.js / approval-requests.js.
//
// Idempotency: decide marks the card decided and persists BEFORE
// any execution, so double-tap/replay returns already_decided and
// can never double-execute. KV has no CAS (documented codebase
// limit): exact sequentially, best-effort under truly concurrent
// decides across isolates — the grant consume is the second lock
// for action options.

// User-scoped key so account deletion can prefix-purge a user's cards.
const key = (userId, id) => `decision-card:${userId}:${id}`;
const KINDS = new Set(["choice", "decline", "action"]);
export const DECISION_CARD_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export function validateDecisionOptions(options, { allowAction = false } = {}) {
  if (!Array.isArray(options) || options.length < 2 || options.length > 4) {
    throw new TypeError("decision card needs 2-4 options");
  }
  const labels = new Set();
  return options.map((opt, i) => {
    if (!opt || typeof opt !== "object" || Array.isArray(opt)) {
      throw new TypeError("decision option must be an object");
    }
    const kind = KINDS.has(opt.kind) ? opt.kind : "choice";
    if (kind === "action" && !allowAction) {
      throw new TypeError("action options are server-created only");
    }
    const label = clean(opt.label, 60);
    if (!label) throw new TypeError("decision option needs a label");
    if (labels.has(label)) throw new TypeError("decision option labels must differ");
    labels.add(label);
    const effect = clean(opt.effect, 240);
    if (!effect) throw new TypeError("decision option needs an effect summary");
    const out = { id: `opt-${i + 1}`, label, effect, kind };
    if (kind === "choice") {
      const value = clean(opt.value, 500);
      if (!value) throw new TypeError("choice option needs a resume value");
      out.value = value;
    }
    if (kind === "action") {
      if (typeof opt.tool !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(opt.tool)) {
        throw new TypeError("action option needs a valid tool");
      }
      if (!opt.args || typeof opt.args !== "object" || Array.isArray(opt.args)) {
        throw new TypeError("action option needs exact args");
      }
      if (typeof opt.approvalRequestId !== "string" || !opt.approvalRequestId) {
        throw new TypeError("action option needs an approval request");
      }
      out.tool = opt.tool;
      out.args = opt.args;
      out.approvalRequestId = opt.approvalRequestId;
    }
    if (kind === "decline" && opt.approvalRequestId) {
      out.approvalRequestId = String(opt.approvalRequestId);
    }
    return out;
  });
}

export async function createDecisionCard(kv, {
  userId, summary, options, taskId = null, ttlMs, allowAction = false,
} = {}) {
  if (!kv) throw new Error("decision card storage unavailable");
  if (typeof userId !== "string" || !userId) throw new TypeError("decision card needs userId");
  const cleanSummary = clean(summary, 400);
  if (!cleanSummary) throw new TypeError("decision card needs a before-summary");
  const ttl = Math.min(MAX_TTL_MS, Math.max(60_000,
    Number.isFinite(ttlMs) ? Math.floor(ttlMs) : DECISION_CARD_DEFAULT_TTL_MS));
  const rec = {
    id: crypto.randomUUID(),
    userId,
    summary: cleanSummary,
    options: validateDecisionOptions(options, { allowAction }),
    taskId: taskId || null,
    status: "pending",
    chosenOptionId: null,
    outcome: null,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + ttl).toISOString(),
    decidedAt: null,
  };
  await kv.put(key(rec.userId, rec.id), JSON.stringify(rec),
    { expirationTtl: Math.ceil(ttl / 1000) + 7 * 24 * 3600 });
  return publicDecisionCard(rec);
}

// Client view: before-summary + per-option effect, never tool args,
// resume values, or approval internals.
export function publicDecisionCard(r) {
  if (!r) return null;
  return {
    id: r.id,
    summary: r.summary,
    status: r.status,
    taskId: r.taskId || null,
    expiresAt: r.expiresAt,
    options: (r.options || []).map((o) => ({
      id: o.id, label: o.label, effect: o.effect, kind: o.kind,
    })),
    chosenOptionId: r.chosenOptionId || null,
    outcome: r.outcome || null,
  };
}

async function load(kv, cardId, userId) {
  if (!kv || typeof cardId !== "string" || !cardId ||
      typeof userId !== "string" || !userId) return null;
  const raw = await kv.get(key(userId, cardId));
  if (!raw) return null;
  try { return typeof raw === "string" ? JSON.parse(raw) : raw; }
  catch { return null; }
}

export async function getDecisionCard(kv, cardId, userId) {
  const r = await load(kv, cardId, userId);
  if (!r || r.userId !== userId) return null;
  if (r.status === "pending" && Date.parse(r.expiresAt) <= Date.now()) {
    r.status = "expired";
    await kv.put(key(r.userId, r.id), JSON.stringify(r), { expirationTtl: 7 * 24 * 3600 });
  }
  return r;
}

// Decide once. Returns { ok, card (public), option (internal) } or
// { ok:false, code, card? }. The decided state is persisted before
// the caller executes anything.
export async function decideDecisionCard(kv, { cardId, optionId, userId } = {}) {
  const r = await load(kv, cardId, userId);
  if (!r || r.userId !== userId) return { ok: false, code: "not_found" };
  if (r.status === "decided") {
    return { ok: false, code: "already_decided", card: publicDecisionCard(r) };
  }
  if (r.status === "expired" || Date.parse(r.expiresAt) <= Date.now()) {
    if (r.status !== "expired") {
      r.status = "expired";
      await kv.put(key(r.userId, r.id), JSON.stringify(r), { expirationTtl: 7 * 24 * 3600 });
    }
    return { ok: false, code: "expired", card: publicDecisionCard(r) };
  }
  const option = (r.options || []).find((o) => o.id === optionId);
  if (!option) return { ok: false, code: "invalid_option", card: publicDecisionCard(r) };
  r.status = "decided";
  r.chosenOptionId = option.id;
  r.decidedAt = new Date().toISOString();
  await kv.put(key(r.userId, r.id), JSON.stringify(r), { expirationTtl: 7 * 24 * 3600 });
  return { ok: true, card: publicDecisionCard(r), option, record: r };
}

// Store the after-summary on the decided card.
export async function setDecisionOutcome(kv, cardId, userId, outcome) {
  const r = await load(kv, cardId, userId);
  if (!r) return null;
  r.outcome = {
    status: ["done", "declined", "failed", "partial", "resuming"].includes(outcome?.status)
      ? outcome.status : "done",
    text: clean(outcome?.text, 600),
    at: new Date().toISOString(),
  };
  await kv.put(key(r.userId, r.id), JSON.stringify(r), { expirationTtl: 7 * 24 * 3600 });
  return publicDecisionCard(r);
}
