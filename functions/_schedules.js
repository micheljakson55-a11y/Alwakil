// Scheduling, reminders, recurring background tasks, and in-app
// notifications. Storage is the existing FATEEN_KV namespace:
//
//   schedule:{gid}:{id}       schedule record
//   schedule-index:{gid}      newest-first ids
//   notification:{gid}:{id}   in-app notification (90-day TTL)
//   notification-index:{gid}  newest-first ids
//
// A due occurrence is claimed by advancing/completing the schedule
// before creating its deterministic task/notification. KV has no CAS,
// so two simultaneous runners can both observe the same occurrence;
// deterministic occurrence ids make the visible result idempotent.
// This is not Web Push: notifications are delivered in-app (and via
// the browser Notification API only while the app can run / on
// reopen, when the user granted permission).

import {
  DbError, containsSecret, createTask, isValidGuestId, requireKv,
} from "./_db.js";
import {
  estimatePoints, reservePoints, settlePoints,
} from "./_billing/subscriptions.js";

export const DEFAULT_TIMEZONE = "Asia/Riyadh";
export const SCHEDULE_LIMITS = Object.freeze({
  maxPerUser: 100,
  maxActivePerUser: 50,
  maxTitleChars: 160,
  maxPromptChars: 2000,
  maxNotificationsPerUser: 100,
});
const KINDS = new Set(["reminder", "task"]);
const RECURRENCES = new Set(["once", "daily", "weekly", "monthly"]);
const STATUSES = new Set(["active", "paused", "completed", "cancelled"]);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const validation = (message) => new DbError(400, "invalid_request", message);
const notFound = () => new DbError(404, "not_found", "Schedule was not found.");
const nowIso = () => new Date().toISOString();
const newId = () => globalThis.crypto?.randomUUID
  ? globalThis.crypto.randomUUID()
  : `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

export const scheduleKey = (gid, id) => `schedule:${gid}:${id}`;
export const scheduleIndexKey = (gid) => `schedule-index:${gid}`;
export const notificationKey = (gid, id) => `notification:${gid}:${id}`;
export const notificationIndexKey = (gid) => `notification-index:${gid}`;

async function kvGetJson(kv, key) {
  const raw = await kv.get(key);
  if (raw == null) return null;
  if (typeof raw === "object") return raw;
  try { return JSON.parse(raw); } catch { return null; }
}
const kvPutJson = (kv, key, value, options) =>
  kv.put(key, JSON.stringify(value), options);

async function readIndex(kv, key) {
  const list = await kvGetJson(kv, key);
  return Array.isArray(list) ? list.filter((id) => typeof id === "string") : [];
}
async function indexAdd(kv, indexKey, id, cap, recordKeyFor) {
  const ids = [id, ...(await readIndex(kv, indexKey)).filter((x) => x !== id)];
  const kept = ids.slice(0, cap);
  await kvPutJson(kv, indexKey, kept);
  for (const pruned of ids.slice(cap)) {
    await kv.delete(recordKeyFor(pruned)).catch(() => {});
  }
}
async function listByIndex(kv, indexKey, recordKeyFor, limit) {
  const ids = await readIndex(kv, indexKey);
  const out = [];
  for (let i = 0; i < ids.length && out.length < limit; i += 32) {
    const chunk = await Promise.all(ids.slice(i, i + 32)
      .map((id) => kvGetJson(kv, recordKeyFor(id))));
    for (const record of chunk) {
      if (record && out.length < limit) out.push(record);
    }
  }
  return out;
}

function requireOwner(gid) {
  if (!isValidGuestId(gid)) throw validation('"guestId" is invalid.');
  return gid;
}
function requireId(value, field = "id") {
  if (typeof value !== "string" || !ID_RE.test(value)) {
    throw validation(`"${field}" must be a valid id.`);
  }
  return value;
}
function cleanText(value, field, max, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw validation(`"${field}" is required.`);
    return "";
  }
  if (typeof value !== "string") throw validation(`"${field}" must be a string.`);
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ").trim();
  if (required && text.length < 2) throw validation(`"${field}" is too short.`);
  if (text.length > max) throw validation(`"${field}" is too long (max ${max} characters).`);
  if (text && containsSecret(text)) {
    throw new DbError(400, "secret_detected",
      "That looks like it contains a credential. Secrets are never stored in schedules.");
  }
  return text;
}

// ------------------------------------------------------------ timezone
export function isValidTimezone(value) {
  if (typeof value !== "string" || value.length > 80) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
    return true;
  } catch { return false; }
}
export function cleanTimezone(value, fallback = DEFAULT_TIMEZONE) {
  const tz = value === undefined || value === null || value === ""
    ? fallback : value;
  if (!isValidTimezone(tz)) {
    throw validation('"timezone" must be a valid IANA timezone, e.g. "Asia/Riyadh".');
  }
  return tz;
}

const partsFormatterCache = new Map();
function partsInTimezone(date, timezone) {
  let fmt = partsFormatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      weekday: "short",
    });
    partsFormatterCache.set(timezone, fmt);
  }
  const parts = {};
  for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(parts.year), month: Number(parts.month),
    day: Number(parts.day), hour: Number(parts.hour) % 24,
    minute: Number(parts.minute), second: Number(parts.second),
    weekday: weekdays[parts.weekday] ?? 0,
  };
}

// Convert a wall-clock time in an IANA timezone to a UTC instant.
// Iterating the offset handles DST; a nonexistent wall time (spring
// gap) resolves to the first instant after the gap, and an ambiguous
// wall time (autumn fold) to its first occurrence.
export function zonedTimeToUtc(local, timezone) {
  const target = Date.UTC(local.year, local.month - 1, local.day,
    local.hour, local.minute, local.second || 0);
  let guess = target;
  for (let i = 0; i < 4; i++) {
    const p = partsInTimezone(new Date(guess), timezone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const next = guess + (target - asUtc);
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

export function parseLocalDateTime(value) {
  if (typeof value !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/
    .exec(value.trim());
  if (!m) return null;
  const local = {
    year: +m[1], month: +m[2], day: +m[3],
    hour: +m[4], minute: +m[5], second: +(m[6] || 0),
  };
  const probe = new Date(Date.UTC(local.year, local.month - 1, local.day,
    local.hour, local.minute, local.second));
  if (probe.getUTCFullYear() !== local.year ||
      probe.getUTCMonth() !== local.month - 1 ||
      probe.getUTCDate() !== local.day ||
      local.hour > 23 || local.minute > 59 || local.second > 59) return null;
  return local;
}

function addLocalDays(local, days) {
  const d = new Date(Date.UTC(local.year, local.month - 1, local.day + days,
    local.hour, local.minute, local.second || 0));
  return {
    year: d.getUTCFullYear(), month: d.getUTCMonth() + 1,
    day: d.getUTCDate(), hour: local.hour, minute: local.minute,
    second: local.second || 0,
  };
}
function addLocalMonths(local, months, anchorDay) {
  const base = new Date(Date.UTC(local.year, local.month - 1 + months, 1));
  const year = base.getUTCFullYear(), month = base.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    year, month, day: Math.min(anchorDay, lastDay),
    hour: local.hour, minute: local.minute, second: local.second || 0,
  };
}

// Next occurrence strictly after `afterMs`, preserving wall-clock time
// in the schedule timezone. Returns a Date or null for "once".
export function nextOccurrence(schedule, afterMs) {
  const recurrence = schedule?.recurrence || "once";
  if (recurrence === "once") return null;
  const timezone = cleanTimezone(schedule.timezone);
  const anchor = parseLocalDateTime(schedule.localDateTime) ||
    partsInTimezone(new Date(schedule.nextRunAt || afterMs), timezone);
  const interval = Math.min(30, Math.max(1,
    Math.floor(Number(schedule.interval) || 1)));
  let local = partsInTimezone(new Date(afterMs), timezone);
  local = { ...local, hour: anchor.hour, minute: anchor.minute,
    second: anchor.second || 0 };

  if (recurrence === "daily") {
    // Phase from the anchor date so interval>1 survives missed runs.
    const dayMs = 86_400_000;
    const anchorDay = Date.UTC(anchor.year, anchor.month - 1, anchor.day);
    let thisDay = Date.UTC(local.year, local.month - 1, local.day);
    const offset = ((Math.round((thisDay - anchorDay) / dayMs) % interval) + interval) % interval;
    if (offset) { local = addLocalDays(local, interval - offset); thisDay += (interval - offset) * dayMs; }
    let candidate = zonedTimeToUtc(local, timezone);
    while (candidate.getTime() <= afterMs) {
      local = addLocalDays(local, interval);
      candidate = zonedTimeToUtc(local, timezone);
    }
    return candidate;
  }
  if (recurrence === "weekly") {
    const weekdays = Array.isArray(schedule.weekdays) && schedule.weekdays.length
      ? [...new Set(schedule.weekdays.filter((d) =>
          Number.isInteger(d) && d >= 0 && d <= 6))]
      : [partsInTimezone(new Date(schedule.nextRunAt || afterMs), timezone).weekday];
    for (let add = 0; add < 370; add++) {
      const day = addLocalDays(local, add);
      const weekday = new Date(Date.UTC(day.year, day.month - 1, day.day))
        .getUTCDay();
      if (!weekdays.includes(weekday)) continue;
      // Interval counts whole weeks from the anchor week.
      const anchorDay = addLocalDays(anchor, 0);
      const anchorWeek = Date.UTC(anchorDay.year, anchorDay.month - 1,
        anchorDay.day) / 86_400_000;
      const thisWeek = Date.UTC(day.year, day.month - 1, day.day) / 86_400_000;
      const weeks = Math.floor((thisWeek - anchorWeek) / 7);
      if (interval > 1 && ((weeks % interval) + interval) % interval !== 0) continue;
      const candidate = zonedTimeToUtc(day, timezone);
      if (candidate.getTime() > afterMs) return candidate;
    }
    return null;
  }
  if (recurrence === "monthly") {
    const anchorDay = anchor.day;
    const monthDiff = (local.year - anchor.year) * 12 + (local.month - anchor.month);
    const mOffset = ((monthDiff % interval) + interval) % interval;
    const startLocal = mOffset ? addLocalMonths(local, interval - mOffset, anchorDay) : local;
    let cursor = { ...startLocal, day: Math.min(anchorDay,
      new Date(Date.UTC(startLocal.year, startLocal.month, 0)).getUTCDate()) };
    for (let i = 0; i < 48; i++) {
      const candidate = zonedTimeToUtc(cursor, timezone);
      if (candidate.getTime() > afterMs) return candidate;
      cursor = addLocalMonths(cursor, interval, anchorDay);
    }
    return null;
  }
  return null;
}

function cleanScheduleInput(input = {}, { now = Date.now() } = {}) {
  const kind = input.kind === undefined ? "reminder" : input.kind;
  if (!KINDS.has(kind)) throw validation('"kind" must be "reminder" or "task".');
  const recurrence = input.recurrence === undefined ? "once" : input.recurrence;
  if (!RECURRENCES.has(recurrence)) {
    throw validation('"recurrence" must be "once", "daily", "weekly" or "monthly".');
  }
  const timezone = cleanTimezone(input.timezone);
  const title = cleanText(input.title, "title",
    SCHEDULE_LIMITS.maxTitleChars, { required: true });
  const prompt = cleanText(input.prompt ?? input.message ?? input.text,
    kind === "task" ? "prompt" : "message",
    SCHEDULE_LIMITS.maxPromptChars, { required: kind === "task" }) || title;
  const interval = input.interval === undefined ? 1 : Number(input.interval);
  if (!Number.isInteger(interval) || interval < 1 || interval > 30) {
    throw validation('"interval" must be an integer from 1 to 30.');
  }
  let weekdays = null;
  if (input.weekdays !== undefined && input.weekdays !== null) {
    if (!Array.isArray(input.weekdays) || !input.weekdays.length ||
        input.weekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
      throw validation('"weekdays" must be an array of integers 0 (Sunday) to 6.');
    }
    weekdays = [...new Set(input.weekdays)].sort();
  }

  let local = parseLocalDateTime(input.localDateTime);
  let runAt = null;
  if (local) {
    runAt = zonedTimeToUtc(local, timezone);
  } else if (typeof input.runAt === "string" && input.runAt.trim()) {
    runAt = new Date(input.runAt);
    if (Number.isNaN(runAt.getTime())) {
      throw validation('"runAt" must be a valid ISO date-time.');
    }
    local = partsInTimezone(runAt, timezone);
  } else {
    throw validation('Provide "localDateTime" (YYYY-MM-DDTHH:mm) or "runAt" (ISO).');
  }
  if (runAt.getTime() < now - 5 * 60_000) {
    throw validation("That time is in the past. Choose a future time.");
  }
  if (runAt.getTime() > now + 366 * 86_400_000) {
    throw validation("Schedules can be at most one year ahead.");
  }
  // A recurring schedule whose first time just passed starts at the
  // next occurrence instead of firing immediately on creation.
  const draft = {
    recurrence, timezone, interval, weekdays,
    localDateTime: formatLocal(local), nextRunAt: runAt.toISOString(),
  };
  if (recurrence !== "once" && runAt.getTime() <= now) {
    const next = nextOccurrence(draft, now);
    if (next) runAt = next;
  }
  if (recurrence === "weekly" && !weekdays) {
    weekdays = [partsInTimezone(runAt, timezone).weekday];
  }
  return {
    kind, recurrence, timezone, title, prompt, interval, weekdays,
    localDateTime: formatLocal(local),
    nextRunAt: runAt.toISOString(),
  };
}
function formatLocal(local) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${local.year}-${pad(local.month)}-${pad(local.day)}T` +
    `${pad(local.hour)}:${pad(local.minute)}:${pad(local.second || 0)}`;
}

export function toPublicSchedule(schedule) {
  if (!schedule || typeof schedule !== "object") return schedule;
  const { userId, guestId, lease, ...pub } = schedule;
  return pub;
}
export function toPublicNotification(notification) {
  if (!notification || typeof notification !== "object") return notification;
  const { userId, guestId, ...pub } = notification;
  return pub;
}

export async function createSchedule(env, gid, input = {}, { now = Date.now() } = {}) {
  const kv = requireKv(env);
  requireOwner(gid);
  const clean = cleanScheduleInput(input, { now });
  const clientRequestId = input.clientRequestId !== undefined
    ? requireId(input.clientRequestId, "clientRequestId") : null;
  const id = input.id !== undefined ? requireId(input.id)
    : clientRequestId || newId();
  const existing = await kvGetJson(kv, scheduleKey(gid, id));
  if (existing) return { schedule: existing, deduped: true };
  const all = await listSchedules(env, gid, { limit: SCHEDULE_LIMITS.maxPerUser });
  if (all.filter((s) => s.status === "active").length >=
      SCHEDULE_LIMITS.maxActivePerUser) {
    throw new DbError(429, "schedule_limit_reached",
      `You can have at most ${SCHEDULE_LIMITS.maxActivePerUser} active schedules. Pause or cancel one first.`);
  }
  const ts = new Date(now).toISOString();
  const schedule = {
    id, userId: gid, ...clean, status: "active",
    runCount: 0, lastRunAt: null, lastTaskId: null,
    ...(clientRequestId ? { clientRequestId } : {}),
    createdAt: ts, updatedAt: ts,
  };
  await kvPutJson(kv, scheduleKey(gid, id), schedule);
  await indexAdd(kv, scheduleIndexKey(gid), id,
    SCHEDULE_LIMITS.maxPerUser, (x) => scheduleKey(gid, x));
  return { schedule, deduped: false };
}

export async function listSchedules(env, gid, { limit = 50, status } = {}) {
  const kv = requireKv(env);
  requireOwner(gid);
  if (status !== undefined && status !== null && status !== "" &&
      !STATUSES.has(status)) {
    throw validation(`"status" must be one of: ${[...STATUSES].join(", ")}.`);
  }
  const cap = Math.min(SCHEDULE_LIMITS.maxPerUser,
    Math.max(1, Math.floor(Number(limit) || 50)));
  const schedules = await listByIndex(kv, scheduleIndexKey(gid),
    (id) => scheduleKey(gid, id), SCHEDULE_LIMITS.maxPerUser);
  return schedules
    .filter((s) => !status || s.status === status)
    .sort((a, b) => String(a.nextRunAt || "").localeCompare(String(b.nextRunAt || "")))
    .slice(0, cap);
}

export async function getSchedule(env, gid, id) {
  const kv = requireKv(env);
  requireOwner(gid);
  requireId(id);
  return kvGetJson(kv, scheduleKey(gid, id));
}

export async function transitionSchedule(env, gid, id, action) {
  const kv = requireKv(env);
  const current = await getSchedule(env, gid, id);
  if (!current) throw notFound();
  let next;
  if (action === "pause") {
    if (current.status !== "active") {
      throw new DbError(409, "invalid_transition",
        `Cannot pause a schedule that is "${current.status}".`);
    }
    next = { ...current, status: "paused" };
  } else if (action === "resume") {
    if (current.status !== "paused") {
      throw new DbError(409, "invalid_transition",
        `Cannot resume a schedule that is "${current.status}".`);
    }
    next = { ...current, status: "active" };
    if (Date.parse(next.nextRunAt) <= Date.now()) {
      const upcoming = nextOccurrence(next, Date.now());
      if (upcoming) next.nextRunAt = upcoming.toISOString();
      else if (next.recurrence === "once") {
        // Missed while paused: fire on the next due check rather
        // than silently dropping the reminder.
        next.nextRunAt = new Date().toISOString();
      }
    }
  } else if (action === "cancel") {
    if (["completed", "cancelled"].includes(current.status)) {
      throw new DbError(409, "invalid_transition",
        `Cannot cancel a schedule that is "${current.status}".`);
    }
    next = { ...current, status: "cancelled", cancelledAt: nowIso(),
      nextRunAt: null }; /* cancelled has no next run (Hark #78) */
  } else {
    throw validation('"action" must be "pause", "resume" or "cancel".');
  }
  next.updatedAt = nowIso();
  await kvPutJson(kv, scheduleKey(gid, id), next);
  return next;
}

export async function createNotification(env, gid, input = {}) {
  const kv = requireKv(env);
  requireOwner(gid);
  const id = input.id !== undefined ? requireId(input.id) : newId();
  const existing = await kvGetJson(kv, notificationKey(gid, id));
  if (existing) return { notification: existing, deduped: true };
  const notification = {
    id, userId: gid,
    kind: ["reminder", "task_completed", "task_failed", "schedule"]
      .includes(input.kind) ? input.kind : "schedule",
    title: cleanText(input.title, "title", SCHEDULE_LIMITS.maxTitleChars,
      { required: true }),
    body: cleanText(input.body, "body", 1000),
    ...(input.scheduleId ? { scheduleId: requireId(input.scheduleId, "scheduleId") } : {}),
    ...(input.taskId ? { taskId: requireId(input.taskId, "taskId") } : {}),
    readAt: null,
    createdAt: input.createdAt || nowIso(),
  };
  await kvPutJson(kv, notificationKey(gid, id), notification,
    { expirationTtl: 90 * 24 * 60 * 60 });
  await indexAdd(kv, notificationIndexKey(gid), id,
    SCHEDULE_LIMITS.maxNotificationsPerUser,
    (x) => notificationKey(gid, x));
  return { notification, deduped: false };
}

export async function listNotifications(env, gid, { limit = 50 } = {}) {
  const kv = requireKv(env);
  requireOwner(gid);
  const cap = Math.min(SCHEDULE_LIMITS.maxNotificationsPerUser,
    Math.max(1, Math.floor(Number(limit) || 50)));
  const items = await listByIndex(kv, notificationIndexKey(gid),
    (id) => notificationKey(gid, id),
    SCHEDULE_LIMITS.maxNotificationsPerUser);
  return items.sort((a, b) =>
    String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, cap);
}

export async function markNotificationRead(env, gid, id) {
  const kv = requireKv(env);
  requireOwner(gid);
  requireId(id);
  const current = await kvGetJson(kv, notificationKey(gid, id));
  if (!current) throw new DbError(404, "not_found", "Notification was not found.");
  if (current.readAt) return current;
  const next = { ...current, readAt: nowIso() };
  await kvPutJson(kv, notificationKey(gid, id), next,
    { expirationTtl: 90 * 24 * 60 * 60 });
  return next;
}

export async function markAllNotificationsRead(env, gid) {
  const items = await listNotifications(env, gid,
    { limit: SCHEDULE_LIMITS.maxNotificationsPerUser });
  let changed = 0;
  for (const item of items) {
    if (!item.readAt) { await markNotificationRead(env, gid, item.id); changed++; }
  }
  return changed;
}

// Run every due occurrence for one owner. Returns what actually fired
// so the app can surface it immediately; the tasks worker performs
// the same transition for owners who are away (see tasks-worker).
export async function runDueSchedules(env, gid, { now = Date.now(), max = 10 } = {}) {
  const kv = requireKv(env);
  requireOwner(gid);
  const schedules = await listSchedules(env, gid,
    { limit: SCHEDULE_LIMITS.maxPerUser, status: "active" });
  const fired = [];
  for (const schedule of schedules) {
    if (fired.length >= max) break;
    const dueMs = Date.parse(schedule.nextRunAt || "");
    if (!Number.isFinite(dueMs) || dueMs > now) continue;
    const occurrenceId = `${schedule.id}-${Math.floor(dueMs / 1000)}`;
    const upcoming = nextOccurrence(schedule, Math.max(now, dueMs));
    const advanced = {
      ...schedule,
      status: upcoming ? "active" : "completed",
      nextRunAt: upcoming ? upcoming.toISOString() : null,
      lastRunAt: new Date(dueMs).toISOString(),
      runCount: (Number(schedule.runCount) || 0) + 1,
      updatedAt: new Date(now).toISOString(),
    };
    // Advance first: a crash after this point loses at most this
    // occurrence's side effect, never loops firing it forever.
    await kvPutJson(kv, scheduleKey(gid, schedule.id), advanced);

    let task = null;
    let pointsExhausted = false;
    if (schedule.kind === "task") {
      // Each scheduled run is charged like any long task, once per
      // occurrence (chargeId makes a re-run of run_due idempotent).
      // Reminders are free. No points -> no task, honest notice.
      const estimate = estimatePoints({ text: schedule.prompt || "" });
      const points = Math.max(10, estimate.points);
      const reserved = await reservePoints(env,
        { ownerId: `guest:${gid}`, guestId: gid, accountId: "" }, {
        points, chargeId: `sched-${occurrenceId}`, category: "long", dedupeSettled: true,
      });
      if (!reserved.ok) {
        pointsExhausted = true;
      } else {
        try {
          task = await createTask(env, gid, {
        id: `sched-${occurrenceId}`.slice(0, 128),
        title: schedule.title,
        prompt: schedule.prompt,
        background: true,
        conversationId: "main",
            metadata: { scheduleId: schedule.id, occurrenceAt: advanced.lastRunAt },
          });
        } catch (err) {
          if (reserved.reservation) await settlePoints(env, reserved.reservation, 0);
          throw err;
        }
        if (reserved.reservation) {
          await settlePoints(env, reserved.reservation, points);
        }
        if (!task.deduped) {
          try { await env.TASK_QUEUE?.send({ taskId: task.id, guestId: gid }); }
          catch { /* cron backstop picks it up */ }
        }
        advanced.lastTaskId = task.id;
        await kvPutJson(kv, scheduleKey(gid, schedule.id), advanced);
      }
    }
    const { notification } = await createNotification(env, gid, {
      id: `notif-${occurrenceId}`.slice(0, 128),
      kind: schedule.kind === "task" ? "schedule" : "reminder",
      title: schedule.title,
      body: pointsExhausted
        ? "لم تُنفَّذ المهمة المجدولة: نقاط فطين غير كافية لهذه الفترة."
        : schedule.kind === "task"
          ? "بدأت المهمة المجدولة في الخلفية."
          : schedule.prompt,
      scheduleId: schedule.id,
      ...(task ? { taskId: task.id } : {}),
      createdAt: new Date(now).toISOString(),
    });
    fired.push({
      schedule: toPublicSchedule(advanced),
      notification: toPublicNotification(notification),
      ...(task ? { taskId: task.id } : {}),
    });
  }
  return fired;
}

// Explicit-request gate for agent schedule tools, mirroring the
// Google connector gate: the model may only create/cancel when the
// user's own latest request clearly asked for scheduling/reminding
// (or cancelling one). Negations close the gate.
const SCHEDULE_CREATE_SIGNAL =
  /\b(?:remind me|reminder|schedule|scheduled|every (?:day|morning|evening|week|month)|daily|weekly|monthly|tomorrow at|next (?:week|month))\b|ذكّرني|ذكرني|تذكير|جدول|جدولة|مجدول|كل (?:يوم|صباح|مساء|أسبوع|اسبوع|شهر)|يومياً|يوميا|أسبوعياً|اسبوعيا|شهرياً|شهريا|غداً الساعة|غدا الساعة|بكرة الساعة/i;
const SCHEDULE_CANCEL_SIGNAL =
  /\b(?:cancel|stop|delete|remove|pause)\b[^.\n]{0,60}\b(?:reminder|schedule|scheduled)\b|(?:ألغِ|الغ|ألغي|اوقف|أوقف|احذف|عطّل|عطل)[^.\n]{0,60}(?:تذكير|جدولة|المجدول|المجدولة)/i;
const SCHEDULE_NEGATION =
  /\b(?:don'?t|do not|never|without)\b[^.\n]{0,40}\b(?:remind|schedule)\b|(?:لا|بدون)\s*(?:تذكّرني|تذكرني|تجدول|جدولة)/i;

export function approvedScheduleActions(text) {
  const value = String(text || "").slice(0, 20_000);
  if (!value.trim() || SCHEDULE_NEGATION.test(value)) return [];
  const actions = [];
  if (SCHEDULE_CANCEL_SIGNAL.test(value)) actions.push("cancel");
  if (SCHEDULE_CREATE_SIGNAL.test(value)) actions.push("create");
  return actions;
}

export function normalizeScheduleContext(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!isValidGuestId(value.ownerId)) return null;
  const actions = Array.isArray(value.approvedActions)
    ? [...new Set(value.approvedActions.filter((a) =>
        a === "create" || a === "cancel"))] : [];
  if (!actions.length) return null;
  const timezone = isValidTimezone(value.timezone)
    ? value.timezone : DEFAULT_TIMEZONE;
  return Object.freeze({
    ownerId: value.ownerId,
    approvedActions: Object.freeze(actions),
    timezone,
  });
}
