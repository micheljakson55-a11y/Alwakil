// Improvement plan item 6: the Memory view shows and deletes everything
// the server can inject into chat (not just the newest 50).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LIMITS } from "../functions/_db.js";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const app = read("app.js"), i18n = read("i18n.js"), html = read("index.html");

test("memory view limit equals the server cap chat can inject", () => {
  const m = app.match(/var MEMORY_VIEW_LIMIT = (\d+);/);
  assert.ok(m);
  const serverCap = LIMITS?.maxMemoriesPerUser ?? 200;
  assert.equal(Number(m[1]), serverCap);
  assert.match(app, /"\/api\/memories\?" \+ guestQuery\(\) \+ "&limit=" \+ MEMORY_VIEW_LIMIT/);
  // every local cap uses the same constant (no hidden 50-cap left)
  const memoryBlock = app.slice(app.indexOf("function loadServerMemories()"), app.indexOf("function renderMemories()"));
  assert.doesNotMatch(memoryBlock, /memories\.slice\(0, 50\)/);
  assert.match(app, /\}\)\.slice\(0, MEMORY_VIEW_LIMIT\)\.map\(function \(m\) \{/);
});

test("clear memory asks for confirmation (AR + EN) before deleting server copies", () => {
  const handler = app.slice(app.indexOf('els.clearMemoryBtn.addEventListener("click"'),
    app.indexOf('els.clearChatsBtn.addEventListener("click"'));
  assert.match(handler, /if \(!window\.confirm\(t\("confirmClearMemory"\)\)\) return;/);
  assert.match(handler, /syncMemoryDelete\(id\)/);
  assert.equal((i18n.match(/confirmClearMemory:/g) || []).length, 2);
  assert.match(i18n, /confirmClearMemory: "حذف كل ما يتذكره فطين عنك/);
});

test("memory page exists in the RTL settings UI with list, add and per-item delete", () => {
  assert.match(html, /<html[^>]*dir="rtl"/);
  assert.match(html, /id="settingsPage-memory"/);
  assert.match(html, /id="memoryList"/);
  assert.match(app, /del\.addEventListener\("click", function \(\) \{[\s\S]*?syncMemoryDelete\(mem\.serverId\)/);
});
