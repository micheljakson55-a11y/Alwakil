import test from "node:test";
import assert from "node:assert/strict";
import {
  approvedScheduleActions, createSchedule, listNotifications,
  listSchedules, nextOccurrence, runDueSchedules, transitionSchedule,
  zonedTimeToUtc,
} from "../functions/_schedules.js";
import { onRequest as schedulesApi } from "../functions/api/schedules.js";
import { onRequest as healthApi } from "../functions/api/health.js";
import { ownerHealthSummary, recordProviderOutcome } from "../functions/_health.js";
import { executeTool, toolRegistry } from "../functions/_tools/index.js";
import { classifyRequest } from "../functions/_agent/unified.js";
import { newSessionPayload, signSessionToken } from "../functions/_security/session.js";
import {
  nextScheduleOccurrence, processDueSchedules, runTick,
} from "../tasks-worker/src/index.js";

const GID = "guest-test-1234";
function mockKv() {
  const store = new Map();
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
    async list({ prefix = "", limit = 1000 } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix))
        .slice(0, limit).map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}
const envWith = (kv, extra = {}) => ({ FATEEN_KV: kv, ...extra });

test("timezone: Asia/Riyadh wall time converts to UTC", () => {
  const utc = zonedTimeToUtc(
    { year: 2026, month: 12, day: 25, hour: 9, minute: 0, second: 0 },
    "Asia/Riyadh");
  assert.equal(utc.toISOString(), "2026-12-25T06:00:00.000Z");
});

test("recurrence: daily/weekly/monthly preserve wall time and anchor day", () => {
  const daily = { recurrence: "daily", timezone: "America/New_York",
    localDateTime: "2026-03-07T09:00:00", nextRunAt: "2026-03-07T14:00:00.000Z" };
  // DST starts 2026-03-08 in New York: 09:00 EDT = 13:00Z.
  assert.equal(nextOccurrence(daily, Date.parse("2026-03-07T14:00:00Z"))
    .toISOString(), "2026-03-08T13:00:00.000Z");
  const weekly = { recurrence: "weekly", timezone: "Asia/Riyadh",
    localDateTime: "2026-12-25T09:00:00", weekdays: [5],
    nextRunAt: "2026-12-25T06:00:00.000Z" };
  assert.equal(nextOccurrence(weekly, Date.parse("2026-12-25T06:00:00Z"))
    .toISOString(), "2027-01-01T06:00:00.000Z");
  const monthly = { recurrence: "monthly", timezone: "Asia/Riyadh",
    localDateTime: "2026-01-31T09:00:00",
    nextRunAt: "2026-01-31T06:00:00.000Z" };
  const feb = nextOccurrence(monthly, Date.parse("2026-01-31T06:00:00Z"));
  assert.equal(feb.toISOString(), "2026-02-28T06:00:00.000Z");
  assert.equal(nextOccurrence(monthly, feb.getTime()).toISOString(),
    "2026-03-31T06:00:00.000Z");
  // Worker duplicate logic agrees.
  assert.equal(nextScheduleOccurrence(monthly, feb.getTime()).toISOString(),
    "2026-03-31T06:00:00.000Z");
});

test("schedules: create/list/pause/resume/cancel with validation", async () => {
  const kv = mockKv();
  const env = envWith(kv);
  const now = Date.parse("2026-12-24T12:00:00Z");
  const { schedule } = await createSchedule(env, GID, {
    kind: "reminder", title: "مراجعة اليوم", message: "راجع خطتك",
    localDateTime: "2026-12-25T09:00", timezone: "Asia/Riyadh",
    recurrence: "daily",
  }, { now });
  assert.equal(schedule.nextRunAt, "2026-12-25T06:00:00.000Z");
  assert.equal((await listSchedules(env, GID)).length, 1);
  assert.equal((await transitionSchedule(env, GID, schedule.id, "pause")).status,
    "paused");
  assert.equal((await transitionSchedule(env, GID, schedule.id, "resume")).status,
    "active");
  assert.equal((await transitionSchedule(env, GID, schedule.id, "cancel")).status,
    "cancelled");
  await assert.rejects(() => createSchedule(env, GID, {
    title: "x", localDateTime: "2026-12-25T09:00", timezone: "Nope/Zone",
  }, { now }), /IANA/);
  await assert.rejects(() => createSchedule(env, GID, {
    title: "secret api_key=abcdefghijklmnop",
    localDateTime: "2026-12-25T09:00",
  }, { now }), /credential/);
});

test("run due: reminder notification and recurring task are idempotent", async () => {
  const kv = mockKv();
  const env = envWith(kv);
  const now = Date.parse("2026-12-24T11:00:00Z");
  await createSchedule(env, GID, {
    id: "rem-1", kind: "reminder", title: "تذكير",
    localDateTime: "2026-12-24T15:00", timezone: "Asia/Riyadh",
  }, { now });
  await createSchedule(env, GID, {
    id: "task-1", kind: "task", title: "ملخص صباحي",
    prompt: "لخص أهم أخبار اليوم", localDateTime: "2026-12-24T15:00",
    timezone: "Asia/Riyadh", recurrence: "daily",
  }, { now });
  const due = Date.parse("2026-12-24T12:00:01Z");
  const fired = await runDueSchedules(env, GID, { now: due });
  assert.equal(fired.length, 2);
  assert.equal((await listNotifications(env, GID)).length, 2);
  const tasks = [...kv.store.keys()].filter((k) => k.startsWith("task:"));
  assert.equal(tasks.length, 1);
  // Second run at the same instant fires nothing again.
  assert.equal((await runDueSchedules(env, GID, { now: due })).length, 0);
  const schedules = await listSchedules(env, GID);
  assert.equal(schedules.find((s) => s.id === "rem-1").status, "completed");
  assert.equal(schedules.find((s) => s.id === "task-1").nextRunAt,
    "2026-12-25T12:00:00.000Z");
});

test("explicit-request gate: create/cancel only when user asked", async () => {
  assert.deepEqual(approvedScheduleActions("ذكرني غداً الساعة ٩"), ["create"]);
  assert.deepEqual(approvedScheduleActions("remind me every morning"), ["create"]);
  assert.deepEqual(approvedScheduleActions("ألغِ التذكير اليومي"), ["cancel", "create"]);
  assert.deepEqual(approvedScheduleActions("لا تذكرني بشيء"), []);
  assert.deepEqual(approvedScheduleActions("نظم يومي"), []);
  // Schedule intent routes direct, not as an immediate background task.
  assert.equal(classifyRequest("كل يوم لخص لي الأخبار").mode, "direct");

  const kv = mockKv();
  const env = envWith(kv);
  await assert.rejects(() => executeTool(toolRegistry, {
    name: "schedule_create", env,
    args: { title: "تذكير", localDateTime: "2027-01-01T09:00" },
  }), /explicit/);
  const result = await executeTool(toolRegistry, {
    name: "schedule_create", env,
    args: { title: "تذكير", localDateTime: "2027-01-01T09:00" },
    scheduleContext: { ownerId: GID, approvedActions: ["create"],
      timezone: "Asia/Riyadh" },
  });
  assert.equal(result.scheduled, true);
  assert.equal(result.schedule.timezone, "Asia/Riyadh");
});

test("schedules API: bound session required, create + list works", async () => {
  const kv = mockKv();
  const secret = "test-session-secret-0123456789";
  const env = envWith(kv, { SESSION_SECRET: secret });
  const anon = await schedulesApi({
    request: new Request("https://alwakil.pages.dev/api/schedules"),
    env,
  });
  assert.equal(anon.status, 401);
  const token = await signSessionToken(secret,
    newSessionPayload(Date.now(), { gid: GID }));
  const headers = { "Content-Type": "application/json",
    Origin: "https://alwakil.pages.dev",
    Cookie: `fateen_sid=${token}` };
  const created = await schedulesApi({
    request: new Request("https://alwakil.pages.dev/api/schedules", {
      method: "POST", headers,
      body: JSON.stringify({ action: "create", kind: "reminder",
        title: "اختبار", localDateTime: "2027-01-01T09:00",
        timezone: "Asia/Riyadh" }),
    }),
    env,
  });
  assert.equal(created.status, 201);
  const listed = await schedulesApi({
    request: new Request("https://alwakil.pages.dev/api/schedules",
      { headers }),
    env,
  });
  const data = await listed.json();
  assert.equal(data.schedules.length, 1);
  assert.equal(data.timezone, "Asia/Riyadh");
});

test("worker: due schedules fire and task completion notifies", async () => {
  const kv = mockKv();
  const now = Date.parse("2026-12-24T12:00:00Z");
  await kv.put(`schedule:${GID}:rem-9`, JSON.stringify({
    id: "rem-9", userId: GID, kind: "reminder", title: "تذكير عامل",
    prompt: "انتبه", status: "active", recurrence: "once",
    timezone: "Asia/Riyadh", localDateTime: "2026-12-24T15:00:00",
    nextRunAt: "2026-12-24T12:00:00.000Z", runCount: 0,
  }));
  const fired = await processDueSchedules(kv, now);
  assert.equal(fired.length, 1);
  assert.ok([...kv.store.keys()].some((k) => k.startsWith("notification:")));

  await kv.put(`task:${GID}:t-done`, JSON.stringify({
    id: "t-done", userId: GID, title: "مهمة", prompt: "اعمل",
    status: "pending",
    steps: [{ id: "step-1", label: "اعمل", status: "pending" }],
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  }));
  const summary = await runTick({
    kv, now,
    fetchImpl: async () => new Response(JSON.stringify({ text: "تم" }),
      { headers: { "Content-Type": "application/json" } }),
  });
  assert.equal(summary.outcomes[0].outcome, "completed");
  const notifications = [...kv.store.entries()]
    .filter(([k]) => k.startsWith("notification:"))
    .map(([, v]) => JSON.parse(v));
  assert.ok(notifications.some((n) => n.kind === "task_completed"));
});

test("owner health: dormant without token, aggregates with token", async () => {
  const kv = mockKv();
  const env = envWith(kv, { GEMINI_API_KEY: "configured-for-test" });
  const pub = await healthApi({
    request: new Request("https://alwakil.pages.dev/api/health"), env,
  });
  assert.equal(pub.status, 200);
  assert.deepEqual(await pub.json(), { ok: true, service: "fteen" });
  const dormant = await healthApi({
    request: new Request("https://alwakil.pages.dev/api/health", {
      headers: { "x-fateen-owner-token": "presented-but-unconfigured-token" },
    }), env,
  });
  assert.equal(dormant.status, 503);
  assert.equal((await dormant.json()).error.code,
    "owner_dashboard_not_configured");

  await recordProviderOutcome(env, { provider: "gemini", outcome: "ok",
    latency_ms: 1200 }, { sampleOkRate: 1 });
  await recordProviderOutcome(env, { provider: "gemini", outcome: "error",
    error_code: "provider_quota_exceeded", latency_ms: 300 });
  await kv.put(`feedback:${GID}:f1`, JSON.stringify({
    id: "f1", category: "bug", lang: "ar", message: "زر لا يعمل",
    createdAt: new Date().toISOString(),
  }));
  const summary = await ownerHealthSummary(env);
  const gemini = summary.providers.find((p) => p.provider === "gemini");
  assert.equal(gemini.configured, true);
  assert.equal(gemini.today.ok, 1);
  assert.equal(gemini.today.error, 1);
  assert.equal(summary.feedback.recent[0].message, "زر لا يعمل");
  assert.ok(summary.warnings.includes("owner_dashboard_token_missing"));

  const token = "owner-token-for-tests-0123456789";
  const authedEnv = { ...env, OWNER_DASHBOARD_TOKEN: token };
  const denied = await healthApi({
    request: new Request("https://alwakil.pages.dev/api/health", {
      headers: { "x-fateen-owner-token": "wrong-owner-token-0123456789abcd" },
    }),
    env: authedEnv,
  });
  assert.equal(denied.status, 401);
  const allowed = await healthApi({
    request: new Request("https://alwakil.pages.dev/api/health", {
      headers: { "x-fateen-owner-token": token },
    }),
    env: authedEnv,
  });
  assert.equal(allowed.status, 200);
});
