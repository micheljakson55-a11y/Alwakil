/* Honest partial outcomes (Hark #33/#43/#40): the SSE stream carries
   how a foreground run ended, the client marks the message partial
   with a Continue action, task cards label partial work, and the
   background notification never says «اكتملت» for a partial task. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { publicOutcome } from "../functions/_agent/run-outcome.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
await import("../core-ui.js");
const core = globalThis.FATEEN_CORE_UI;

test("publicOutcome: partial reasons stay partial, completed does not", () => {
  assert.deepEqual(
    publicOutcome({ stopReason: "partial_budget" }),
    { stopReason: "partial_budget", partial: true });
  assert.deepEqual(
    publicOutcome({ stopReason: "partial_quota" }),
    { stopReason: "partial_quota", partial: true });
  assert.equal(publicOutcome({ stopReason: "completed" }).partial, false);
  assert.equal(publicOutcome({ partial: true }).partial, true);
});

test("chat SSE: outcome frame sent on live and buffered agent paths", () => {
  const chat = read("functions/api/chat.js");
  assert.match(chat, /sendJson\(\{ type: "outcome", \.\.\.publicOutcome\(outcome\.result\) \}\)/);
  assert.match(chat, /publicOutcome\(outcome\.result\)\);/);
  assert.match(chat, /type: "outcome", \.\.\.outcome/);
});

test("client: outcome marks message partial, note + Continue render", () => {
  const app = read("app.js");
  assert.match(app, /function onOutcomeEvent/);
  assert.match(app, /assistant\.partial = true/);
  assert.match(app, /msg-partial-note/);
  assert.match(app, /msg-continue-btn/);
  assert.match(app, /sendMessage\(t\("continuePrompt"\), \[\],/);
  assert.match(app, /parsed\.type === "outcome"/);
  // Sanitised tasks keep the partial flag across polling/reload.
  assert.match(app, /if \(raw\.partial === true\) out\.partial = true/);
});

test("core-ui: completed/failed task with partial flag displays partial", () => {
  assert.equal(
    core.taskDisplayState({ status: "completed", partial: true, steps: [] }).state,
    "partial");
  assert.equal(
    core.taskDisplayState({ status: "completed", partial: true, steps: [] }).labelKey,
    "taskPartial");
  assert.equal(
    core.taskDisplayState({ status: "completed", steps: [] }).state, "completed");
});

test("i18n: partial + continue strings exist in Arabic and English", () => {
  const i18n = read("i18n.js");
  for (const key of ["partialResult", "partialQuota", "continueTask", "continuePrompt"]) {
    assert.equal(i18n.split(key + ":").length - 1, 2, key);
  }
  assert.match(i18n, /continueTask: "كمّل"/);
});

test("tasks worker: partial completion notification is honest", () => {
  const worker = read("tasks-worker/src/index.js");
  assert.match(worker, /task\.partial === true/);
  assert.match(worker, /اكتملت المهمة جزئيًا/);
});

test("client: user stop is never an error, even when empty (Hark #45.3)", () => {
  const app = read("app.js");
  // Both user-stop paths (then-branch + AbortError catch) set stopped
  // unconditionally and clear any error fields.
  assert.equal(app.split('assistant.status = "stopped";').length - 1, 2);
  assert.doesNotMatch(app, /assistant\.status = \(assistant\.content \|\| assistant\.task/);
  assert.doesNotMatch(app, /assistant\.errorMessage = t\("stopped"\)/);
  // Render: empty stop says "you stopped", partial stop keeps partial note.
  assert.match(app, /msg\.content \|\| \(msg\.artifacts && msg\.artifacts\.length\) \|\| msg\.task\s*\? "stopped" : "stoppedEmpty"/);
  const i18n = read("i18n.js");
  assert.match(i18n, /stoppedEmpty: "أوقفتَ التوليد\."/);
  assert.match(i18n, /stoppedEmpty: "You stopped generation\."/);
});
