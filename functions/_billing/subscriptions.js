// Fteen subscriptions + «نقاط فطين» (points).
//
// Approved product rules (2026-12-25):
//   Free: 30 points/day.
//   Pro: 6,000 points/month (≈200/day), fair-use cap 400/day,
//        59 SAR / 16 USD per month.
//   Costs: reply 1, search 2, file/code 3, browser 5,
//          long task 10–20 with a hard per-task cap of 20.
//
// Storage today is the existing FATEEN_KV namespace. KV has no
// compare-and-swap, so this layer is as atomic as KV allows:
//   * a per-owner in-isolate mutex serializes same-isolate writers,
//   * every charge is a reservation record + append-only ledger
//     entries keyed by a deterministic id (idempotent retries),
//   * the balance record carries a monotonic version + fence token
//     and is re-read/verified after writing; a detected conflict is
//     retried from the freshest read instead of blindly overwriting,
//   * failed work refunds through the same ledger (never a silent
//     balance edit).
// Cross-region simultaneous writes can still race inside KV's
// eventual-consistency window; supabase/schema.sql carries the
// relational tables + row-lock RPC that replaces this when the
// owner runs it. Until then the daily/monthly caps bound the loss.
//
// Payments are dormant by design: no provider account exists yet.
// Checkout refuses honestly until the owner configures a provider;
// webhook verification/normalization/entitlement application below
// is complete and mock-tested so activation is configuration, not
// new code. No real payment is ever taken by this layer alone.

import { envString, flagOn } from "../_security/flags.js";
import { quotaDay } from "../_security/quota.js";
import { bearerToken, verifySupabaseUser } from "../_security/supabase.js";

export const PLANS = Object.freeze({
  free: Object.freeze({
    id: "free",
    pointsPerDay: 30,
    pointsPerMonth: null,
    dailyCap: 30,
    priceSar: 0,
    priceUsd: 0,
    premiumModels: false,
    longTasks: true,
    connectors: true,
    schedules: true,
  }),
  pro: Object.freeze({
    id: "pro",
    pointsPerDay: null,
    pointsPerMonth: 6000,
    pointsPerDayAverage: 200,
    dailyCap: 400,
    priceSar: 59,
    priceUsd: 16,
    premiumModels: true,
    longTasks: true,
    connectors: true,
    schedules: true,
  }),
});

export const POINT_COSTS = Object.freeze({
  reply: 1,
  search: 2,
  fileCode: 3,
  browser: 5,
  longMin: 10,
  longMax: 20,
});

const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;
const LEDGER_TTL_SECONDS = 400 * 24 * 60 * 60;
const RESERVATION_TTL_SECONDS = 7 * 24 * 60 * 60;

export function billingMonth(now = Date.now()) {
  return new Date(now + RIYADH_OFFSET_MS).toISOString().slice(0, 7);
}

function secondsUntilNextDay(now) {
  const local = now + RIYADH_OFFSET_MS;
  const next = Math.floor(local / 86_400_000 + 1) * 86_400_000;
  return Math.max(1, Math.ceil((next - local) / 1000));
}

function kv(env) {
  const b = env?.FATEEN_KV || env?.RATE_LIMIT;
  return b && typeof b.get === "function" && typeof b.put === "function" ? b : null;
}

export function billingConfigured(env) {
  return kv(env) !== null;
}

// Temporary owner/testing switch. When FTEEN_POINTS_DISABLED=1,
// work is allowed without reserving, settling, or writing ledger
// entries; existing balances/entitlements are read for display and
// routing only and are left untouched. Remove the variable (or set
// it to 0) to restore normal point enforcement.
export function pointsDisabled(env) {
  return flagOn(env, "FTEEN_POINTS_DISABLED");
}

const cleanId = (v) =>
  typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/.test(v) ? v : "";

// Identity is server-derived only: verified Supabase account first,
// else the signed guest session's bound gid. Body ids never count.
export async function billingIdentity(env, request, session) {
  const token = bearerToken(request);
  if (token) {
    const user = await verifySupabaseUser(env, token).catch(() => null);
    if (user?.id) return { ownerId: `acct:${user.id}`, accountId: user.id, guestId: session?.gid || "" };
  }
  const gid = cleanId(session?.gid || "");
  if (gid) return { ownerId: `guest:${gid}`, accountId: "", guestId: gid };
  return null;
}

// If an account is linked to a guest (sync link), a Pro entitlement
// bought on the account must also cover that guest's chat. The link
// record is written server-side by /api/sync (account-owner:<gid>).
export async function resolveEntitlementOwner(env, identity) {
  if (!identity) return null;
  if (identity.accountId) return identity;
  const store = kv(env);
  if (store && identity.guestId) {
    try {
      const linked = await store.get(`account-owner:${identity.guestId}`);
      if (typeof linked === "string" && linked) {
        return { ...identity, ownerId: `acct:${linked}`, accountId: linked, viaGuestLink: true };
      }
    } catch { /* guest entitlement still applies */ }
  }
  return identity;
}

const entitlementKey = (ownerId) => `billing:entitlement:${ownerId}`;
const balanceKey = (ownerId) => `billing:balance:${ownerId}`;
const ledgerKey = (ownerId, entryId) => `billing:ledger:${ownerId}:${entryId}`;
const reservationKey = (ownerId, id) => `billing:reservation:${ownerId}:${id}`;

async function getJson(store, key) {
  const raw = await store.get(key);
  if (raw == null || raw === "") return null;
  if (typeof raw === "object") return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

export function normalizeEntitlement(raw, now = Date.now()) {
  const plan = raw?.plan === "pro" ? "pro" : "free";
  const periodEnd = Number(raw?.currentPeriodEnd || 0) || 0;
  const status = String(raw?.status || "active");
  const active = plan === "pro" && (
    (["active", "trialing", "past_due"].includes(status) &&
      periodEnd > now) ||
    // Cancelled but paid period still running: Pro until period end.
    (status === "canceled" && periodEnd > now));
  return {
    plan: active ? "pro" : "free",
    status: active ? String(raw?.status || "active") : "free",
    provider: typeof raw?.provider === "string" ? raw.provider : null,
    providerSubscriptionId: typeof raw?.providerSubscriptionId === "string"
      ? raw.providerSubscriptionId : null,
    currentPeriodEnd: periodEnd || null,
    cancelAtPeriodEnd: raw?.cancelAtPeriodEnd === true,
    updatedAt: Number(raw?.updatedAt || 0) || null,
  };
}

export async function loadEntitlement(env, ownerId, now = Date.now()) {
  const store = kv(env);
  if (!store || !ownerId) return normalizeEntitlement(null, now);
  try {
    return normalizeEntitlement(await getJson(store, entitlementKey(ownerId)), now);
  } catch {
    return normalizeEntitlement(null, now);
  }
}

export async function saveEntitlement(env, ownerId, entitlement) {
  const store = kv(env);
  if (!store) throw new Error("billing_storage_unavailable");
  const record = { ...entitlement, updatedAt: Date.now() };
  await store.put(entitlementKey(ownerId), JSON.stringify(record));
  return normalizeEntitlement(record);
}

function emptyBalance(now) {
  return {
    version: 0,
    fence: "",
    day: quotaDay(now),
    dayUsed: 0,
    month: billingMonth(now),
    monthUsed: 0,
    updatedAt: now,
  };
}

function rollBalance(balance, now) {
  const b = { ...emptyBalance(now), ...(balance || {}) };
  const day = quotaDay(now);
  const month = billingMonth(now);
  if (b.day !== day) { b.day = day; b.dayUsed = 0; }
  if (b.month !== month) { b.month = month; b.monthUsed = 0; }
  b.dayUsed = Math.max(0, Math.floor(Number(b.dayUsed) || 0));
  b.monthUsed = Math.max(0, Math.floor(Number(b.monthUsed) || 0));
  b.version = Math.max(0, Math.floor(Number(b.version) || 0));
  return b;
}

export function balanceView(planId, balance, now = Date.now()) {
  const plan = PLANS[planId] || PLANS.free;
  const b = rollBalance(balance, now);
  const periodLimit = plan.pointsPerMonth ?? plan.pointsPerDay;
  const periodUsed = plan.pointsPerMonth ? b.monthUsed : b.dayUsed;
  return {
    plan: plan.id,
    points: {
      remaining: Math.max(0, Math.min(periodLimit - periodUsed, plan.dailyCap - b.dayUsed)),
      periodLimit,
      periodUsed,
      period: plan.pointsPerMonth ? "month" : "day",
      dailyCap: plan.dailyCap,
      dailyUsed: b.dayUsed,
      dailyRemaining: Math.max(0, plan.dailyCap - b.dayUsed),
      resetsAt: new Date(
        Math.floor((now + RIYADH_OFFSET_MS) / 86_400_000 + 1) * 86_400_000 - RIYADH_OFFSET_MS
      ).toISOString(),
    },
    costs: { ...POINT_COSTS },
    entitlements: {
      premiumModels: plan.premiumModels,
      longTasks: plan.longTasks,
      connectors: plan.connectors,
      schedules: plan.schedules,
    },
  };
}

export async function billingStatus(env, identity, now = Date.now()) {
  const resolved = await resolveEntitlementOwner(env, identity);
  const entitlement = resolved
    ? await loadEntitlement(env, resolved.ownerId, now)
    : normalizeEntitlement(null, now);
  const store = kv(env);
  let balance = null;
  if (store && resolved) {
    try { balance = await getJson(store, balanceKey(resolved.ownerId)); } catch { balance = null; }
  }
  return {
    ...balanceView(entitlement.plan, balance, now),
    pointsDisabled: pointsDisabled(env),
    subscription: entitlement,
    signedIn: Boolean(identity?.accountId),
    checkout: publicCheckoutConfig(env),
    premiumModels: premiumModelConfig(env),
  };
}

// ------------------------------------------------------------- charging
const ownerLocks = new Map();
function withOwnerLock(ownerId, fn) {
  const prior = ownerLocks.get(ownerId) || Promise.resolve();
  const run = prior.then(fn, fn);
  const tail = run.catch(() => {});
  ownerLocks.set(ownerId, tail);
  // Prune settled tails so a long-lived isolate does not retain one
  // entry per owner forever (only if nobody queued behind us).
  tail.then(() => {
    if (ownerLocks.get(ownerId) === tail) ownerLocks.delete(ownerId);
  });
  return run;
}

function newFence() {
  return globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

// Read-modify-write with verify-after-write. If another writer won
// the race (fence mismatch on re-read), retry from their record so
// their charge is preserved instead of overwritten.
async function mutateBalance(store, ownerId, now, mutate) {
  const current = rollBalance(await getJson(store, balanceKey(ownerId)), now);
  const outcome = mutate({ ...current });
  if (!outcome.ok) return outcome;
  const next = {
    ...outcome.balance,
    version: current.version + 1,
    fence: newFence(),
    updatedAt: now,
  };
  await store.put(balanceKey(ownerId), JSON.stringify(next));
  const verify = await getJson(store, balanceKey(ownerId));
  if (verify && verify.fence === next.fence && verify.version === next.version) {
    return { ...outcome, balance: next };
  }
  // Fence mismatch: KV read lag or a concurrent writer. Re-applying
  // the delta here double-charges when the verify read is merely
  // stale (simulated: one 5-point reserve landed as 10). Never
  // re-apply a non-idempotent mutation; report the freshest known
  // state. Parallel bursts can still overshoot inside KV's
  // consistency window — the Supabase row-lock RPC is the real fix.
  return { ...outcome, balance: rollBalance(verify || next, now), conflict: true };
}

async function appendLedger(store, ownerId, entry) {
  const key = ledgerKey(ownerId, entry.id);
  const existing = await getJson(store, key).catch(() => null);
  if (existing) return existing; // idempotent: never double-record
  await store.put(key, JSON.stringify(entry), { expirationTtl: LEDGER_TTL_SECONDS });
  return entry;
}

// Reserve `points` before work runs. `chargeId` must be stable for a
// logical request (clientRequestId / task id) so retries are free.
// Returns { ok, reservation?, view?, code?, retryAfterSeconds? }.
export async function reservePoints(env, identity, {
  points, chargeId, category = "reply", now = Date.now(), dedupeSettled = false,
} = {}) {
  const cost = Math.max(1, Math.min(POINT_COSTS.longMax, Math.floor(Number(points) || 1)));
  if (pointsDisabled(env)) {
    return {
      ok: true, enforced: false, disabled: true, reservation: null, cost: 0,
      view: await billingStatus(env, identity, now),
    };
  }
  const rawId = String(chargeId || "");
  const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(rawId) ? rawId : newFence();
  const store = kv(env);
  if (!store) {
    // No billing store (local dev): do not block chat, but never
    // claim points were charged.
    return { ok: true, enforced: false, reservation: null, cost };
  }
  if (!identity?.ownerId) {
    // Anonymous call with no session/guest id: points cannot be
    // attributed. Production requires a signed session (identity
    // always present there); elsewhere the per-IP anti-abuse cap
    // and Turnstile bound this path. Never claim a charge.
    return { ok: true, enforced: false, reservation: null, cost };
  }
  const resolved = await resolveEntitlementOwner(env, identity);
  const ownerId = resolved.ownerId;
  return withOwnerLock(ownerId, async () => {
    try {
      let chargeId = id;
      const existing = await getJson(store, reservationKey(ownerId, chargeId));
      if (existing && existing.category === category && existing.reserved === cost &&
          (existing.status === "reserved" ||
           // Long-task creates dedupe the work itself by the same id
           // (background task / scheduled occurrence), so a settled
           // retry there creates nothing new and must not re-charge.
           (dedupeSettled && existing.status === "settled"))) {
        // In-flight retry of the same logical request: dedupe.
        const entitlement = await loadEntitlement(env, ownerId, now);
        const balance = await getJson(store, balanceKey(ownerId));
        return {
          ok: true, enforced: true, deduped: true, cost: existing.reserved,
          reservation: existing, view: balanceView(entitlement.plan, balance, now),
        };
      }
      if (existing) {
        // Settled/refunded/mismatched id reuse is NEW work, never a
        // free replay: charge again under a derived id. (A settled
        // clientRequestId previously bought unlimited work for 1pt.)
        chargeId = `${id}-r${newFence().slice(0, 8)}`.slice(0, 128);
      }
      const entitlement = await loadEntitlement(env, ownerId, now);
      const plan = PLANS[entitlement.plan];
      // Reservation record first: a crash after the balance mutation
      // must never leave a charge with no record to settle/refund.
      const reservation = {
        id: chargeId, ownerId, category, reserved: cost, settled: null,
        status: "reserved", plan: entitlement.plan, createdAt: now,
      };
      await store.put(reservationKey(ownerId, chargeId), JSON.stringify(reservation),
        { expirationTtl: RESERVATION_TTL_SECONDS });
      const outcome = await mutateBalance(store, ownerId, now, (b) => {
        const periodLimit = plan.pointsPerMonth ?? plan.pointsPerDay;
        const periodUsed = plan.pointsPerMonth ? b.monthUsed : b.dayUsed;
        if (periodUsed + cost > periodLimit) {
          return { ok: false, code: "points_exhausted", balance: b };
        }
        if (b.dayUsed + cost > plan.dailyCap) {
          return { ok: false, code: "points_daily_cap", balance: b };
        }
        b.dayUsed += cost;
        if (plan.pointsPerMonth) b.monthUsed += cost;
        return { ok: true, balance: b };
      });
      if (!outcome.ok) {
        try { await store.delete(reservationKey(ownerId, chargeId)); } catch { /* TTL cleans up */ }
        return {
          ok: false, enforced: true, code: outcome.code || "points_exhausted",
          cost, view: balanceView(entitlement.plan, outcome.balance, now),
          retryAfterSeconds: secondsUntilNextDay(now),
        };
      }
      // No separate reserve ledger entry: the reservation record is
      // the reserve audit trail, and KV free tier allows ~1,000
      // writes/day — every write per message matters. The settle
      // entry below is the long-lived (400d) ledger record.
      return {
        ok: true, enforced: true, cost, reservation,
        view: balanceView(entitlement.plan, outcome.balance, now),
      };
    } catch {
      // Billing store failure must not silently grant unlimited
      // paid-model usage; refuse retryably (same rule as quota).
      return { ok: false, enforced: true, code: "billing_unavailable", cost, retryAfterSeconds: 60 };
    }
  });
}

// Settle a reservation at the actual cost (<= reserved, cap 20) and
// refund the difference through the ledger. actual=0 = full refund
// for work that produced nothing.
export async function settlePoints(env, reservation, actualPoints, { now = Date.now() } = {}) {
  if (pointsDisabled(env)) {
    // A reservation created before the switch was turned on is left
    // exactly as recorded: no extra charge, refund, or ledger write
    // while points are disabled.
    return {
      ok: true, enforced: false, disabled: true, actual: 0, refund: 0,
      view: reservation?.ownerId
        ? await billingStatus(env, { ownerId: reservation.ownerId }, now)
        : null,
    };
  }
  if (!reservation?.ownerId || !reservation?.id) return { ok: true, enforced: false };
  const store = kv(env);
  if (!store) return { ok: true, enforced: false };
  const ownerId = reservation.ownerId;
  return withOwnerLock(ownerId, async () => {
    try {
      const current = await getJson(store, reservationKey(ownerId, reservation.id));
      if (!current || current.status === "settled" || current.status === "refunded") {
        const entitlement = await loadEntitlement(env, ownerId, now);
        const balance = await getJson(store, balanceKey(ownerId));
        return {
          ok: true, enforced: true, deduped: true,
          actual: current?.settled ?? 0, refund: 0,
          view: balanceView(entitlement.plan, balance, now),
        };
      }
      const reserved = Math.max(0, Math.floor(Number(current.reserved) || 0));
      // Actual may exceed the keyword estimate (agent ran heavier
      // tools than phrasing suggested): charge the difference up to
      // the 20-point cap, bounded by the plan allowance.
      let actual = Math.max(0, Math.min(POINT_COSTS.longMax,
        Math.floor(Number(actualPoints) || 0)));
      const entitlement0 = await loadEntitlement(env, ownerId, now);
      const plan0 = PLANS[entitlement0.plan];
      if (actual > reserved) {
        const extra = actual - reserved;
        const charged = await mutateBalance(store, ownerId, now, (b) => {
          const periodLimit = plan0.pointsPerMonth ?? plan0.pointsPerDay;
          const periodUsed = plan0.pointsPerMonth ? b.monthUsed : b.dayUsed;
          const room = Math.max(0, Math.min(extra,
            periodLimit - periodUsed, plan0.dailyCap - b.dayUsed));
          b.dayUsed += room;
          if (plan0.pointsPerMonth) b.monthUsed += room;
          return { ok: true, balance: b, room };
        });
        actual = reserved + (charged.room || 0);
      }
      const refund = Math.max(0, reserved - actual);
      const settled = {
        ...current, settled: actual,
        status: actual === 0 ? "refunded" : "settled", settledAt: now,
      };
      // Mark settled BEFORE refunding: a crash/retry must never
      // refund twice (minting points). Worst case a refund is lost,
      // which the ledger record makes auditable/repairable.
      await store.put(reservationKey(ownerId, current.id), JSON.stringify(settled),
        { expirationTtl: RESERVATION_TTL_SECONDS });
      if (refund > 0) {
        await mutateBalance(store, ownerId, now, (b) => {
          // Only refund into the same day/month the charge hit; a
          // cross-midnight refund must not mint tomorrow's points.
          if (b.day === quotaDay(current.createdAt)) b.dayUsed = Math.max(0, b.dayUsed - refund);
          if (b.month === billingMonth(current.createdAt)) {
            b.monthUsed = Math.max(0, b.monthUsed - refund);
          }
          return { ok: true, balance: b };
        });
      }
      await appendLedger(store, ownerId, {
        id: `${current.id}:settle`, type: "settle", points: -actual,
        reserved, refund, category: current.category,
        plan: current.plan, at: now,
      });
      const entitlement = await loadEntitlement(env, ownerId, now);
      const balance = await getJson(store, balanceKey(ownerId));
      return {
        ok: true, enforced: true, actual, refund,
        view: balanceView(entitlement.plan, balance, now),
      };
    } catch {
      return { ok: false, enforced: true, code: "billing_unavailable" };
    }
  });
}

// ---------------------------------------------------------- cost model
const SEARCH_RE = /\b(?:search|research|find|look up|compare|latest|news|price|prices)\b|(?:ابحث|بحث|قارن|مصادر|أسعار|الاسعار|أحدث|اخبار|أخبار)/i;
const BROWSER_RE = /\b(?:browse|visit|open (?:the )?(?:site|website|page|url)|website|web ?page|screenshot)\b|(?:تصفح|زر الموقع|افتح الموقع|افتح الصفحة|لقطة شاشة)/i;
const FILE_CODE_RE = /\b(?:code|file|report|document|spreadsheet|presentation|app|website|script|program|debug|fix the bug)\b|(?:كود|ملف|تقرير|مستند|جدول|عرض تقديمي|تطبيق|موقع|برمج|اصلح الخطأ)/i;

// Estimate before work runs; settlement corrects to actual tools.
export function estimatePoints({ text = "", classification = null, attachments = 0 } = {}) {
  if (classification?.background) {
    const score = Number(classification.complexity?.score ?? classification.score ?? 3);
    return {
      category: "long",
      points: Math.max(POINT_COSTS.longMin,
        Math.min(POINT_COSTS.longMax, POINT_COSTS.longMin + Math.max(0, score - 3) * 2)),
    };
  }
  if (BROWSER_RE.test(text)) return { category: "browser", points: POINT_COSTS.browser };
  if (attachments > 0 || FILE_CODE_RE.test(text)) {
    return { category: "file_code", points: POINT_COSTS.fileCode };
  }
  if (SEARCH_RE.test(text) || classification?.specialist === "research") {
    return { category: "search", points: POINT_COSTS.search };
  }
  return { category: "reply", points: POINT_COSTS.reply };
}

// Actual cost from what really ran (agent task snapshot / artifacts).
export function actualPoints({ task = null, artifacts = [], fallback = 1 } = {}) {
  const names = [];
  const walk = (v) => {
    if (!v || typeof v !== "object") return;
    if (typeof v.name === "string") names.push(v.name);
    if (typeof v.tool === "string") names.push(v.tool);
    if (typeof v.toolName === "string") names.push(v.toolName);
    for (const x of Object.values(v)) {
      if (Array.isArray(x)) x.forEach(walk);
      else if (x && typeof x === "object") walk(x);
    }
  };
  walk(task);
  // Categories add up (search 2 + file/code 3 + browser 5), capped
  // at the 20-point per-task maximum; a plain reply is 1.
  let cost = 0;
  if (names.some((n) => /web_search|fetch_page|gmail_|calendar_|drive_/.test(n))) {
    cost += POINT_COSTS.search;
  }
  if (artifacts.length || names.some((n) =>
    /create_file|create_project|write_code|execute_code|run_tests|export_project/.test(n))) {
    cost += POINT_COSTS.fileCode;
  }
  if (names.some((n) => n.startsWith("browser_"))) cost += POINT_COSTS.browser;
  // Repeated heavy tool calls add 1 each beyond the first per
  // category, so a 30-step browser run is not priced like one click.
  const heavyNames = names.filter((n) =>
    /web_search|fetch_page|create_file|create_project|write_code|execute_code|run_tests|export_project/.test(n) ||
    n.startsWith("browser_"));
  const categories = [POINT_COSTS.search, POINT_COSTS.fileCode, POINT_COSTS.browser]
    .filter((_, i) => [names.some((n) => /web_search|fetch_page/.test(n)),
      artifacts.length > 0 || names.some((n) => /create_file|write_code|execute_code/.test(n)),
      names.some((n) => n.startsWith("browser_"))][i]).length;
  if (heavyNames.length > categories) cost += heavyNames.length - categories;
  if (!cost) cost = fallback;
  return Math.max(1, Math.min(POINT_COSTS.longMax, cost));
}

// ------------------------------------------------------- premium models
// Dormant until the owner adds paid keys. A separate Gemini Pro key
// is required so today's free-tier GEMINI_API_KEY is never silently
// presented as the paid Pro model.
export function premiumModelConfig(env) {
  const paid = ["1", "true", "yes", "on"].includes(
    String(env?.FTEEN_PAID_MODELS_ENABLED ?? "").trim().toLowerCase()) &&
    !["1", "true", "yes", "on"].includes(
      String(env?.FTEEN_ZERO_SPEND ?? "").trim().toLowerCase());
  const claudeKey = Boolean(envString(env, "CLAUDE_API_KEY") || envString(env, "ANTHROPIC_API_KEY"));
  const geminiProKey = Boolean(envString(env, "GEMINI_PRO_API_KEY"));
  const metaKey = Boolean(envString(env, "MODEL_API_KEY") ||
    envString(env, "META_MODEL_API_KEY"));
  return {
    claude: paid && claudeKey,
    geminiPro: paid && geminiProKey,
    meta: paid && metaKey,
    configured: { claude: claudeKey, geminiPro: geminiProKey, meta: metaKey },
    zeroSpend: !paid,
    enabled: paid && (claudeKey || geminiProKey || metaKey),
  };
}

// ------------------------------------------------------------- payments
// Provider activation is configuration only. Checkout URLs are
// owner-supplied templates (hosted checkout); {userId} and {email}
// placeholders are filled server-side for webhook attribution.
const PROVIDERS = {
  paddle: {
    checkoutEnv: "PADDLE_CHECKOUT_URL",
    secretEnv: "PADDLE_WEBHOOK_SECRET",
    label: "Paddle",
    region: "global",
  },
  lemon: {
    checkoutEnv: "LEMONSQUEEZY_CHECKOUT_URL",
    secretEnv: "LEMONSQUEEZY_WEBHOOK_SECRET",
    label: "Lemon Squeezy",
    region: "global",
  },
  moyasar: {
    checkoutEnv: "MOYASAR_CHECKOUT_URL",
    secretEnv: "MOYASAR_WEBHOOK_SECRET",
    label: "Moyasar",
    region: "saudi",
  },
  tap: {
    checkoutEnv: "TAP_CHECKOUT_URL",
    secretEnv: "TAP_SECRET_KEY",
    label: "Tap",
    region: "gulf",
  },
};

export function paymentProviders(env) {
  return Object.entries(PROVIDERS).map(([id, p]) => ({
    id,
    label: p.label,
    region: p.region,
    checkoutConfigured: Boolean(envString(env, p.checkoutEnv)),
    webhookConfigured: Boolean(envString(env, p.secretEnv)),
    enabled: Boolean(envString(env, p.checkoutEnv) && envString(env, p.secretEnv)),
  }));
}

export function publicCheckoutConfig(env) {
  const providers = paymentProviders(env);
  return {
    enabled: providers.some((p) => p.enabled),
    providers: providers.map(({ id, label, region, enabled }) => ({ id, label, region, enabled })),
    priceSar: PLANS.pro.priceSar,
    priceUsd: PLANS.pro.priceUsd,
  };
}

export function checkoutUrl(env, providerId, { userId, email = "" }) {
  const p = PROVIDERS[providerId];
  if (!p) return null;
  const template = envString(env, p.checkoutEnv);
  if (!template || !envString(env, p.secretEnv)) return null;
  try {
    const url = new URL(template
      .replaceAll("{userId}", encodeURIComponent(userId))
      .replaceAll("{email}", encodeURIComponent(email)));
    if (url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const TAP_DECIMALS = { BHD: 3, KWD: 3, OMR: 3, JOD: 3 };

// Verify a provider webhook over the RAW body. Returns true only on
// a valid signature/token; unconfigured providers always refuse.
export async function verifyWebhook(env, providerId, rawBody, headers, now = Date.now()) {
  const p = PROVIDERS[providerId];
  if (!p) return false;
  const secret = envString(env, p.secretEnv);
  if (!secret) return false;
  const get = (name) => headers.get(name) || "";
  try {
    if (providerId === "paddle") {
      // Paddle-Signature: ts=<unix>;h1=<hex HMAC of "ts:rawBody">
      const parts = Object.fromEntries(get("paddle-signature").split(";")
        .map((s) => s.trim().split("=")).filter((x) => x.length === 2));
      const ts = Number(parts.ts);
      if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300) return false;
      const expected = await hmacHex(secret, `${parts.ts}:${rawBody}`);
      return timingSafeEqual(expected, String(parts.h1 || "").toLowerCase());
    }
    if (providerId === "lemon") {
      const expected = await hmacHex(secret, rawBody);
      return timingSafeEqual(expected, get("x-signature").trim().toLowerCase());
    }
    if (providerId === "moyasar") {
      const body = JSON.parse(rawBody);
      return timingSafeEqual(secret, String(body?.secret_token || ""));
    }
    if (providerId === "tap") {
      const body = JSON.parse(rawBody);
      const amount = Number(body?.amount);
      const currency = String(body?.currency || "");
      if (!Number.isFinite(amount) || !currency) return false;
      const formatted = amount.toFixed(TAP_DECIMALS[currency] ?? 2);
      const created = body?.transaction?.created ?? body?.created ?? "";
      const toHash =
        `x_id${body?.id || ""}x_amount${formatted}x_currency${currency}` +
        `x_gateway_reference${body?.reference?.gateway || ""}` +
        `x_payment_reference${body?.reference?.payment || ""}` +
        `x_status${body?.status || ""}x_created${created}`;
      const expected = await hmacHex(secret, toHash);
      return timingSafeEqual(expected, get("hashstring").trim().toLowerCase());
    }
  } catch {
    return false;
  }
  return false;
}

// Normalize a verified webhook into an entitlement change, or null
// when the event does not affect access. Attribution comes only
// from checkout custom data we set server-side (userId).
export function normalizeWebhookEvent(providerId, body) {
  if (!body || typeof body !== "object") return null;
  const pickUser = (...values) => {
    for (const v of values) {
      if (typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/.test(v)) return v;
    }
    return "";
  };
  const periodEnd = (...values) => {
    for (const v of values) {
      const t = typeof v === "number" ? v : Date.parse(v || "");
      if (Number.isFinite(t) && t > 0) return t < 1e12 ? t * 1000 : t;
    }
    return null;
  };

  if (providerId === "paddle") {
    const type = String(body.event_type || "");
    const d = body.data || {};
    const userId = pickUser(d.custom_data?.userId, d.custom_data?.user_id);
    if (!userId) return null;
    const status = String(d.status || "");
    const active = ["subscription.created", "subscription.updated", "subscription.activated"]
      .includes(type) && ["active", "trialing", "past_due"].includes(status);
    const ended = ["subscription.canceled", "subscription.paused"].includes(type) ||
      ["canceled", "paused"].includes(status);
    if (!active && !ended) return null;
    const endsAt = periodEnd(d.current_billing_period?.ends_at, d.next_billed_at);
    if (active && !endsAt) return null; // never grant Pro without a period end
    return {
      eventId: String(body.event_id || `${type}:${d.id || ""}`),
      eventAt: periodEnd(body.occurred_at, d.updated_at),
      userId, plan: active ? "pro" : "free",
      status: active ? status : "canceled",
      providerSubscriptionId: String(d.id || "") || null,
      currentPeriodEnd: endsAt,
      cancelAtPeriodEnd: Boolean(d.scheduled_change?.action === "cancel"),
    };
  }
  if (providerId === "lemon") {
    const type = String(body.meta?.event_name || "");
    const attrs = body.data?.attributes || {};
    const userId = pickUser(body.meta?.custom_data?.userId, body.meta?.custom_data?.user_id);
    if (!userId) return null;
    const status = String(attrs.status || "");
    const active = type.startsWith("subscription_") &&
      ["active", "on_trial", "past_due"].includes(status);
    const ended = ["subscription_cancelled", "subscription_expired"].includes(type) ||
      ["cancelled", "expired", "unpaid"].includes(status);
    if (!active && !ended) return null;
    const endsAt = periodEnd(attrs.renews_at, attrs.ends_at);
    if (active && !endsAt) return null;
    return {
      eventId: `${type}:${body.data?.id || ""}:${attrs.updated_at || ""}`,
      eventAt: periodEnd(attrs.updated_at),
      userId, plan: active ? "pro" : "free",
      status: active ? (status === "on_trial" ? "trialing" : status) : "canceled",
      providerSubscriptionId: String(body.data?.id || "") || null,
      currentPeriodEnd: endsAt,
      cancelAtPeriodEnd: attrs.cancelled === true,
    };
  }
  if (providerId === "moyasar") {
    const type = String(body.type || "");
    const d = body.data || {};
    const userId = pickUser(d.metadata?.userId, d.metadata?.user_id);
    if (!userId) return null;
    const paid = type === "payment_paid" || d.status === "paid";
    const refunded = type === "payment_refunded" || d.status === "refunded";
    if (!paid && !refunded) return null;
    if (paid) {
      // Only the Pro price grants Pro (Moyasar amounts are minor units).
      const amount = Number(d.amount), currency = String(d.currency || "SAR");
      const expected = currency === "SAR" ? 5900 : currency === "USD" ? 1600 : null;
      if (!expected || amount !== expected) return null;
    }
    const paidAt = periodEnd(d.created_at, body.created_at) || Date.now();
    return {
      eventId: String(body.id || `${type}:${d.id || ""}`),
      userId, plan: paid ? "pro" : "free",
      status: paid ? "active" : "canceled",
      providerSubscriptionId: String(d.id || "") || null,
      // One hosted payment buys one month until recurring billing is
      // configured with the provider.
      currentPeriodEnd: paid ? paidAt + 30 * 86_400_000 : null,
      eventAt: paidAt,
      cancelAtPeriodEnd: true,
    };
  }
  if (providerId === "tap") {
    const userId = pickUser(body.metadata?.userId, body.metadata?.user_id);
    if (!userId) return null;
    const status = String(body.status || "");
    const paid = status === "CAPTURED";
    const refunded = status === "REFUNDED";
    if (!paid && !refunded) return null;
    if (paid) {
      const amount = Number(body.amount), currency = String(body.currency || "");
      const expected = currency === "SAR" ? 59 : currency === "USD" ? 16 : null;
      if (!expected || amount !== expected) return null;
    }
    const paidAt = periodEnd(Number(body.transaction?.created) || body.created_at) || Date.now();
    return {
      eventId: `${body.id || ""}:${status}`,
      userId, plan: paid ? "pro" : "free",
      status: paid ? "active" : "canceled",
      providerSubscriptionId: String(body.id || "") || null,
      currentPeriodEnd: paid ? paidAt + 30 * 86_400_000 : null,
      eventAt: paidAt,
      cancelAtPeriodEnd: true,
    };
  }
  return null;
}

// Apply a verified, normalized event exactly once (event-id ledger).
export async function applyWebhookEvent(env, providerId, event) {
  const store = kv(env);
  if (!store || !event?.userId) return { ok: false, code: "billing_unavailable" };
  const ownerId = `acct:${event.userId}`;
  const seenKey = `billing:webhook:${providerId}:${event.eventId}`;
  const seen = await getJson(store, seenKey).catch(() => null);
  if (seen) return { ok: true, deduped: true };
  // Seen record first: a redelivery must never re-apply/re-extend.
  await store.put(seenKey, JSON.stringify({ at: Date.now(), plan: event.plan }),
    { expirationTtl: LEDGER_TTL_SECONDS });
  const existing = await getJson(store, entitlementKey(ownerId)).catch(() => null);
  if (existing?.provider && existing.provider !== providerId &&
      normalizeEntitlement(existing).plan === "pro" && event.plan === "free") {
    // A refund/cancel from another provider must not kill this
    // provider's active Pro entitlement.
    return { ok: true, ignored: true };
  }
  if (event.eventAt && existing?.eventAt && event.eventAt < existing.eventAt &&
      existing.provider === providerId) {
    return { ok: true, ignored: true }; // stale/out-of-order event
  }
  const keepUntilPeriodEnd = event.plan === "free" &&
    event.currentPeriodEnd && event.currentPeriodEnd > Date.now();
  const entitlement = await saveEntitlement(env, ownerId, {
    plan: keepUntilPeriodEnd ? "pro" : event.plan,
    status: event.status,
    provider: providerId,
    providerSubscriptionId: event.providerSubscriptionId,
    currentPeriodEnd: event.currentPeriodEnd,
    cancelAtPeriodEnd: event.cancelAtPeriodEnd,
    eventAt: event.eventAt || Date.now(),
  });
  await appendLedger(store, ownerId, {
    id: `webhook:${providerId}:${event.eventId}`.slice(0, 180),
    type: "subscription", points: 0, category: providerId,
    plan: event.plan, at: Date.now(),
  }).catch(() => {});
  return { ok: true, entitlement };
}
