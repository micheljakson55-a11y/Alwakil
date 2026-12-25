/* Hark #42: duplicated (and truncated) assistant replies after
   switching views/language/background task. Root cause: every
   foreground run is mirrored server-side as a stored task
   (background:false, source:"chat", flattened 500-char result);
   the client dropped `background` while sanitising, admitted the
   mirror as a main-conversation background task, and re-inserted
   its truncated result as a second assistant message. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
await import("../core-ui.js");
const core = globalThis.FATEEN_CORE_UI;

const mirror = { id: "t-mirror", background: false, source: "chat",
  conversationId: "main", status: "completed", result: "Tokyo." };
const bgTask = { id: "t-bg", background: true, source: "chat",
  conversationId: "main", status: "completed", result: "Done." };

test("foreground mirror is never a main-conversation task", () => {
  assert.equal(core.isForegroundMirrorTask(mirror), true);
  assert.equal(core.isMainConversationTask(mirror, "main"), false);
  // Even without source/conversation linkage, explicit false wins.
  assert.equal(core.isMainConversationTask(
    { id: "x", background: false }, "main"), false);
});

test("real background and legacy tasks stay eligible", () => {
  assert.equal(core.isForegroundMirrorTask(bgTask), false);
  assert.equal(core.isMainConversationTask(bgTask, "main"), true);
  // Legacy tasks predate the flag: absence is not a mirror.
  assert.equal(core.isMainConversationTask({ id: "old" }, "main"), true);
  assert.equal(core.isMainConversationTask(
    { id: "old2", source: "chat" }, "main"), true);
  assert.equal(core.isMainConversationTask(null, "main"), false);
  assert.equal(core.isMainConversationTask(
    { id: "other", source: "schedule", conversationId: "x" }, "main"), false);
});

test("prune removes only mirror-keyed duplicates, keeps genuine reply", () => {
  const genuine = { role: "assistant", content: "Tokyo. (full reply)",
    task: { id: "t-mirror", background: false } };
  const duplicate = { role: "assistant", content: "Tokyo.",
    backgroundTaskId: "t-mirror", task: { id: "t-mirror" } };
  const bgMsg = { role: "assistant", content: "Done.",
    backgroundTaskId: "t-bg", task: { id: "t-bg", background: true } };
  const user = { role: "user", content: "Capital of Japan?" };
  const input = [user, genuine, duplicate, bgMsg];
  const out = core.pruneForegroundMirrorMessages(input, [mirror, bgTask]);
  assert.equal(out.removed, 1);
  assert.deepEqual(out.messages, [user, genuine, bgMsg]);
  assert.equal(input.length, 4); // input not mutated
});

test("prune also heals from the message's own stored flag", () => {
  const dup = { role: "assistant", content: "cut mid-wo",
    backgroundTaskId: "t-x", task: { id: "t-x", background: false } };
  const out = core.pruneForegroundMirrorMessages([dup], []);
  assert.equal(out.removed, 1);
  // Unknown background task messages are never pruned blind.
  const keep = { role: "assistant", content: "hi",
    backgroundTaskId: "t-y", task: { id: "t-y" } };
  assert.equal(core.pruneForegroundMirrorMessages([keep], []).removed, 0);
});

test("client wiring: flag preserved, sync prunes, panel hides mirrors", () => {
  const app = read("app.js");
  assert.match(app,
    /if \(typeof raw\.background === "boolean"\) out\.background = raw\.background/);
  assert.match(app, /CORE\.isMainConversationTask\(task, MAIN_CHAT_ID\)/);
  assert.match(app, /CORE\.pruneForegroundMirrorMessages\(chat\.messages, serverTasks\)/);
  assert.match(app, /return task\.background !== false;/);
  // Server mirror contract the client relies on.
  const chat = read("functions/api/chat.js");
  assert.match(chat, /background: false,/);
  assert.match(chat, /source: "chat"/);
});
