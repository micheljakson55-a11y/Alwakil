// Hark #78: cancelled reminders are their own «أُلغيت» state with no
// future «التالي», cancel confirms first, the badge counts only the
// inbox the user can see, the datetime input is LTR-segmented inside
// RTL, and recurrence copy is singular/plural-correct.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createSchedule, runDueSchedules, transitionSchedule,
} from "../functions/_schedules.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const ui = read("schedule-ui.js");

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

test("cancel clears nextRunAt; completed one-time has no next run", async () => {
  const env = { FATEEN_KV: mockKv() };
  const now = Date.parse("2026-12-26T00:00:00Z");
  const { schedule } = await createSchedule(env, "guest-test-78", {
    kind: "reminder", title: "شرب الماء",
    localDateTime: "2026-12-27T09:00", timezone: "Asia/Riyadh",
  }, { now });
  assert.ok(schedule.nextRunAt > "2026-12-26");
  const cancelled = await transitionSchedule(
    env, "guest-test-78", schedule.id, "cancel");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.nextRunAt, null);
  assert.ok(cancelled.cancelledAt);

  const { schedule: once } = await createSchedule(env, "guest-test-78", {
    id: "once-78", kind: "reminder", title: "مرة",
    localDateTime: "2026-12-26T03:00", timezone: "Asia/Riyadh",
  }, { now });
  await runDueSchedules(env, "guest-test-78",
    { now: Date.parse("2026-12-26T00:00:01Z") + 1 });
  const stored = JSON.parse(
    env.FATEEN_KV.store.get(`schedule:guest-test-78:${once.id}`));
  assert.equal(stored.status, "completed");
  assert.equal(stored.nextRunAt, null);
});

test("cancelled is its own group, never «المنتهية», no «التالي»", () => {
  assert.match(ui, /cancelled: "أُلغيت"/);
  assert.match(ui, /cancelled: "Cancelled"/);
  assert.match(ui, /\["done", t\("done"\)\], \["cancelled", t\("cancelled"\)\]/);
  assert.match(ui, /group\[0\] === "done" \? s\.status === "completed"/);
  assert.ok(!ui.includes('["completed", "cancelled"].includes(s.status)'));
  // Next-run text only for active/paused (legacy cancelled rows too).
  assert.match(ui,
    /\(s\.status === "active" \|\| s\.status === "paused"\) &&\s*\n?\s*s\.nextRunAt/);
  assert.match(ui, /s\.status === "cancelled" && s\.cancelledAt/);
});

test("cancel asks first", () => {
  assert.match(ui, /cancelConfirm: "إلغاء هذا التذكير؟"/);
  assert.match(ui, /cancelConfirm: "Cancel this reminder\?"/);
  assert.match(ui, /window\.confirm\(t\("cancelConfirm"\)/);
});

test("badge derives from the visible inbox, not a server total", () => {
  assert.match(ui, /state\.unread = state\.notifications\.filter/);
  assert.ok(!ui.includes("state.unread = Number(data.unread)"));
  assert.match(ui, /badge\.hidden = !state\.unread/);
});

test("datetime input is LTR-segmented; recurrence copy singularised", () => {
  assert.match(ui, /when\.type = "datetime-local"[\s\S]{0,300}when\.dir = "ltr"/);
  assert.ok(!ui.includes('"day(s)"') && !ui.includes('"week(s)"') &&
    !ui.includes('"month(s)"'));
  assert.match(ui, /days2: "يومين"/);
  assert.match(ui, /n === 1 \? t\("every"\) \+ " " \+ t\(base\)/);
});
