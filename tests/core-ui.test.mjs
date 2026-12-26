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
    ["approve", "reject", "pause", "clarify", "cancel"]);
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

test("artifact preview: markdown/code/text inert, html runnable on demand", () => {
  assert.deepEqual(core.artifactPreview(
    { name: "a.md", mime: "text/markdown", content: "# hi" }),
    { kind: "markdown", mode: "markdown", previewable: true,
      runnable: false, needsFetch: false });
  const html = core.artifactPreview(
    { name: "a.html", mime: "text/html", content: "<script>alert(1)</script>" });
  assert.equal(html.kind, "html");
  assert.equal(html.mode, "html"); // source first, Run is explicit
  assert.equal(html.runnable, true);
  assert.equal(html.needsFetch, false);
  // No inline content but a live signed link: previewable via fetch.
  const signed = core.artifactPreview(
    { name: "a.html", mime: "text/html", content: "", contentOmitted: true,
      downloadUrl: "/api/files/file-abc123?t=tok.en_1-2" });
  assert.deepEqual([signed.previewable, signed.needsFetch], [true, true]);
  // Expired or foreign links never become a fetch.
  assert.equal(core.artifactPreview(
    { name: "a.html", content: "",
      downloadUrl: "/api/files/file-abc123?t=tok",
      expiresAt: "2000-01-01T00:00:00.000Z" }).previewable, false);
  assert.equal(core.artifactPreview(
    { name: "a.html", content: "",
      downloadUrl: "https://evil.example/api/files/x?t=y" }).previewable, false);
  assert.equal(core.artifactPreview(
    { name: "a.html", content: "", contentOmitted: true }).previewable, false);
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

test("html preview document: strict CSP first, cage cannot be weakened", () => {
  const csp = core.HTML_PREVIEW_CSP;
  for (const needle of ["default-src 'none'", "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'", "img-src data: blob:", "connect-src 'none'",
    "worker-src 'none'", "frame-src 'none'", "object-src 'none'",
    "base-uri 'none'", "form-action 'none'"]) {
    assert.ok(csp.includes(needle), `CSP missing ${needle}`);
  }
  assert.ok(!csp.includes("unsafe-eval"));
  assert.ok(!/https?:/.test(csp), "no external origin may load in the frame");
  // Full document: CSP meta is the first thing inside <head>, before
  // any artifact markup; doctype/lang survive.
  const doc = core.htmlPreviewDocument(
    '<!doctype html><html lang="ar"><head><title>لعبة</title>' +
    '<script src="https://evil.example/x.js"></script></head>' +
    "<body><script>document.body.textContent='hi'</script></body></html>");
  assert.ok(doc.startsWith('<!doctype html><html lang="ar"><head><meta charset="utf-8">'));
  assert.ok(doc.indexOf("Content-Security-Policy") < doc.indexOf("<title>"));
  assert.ok(doc.includes("document.body.textContent='hi'")); // artifact kept
  // The artifact's own CSP/refresh/base are stripped, ours stands.
  const hostile = core.htmlPreviewDocument(
    '<html><head><meta http-equiv="Content-Security-Policy" ' +
    'content="default-src *"><meta http-equiv="refresh" ' +
    'content="0;url=https://evil.example"><base href="https://evil.example/">' +
    "</head><body>x</body></html>");
  assert.equal((hostile.match(/Content-Security-Policy/g) || []).length, 1);
  assert.ok(!hostile.includes("default-src *"));
  assert.ok(!/refresh|<base/i.test(hostile));
  // Bare fragment is wrapped; html without head gains one.
  const frag = core.htmlPreviewDocument("<p>مرحبا</p>");
  assert.ok(frag.startsWith("<!doctype html><html><head>"));
  assert.ok(frag.includes("<body><p>مرحبا</p></body>"));
  assert.ok(core.htmlPreviewDocument("<html><body>x</body></html>")
    .includes("<html><head><meta charset="));
});

test("signed artifact fetch url: only our signed file links", () => {
  const ok = { downloadUrl: "/api/files/file-abc123?t=tok.en_1-2" };
  assert.equal(core.signedArtifactFetchUrl(ok, "https://alwakil.pages.dev"),
    ok.downloadUrl);
  assert.equal(core.signedArtifactFetchUrl(
    { downloadUrl: "https://alwakil.pages.dev/api/files/file-1?t=tok" },
    "https://alwakil.pages.dev"),
    "https://alwakil.pages.dev/api/files/file-1?t=tok");
  for (const bad of [
    "https://evil.example/api/files/file-1?t=tok",
    "//evil.example/api/files/file-1?t=tok",
    "javascript:alert(1)",
    "/api/files/file-1",                 // no token
    "/api/files/../chat?t=tok",          // path trick
    "/api/files/file-1?t=tok&x=1",       // extra params
    "/api/chat?t=tok",
    "",
  ]) {
    assert.equal(core.signedArtifactFetchUrl(
      { downloadUrl: bad }, "https://alwakil.pages.dev"), "", bad);
  }
  assert.equal(core.signedArtifactFetchUrl(
    { downloadUrl: ok.downloadUrl, expiresAt: "2999-01-01T00:00:00.000Z" },
    "", Date.parse("2026-01-01T00:00:00.000Z")), ok.downloadUrl);
  assert.equal(core.signedArtifactFetchUrl(
    { downloadUrl: ok.downloadUrl, expiresAt: "2020-01-01T00:00:00.000Z" },
    "", Date.parse("2026-01-01T00:00:00.000Z")), "");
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
    "artifactRunPreview", "artifactSource", "artifactHtmlNote",
    "artifactPreviewLoading", "artifactPreviewLoadError",
    "artifactPreviewTooLarge", "artifactPreviewRetry",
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
  assert.ok(html.search(/src="core-ui\.js\?v=\d+"/) < html.search(/src="app\.js\?v=\d+"/));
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
  // Artifact preview: escaped markdown / textContent <pre> for inert
  // kinds; HTML runs only via the sandboxed srcdoc frame below.
  for (const needle of ["buildArtifactPreview", "CORE.artifactPreview",
    "artifact-preview-code", "expandedArtifacts", "buildHtmlPreview",
    "CORE.htmlPreviewDocument(state.content)",
    "CORE.signedArtifactFetchUrl(artifact, location.origin)",
    "fetchHtmlArtifactSource", "artifactRunPreview", "artifactSource",
    "fteen-html-preview"]) {
    assert.ok(app.includes(needle), `app missing ${needle}`);
  }
  // Exactly one sandbox token, ever: allow-scripts. Anything else
  // (allow-same-origin above all) would break the isolation.
  assert.ok(app.includes('frame.setAttribute("sandbox", "allow-scripts")'));
  const sandboxSets = app.match(/setAttribute\("sandbox"[^)]*\)/g) || [];
  assert.deepEqual(sandboxSets,
    ['setAttribute("sandbox", "allow-scripts")']);
  assert.equal((app.match(/createElement\("iframe"\)/g) || []).length, 1);
  assert.ok(!/<iframe/i.test(html), "no iframes in shell markup");
  // Reduced motion collapses all animation/transition.
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{\s*\*,\*::before/);
  for (const cls of [".search-result", ".artifact-preview", ".suggestion-sub",
                     ".task-clarify-form", ".is-state-partial",
                     ".artifact-html-toolbar", ".artifact-html-frame",
                     ".artifact-html-btn.is-active"]) {
    assert.ok(css.includes(cls), `css missing ${cls}`);
  }
  // SW bumped and precaches the new shell script.
  assert.match(sw, /alwakil-shell-v\d+/);
  assert.match(sw, /"\/core-ui\.js\?v=\d+"/);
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

test("isolated preview shell: own CSP, nested sandbox, no app origin", async () => {
  const { onRequest } = await import("../functions/preview.js");
  const res = onRequest({ request: new Request("https://x.test/preview") });
  assert.equal(res.status, 200);
  const csp = res.headers.get("content-security-policy");
  assert.match(csp, /script-src 'self' 'unsafe-inline'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.match(await res.text(), /preview\.js\?v=\d+/);
  const shell = readFileSync(new URL("../preview.js", import.meta.url), "utf8");
  assert.match(shell, /setAttribute\("sandbox", "allow-scripts"\)/);
  assert.ok(!shell.includes("allow-same-origin"));
  assert.match(readFileSync(new URL("../_headers", import.meta.url), "utf8"),
    /frame-src 'self'/);
});

test("cancelled/paused task card names its state, no approval UI (Hark #41)", () => {
  const app = read("app.js"), i18n = read("i18n.js");
  assert.match(app, /task\.status === "cancelled"\s*\n?\s*\? t\(task\.rejected \? "taskRejectedNote" : "taskCancelledNote"\)/);
  assert.match(app, /task\.status === "paused" \? t\("taskPaused"\)/);
  assert.match(app, /task\.decisionCard && task\.status !== "cancelled"/);
  assert.equal(i18n.split("taskCancelledNote:").length - 1, 2);
  assert.match(i18n, /أُلغيت — لم يُنفَّذ شيء/);
  assert.equal(core.taskDisplayState({ status: "cancelled" }).labelKey, "taskCancelled");
});
