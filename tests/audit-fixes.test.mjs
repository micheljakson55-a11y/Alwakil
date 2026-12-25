/* Audit-fix regressions (v54): history layers, modal inert/focus,
   settings search, message identity/sync union, task stale-merge/cap,
   retry idempotency, stream truncation/drain, composer draft,
   attachment race, quota, clear/import guards, SW/legal, magic link,
   redirect allowlist, edge swipe, safe-area RTL, raw keys, guest mask.
   Pure logic unit-tested via core-ui.js; DOM wiring asserted
   statically in the same style as foundation/core-ui tests. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
await import("../core-ui.js");
const core = globalThis.FATEEN_CORE_UI;
const app = read("app.js"), html = read("index.html"), css = read("styles.css");
const sw = read("sw.js"), acct = read("account-sync.js");
const sched = read("schedule-ui.js");

test("arabic fold: hamza/teh/alef-maqsura/digits", () => {
  assert.equal(core.normalizeSearchText("الإعدادات"), "الاعدادات");
  assert.equal(core.normalizeSearchText("مهمّة ٣"), "مهمه 3");
  assert.equal(core.normalizeSearchText("موسى"), "موسي");
});

test("message union: stable id dedupes, done beats streaming, order kept", () => {
  const a = [
    { id: "m1", role: "user", content: "hi", createdAt: 100 },
    { id: "m2", role: "assistant", content: "par", status: "streaming", createdAt: 200 },
  ];
  const b = [
    { id: "m2", role: "assistant", content: "partial full", status: "done", createdAt: 200 },
    { id: "m3", role: "user", content: "next", createdAt: 300 },
    { role: "user", content: "hi", createdAt: 100 }, // legacy twin of m1? different key
  ];
  const merged = core.mergeMessageLists(a, b);
  assert.equal(merged.filter((m) => m.id === "m2").length, 1);
  assert.equal(merged.find((m) => m.id === "m2").status, "done");
  assert.deepEqual(merged.filter((m) => m.id).map((m) => m.id), ["m1", "m2", "m3"]);
  // Same legacy message on two devices dedupes; identical text later stays.
  const legacy = core.mergeMessageLists(
    [{ role: "user", content: "x", createdAt: 5 }],
    [{ role: "user", content: "x", createdAt: 5 },
     { role: "user", content: "x", createdAt: 9 }]);
  assert.equal(legacy.length, 2);
});

test("task cap never evicts live work before terminal", () => {
  const tasks = [];
  for (let i = 0; i < 60; i++)
    tasks.push({ id: "done" + i, status: "completed", updatedAt: 1000 + i });
  tasks.push({ id: "live-old", status: "running", updatedAt: 1 });
  const capped = core.capTasks(tasks, 50);
  assert.equal(capped.length, 50);
  assert.ok(capped.some((t) => t.id === "live-old"));
});

test("task stale merge: terminal never regresses, equal keeps richer", () => {
  const done = { id: "t", status: "completed", updatedAt: 100, result: "ok" };
  const stale = { id: "t", status: "running", updatedAt: 90 };
  assert.equal(core.mergeTaskLists([done], [stale])[0].status, "completed");
  const echo = { id: "t", status: "running", updatedAt: 100 };
  assert.equal(core.mergeTaskLists([done], [echo])[0].status, "completed");
  const richer = { id: "t", status: "completed", updatedAt: 100, result: "ok",
    artifacts: [{ name: "a.txt" }] };
  const plain = { id: "t", status: "completed", updatedAt: 100, result: "ok" };
  assert.equal(core.mergeTaskLists([plain], [richer])[0].artifacts.length, 1);
});

test("guest mask + redirect allowlist", () => {
  assert.equal(core.maskGuestId("guest-abcdef1234"), "••••1234");
  assert.ok(core.isAllowedRedirect("https://accounts.google.com/o/oauth2", "google"));
  assert.ok(!core.isAllowedRedirect("https://accounts.google.com.evil.com/", "google"));
  assert.ok(!core.isAllowedRedirect("javascript:alert(1)", "google"));
  assert.ok(!core.isAllowedRedirect("http://accounts.google.com/", "google"));
  assert.ok(core.isAllowedRedirect("https://checkout.paddle.com/x", "checkout"));
  assert.ok(!core.isAllowedRedirect("https://evil.example/x", "checkout"));
});

test("history layers: view/sidebar/panel/subpage/return/ftue push entries", () => {
  for (const needle of ["navStack", "pushNav({ kind: \"sidebar\" })",
    "pushNav({ kind: \"panel\"", "pushNav({ kind: \"settingsPage\"",
    "kind: \"view\"", "pushNav({ kind: \"ftue\"",
    "returnTo: \"settingsPanel\"", "suppressPops",
    "entry.kind === \"settingsPage\"", "entry.kind === \"view\"",
    "entry.kind === \"ftue\""]) {
    assert.ok(app.includes(needle), `app missing ${needle}`);
  }
});

test("modal inert + focus trap disabled-aware + resize release", () => {
  for (const needle of ["syncModalInert", "appEl.inert = panelOpen || ftueOpen",
    "focusableIn", "!el.disabled", "el.tabIndex !== -1",
    "window.innerWidth >= 900 && els.sidebar.classList.contains(\"open\")",
    "isFocusableTarget"]) {
    assert.ok(app.includes(needle), `app missing ${needle}`);
  }
});

test("connector sign-in button appended; magic hash cleared sync; union sync", () => {
  assert.match(acct, /connectorNeedSignIn[\s\S]{0,400}actions\.appendChild\(btn\)/);
  assert.ok(acct.includes("captureMagicLinkHash"));
  assert.ok(acct.indexOf("captureMagicLinkHash") < acct.indexOf('timedFetch("/api/config"'));
  assert.ok(acct.includes("mergeMessageLists"));
  assert.ok(acct.includes("isAllowedRedirect"));
  assert.ok(!acct.includes("location.assign(d.authorizationUrl); return;\n        }") ||
    acct.includes("redirect blocked"));
});

test("tool cards preserve draft; schedule disable + no alert", () => {
  assert.ok(app.includes("Never wipe an unsent draft"));
  assert.ok(!sched.includes("window.alert"));
  assert.ok(sched.includes("busyKeys"));
  assert.ok(sched.includes("pendingCreateId"));
});

test("settings search reset/fold/escape", () => {
  for (const needle of ["resetSettingsSearch", "applySettingsSearch",
    "CORE.normalizeSearchText(raw)", "Escape clears the query first"]) {
    assert.ok(app.includes(needle), `app missing ${needle}`);
  }
});

test("clear chat tombstones tasks; clear/import generating guards", () => {
  for (const needle of ["CLEARED_TASKS_KEY", "rememberClearedTasks",
    "cleared.indexOf(task.id) === -1"]) {
    assert.ok(app.includes(needle), `app missing ${needle}`);
  }
  assert.ok((app.match(/if \(generating\) \{ dataNote\(t\("busyGenerating"\)\)/g) || []).length >= 3);
});

test("retry idempotency stable; failed prompt not replayed", () => {
  assert.ok(app.includes("retryClientRequestId"));
  assert.ok(app.includes("last.clientRequestId"));
  assert.ok(app.includes("nextMsg.status === \"error\""));
});

test("partial persist, hidden drain, truncated + timeouts", () => {
  for (const needle of ["persistPartial", "document.hidden",
    "sawDone", "stream_truncated", "withTimeoutControl(signal, 180000)",
    "idle timeout"]) {
    assert.ok(app.includes(needle), `app missing ${needle}`);
  }
});

test("composer draft persist + maxlength + attachment race", () => {
  for (const needle of ["COMPOSER_DRAFT_KEY", "restoreComposerDraft",
    "attachmentsLoading", "attachmentEpoch", "COMPOSER_MAX_CHARS = 20000"]) {
    assert.ok(app.includes(needle), `app missing ${needle}`);
  }
  assert.ok(html.includes('id="composerInput" rows="1" dir="auto" autocomplete="off" maxlength="20000"'));
});

test("storage quota notice; message identity minted once", () => {
  assert.ok(app.includes('showNotice(t("storageFull"))'));
  assert.ok(app.includes("newMessage"));
  assert.ok(app.includes('m.id = "msg-"'));
});

test("SW versioned precache + legal cache + version unified", () => {
  const v = (sw.match(/alwakil-shell-v(\d+)/) || [])[1];
  assert.ok(v, "sw VERSION");
  for (const needle of ['"/privacy.html"', '"/terms.html"',
    `"/app.js?v=${v}"`, `"/core-ui.js?v=${v}"`, `alwakil-shell-v${v}`,
    'url.pathname === "/" ? "/index.html" : url.pathname']) {
    assert.ok(sw.includes(needle), `sw missing ${needle}`);
  }
  assert.ok(html.includes(`Fteen · v${v}`));
  assert.ok(!html.includes("?v=23") && !html.includes("?v=52"));
});

test("edge swipe no overlay + click suppression; safe-area RTL", () => {
  assert.ok(css.includes("pointer-events:none"));
  assert.ok(app.includes("suppressClickUntil"));
  assert.ok(app.includes("Never steal a tap that starts on a control"));
  assert.ok(css.includes('html[dir="rtl"] .panel'));
  assert.ok(css.includes('html[dir="rtl"] .app-banner'));
});

test("settings raw keys gone; guest id masked; english leaks localized", () => {
  assert.ok(!/data-i18n="(sgUsage|usageLimits|billingWallet)">\1</.test(html));
  assert.ok(app.includes("maskGuestId(guest.id)"));
  assert.ok(!app.includes('els.guestId.textContent = guest.id'));
  assert.ok(!app.includes('"Verify result"') || app.includes('t("taskVerify")'));
  assert.ok(app.includes('t("taskVerify")'));
});
