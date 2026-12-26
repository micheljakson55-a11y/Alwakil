/* Fteen core UI logic — pure, DOM-free helpers shared by app.js and
   tests (tests/core-ui.test.mjs). No network, no storage, no secrets.
   Everything here is deterministic given its inputs: smart start
   suggestions (time of day + tasks/memories the app has actually
   loaded), global-search matching over already-loaded local data,
   task display state + the actions the tasks API really accepts,
   and safe artifact-preview classification (HTML source is shown
   escaped; it runs only on explicit user action, inside a
   sandbox="allow-scripts" srcdoc iframe carrying the strict CSP
   built by htmlPreviewDocument below — never in the app origin). */
(function (global) {
  "use strict";

  /* ---------------- text normalisation / search ---------------- */
  /* Arabic-aware folding so "إنجاز" matches "انجاز" and "مهمة" matches
     "مهمه": strip harakat/tatweel, fold hamza forms, ى->ي, ة->ه. */
  function foldChar(ch) {
    if (/[\u064B-\u065F\u0640]/.test(ch)) return "";
    if (ch === "إ" || ch === "أ" || ch === "آ" || ch === "ٱ") return "ا";
    if (ch === "ى" || ch === "ئ") return "ي";
    if (ch === "ة") return "ه";
    if (ch === "ؤ") return "و";
    if (ch >= "٠" && ch <= "٩") return String(ch.charCodeAt(0) - 0x660);
    if (ch >= "۰" && ch <= "۹") return String(ch.charCodeAt(0) - 0x6f0);
    return ch.toLowerCase();
  }
  function normalizeSearchText(value) {
    var out = "";
    var src = String(value == null ? "" : value);
    for (var i = 0; i < src.length; i++) out += foldChar(src[i]);
    return out.replace(/\s+/g, " ").trim();
  }
  /* Normalised text plus a map back to original indexes, so a match
     found in folded text can be highlighted in the original. */
  function foldWithMap(src) {
    var folded = "", map = [];
    for (var i = 0; i < src.length; i++) {
      var f = foldChar(src[i]);
      for (var j = 0; j < f.length; j++) { folded += f[j]; map.push(i); }
    }
    return { folded: folded, map: map };
  }
  function queryTokens(query) {
    var n = normalizeSearchText(query);
    return n ? n.split(" ").filter(Boolean).slice(0, 8) : [];
  }
  /* "المهمة" should also match "مهمة": try the token with and without
     the Arabic definite article. */
  function tokenVariants(token) {
    var variants = [token];
    if (token.length > 4 && token.indexOf("ال") === 0)
      variants.push(token.slice(2));
    return variants;
  }
  /* Ranges [start,end) in the ORIGINAL text matching any query token. */
  function matchRanges(text, query) {
    var src = String(text == null ? "" : text);
    var tokens = queryTokens(query);
    if (!src || !tokens.length) return [];
    var folded = foldWithMap(src);
    var ranges = [];
    tokens.forEach(function (token) {
      tokenVariants(token).forEach(function (variant) {
        var from = 0;
        for (var guard = 0; guard < 20; guard++) {
          var at = folded.folded.indexOf(variant, from);
          if (at === -1) break;
          var start = folded.map[at];
          var end = folded.map[at + variant.length - 1] + 1;
          ranges.push([start, end]);
          from = at + variant.length;
        }
      });
    });
    ranges.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    var merged = [];
    ranges.forEach(function (r) {
      var last = merged[merged.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else merged.push([r[0], r[1]]);
    });
    return merged;
  }
  function snippetFor(text, query, radius) {
    var src = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    var r = typeof radius === "number" && radius > 0 ? radius : 70;
    if (src.length <= r * 2 + 20) return src;
    var ranges = matchRanges(src, query);
    if (!ranges.length) return src.slice(0, r * 2) + "…";
    var start = Math.max(0, ranges[0][0] - r);
    var end = Math.min(src.length, ranges[0][1] + r);
    return (start > 0 ? "…" : "") + src.slice(start, end) +
      (end < src.length ? "…" : "");
  }
  /* entries: [{kind,id,title,body,...}] — every query token must match
     title or body (AND). Title hits outrank body hits; ties keep the
     caller's order (newest first). Returns copies with score+snippet. */
  function searchEntries(entries, query, limit) {
    var tokens = queryTokens(query);
    var cap = typeof limit === "number" && limit > 0 ? limit : 60;
    if (!tokens.length || !Array.isArray(entries)) return [];
    var scored = [];
    entries.forEach(function (entry, index) {
      if (!entry || typeof entry !== "object") return;
      var title = normalizeSearchText(entry.title);
      var body = normalizeSearchText(entry.body);
      var score = 0;
      for (var i = 0; i < tokens.length; i++) {
        var variants = tokenVariants(tokens[i]);
        var inTitle = variants.some(function (v) { return title.indexOf(v) !== -1; });
        var inBody = variants.some(function (v) { return body.indexOf(v) !== -1; });
        if (!inTitle && !inBody) return;
        score += inTitle ? 10 : 3;
        if (variants.some(function (v) { return title.indexOf(v) === 0; })) score += 2;
      }
      var out = {};
      Object.keys(entry).forEach(function (k) { out[k] = entry[k]; });
      out.score = score;
      out.snippet = snippetFor(entry.body || entry.title || "", query);
      out._index = index;
      scored.push(out);
    });
    scored.sort(function (a, b) { return b.score - a.score || a._index - b._index; });
    return scored.slice(0, cap).map(function (entry) {
      delete entry._index;
      return entry;
    });
  }

  /* ---------------- task display state + real actions ---------------- */
  function normStatus(status) {
    var k = String(status || "").toLowerCase().replace(/[\s-]+/g, "_");
    var map = {
      planning: "planning", plan: "planning", pending: "pending",
      queued: "pending", approved: "pending",
      waiting: "waiting", needs_approval: "waiting",
      awaiting_approval: "waiting",
      running: "running", in_progress: "running", working: "running",
      completed: "completed", complete: "completed", done: "completed",
      success: "completed", succeeded: "completed", finished: "completed",
      error: "error", failed: "error", failure: "error",
      cancelled: "cancelled", canceled: "cancelled", stopped: "cancelled",
      paused: "paused", interrupted: "paused", skipped: "skipped"
    };
    return map[k] || "running";
  }
  function stepCounts(task) {
    var steps = task && Array.isArray(task.steps) ? task.steps : [];
    var done = 0, failed = 0;
    steps.forEach(function (st) {
      var s = normStatus(st && st.status);
      if (s === "completed") done++;
      else if (s === "error") failed++;
    });
    return { total: steps.length, done: done, failed: failed };
  }
  /* One clear display state per card. "approval" = waiting on the
     user; "partial" = failed (or finished) with real work already
     done — completed steps, a result, or output files survive, so
     the card must not read as a plain failure/completion. */
  function taskDisplayState(task, artifacts) {
    var status = normStatus(task && task.status);
    var counts = stepCounts(task);
    var files = Array.isArray(artifacts) ? artifacts
      : (task && Array.isArray(task.artifacts) ? task.artifacts : []);
    var hasWork = counts.done > 0 || files.length > 0 ||
      !!(task && typeof task.result === "string" && task.result.trim());
    var state = status;
    if ((status === "waiting" ||
        (task && task.needsApproval === true && status !== "completed" &&
         status !== "cancelled" && status !== "error"))) state = "approval";
    else if (status === "error" && hasWork) state = "partial";
    else if (status === "completed" && counts.failed > 0) state = "partial";
    else if (task && task.partial === true &&
        (status === "completed" || status === "error")) state = "partial";
    var pct = null;
    if (task && typeof task.progressPct === "number" && isFinite(task.progressPct))
      pct = Math.max(0, Math.min(100, Math.round(task.progressPct)));
    else if (counts.total > 0) pct = Math.round((counts.done / counts.total) * 100);
    if (status === "completed" && state === "completed") pct = 100;
    var labelKey = {
      planning: "taskPlanning", pending: "taskPending", running: "taskRunning",
      approval: "taskWaiting", waiting: "taskWaiting", paused: "taskPaused",
      partial: "taskPartial", error: "taskError", completed: "taskCompleted",
      cancelled: "taskCancelled", skipped: "taskSkipped"
    }[state] || "taskRunning";
    return { state: state, status: status, labelKey: labelKey, pct: pct,
      doneSteps: counts.done, totalSteps: counts.total };
  }
  /* Mirror of the tasks API state machine (functions/_db.js
     TRANSITIONS + clarifyTask): approve only from awaiting_approval,
     pause from pending/awaiting/approved/running, resume from
     paused/cancelled/failed, cancel from anything not completed or
     cancelled, clarify on anything not completed/cancelled. The UI
     offers exactly these — never a button the backend would 409. */
  function taskActionsFor(task) {
    var status = normStatus(task && task.status);
    var actions = [];
    if (status === "waiting") actions.push("approve", "reject");
    if (status === "pending" || status === "waiting" || status === "running")
      actions.push("pause");
    if (status === "paused" || status === "error" || status === "cancelled")
      actions.push("resume");
    if (status !== "completed" && status !== "cancelled" && status !== "skipped")
      actions.push("clarify");
    if (status !== "completed" && status !== "cancelled" && status !== "skipped")
      actions.push("cancel");
    return actions;
  }

  /* ---------------- artifact preview classification ---------------- */
  var CODE_EXTS = ["js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go",
    "rs", "java", "c", "h", "cpp", "cs", "php", "sh", "bash", "zsh", "sql",
    "css", "scss", "json", "jsonl", "yaml", "yml", "toml", "ini", "xml",
    "svg", "vue", "svelte"];
  var TEXT_EXTS = ["txt", "log", "csv", "tsv", "text"];
  function artifactKind(artifact) {
    var name = String((artifact && artifact.name) || "").toLowerCase();
    var ext = name.indexOf(".") !== -1 ? name.split(".").pop() : "";
    var mime = String((artifact && artifact.mime) || "").toLowerCase();
    if (ext === "md" || ext === "markdown" || mime === "text/markdown")
      return "markdown";
    if (ext === "html" || ext === "htm" || mime === "text/html") return "html";
    if (CODE_EXTS.indexOf(ext) !== -1 || mime === "application/json" ||
        /^text\/(javascript|css|xml|x-)/.test(mime)) return "code";
    if (TEXT_EXTS.indexOf(ext) !== -1 || mime.indexOf("text/") === 0)
      return "text";
    return "other";
  }
  /* Preview classification. Markdown renders through the app's escaped
     markdown renderer; code/text show as escaped source in a <pre>.
     HTML is "runnable": source first (escaped), and only when the user
     presses Run does app.js put htmlPreviewDocument(content) into an
     iframe with sandbox="allow-scripts" and nothing else (opaque
     origin: no app DOM/storage/cookies, no forms/popups/top-nav).
     HTML with no inline content is still previewable when a live
     signed download URL can be fetched for the source (see
     signedArtifactFetchUrl); an expired link is not. */
  function artifactPreview(artifact, opts) {
    opts = opts || {};
    var kind = artifactKind(artifact);
    var hasContent = !!(artifact && typeof artifact.content === "string" &&
      artifact.content.length && !artifact.contentOmitted &&
      artifact.encoding !== "base64");
    if (kind === "html") {
      var fetchable = !hasContent &&
        !!signedArtifactFetchUrl(artifact, opts.origin || "", opts.now);
      return { kind: kind, mode: (hasContent || fetchable) ? "html" : null,
        previewable: !!(hasContent || fetchable), runnable: true,
        needsFetch: fetchable };
    }
    var mode = kind === "markdown" ? "markdown"
      : kind === "code" ? "code"
      : kind === "text" ? "text" : null;
    return { kind: kind, mode: hasContent ? mode : null,
      previewable: !!(hasContent && mode), runnable: false,
      needsFetch: false };
  }
  /* Only our own signed file links may be fetched for preview source:
     /api/files/<id>?t=<token>, relative or absolute on the app origin.
     Anything else (external, protocol-relative, javascript:, a path
     trick) returns "" and the UI must not fetch it. An expired signed
     link (expiresAt in the past) is likewise refused up front. */
  function signedArtifactFetchUrl(artifact, origin, now) {
    var url = artifact && typeof artifact.downloadUrl === "string"
      ? artifact.downloadUrl : "";
    if (!url) return "";
    if (artifact.expiresAt) {
      var exp = Date.parse(artifact.expiresAt);
      var at = typeof now === "number" ? now : Date.now();
      if (!isFinite(exp) || exp <= at) return "";
    }
    if (/^\/api\/files\/[A-Za-z0-9-]+\?t=[A-Za-z0-9_.-]+$/.test(url))
      return url;
    if (origin && url.indexOf(origin + "/api/files/") === 0 &&
        /^\/api\/files\/[A-Za-z0-9-]+\?t=[A-Za-z0-9_.-]+$/
          .test(url.slice(origin.length)))
      return url;
    return "";
  }
  /* CSP for the srcdoc preview document, injected as a <meta> before
     any artifact markup can load or run anything. Inline script/style
     only (that is the artifact itself); every network channel is
     closed (connect-src 'none', no external img/font/media/frame/
     worker/object), forms and <base> are dead, and data:/blob: are
     the only subresources (canvas exports, inline images). No
     'unsafe-eval'. NOTE: a srcdoc document also inherits the app
     page's CSP, so until the shell CSP is revisited by its owner,
     production may still block the inline scripts — the frame then
     renders HTML/CSS only and never becomes less safe. */
  var HTML_PREVIEW_CSP = "default-src 'none'; " +
    "script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
    "img-src data: blob:; font-src data:; media-src data: blob:; " +
    "connect-src 'none'; worker-src 'none'; frame-src 'none'; " +
    "object-src 'none'; base-uri 'none'; form-action 'none'";
  function htmlPreviewDocument(content) {
    var src = String(content == null ? "" : content);
    /* The artifact must not weaken or redirect its own cage: drop its
       CSP metas (ours is authoritative), meta-refresh navigations and
       <base> (base-uri 'none' already neuters it; belt and braces). */
    src = src.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*(?:content-security-policy|refresh)\b[^>]*>/gi, "");
    src = src.replace(/<base\b[^>]*>/gi, "");
    var meta = '<meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<meta http-equiv="Content-Security-Policy" content="' +
      HTML_PREVIEW_CSP + '">';
    var head = /<head\b[^>]*>/i.exec(src);
    if (head) {
      var at = head.index + head[0].length;
      return src.slice(0, at) + meta + src.slice(at);
    }
    var html = /<html\b[^>]*>/i.exec(src);
    if (html) {
      var atHtml = html.index + html[0].length;
      return src.slice(0, atHtml) + "<head>" + meta + "</head>" +
        src.slice(atHtml);
    }
    /* Bare fragment (or doctype-only): wrap it in a minimal document.
       A leading doctype is kept so standards mode is preserved. */
    var doctype = /^\s*<!doctype[^>]*>/i.exec(src);
    var body = doctype ? src.slice(doctype[0].length) : src;
    return "<!doctype html><html><head>" + meta + "</head><body>" +
      body + "</body></html>";
  }

  /* ---------------- smart start suggestions ---------------- */
  function timeBucket(hour) {
    var h = typeof hour === "number" && isFinite(hour)
      ? ((Math.floor(hour) % 24) + 24) % 24 : 12;
    if (h >= 5 && h < 12) return "morning";
    if (h >= 12 && h < 17) return "afternoon";
    if (h >= 17 && h < 23) return "evening";
    return "night";
  }
  function truncate(text, max) {
    var s = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    return s.length > max ? s.slice(0, max - 1).trim() + "…" : s;
  }
  /* Honest suggestions: task/memory entries appear ONLY when the app
     has actually loaded such data, and they quote it verbatim
     (truncated). The rest is time-of-day + generic starters. Each
     descriptor: {id, kind, labelKey?, labelText?, subKey?,
     promptKey?, promptText?, taskId?}. The app resolves i18n keys
     (with {memory} substitution) and click behaviour. */
  function smartSuggestions(input) {
    input = input || {};
    var tasks = Array.isArray(input.tasks) ? input.tasks : [];
    var memories = Array.isArray(input.memories) ? input.memories : [];
    var limit = typeof input.limit === "number" && input.limit > 0
      ? input.limit : 4;
    var out = [];
    var seen = {};
    function push(item) {
      if (out.length >= limit || seen[item.id]) return;
      seen[item.id] = true;
      out.push(item);
    }
    var byState = { approval: null, resumable: null, running: null };
    tasks.forEach(function (task) {
      if (!task || typeof task !== "object") return;
      var display = taskDisplayState(task);
      var title = truncate(task.title || task.prompt || task.message || "", 64);
      if (!title) return;
      var entry = { task: task, title: title, display: display };
      if (display.state === "approval" && !byState.approval) byState.approval = entry;
      else if ((display.status === "paused" || display.status === "error" ||
                display.status === "cancelled") && !byState.resumable)
        byState.resumable = entry;
      else if ((display.status === "running" || display.status === "pending" ||
                display.status === "planning") && !byState.running)
        byState.running = entry;
    });
    if (byState.approval) push({ id: "task-approval", kind: "task",
      labelText: byState.approval.title, subKey: "suggestTaskApproval",
      taskId: byState.approval.task.id || "" });
    if (byState.resumable) push({ id: "task-resumable", kind: "task",
      labelText: byState.resumable.title,
      subKey: byState.resumable.display.status === "paused"
        ? "suggestTaskPaused" : "suggestTaskResume",
      taskId: byState.resumable.task.id || "" });
    if (byState.running) push({ id: "task-running", kind: "task",
      labelText: byState.running.title, subKey: "suggestTaskRunning",
      taskId: byState.running.task.id || "" });
    for (var i = 0; i < memories.length && out.length < limit; i++) {
      var mem = memories[i];
      var text = truncate(mem && (mem.text || mem), 72);
      if (text.length < 3) continue;
      push({ id: "memory-" + i, kind: "memory",
        labelKey: "suggestMemoryLabel", labelText: text,
        subKey: "suggestMemorySub", promptKey: "suggestMemoryPrompt",
        promptText: text });
      break; /* one memory suggestion is enough */
    }
    var bucket = timeBucket(input.hour);
    ["1", "2"].forEach(function (n) {
      push({ id: "time-" + bucket + "-" + n, kind: "time",
        labelKey: "suggest" + bucket[0].toUpperCase() + bucket.slice(1) + n,
        promptKey: "suggest" + bucket[0].toUpperCase() + bucket.slice(1) + n });
    });
    ["suggestion1", "suggestion2", "suggestion3", "suggestion4"].forEach(
      function (key) {
        push({ id: key, kind: "generic", labelKey: key, promptKey: key });
      });
    return out.slice(0, limit);
  }

  function cleanTaskLabel(text) {
    return String(text == null ? "" : text)
      .replace(/^\s*(?:step|الخطوة)\s*\d+\s*[:.\-–—]?\s*/i, "")
      .replace(/\s+/g, " ").trim();
  }
  function goalSummary(goals, tasks) {
    goals = Array.isArray(goals) ? goals : [];
    tasks = Array.isArray(tasks) ? tasks : [];
    var doneTasks = tasks.filter(function (t) {
      return t && (t.status === "completed" || t.status === "done");
    }).length;
    var activeTasks = tasks.filter(function (t) {
      return t && ["pending","planning","running","waiting","paused"].indexOf(t.status) !== -1;
    }).length;
    return { goals: goals.length,
      doneGoals: goals.filter(function (g) { return g && g.done; }).length,
      activeGoals: goals.filter(function (g) { return g && !g.done; }).length,
      doneTasks: doneTasks, activeTasks: activeTasks };
  }

  /* ---------------- audit fixes: identity / merge / caps ---------------- */
  var TERMINAL = { completed: 1, error: 1, cancelled: 1, skipped: 1 };
  function isTerminalStatus(status) { return !!TERMINAL[normStatus(status)]; }
  /* Cap a task list without ever evicting live work: every nonterminal
     task survives (newest first if they alone exceed the cap is the
     only lossy case, and then oldest live tasks are kept over newer
     terminal ones), terminal tasks fill the remaining slots newest
     first. Result sorted newest-updated first. */
  function capTasks(tasks, cap) {
    var limit = typeof cap === "number" && cap > 0 ? cap : 50;
    var list = (Array.isArray(tasks) ? tasks : []).filter(Boolean).slice()
      .sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
    if (list.length <= limit) return list;
    var live = list.filter(function (t) { return !isTerminalStatus(t.status); });
    var done = list.filter(function (t) { return isTerminalStatus(t.status); });
    var kept = live.slice(0, limit);
    kept = kept.concat(done.slice(0, Math.max(0, limit - kept.length)));
    return kept.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
  }
  /* Stale-merge guard: an older (or equal-timestamp regressing) copy
     never overwrites a newer/terminal known task. Equal timestamps
     keep the richer record (result/artifacts) and terminal state. */
  function mergeTaskLists(existing, incoming, cap) {
    var byId = {}, order = [];
    function richness(t) {
      return (t && t.result ? 2 : 0) +
        (t && Array.isArray(t.artifacts) && t.artifacts.length ? 1 : 0);
    }
    function offer(task, isIncoming) {
      if (!task || !task.id) return;
      var prev = byId[task.id];
      if (!prev) { byId[task.id] = task; order.push(task.id); return; }
      var pu = prev.updatedAt || 0, tu = task.updatedAt || 0;
      if (tu > pu) {
        /* Terminal is final: a newer nonterminal echo (clock skew /
           eventually-consistent list) must not resurrect live state
           unless it is strictly newer AND carries a result. */
        if (isTerminalStatus(prev.status) && !isTerminalStatus(task.status) &&
            !(task.result && tu > pu + 60000)) return;
        byId[task.id] = task; return;
      }
      if (tu === pu && isIncoming) {
        if (isTerminalStatus(prev.status) && !isTerminalStatus(task.status)) return;
        if (richness(task) > richness(prev)) byId[task.id] = task;
      }
    }
    (existing || []).forEach(function (t) { offer(t, false); });
    (incoming || []).forEach(function (t) { offer(t, true); });
    return capTasks(order.map(function (id) { return byId[id]; }), cap);
  }
  /* Message union for account sync: stable id wins; legacy messages
     without id fall back to role+createdAt+content so the same legacy
     message on two devices dedupes instead of duplicating, while two
     genuinely identical texts at different times stay separate.
     A finished copy beats streaming/error copies of the same id. */
  function messageKey(m) {
    if (m && typeof m.id === "string" && m.id) return "id:" + m.id;
    if (m && m.backgroundTaskId) return "bg:" + m.backgroundTaskId;
    return "legacy:" + (m && m.role) + ":" + (m && m.createdAt || 0) +
      ":" + String((m && m.content) || "").slice(0, 200);
  }
  function messageRank(m) {
    if (!m) return 0;
    var r = m.status === "done" ? 3 : m.status === "stopped" ? 2
      : m.status === "error" ? 1 : 0;
    return r * 1000000 + Math.min(999999, String(m.content || "").length);
  }
  function mergeMessageLists(a, b) {
    var byKey = {}, out = [];
    (a || []).concat(b || []).forEach(function (m) {
      if (!m || typeof m !== "object") return;
      var key = messageKey(m), prev = byKey[key];
      if (!prev) { byKey[key] = m; out.push(m); return; }
      var winner = messageRank(m) > messageRank(prev) ? m : prev;
      var loser = winner === m ? prev : m;
      /* Preserve identity/timing from whichever copy has them. */
      var merged = {};
      Object.keys(loser).forEach(function (k) { merged[k] = loser[k]; });
      Object.keys(winner).forEach(function (k) { merged[k] = winner[k]; });
      if (!merged.id && loser.id) merged.id = loser.id;
      if (!merged.createdAt && loser.createdAt) merged.createdAt = loser.createdAt;
      if (loser.createdAt && merged.createdAt)
        merged.createdAt = Math.min(loser.createdAt, merged.createdAt);
      byKey[key] = merged;
      out[out.indexOf(prev)] = merged;
    });
    return out.sort(function (x, y) {
      return ((x.createdAt || 0) - (y.createdAt || 0)) ||
        String(x.id || "").localeCompare(String(y.id || ""));
    });
  }
  /* Foreground mirror tasks (Hark #42): every completed foreground
     chat run is mirrored server-side as a stored task with
     background:false, source:"chat" and a flattened, truncated result
     for history/artifacts. That mirror is NOT a background task: it
     must never be re-inserted into the main conversation (the real
     reply is already there — re-inserting duplicates and truncates
     it) nor listed in the tasks panel. Only an explicit false marks
     a mirror; legacy tasks without the flag stay eligible. */
  function isForegroundMirrorTask(task) {
    return !!task && task.background === false;
  }
  function isMainConversationTask(task, mainChatId) {
    if (!task || isForegroundMirrorTask(task)) return false;
    if (task.conversationId === (mainChatId || "main") ||
        task.source === "chat") return true;
    return !task.conversationId && !task.source; /* legacy */
  }
  /* Remove duplicate messages a pre-fix client already inserted for
     foreground mirrors. A message is a duplicate only when it is
     keyed by backgroundTaskId AND that id is a known foreground
     mirror (from the server list) or its own stored task says
     background:false. The genuine foreground reply carries no
     backgroundTaskId, so it can never be pruned here. Returns
     { messages, removed } without mutating the input array. */
  function pruneForegroundMirrorMessages(messages, serverTasks) {
    var mirrorIds = {};
    (serverTasks || []).forEach(function (t) {
      if (t && t.id && isForegroundMirrorTask(t)) mirrorIds[t.id] = 1;
    });
    var list = Array.isArray(messages) ? messages : [];
    var kept = list.filter(function (m) {
      if (!m || m.role !== "assistant" || !m.backgroundTaskId) return true;
      if (mirrorIds[m.backgroundTaskId]) return false;
      return !(m.task && m.task.background === false);
    });
    return { messages: kept, removed: list.length - kept.length };
  }
  function maskGuestId(id) {
    var s = String(id || "");
    if (!s) return "—";
    return "••••" + s.slice(-4);
  }
  /* Redirect allowlist: only https on known provider hosts (exact or
     subdomain), never javascript:/data:/protocol-relative tricks. */
  var REDIRECT_HOSTS = {
    google: ["accounts.google.com"],
    checkout: ["checkout.paddle.com", "buy.paddle.com", "paddle.com",
      "lemonsqueezy.com", "moyasar.com", "tap.company", "checkout.stripe.com"]
  };
  function isAllowedRedirect(url, kind) {
    var hosts = REDIRECT_HOSTS[kind] || [];
    try {
      var u = new URL(String(url || ""));
      if (u.protocol !== "https:") return false;
      return hosts.some(function (h) {
        return u.hostname === h || u.hostname.endsWith("." + h);
      });
    } catch (e) { return false; }
  }
  var api = {
    normalizeSearchText: normalizeSearchText,
    matchRanges: matchRanges,
    snippetFor: snippetFor,
    searchEntries: searchEntries,
    normStatus: normStatus,
    taskDisplayState: taskDisplayState,
    taskActionsFor: taskActionsFor,
    artifactKind: artifactKind,
    artifactPreview: artifactPreview,
    signedArtifactFetchUrl: signedArtifactFetchUrl,
    htmlPreviewDocument: htmlPreviewDocument,
    HTML_PREVIEW_CSP: HTML_PREVIEW_CSP,
    timeBucket: timeBucket,
    smartSuggestions: smartSuggestions,
    cleanTaskLabel: cleanTaskLabel,
    isTerminalStatus: isTerminalStatus,
    capTasks: capTasks,
    mergeTaskLists: mergeTaskLists,
    mergeMessageLists: mergeMessageLists,
    messageKey: messageKey,
    isForegroundMirrorTask: isForegroundMirrorTask,
    isMainConversationTask: isMainConversationTask,
    pruneForegroundMirrorMessages: pruneForegroundMirrorMessages,
    maskGuestId: maskGuestId,
    isAllowedRedirect: isAllowedRedirect,
    goalSummary: goalSummary,
    truncate: truncate
  };
  global.FATEEN_CORE_UI = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
