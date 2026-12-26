import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const app = readFileSync("app.js", "utf8");
const html = readFileSync("index.html", "utf8");
const panel = html.slice(html.indexOf('id="tasksPanel"'), html.indexOf('id="profilePanel"'));

test("#80 one task list: no second local list in the dialog", () => {
  assert.ok(panel.includes('id="serverTaskList"'));
  assert.ok(!panel.includes('id="panelTaskList"'), "dead second list removed");
  assert.equal((panel.match(/panel-sub/g) || []).length, 1, "one list heading");
  assert.match(panel, /data-i18n="taskHistory"/);
  assert.ok(!app.includes("panelTaskList"));
  assert.ok(!app.includes("sidebarTaskList") && !app.includes("settingsTaskList"));
});

test("#80 local entries merge into the one list, deduped, data kept", () => {
  const render = app.slice(app.indexOf("function renderServerTasks(force)"),
    app.indexOf("merge server tasks into the ONE main conversation"));
  assert.match(render, /visibleServer/);
  assert.match(render, /task\.background !== false/); // foreground mirrors stay out
  assert.match(render, /!serverIds\[entry\.id\]/); // dedupe by id
  assert.match(render, /buildTaskHistoryRow\(item\.task\)/); // local detail/delete path kept
  assert.match(render, /buildServerTask\(item\.task\)/);
  assert.match(render, /taskServerEmpty/); // single empty state
  // local history storage/writers untouched: nothing wiped
  assert.match(app, /function upsertTaskHistory/);
  assert.match(app, /saveJSON\(TASKS_KEY, taskHistory\)/);
  assert.ok(!/localStorage\.removeItem\(TASKS_KEY/.test(app));
});

test("#80 closing the dialog lands on Chat with fresh header", () => {
  const close = app.slice(app.indexOf("function closePanels(keepFocus, viaPopstate)"),
    app.indexOf('window.addEventListener("popstate"'));
  assert.match(close, /closingPanelId === "tasksPanel"/);
  assert.match(close, /currentView !== "chat"\) setView\("chat"\)/);
  assert.match(close, /else syncViewChrome\(\)/); // no stale title when already on chat
  assert.match(close, /panelReturnTo/); // settings return path preserved
});

test("#80 short button names, title once in heading via aria-describedby", () => {
  const srv = app.slice(app.indexOf("function buildServerTask"),
    app.indexOf("function renderServerTasks"));
  assert.match(srv, /createElement\("h4"\)/);
  assert.match(srv, /heading\.textContent = task\.title/);
  assert.match(srv, /btn\.setAttribute\("aria-describedby", heading\.id\)/);
  assert.ok(!/aria-label", btn\.textContent \+/.test(srv), "no request repeated in button name");
  assert.match(srv, /input\.setAttribute\("aria-label", t\("taskClarify"\)\)/);
  assert.ok(!/taskClarify"\) \+ ": "/.test(srv));
  const row = app.slice(app.indexOf("function buildTaskHistoryRow"),
    app.indexOf("function renderTaskHistory"));
  assert.match(row, /del\.setAttribute\("aria-label", t\("taskDelete"\)\)/);
  assert.match(row, /del\.setAttribute\("aria-describedby", title\.id\)/);
  assert.ok(!/aria-label", t\("taskView"\) \+/.test(row));
  assert.ok(!/aria-label", t\("taskDelete"\) \+/.test(row));
});

test("#80 status labels follow UI language and re-render on switch", async () => {
  const srv = app.slice(app.indexOf("function buildServerTask"),
    app.indexOf("function renderServerTasks"));
  assert.match(srv, /server-task-status/);
  assert.match(srv, /statusLine\.textContent = t\(displayState\.labelKey\)/);
  const apply = app.slice(app.indexOf("function applyI18n()"),
    app.indexOf("function renderProfile()"));
  assert.match(apply, /renderTaskHistory\(\); renderServerTasks\(true\);/);
  await import("../i18n.js");
  const tr = globalThis.ALWAKIL_I18N;
  for (const k of ["taskRunning", "taskCompleted", "taskCancelled", "taskPaused",
    "taskPause", "taskCancel", "taskClarify", "taskHistory"])
    assert.ok(tr.ar[k] && tr.en[k] && tr.ar[k] !== tr.en[k], `i18n ${k}`);
  assert.equal(tr.ar.taskPause, "إيقاف مؤقت");
  assert.equal(tr.ar.taskCancel, "إلغاء المهمة");
  assert.ok(!/بالأسفل/.test(tr.ar.taskServerError), "no 'below' second list");
  assert.ok(!/below/.test(tr.en.taskServerError));
});
