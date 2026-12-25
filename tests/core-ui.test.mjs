/* Core UI package tests: smart start suggestions, live task-card
   states/actions, safe artifact preview, global search, i18n parity
   for the new keys, reduced motion, SW shell. Pure logic is unit
   tested via core-ui.js; DOM wiring is asserted statically (same
   style as foundation.test.mjs). No network, no browser. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
await import("../core-ui.js"); // UMD: sets globalThis.FATEEN_CORE_UI
const core = globalThis.FATEEN_CORE_UI;

test("smart suggestions: time buckets", () => {
  assert.equal(core.timeBucket(6), "morning");
  assert.equal(core.timeBucket(13), "afternoon");
  assert.equal(core.timeBucket(19), "evening");
  assert.equal(core.timeBucket(2), "night");
  assert.equal(core.timeBucket(25), "night"); // wraps, never crashes
  const morning = core.smartSuggestions({ hour: 8, tasks: [], memories: [] });
  assert.equal(morning.length, 4);
  assert.equal(morning[0].labelKey, "suggestMorning1");
  assert.ok(morning.every((s) => s.kind === "time" || s.kind === "generic"));
});

test("smart suggestions: only real loaded task/memory data leads", () => {
  const items = core.smartSuggestions({
    hour: 20,
    tasks: [
      { id: "t-run", status: "running", title: "بحث السوق" },
      { id: "t-wait", status: "waiting", title: "إرسال التقرير" },
      { id: "t-done", status: "completed", title: "منتهية" },
    ],
    memories: [{ text: "هدفي إطلاق متجر إلكتروني" }],
  });
  assert.equal(items[0].kind, "task");
  assert.equal(items[0].taskId, "t-wait"); // approval first
  assert.equal(items[0].labelText, "إرسال التقرير"); // quoted verbatim
  assert.equal(items[1].taskId, "t-run");
  const mem = items.find((s) => s.kind === "memory");
  assert.ok(mem && mem.promptText.includes("متجر"));
  assert.ok(!items.some((s) => s.taskId === "t-done"));
  // No data -> no invented task/memory suggestions.
  const bare = core.smartSuggestions({ hour: 20, tasks: [], memories: [] });
  assert.ok(bare.every((s) => s.kind !== "task" && s.kind !== "memory"));
  // Paused/failed tasks surface as resumable.
  const paused = core.smartSuggestions({
    hour: 9, memories: [],
    tasks: [{ id: "t-p", status: "paused", title: "موقوفة" }],
  });
  assert.equal(paused[0].subKey, "suggestTaskPaused");
});

test("task display state: running/approval/partial/failed/completed", () => {
  assert.equal(core.taskDisplayState({ status: "running" }).state, "running");
  assert.equal(core.taskDisplayState({ status: "awaiting_approval" }).state, "approval");
  assert.equal(core.taskDisplayState({ status: "waiting" }).labelKey, "taskWaiting");
  // Failed with completed steps/files/result = partial, not plain failure.
  const partial = core.taskDisplayState({
    status: "failed",
    steps: [{ status: "completed" }, { status: "failed" }],
  });
  assert.equal(partial.state, "partial");
  assert.equal(partial.labelKey, "taskPartial");
  assert.equal(partial.pct, 50);
  assert.equal(core.taskDisplayState(
    { status: "error" }, [{ name: "out.md", content: "x" }]).state, "partial");
  assert.equal(core.taskDisplayState({ status: "failed", steps: [] }).state, "error");
  assert.equal(core.taskDisplayState({ status: "completed", steps: [
    { status: "completed" }, { status: "completed" }] }).pct, 100);
  assert.equal(core.taskDisplayState({ status: "completed", steps: [
    { status: "completed" }, { status: "failed" }] }).state, "partial");
  assert.equal(core.taskDisplayState({ status: "paused" }).state, "paused");
});

test("task actions mirror the backend state machine exactly", () => {
  // functions/_db.js TRANSITIONS + clarifyTask.
  assert.deepEqual(core.taskActionsFor({ status: "waiting" }),
    ["approve", "pause", "clarify", "cancel"]);
  assert.deepEqual(core.taskActionsFor({ status: "running" }),
    ["pause", "clarify", "cancel"]);
  assert.deepEqual(core.taskActionsFor({ status: "pending" }),
    ["pause", "clarify", "cancel"]);
  assert.deepEqual(core.taskActionsFor({ status: "paused" }),
    ["resume", "clarify", "cancel"]);
  assert.deepEqual(core.taskActionsFor({ status: "failed" }),
    ["resume", "clarify", "cancel"]);
  assert.deepEqual(core.taskActionsFor({ status: "cancelled" }), ["resume"]);
  assert.deepEqual(core.taskActionsFor({ status: "completed" }), []);
  // needsApproval alone (not awaiting_approval) must not offer approve:
  // the backend would 409 it.
  assert.ok(!core.taskActionsFor(
    { status: "running", needsApproval: true }).includes("approve"));
});

test("artifact preview: markdown/code/text/html-source, never executed", () => {
  assert.deepEqual(core.artifactPreview(
    { name: "a.md", mime: "text/markdown", content: "# hi" }),
    { kind: "markdown", mode: "markdown", previewable: true });
  const html = core.artifactPreview(
    { name: "a.html", mime: "text/html", content: "<script>alert(1)</script>" });
  assert.equal(html.kind, "html");
  assert.equal(html.mode, "code"); // escaped source only
  assert.equal(core.artifactPreview(
    { name: "a.py", mime: "text/x-python", content: "print(1)" }).mode, "code");
  assert.equal(core.artifactPreview(
    { name: "a.txt", mime: "text/plain", content: "hi" }).mode, "text");
  assert.equal(core.artifactPreview(
    { name: "a.pdf", mime: "application/pdf", content: "x" }).previewable, false);
  assert.equal(core.artifactPreview(
    { name: "a.md", mime: "text/markdown", content: "", contentOmitted: true }
  ).previewable, false);
  assert.equal(core.artifactPreview(
    { name: "a.txt", mime: "text/plain", content: "aGk=", encoding: "base64" }
  ).previewable, false);
});

test("global search: Arabic folding, AND tokens, ranking, highlight", () => {
  const entries = [
    { kind: "message", id: "1", title: "أنت", body: "أريد إنجاز المهمة غداً" },
    { kind: "task", id: "2", title: "مهمة السوق", body: "بحث عن الأسعار" },
    { kind: "memory", id: "3", title: "أحب القهوة", body: "أحب القهوة صباحاً" },
  ];
  // Hamza/teh folding: query without diacritics matches.
  assert.equal(core.searchEntries(entries, "انجاز المهمه")[0].id, "1");
  assert.equal(core.searchEntries(entries, "المهمة").length, 2);
  // AND semantics: both tokens must be present somewhere.
  assert.equal(core.searchEntries(entries, "مهمة قهوة").length, 0);
  // Title hits outrank body hits.
  const ranked = core.searchEntries([
    { kind: "message", id: "body", title: "أنت", body: "تقرير شهري" },
    { kind: "artifact", id: "title", title: "تقرير.md", body: "محتوى" },
  ], "تقرير");
  assert.equal(ranked[0].id, "title");
  assert.ok(ranked[0].snippet.length > 0);
  // Highlight ranges map back onto the original (unfolded) text.
  const ranges = core.matchRanges("أريد إنجاز المهمة", "انجاز");
  assert.equal(ranges.length, 1);
  assert.equal("أريد إنجاز المهمة".slice(ranges[0][0], ranges[0][1]), "إنجاز");
  assert.deepEqual(core.searchEntries(entries, "  "), []);
});

test("i18n: new core-ui keys exist in ar and en", async () => {
  await import("../i18n.js");
  const t = globalThis.ALWAKIL_I18N;
  assert.equal(t.ar.emptyTitle, "ماذا ننجز اليوم؟");
  assert.equal(t.en.emptyTitle, "What shall we get done today?");
  for (const key of [
    "greetingMorning", "greetingAfternoonName", "greetingEvening", "greetingNightName",
    "suggestMorning1", "suggestAfternoon2", "suggestEvening1", "suggestNight2",
    "suggestMemoryLabel", "suggestMemoryPrompt", "suggestMemorySub",
    "suggestTaskApproval", "suggestTaskPaused", "suggestTaskResume", "suggestTaskRunning",
    "taskPartial", "taskClarify", "taskClarifyPlaceholder", "taskClarifySend",
    "artifactPreview", "artifactHidePreview", "artifactPreviewSource",
    "artifactPreviewTruncated", "artifactPreviewUnavailable",
    "globalSearch", "searchTitle", "searchPlaceholder", "searchHint",
    "searchNoResults", "searchKindMessage", "searchKindArtifact",
    "searchKindTask", "searchKindMemory", "searchMemoryLocal",
    "searchMemoryServer", "searchTaskLocal", "searchTaskServer",
  ]) {
    assert.ok(t.ar[key] && t.ar[key].trim(), `ar missing ${key}`);
    assert.ok(t.en[key] && t.en[key].trim(), `en missing ${key}`);
  }
});

test("wiring: search panel, smart start, preview, clarify, motion, SW", () => {
  const html = read("index.html");
  const app = read("app.js");
  const css = read("styles.css");
  const sw = read("sw.js");
  // Script order: core-ui before app, both deferred.
  assert.ok(html.indexOf('src="core-ui.js?v=55"') < html.indexOf('src="app.js?v=55"'));
  for (const id of ["searchBtn", "searchPanel", "searchInput",
                    "searchResults", "emptyGreeting"]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /data-i18n="emptyTitle">ماذا ننجز اليوم؟</);
  // Search covers all four loaded sources and navigates/highlight.
  for (const needle of ["buildSearchEntries", "CORE.searchEntries",
    "highlightedFragment", "navigateToMessage", "is-search-hit",
    "openSearchResult", "downloadArtifact(result._artifact)"]) {
    assert.ok(app.includes(needle), `app missing ${needle}`);
  }
  // Smart suggestions + greeting from loaded data only.
  for (const needle of ["CORE.smartSuggestions", "renderEmptyGreeting",
    "CORE.timeBucket"]) {
    assert.ok(app.includes(needle), `app missing ${needle}`);
  }
  // Task card states/progress + real controls incl. pause/clarify.
  for (const needle of ["CORE.taskDisplayState", "is-state-",
    "task-progress-track", "CORE.taskActionsFor", '"clarify"',
    "clarifyDrafts", "data-clarify-input"]) {
    assert.ok(app.includes(needle), `app missing ${needle}`);
  }
  // Artifact preview is inert: escaped markdown / textContent <pre>,
  // no iframe/srcdoc execution anywhere in the frontend.
  for (const needle of ["buildArtifactPreview", "CORE.artifactPreview",
    "artifact-preview-code", "expandedArtifacts"]) {
    assert.ok(app.includes(needle), `app missing ${needle}`);
  }
  assert.ok(!/srcdoc|<iframe/i.test(app), "artifact HTML must never execute");
  assert.ok(!/srcdoc|<iframe/i.test(html), "no iframes in shell");
  // Reduced motion collapses all animation/transition.
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{\s*\*,\*::before/);
  for (const cls of [".search-result", ".artifact-preview", ".suggestion-sub",
                     ".task-clarify-form", ".is-state-partial"]) {
    assert.ok(css.includes(cls), `css missing ${cls}`);
  }
  // SW bumped and precaches the new shell script.
  assert.match(sw, /alwakil-shell-v55/);
  assert.ok(sw.includes('"/core-ui.js?v=55"'));
});

test("quiet progress labels and goals summary", () => {
  assert.equal(core.cleanTaskLabel("Step 1: رتب لي موعدي"), "رتب لي موعدي");
  assert.equal(core.cleanTaskLabel("الخطوة 2 - بحث"), "بحث");
  assert.deepEqual(core.goalSummary(
    [{ done: true }, { done: false }],
    [{ status: "completed" }, { status: "running" }, { status: "error" }]),
    { goals: 2, doneGoals: 1, activeGoals: 1, doneTasks: 1, activeTasks: 1 });
  const app = read("app.js"), html = read("index.html");
  assert.ok(app.includes("task-progress-line"));
  assert.ok(!app.includes("task-status-pill"));
  assert.ok(app.includes("renderIdeas") && app.includes("renderGoals"));
  assert.ok(app.includes("connectorNotConnected"));
  assert.ok(html.includes('id="ideasContent"') && html.includes('id="goalsContent"'));
});
