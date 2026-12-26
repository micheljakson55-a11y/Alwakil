import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isExplicitReminderRequest, parseReminderRequest,
  reminderRequestFromMessages, REMINDER_PLAIN_BLOCK, tryCreateReminder,
} from "../functions/_agent/reminder-fallback.js";
import { listSchedules } from "../functions/_schedules.js";

// Hark #69 second half: reminders on the tool-less plain route were
// answered «لا أملك أداة جدولة» (2/2) while schedules are enabled.
// Explicit reminders are now created deterministically before any
// model runs; unsettled ones clarify honestly, never refuse.

// 2026-12-26 04:30 Asia/Riyadh.
const NOW = Date.parse("2026-12-26T01:30:00Z");
const GID = "guest-reminder-1";
function mockKv() {
  const store = new Map();
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, String(v)); },
    async delete(k) { store.delete(k); },
  };
}
const msg = (content) => [{ role: "user", content }];

test("parse: Hark acceptance prompts, ar + en", () => {
  const ar = parseReminderRequest(
    "ذكرني غدًا الساعة 9 صباحًا بشرب الماء", { now: NOW });
  assert.equal(ar.title, "شرب الماء");
  assert.equal(ar.localDateTime, "2026-12-27T09:00");
  assert.equal(ar.timezone, "Asia/Riyadh");
  assert.equal(ar.recurrence, "once");

  const en = parseReminderRequest(
    "Remind me tomorrow at 9 am to drink water", { now: NOW });
  assert.equal(en.title, "drink water");
  assert.equal(en.localDateTime, "2026-12-27T09:00");
});

test("parse: arabic digits, evening, recurrence, relative, weekday", () => {
  assert.equal(parseReminderRequest(
    "ذكّرني غداً الساعة ٩ مساءً بالاجتماع", { now: NOW }).localDateTime,
    "2026-12-27T21:00");
  const daily = parseReminderRequest(
    "ذكرني كل يوم الساعة 7 صباحًا بأخذ الدواء", { now: NOW });
  assert.equal(daily.recurrence, "daily");
  assert.equal(daily.title, "أخذ الدواء");
  assert.equal(parseReminderRequest(
    "Remind me in 30 minutes to stretch", { now: NOW }).localDateTime,
    "2026-12-26T05:00");
  assert.equal(parseReminderRequest(
    "ذكرني بعد ساعة بالاتصال", { now: NOW }).localDateTime,
    "2026-12-26T05:30");
  // 2026-12-26 is a Saturday; next Friday is 2027-01-01.
  assert.equal(parseReminderRequest(
    "ذكرني يوم الجمعة الساعة 10 صباحًا بالتسوق", { now: NOW }).localDateTime,
    "2027-01-01T10:00");
});

test("parse: unsettled explicit reminders clarify, never refuse", () => {
  assert.equal(parseReminderRequest("ذكرني بشرب الماء", { now: NOW }).error,
    "missing_time");
  assert.equal(parseReminderRequest(
    "ذكرني اليوم الساعة 3 صباحًا بشرب الماء", { now: NOW }).error, "past");
  assert.equal(parseReminderRequest("ما هو سعر الذهب اليوم؟", { now: NOW }),
    null);
  assert.equal(parseReminderRequest("لا تذكرني غداً الساعة 9", { now: NOW }),
    null);
  assert.match(REMINDER_PLAIN_BLOCK, /never say you have no/);
});

test("consent follow-up resolves the previous explicit reminder", () => {
  const messages = [
    { role: "user", content: "ذكرني غدًا الساعة 9 صباحًا بشرب الماء" },
    { role: "assistant", content: "هل أضبطه؟" },
    { role: "user", content: "أوافق، اضبط التذكير" },
  ];
  assert.equal(reminderRequestFromMessages(messages),
    "ذكرني غدًا الساعة 9 صباحًا بشرب الماء");
  assert.equal(isExplicitReminderRequest(msg("كم سعر الذهب؟")), false);
});

test("create: verified KV schedule, deduped retry, honest failure", async () => {
  const kv = mockKv();
  const env = { FATEEN_KV: kv };
  const out = await tryCreateReminder({
    env, ownerId: GID, now: NOW,
    messages: msg("ذكرني غدًا الساعة 9 صباحًا بشرب الماء"),
  });
  assert.match(out.text, /ضبطت التذكير/);
  assert.doesNotMatch(out.text, /لا أملك أداة/);
  assert.equal(out.schedule.nextRunAt, "2026-12-27T06:00:00.000Z");
  assert.equal(out.schedule.timezone, "Asia/Riyadh");
  assert.equal((await listSchedules(env, GID)).length, 1);

  const again = await tryCreateReminder({
    env, ownerId: GID, now: NOW,
    messages: msg("ذكرني غدًا الساعة 9 صباحًا بشرب الماء"),
  });
  assert.equal(again.deduped, true);
  assert.equal((await listSchedules(env, GID)).length, 1);

  const en = await tryCreateReminder({
    env, ownerId: GID, now: NOW,
    messages: msg("Remind me tomorrow at 9 am to drink water"),
  });
  assert.match(en.text, /Reminder set/);

  const clarify = await tryCreateReminder({
    env, ownerId: GID, now: NOW, messages: msg("ذكرني بشرب الماء"),
  });
  assert.equal(clarify.clarification, true);
  assert.doesNotMatch(clarify.text, /لا أملك أداة/);

  assert.equal(await tryCreateReminder({
    env, ownerId: GID, now: NOW, messages: msg("كم سعر الذهب اليوم؟"),
  }), null);
});

test("wiring: chat intercepts before model routing, plain block present", () => {
  const chat = readFileSync(
    new URL("../functions/api/chat.js", import.meta.url), "utf8");
  assert.match(chat, /tryCreateReminder/);
  assert.match(chat, /REMINDER_PLAIN_BLOCK/);
  assert.ok(chat.indexOf("tryCreateReminder({") <
    chat.indexOf("if (agentEnabled && parsed.stream)"),
    "reminder intercept must run before the agent route");
});
