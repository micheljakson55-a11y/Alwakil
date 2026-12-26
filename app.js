/* Fteen frontend — vanilla JS, no build step, no API keys in the browser.
   Backend contract: POST /api/chat {messages, model, attachments, memory,
   guestId, conversationId:"main", clientRequestId} — the ONE main
   conversation is central; a reply may carry {backgroundTask:{...}} (or
   backgroundTaskId) handing long work to the server, rendered as a task
   card inside that same conversation. Background tasks:
   GET /api/tasks?guestId= -> {tasks:[...]} (tasks whose
   metadata.source is "chat", whose conversationId is "main", and legacy
   tasks with neither are merged into the main conversation), POST
   /api/tasks {guestId, prompt, lang, conversationId} creates, POST
   /api/tasks {guestId, action:"cancel"|"pause"|"resume"|"approve"|
   "clarify", taskId, message?} acts on one;
   memory sync: GET /api/memories?guestId= -> {memories:[{id,text,
   createdAt}]}, POST /api/memories {guestId, id, text} upserts one,
   DELETE /api/memories?guestId=&id= removes one. List/task/memory
   responses are also accepted bare or wrapped ({task}/{memory}) so the
   UI survives minor shape drift; every server string is textContent.
   Response: SSE (data: {"text":"<delta>"} … data: [DONE], or {"error":…};
             agent events {"task":{id,status,step,tool,message,steps:[{label,status}]}}
             and {"artifact":{name,mime,content}} may interleave with text;
             raw backend events {"type":"task","event":"plan"|"step"|"tool"|
             "artifact"|"error"|"done",...} are also accumulated client-side
             as a fallback, and artifact filename/mimeType aliases accepted)
             or JSON fallback {text} / {error} (task/artifact honoured too,
             including on error replies so created files stay downloadable). */
(function () {
  "use strict";

  var DAILY_LIMIT = 50;                 // local daily message limit (configurable)
  var MAX_ATTACHMENTS = 3;
  var MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024; // 4MB each
  var CHATS_KEY = "alwakil_chats_v1";
  var USAGE_KEY = "alwakil_usage_v1";
  var PREFS_KEY = "alwakil_prefs_v1";
  var GUEST_KEY = "alwakil_guest_v1";
  var TASKS_KEY = "alwakil_tasks_v1";
  var MEMORY_TOMBSTONES_KEY = "alwakil_memory_tombstones_v1";
  /* Memory view shows everything the server can inject into chat (its
     cap is maxMemoriesPerUser = 200), so "clear" really clears all. */
  var MEMORY_VIEW_LIMIT = 200;
  var MAX_TASK_HISTORY = 50;
  var MAX_ARTIFACT_PERSIST_CHARS = 200000; /* bigger artifacts download in-session, not stored */
  var ALLOWED_MODELS = ["gemini-flash-lite-latest", "gemini-2.5-flash"];
  var I18N = window.ALWAKIL_I18N || { ar: {}, en: {} };
  /* Pure core-UI logic (core-ui.js): smart suggestions, global
     search matching, task display state/actions, artifact preview
     classification. Loaded before app.js; guarded so a missing
     script degrades to the previous generic suggestions. */
  var CORE = window.FATEEN_CORE_UI || null;

  var $ = function (id) { return document.getElementById(id); };
  var els = {};
  ["sidebar","scrim","menuBtn","sidebarClose","brandHome","companionSelect","chatIntro","memoryList","memoryAddInput","memoryAddBtn",
   "usageMini","chatTitle","agentStatus","settingsSearchInput","settingsSearchEmpty","settingsPlanPercent","settingsPlanMeta","settingsAgentName","settingsAgentMeta","settingsAgentInitial","identityAgentName","identityAddressingValue","identityResetBtn","usagePointsValue","usageRenewalValue","usageCosts","storageValue","settingsBack","settingsTitle","settingsPlanName","settingsPlanPoints","settingsPlanFill","settingsThemeValue","settingsLangValue","notificationStatus","notificationEnableBtn","inAppNotifToggle","inAppNotifValue","settingsOwnerRow","settingsReturnBtn","installStatus",
   "chatScroll","emptyState","emptyGreeting","suggestions","messages","searchBtn","searchInput","searchResults","searchStatus","liveStatus","notice","attachPreview",
   "composerForm","composerInput","attachBtn","fileInput","sendBtn","stopBtn","micBtn",
   "themeSelect","langSelect","memoryName","memoryStyle","savedNote",
   "clearMemoryBtn","clearChatsBtn","exportBtn","importBtn","importInput","clearAllBtn",
   "dataNote","taskDetail","bgTaskForm","bgTaskInput","bgTaskBtn","serverTaskList","serverTaskNote","memorySyncNote","installBtn","smartBanner","smartBannerClose","smartBannerSub","smartBannerBtn","smartBannerHelp","offlineBanner","updateBanner","updateBtn",
   "updateDismiss","errorBanner","errorReload","errorDismiss","profileName","profileAvatar","sidebarPlan","billingBalance","planGrid","pointsCosts","checkoutNote",
   "sidebarProfileName","sidebarAvatar","guestId","guestSince","composerWrap","bottomNav","ideasView","goalsView","schedulesView","libraryView","connectorsView","ideasContent","goalsContent","schedulesContent","libraryContent","connectorsContent","edgeSwipe","sidebarPin","timezoneSelect","skipLink","viewAnnouncer","navChatBtn","ftue","ftueName","ftueLang","ftueStyle","ftueLegalText","logoutGuestBtn","replayIntroBtn","landingLegalText","ftueReturnBtn","deleteServerBtn","serverDataNote","feedbackInput","feedbackBtn","feedbackNote"].forEach(function (id) { els[id] = $(id); });

  /* ---------------- app shell height (keyboard-safe) ----------------
     The page never scrolls; only the messages area does. Track the visual
     viewport so the fixed shell (and composer) shrink above the on-screen
     keyboard on iOS/Android instead of being pushed off or leaving a long
     empty scroll region behind. */
  (function trackViewport() {
    var root = document.documentElement;
    var raf = 0;
    function apply() {
      if (raf) return;
      raf = requestAnimationFrame(function () {
        raf = 0;
        var vv = window.visualViewport;
        /* Pinch-zoom shrinks visualViewport too; only keyboard/rotation
           (scale ~1) should resize the shell, never fight user zoom. */
        var zoomed = vv && vv.scale && Math.abs(vv.scale - 1) > 0.01;
        var h = zoomed ? window.innerHeight : (vv ? vv.height : window.innerHeight);
        var top = zoomed ? 0 : (vv ? vv.offsetTop : 0);
        if (h > 0) root.style.setProperty("--app-h", Math.round(h) + "px");
        root.style.setProperty("--app-top", Math.round(top) + "px");
        /* Android resizes-content shrinks innerHeight too: compare with
           the tallest visual height seen in this orientation. */
        var orient = window.innerWidth > window.innerHeight ? "l" : "p";
        if (trackViewport._o !== orient) { trackViewport._o = orient; trackViewport._max = h; }
        trackViewport._max = Math.max(trackViewport._max || 0, h);
        var keyboardH = Math.max(0, (trackViewport._max || h) - h, window.innerHeight - h);
        root.style.setProperty("--keyboard-h", Math.round(keyboardH) + "px");
        var coarse = window.matchMedia && window.matchMedia("(pointer:coarse)").matches;
        document.body.classList.toggle("keyboard-open", !!coarse && keyboardH > 120);
      /* Keyboard/rotation/resize changes the visible height: a user who
         was pinned to the latest message stays pinned above the keyboard.
         (stickToBottom/currentView are declared below; both are falsy on
         the very first apply() call, so this is a no-op then.) */
      if (typeof stickToBottom !== "undefined" && stickToBottom &&
          typeof currentView !== "undefined" && currentView === "chat") {
        scrollToBottom();
      }
      });
    }
    apply();
    if (window.visualViewport) {
      visualViewport.addEventListener("resize", apply);
      visualViewport.addEventListener("scroll", apply);
    }
    window.addEventListener("resize", apply);
    window.addEventListener("orientationchange", function () {
      setTimeout(apply, 60); setTimeout(apply, 300);
    });
  })();

  /* ---------------- state ---------------- */
  function loadJSON(key, fallback) {
    try { var v = JSON.parse(localStorage.getItem(key) || "null"); return v == null ? fallback : v; }
    catch (e) { return fallback; }
  }
  var storageFullNotified = false;
  function saveJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (e) {
      /* Quota/blocked storage must never fail silently: the user
         would believe chats/prefs saved. Notify once per session
         (deferred until the notice element + i18n are usable). */
      if (!storageFullNotified) {
        storageFullNotified = true;
        setTimeout(function () {
          try { showNotice(t("storageFull")); } catch (err) {}
        }, 0);
      }
      return false;
    }
  }

  var prefs = loadJSON(PREFS_KEY, {});
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) prefs = {};
  if (prefs.lang !== "en" && prefs.lang !== "ar") prefs.lang = "ar";
  if (prefs.theme !== "light" && prefs.theme !== "dark") {
    prefs.theme = window.matchMedia && matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  prefs.model = ALLOWED_MODELS[0]; /* model routing is internal; no picker */
  prefs.memoryName = typeof prefs.memoryName === "string" ? prefs.memoryName : "";
  prefs.onboardingDone = prefs.onboardingDone === true;
  prefs.installBannerDismissed = prefs.installBannerDismissed === true;
  prefs.inAppNotifications = prefs.inAppNotifications !== false; /* Hark #77: persisted toggle, default on */
  prefs.memoryStyle = typeof prefs.memoryStyle === "string" ? prefs.memoryStyle : "";
  prefs.timezone = typeof prefs.timezone === "string" && prefs.timezone ? prefs.timezone : "Asia/Riyadh";
  /* Companion names offered to a new user inside the one main chat.
     OWNER: replace these three names here only — everything else
     (onboarding choices, Settings, stored value) follows this list. */
  var AGENT_NAMES={female:["رين","أريل","لورن","إيرس","أليور","لوكا"],male:["إيرون","أودن","تاير","كاسر","فارن","ألدن","تيرون","اندر","ثاير","مايلز","نولان","إليوت","إيفان","آسر","رافل"],neutral:["ميلو","تيو","لوكا","أوري","رين","أريل","إيلان","لورن","إيرس","أليكس"]};
  var COMPANION_NAME_OPTIONS=[];
  function namesSimilar(a,b){var x=a.replace(/[إأآ]/g,"ا"),y=b.replace(/[إأآ]/g,"ا");if(x.slice(0,2)===y.slice(0,2))return true;var shared=0;x.split("").forEach(function(c){if(y.indexOf(c)!==-1)shared++;});return shared>=Math.min(x.length,y.length)-1;}
  function pickAgentNames(addressing){var want=addressing==="female"?[["female",2],["neutral",2]]:addressing==="male"?[["male",2],["neutral",2]]:[["neutral",4]];var out=[];want.forEach(function(part){var pool=AGENT_NAMES[part[0]].slice();for(var i=pool.length-1;i>0;i--){var j=Math.floor(Math.random()*(i+1));var tmp=pool[i];pool[i]=pool[j];pool[j]=tmp;}var got=0;for(var k=0;k<pool.length&&got<part[1];k++){if(out.indexOf(pool[k])!==-1||out.some(function(n){return namesSimilar(n,pool[k]);}))continue;out.push(pool[k]);got++;}for(var m=0;m<pool.length&&got<part[1];m++){if(out.indexOf(pool[m])===-1){out.push(pool[m]);got++;}}});for(var i=out.length-1;i>0;i--){var j=Math.floor(Math.random()*(i+1));var tmp=out[i];out[i]=out[j];out[j]=tmp;}return out.slice(0,4);}
  delete prefs.persona; /* legacy selectable personalities removed: only فطين */
  prefs.companionName = typeof prefs.companionName === "string" ? prefs.companionName.slice(0, 40) : "";
  prefs.addressing = ["female","male","neutral"].indexOf(prefs.addressing) !== -1 ? prefs.addressing : "";
  prefs.identityDone = prefs.identityDone === true || !!prefs.companionName;
  prefs.chatIntroDone = prefs.chatIntroDone === true;
  prefs.chatIntroStep = prefs.chatIntroStep === "choose" ? "choose" : "name";
  prefs.memories = Array.isArray(prefs.memories) ? prefs.memories.filter(function (m) {
    return m && typeof m.text === "string" && m.text.trim() &&
      m.kind !== "task_summary" && !/^task summary\s*:/i.test(m.text.trim());
  }).slice(0, MEMORY_VIEW_LIMIT).map(function (m) {
    var mem = { id: typeof m.id === "string" && m.id ? m.id : "mem-" + Math.random().toString(36).slice(2, 9),
      text: m.text.trim().slice(0, 160), createdAt: typeof m.createdAt === "number" ? m.createdAt : Date.now() };
    if (typeof m.serverId === "string" && m.serverId) mem.serverId = m.serverId.slice(0, 120);
    return mem;
  }) : [];

  /* Guest identity: stable anonymous id minted on this device. It is NOT
     an account; it is sent to our own API as guestId so background tasks
     and memories persist server-side per guest, and when Supabase Auth
     lands it is the migration key for claiming them into the account. */
  var guest = loadJSON(GUEST_KEY, null);
  if (!guest || typeof guest.id !== "string" || !guest.id || typeof guest.createdAt !== "number") {
    var rand = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
      : (window.crypto && crypto.getRandomValues)
        ? Array.from(crypto.getRandomValues(new Uint8Array(16)),
            function (b) { return b.toString(16).padStart(2, "0"); }).join("")
        : uid() + uid();
    guest = { id: "guest-" + rand, createdAt: Date.now() };
    saveJSON(GUEST_KEY, guest);
  }

  var chats = loadJSON(CHATS_KEY, []);
  if (!Array.isArray(chats)) chats = [];
  chats = chats.filter(function (c) {
    return c && typeof c.id === "string" && c.id && Array.isArray(c.messages);
  }).map(function (c) {
    c.title = typeof c.title === "string" ? c.title : "";
    c.createdAt = typeof c.createdAt === "number" ? c.createdAt : 0;
    c.updatedAt = typeof c.updatedAt === "number" ? c.updatedAt : c.createdAt;
    c.messages = c.messages.filter(function (m) {
      return m && (m.role === "user" || m.role === "assistant")
        && typeof m.content === "string";
    }).map(function (m) {
      /* Stable identity for sync union: mint once, persist via the
         migration save below, never re-mint on later loads. Legacy
         createdAt falls back to chat time (order preserved by the
         deterministic merge + array order until first sync sort). */
      if (typeof m.id !== "string" || !m.id)
        m.id = "msg-" + Date.now().toString(36) + "-" +
          Math.random().toString(36).slice(2, 10);
      if (typeof m.createdAt !== "number" || !isFinite(m.createdAt) || m.createdAt <= 0)
        m.createdAt = c.createdAt || Date.now();
      /* A background-task message is keyed by backgroundTaskId: the work
         lives on the server, so an interrupted foreground stream (page
         closed mid-reply) must NEVER mark it error/cancelled — the card
         is restored from cache and refreshed by polling instead. */
      var bgId = m.role === "assistant" && typeof m.backgroundTaskId === "string"
        ? cleanTaskStr(m.backgroundTaskId, 120) : "";
      if (bgId) m.backgroundTaskId = bgId; else delete m.backgroundTaskId;
      if (bgId) {
        m.status = "done"; delete m.errorKind; delete m.errorMessage;
      } else if (m.status === "streaming") {
        /* Page closed/left mid-stream: this was a foreground chat run,
           NOT a background task. Say so precisely instead of the
           generic connection error; keep any partial text/artifacts. */
        m.status = (m.content || (m.artifacts && m.artifacts.length)) ? "stopped" : "error";
        if (m.status === "error") { m.errorKind = "interrupted"; delete m.errorMessage; }
      }
      if (m.attachments && !Array.isArray(m.attachments)) delete m.attachments;
      /* #28 continuation token: keep only a well-formed opaque token
         on an assistant message; anything else is dropped on load.
         (Import never carries it — sanitiseImportedChats allowlists.) */
      if (!(m.role === "assistant" && typeof m.continuationToken === "string" &&
            m.continuationToken.length <= 1024 &&
            /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(m.continuationToken)))
        delete m.continuationToken;
      if (bgId) {
        m.task = sanitizeServerTask(Object.assign({}, m.task || {}, { id: bgId }));
        if (!m.task) { delete m.task; delete m.backgroundTaskId; }
      } else if (m.role === "assistant" && m.task) {
        m.task = sanitizeTask(m.task);
        if (!m.task) delete m.task;
        else if (!isTerminalTask(m.task.status)) {
          m.task.status = m.status === "error" ? "error" : "cancelled";
          (m.task.tools || []).forEach(function (tool) {
            if (tool.status === "running" || tool.status === "waiting")
              tool.status = m.task.status === "error" ? "error" : "cancelled";
          });
        }
      } else delete m.task;
      if (m.role === "assistant" && m.artifacts) {
        m.artifacts = sanitizeArtifacts(m.artifacts, true);
        if (!m.artifacts.length) delete m.artifacts;
      } else delete m.artifacts;
      if (m.backgroundTaskId && m.task && !m.artifacts &&
          m.task.artifacts && m.task.artifacts.length)
        m.artifacts = sanitizeArtifacts(m.task.artifacts, true);
      return m;
    });
    return c;
  }).filter(function (c) { return c.messages.length; });
  /* ONE main chat only: deterministically merge every legacy conversation
     chronologically (oldest chat first, message order preserved, id as
     tie-break) into the single persistent thread. Nothing is dropped. */
  var MAIN_CHAT_ID = "main";
  (function migrateToMainChat() {
    var sorted = chats.slice().sort(function (a, b) {
      return (a.createdAt - b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
    var messages = [];
    sorted.forEach(function (c) { messages = messages.concat(c.messages); });
    var now = Date.now();
    chats = [{ id: MAIN_CHAT_ID, title: "", createdAt: sorted.length ? sorted[0].createdAt || now : now,
      updatedAt: sorted.length ? Math.max.apply(null, sorted.map(function (c) { return c.updatedAt || 0; })) : now,
      messages: messages }];
  })();
  /* Returning users (already onboarded or with messages) skip chat intro. */
  if (!prefs.chatIntroDone && (prefs.onboardingDone || chats[0].messages.length)) prefs.chatIntroDone = true;
  var activeChatId = MAIN_CHAT_ID;

  var pendingAttachments = []; // {name, mimeType, data(base64), size}
  var attachmentsLoading = 0; /* in-flight FileReader count: send guard */
  var COMPOSER_DRAFT_KEY = "fateen_composer_draft_v1";
  var COMPOSER_MAX_CHARS = 20000; /* mirrors backend maxMessageChars */
  var draftSaveTimer = null;
  var composerDraftDirty = false;
  function saveComposerDraft() {
    composerDraftDirty = false;
    if (!els.composerInput) return;
    var value = els.composerInput.value.slice(0, COMPOSER_MAX_CHARS);
    if (value) saveJSON(COMPOSER_DRAFT_KEY, value);
    else { try { localStorage.removeItem(COMPOSER_DRAFT_KEY); } catch (e) {} }
  }
  function saveComposerDraftSoon() {
    composerDraftDirty = true;
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(saveComposerDraft, 250);
  }
  function restoreComposerDraft() {
    if (!els.composerInput || els.composerInput.value) return;
    var draft = loadJSON(COMPOSER_DRAFT_KEY, "");
    if (typeof draft === "string" && draft) {
      els.composerInput.value = draft.slice(0, COMPOSER_MAX_CHARS);
    }
  }
  var generating = false;
  var abortController = null;
  var activeStreamStop = null; // stops fetch AND the typewriter drain
  var lastRequest = null;      // {chatId, userContent, attachments} for regenerate in-session
  var codeStore = {};          // id -> raw code, for copy buttons
  var codeSeq = 0;
  var lastFocused = null;
  var currentView = "chat"; /* session-only: always boot into Chat */
  var savedChatScrollTop = 0;
  /* Scroll intent: stickToBottom means "keep me at the latest message".
     It starts true (re-entering lands at the bottom), turns false only
     when the user deliberately scrolls up, and true again when they
     scroll back near the bottom, send, open a conversation, or return
     to the Chat view. pendingChatScroll defers a restore that was
     requested while Chat was hidden (scroll metrics are 0 then). */
  var stickToBottom = true;
  var pendingChatScroll = null; /* "bottom" | scrollTop number */
  var restoringScroll = false;
  var scrollIntentSeq = 0;      /* cancels stale rAF pins */
  /* Input modality for focus rescue: programmatic refocus must never
     reopen the on-screen keyboard for touch users, while keyboard /
     fine-pointer users keep sensible focus. */
  var keyboardModality = false;
  document.addEventListener("pointerdown", function () { keyboardModality = false; }, true);
  document.addEventListener("keydown", function (e) {
    if (["Tab", "Enter", " ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].indexOf(e.key) !== -1) {
      keyboardModality = true;
    }
  }, true);
  function finePointer() {
    return !!(window.matchMedia &&
      matchMedia("(hover: hover) and (pointer: fine)").matches);
  }

  function t(key) {
    return (I18N[prefs.lang] && I18N[prefs.lang][key]) || I18N.ar[key] || key;
  }
  function savePrefs() { prefs.activeChatId = MAIN_CHAT_ID; saveJSON(PREFS_KEY, prefs); }
  function saveChats() {
    saveJSON(CHATS_KEY, chats.map(function (c) {
      return Object.assign({}, c, { messages: c.messages.map(function (m) {
        var out = m;
        if (m.artifacts) out = Object.assign({}, out, {
          artifacts: m.artifacts.map(function (a) { return persistedArtifact(a); }).filter(Boolean)
        });
        /* Background-task snapshots carry artifacts too: persist them
           under the same size cap, never duplicate big bodies. */
        if (m.task && m.task.artifacts && m.task.artifacts.length)
          out = Object.assign({}, out, { task: Object.assign({}, m.task, {
            artifacts: m.task.artifacts.map(function (a) {
              return persistedArtifact(a); }).filter(Boolean) }) });
        return out;
      }) });
    }));
  }
  function activeChat() {
    for (var i = 0; i < chats.length; i++) if (chats[i].id === activeChatId) return chats[i];
    return null;
  }
  saveJSON(CHATS_KEY, chats); /* persist one-main-chat migration */
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 9); }
  function newMessage(fields) {
    return Object.assign({ id: "msg-" + uid(), createdAt: Date.now() }, fields || {});
  }

  /* ---------------- نقاط فطين (server balance) ----------------
     Free 30/day; Pro 6,000/month (≈200/day, 400/day fair cap),
     59 SAR / $16. The server is authoritative: reserve before work,
     settle to actual tool cost, refund failures. This UI only
     renders /api/billing and billing events from chat replies. */
  var billingState = null;
  function billingView() {
    if (billingState && billingState.points) return billingState;
    return { plan: "free",
      points: { remaining: 30, periodLimit: 30, periodUsed: 0, period: "day" },
      checkout: { enabled: false, providers: [] }, premiumModels: {} };
  }
  function fmtNum(n) {
    try { return new Intl.NumberFormat(prefs.lang === "ar" ? "ar" : "en").format(n); }
    catch (e) { return String(n); }
  }
  function pointsLabel() {
    var v = billingView(), pts = v.points || {};
    if (v.pointsDisabled) return t("pointsName") + ": " + t("pointsDisabled");
    return t("pointsName") + ": " + fmtNum(pts.remaining != null ? pts.remaining : 0) +
      " " + t("usageOf") + " " + fmtNum(pts.periodLimit || 30) + " " +
      (pts.period === "month" ? t("pointsMonth") : t("pointsToday"));
  }
  function renderUsage() {
    var v = billingView(), pts = v.points || {};
    var pct = v.pointsDisabled ? 0 : (pts.periodLimit ? Math.min(100, Math.round(((pts.periodUsed || 0) / pts.periodLimit) * 100)) : 0);
    var label = pointsLabel();
    if (els.usageMini) {
      els.usageMini.textContent = "";
      var span = document.createElement("span"); span.textContent = label;
      var bar = document.createElement("div"); bar.className = "usage-bar"; bar.setAttribute("aria-hidden", "true");
      var fill = document.createElement("i"); fill.style.width = pct + "%"; bar.appendChild(fill);
      els.usageMini.append(span, bar);
    }
    if (els.settingsPlanName) els.settingsPlanName.textContent = v.plan === "pro" ? t("planProName") : t("planFreeName");
    if (els.settingsPlanPoints) els.settingsPlanPoints.textContent = label;
    if (els.settingsPlanFill) els.settingsPlanFill.style.width = pct + "%";
    if (els.settingsPlanPercent) els.settingsPlanPercent.textContent=t("usagePercent").replace("{percent}",fmtNum(pct));
    var resetTxt=""; if(pts.resetsAt){try{resetTxt=t("renewal")+" "+new Intl.DateTimeFormat(prefs.lang==="ar"?"ar":"en",{dateStyle:"medium",timeStyle:"short"}).format(new Date(pts.resetsAt));}catch(e){}}
    if(els.settingsPlanMeta)els.settingsPlanMeta.textContent=resetTxt+(resetTxt?" · ":"")+t("extraBalance")+": "+t("noExtraBalance");
    if(els.usagePointsValue)els.usagePointsValue.textContent=label;
    if(els.usageRenewalValue)els.usageRenewalValue.textContent=resetTxt||"—";
    if(els.usageCosts&&els.pointsCosts)els.usageCosts.innerHTML=els.pointsCosts.innerHTML;
    if (els.sidebarPlan) {
      els.sidebarPlan.textContent = v.plan === "pro" ? t("planProName") : t("planFreeName");
    }
    renderBillingPanel();
  }
  function planCard(planId) {
    var v = billingView();
    var card = document.createElement("article");
    card.className = "plan-card" + (v.plan === planId ? " is-current" : "");
    if (v.plan === planId) {
      var badge = document.createElement("span");
      badge.className = "badge badge-available"; badge.textContent = t("currentPlan");
      card.appendChild(badge);
    }
    var h = document.createElement("h3");
    h.textContent = planId === "pro" ? t("planProName") : t("planFreeName");
    var points = document.createElement("p"); points.className = "plan-points";
    points.textContent = planId === "pro" ? t("planProPoints") : t("planFreePoints");
    var desc = document.createElement("p");
    desc.textContent = planId === "pro" ? t("planProDesc2") : t("planFreeDesc2");
    card.append(h, points, desc);
    if (planId === "pro") {
      var daily = document.createElement("p"); daily.className = "plan-limit";
      daily.textContent = t("planProDaily");
      var price = document.createElement("p"); price.className = "plan-price";
      price.textContent = t("planProPrice");
      card.append(daily, price);
      if (v.plan !== "pro") {
        var providers = ((v.checkout && v.checkout.providers) || [])
          .filter(function (p) { return p.enabled; })
          .map(function (p) { return p.id; });
        if (providers.length) {
          providers.forEach(function (id) {
            var btn = document.createElement("button");
            btn.type = "button"; btn.className = "btn btn-primary";
            btn.textContent = t("upgradePro") + " · " + id;
            btn.addEventListener("click", function () { startCheckout(id, btn); });
            card.appendChild(btn);
          });
        } else {
          var btn2 = document.createElement("button");
          btn2.type = "button"; btn2.className = "btn btn-ghost"; btn2.disabled = true;
          btn2.textContent = t("upgradePro");
          card.appendChild(btn2);
          var note = document.createElement("p"); note.className = "plan-limit";
          note.textContent = t("checkoutSoon2");
          card.appendChild(note);
        }
      }
    }
    return card;
  }
  function renderBillingPanel() {
    if (!els.planGrid) return;
    var v = billingView();
    if (els.billingBalance) {
      els.billingBalance.textContent = "";
      var strong = document.createElement("strong"); strong.textContent = pointsLabel();
      els.billingBalance.appendChild(strong);
      if (v.points && v.points.resetsAt) {
        var reset = document.createElement("span");
        try {
          reset.textContent = " · " + t("pointsReset") + " " +
            new Intl.DateTimeFormat(prefs.lang === "ar" ? "ar" : "en",
              { dateStyle: "medium", timeStyle: "short" }).format(new Date(v.points.resetsAt));
        } catch (e) { reset.textContent = ""; }
        els.billingBalance.appendChild(reset);
      }
    }
    els.planGrid.textContent = "";
    els.planGrid.append(planCard("free"), planCard("pro"));
    if (els.pointsCosts) {
      els.pointsCosts.textContent = "";
      [["costReply", "1"], ["costSearch", "2"], ["costFile", "3"],
       ["costBrowser", "5"], ["costLong", "10–20"]].forEach(function (row) {
        var item = document.createElement("div"); item.className = "points-cost";
        var name = document.createElement("span"); name.textContent = t(row[0]);
        var val = document.createElement("strong"); val.textContent = row[1]; val.dir = "ltr";
        item.append(name, val); els.pointsCosts.appendChild(item);
      });
    }
    if (els.checkoutNote) {
      var anyCheckout = !!(v.checkout && v.checkout.enabled);
      els.checkoutNote.textContent = anyCheckout ? "" : t("checkoutSoon2");
    }
  }
  function applyBilling(view) {
    if (!view || typeof view !== "object") return;
    if (view.points || view.plan) {
      billingState = Object.assign({}, billingState || {}, view);
      renderUsage();
    }
  }
  function fetchBilling() {
    var done = function (r) { return r && r.ok ? r.json() : null; };
    var p;
    if (window.FATEEN_ACCOUNT && window.FATEEN_ACCOUNT.signedIn()) {
      p = window.FATEEN_ACCOUNT.api("/api/billing").then(done);
    } else {
      p = fetch("/api/billing", { credentials: "same-origin", signal: withTimeoutSignal(null, 15000) }).then(done);
    }
    return p.then(function (d) { if (d) applyBilling(d); return d; })
      .catch(function () { return null; });
  }
  function startCheckout(provider, btn) {
    if (!window.FATEEN_ACCOUNT || !window.FATEEN_ACCOUNT.signedIn()) {
      if (els.checkoutNote) els.checkoutNote.textContent = t("signInToUpgrade");
      return;
    }
    btn.disabled = true;
    window.FATEEN_ACCOUNT.api("/api/billing", {
      method: "POST",
      body: JSON.stringify({ action: "checkout", provider: provider }),
    }).then(function (r) { return r.json().catch(function () { return {}; }); })
      .then(function (d) {
        if (d && d.url && CORE && CORE.isAllowedRedirect(d.url, "checkout")) {
          window.location.href = d.url; return;
        }
        btn.disabled = false;
        if (els.checkoutNote) els.checkoutNote.textContent = t("checkoutSoon2");
      }).catch(function () {
        btn.disabled = false;
        if (els.checkoutNote) els.checkoutNote.textContent = t("billingUnavailable");
      });
  }
  function pointsExhausted() {
    return !!(billingState && !billingState.pointsDisabled && billingState.points &&
      billingState.points.remaining <= 0);
  }
  function incrementUsage() { renderUsage(); }

  /* ---------------- i18n / theme ---------------- */
  function applyI18n() {
    document.documentElement.lang = prefs.lang;
    document.documentElement.dir = prefs.lang === "ar" ? "rtl" : "ltr";
    document.title = prefs.lang === "ar" ? "فطين | Fteen" : "Fteen | فطين";
    document.querySelectorAll("[data-i18n]").forEach(function (el) {
      if (el.id === "chatTitle") return; // dynamic
      el.textContent = t(el.getAttribute("data-i18n"));
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach(function (el) {
      el.placeholder = t(el.getAttribute("data-i18n-placeholder"));
    });
    document.querySelectorAll("[data-i18n-aria]").forEach(function (el) {
      el.setAttribute("aria-label", t(el.getAttribute("data-i18n-aria")));
    });
    document.querySelectorAll("[data-i18n-title]").forEach(function (el) {
      el.title = t(el.getAttribute("data-i18n-title"));
    });
    renderProfile();
    els.langSelect.value = prefs.lang;
    if (els.ftueLang) els.ftueLang.value = prefs.lang;
    [els.ftueLegalText, els.landingLegalText].forEach(function (el) {
      if (el && !el.hidden) el.textContent = t(el.dataset.legalKey || "ftuePrivacyText");
    });
    document.querySelectorAll(".ftue-auth-status").forEach(function (el) {
      if (!el.hidden) el.textContent = t("ftueAuthStatus");
    });
    renderSuggestions();
    renderSearchResults();
    renderTools();
    renderCompanion(); renderMemories(); renderMemorySyncNote();
    renderTaskHistory(); renderServerTasks(true);
    renderIdeas(); renderGoals(); renderLibrary(); renderConnectors(); if (window.FATEEN_SCHEDULES) window.FATEEN_SCHEDULES.render();
    document.dispatchEvent(new CustomEvent("fateen:lang"));
    renderMessages();
    renderSettingsChrome();
    renderUsage();
    renderAttachPreview();
    renderInstall();
    updateSendState();
    syncViewChrome();
  }
  function renderProfile() {
    var name = prefs.memoryName.trim();
    var display = name || t("guest");
    var initial = name ? name.charAt(0) : (prefs.lang === "ar" ? "ض" : "G");
    if (els.profileName) els.profileName.textContent = display;
    if (els.sidebarProfileName) els.sidebarProfileName.textContent = display;
    if (els.profileAvatar) els.profileAvatar.textContent = initial;
    if (els.sidebarAvatar) els.sidebarAvatar.textContent = initial;
    if (els.guestId) els.guestId.textContent = CORE ? CORE.maskGuestId(guest.id) : "••••" + guest.id.slice(-4);
    if (els.guestSince) {
      try {
        els.guestSince.textContent = new Intl.DateTimeFormat(
          prefs.lang === "ar" ? "ar" : "en", { dateStyle: "medium" }
        ).format(new Date(guest.createdAt));
      } catch (e) { els.guestSince.textContent = new Date(guest.createdAt).toLocaleDateString(); }
    }
  }
  function applyTheme() {
    document.documentElement.dataset.theme = prefs.theme;
    if (els.themeSelect) els.themeSelect.value = prefs.theme;
    document.querySelectorAll("[data-theme-choice]").forEach(function (btn) {
      var active = btn.getAttribute("data-theme-choice") === prefs.theme;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    if (els.settingsThemeValue) els.settingsThemeValue.textContent = t(prefs.theme === "light" ? "themeLight" : "themeDark");
    document.querySelectorAll('meta[name="theme-color"]').forEach(function (m) {
      m.removeAttribute("media");
      m.setAttribute("content", prefs.theme === "dark" ? "#000000" : "#fafafa");
    });
  }
  function setLang(lang) { stopDictation(); prefs.lang = lang === "en" ? "en" : "ar"; savePrefs(); applyI18n(); }
  function setTheme(theme) { prefs.theme = theme === "light" ? "light" : "dark"; savePrefs(); applyTheme(); }
  /* Settings navigation: root rows -> one focused page. Account and
     subscription keep their existing panels and return here on close. */
  var settingsPage = "root";
  function renderNotificationSettings() {
    if (els.inAppNotifToggle) {
      var inAppOn = prefs.inAppNotifications !== false;
      els.inAppNotifToggle.setAttribute("aria-checked", inAppOn ? "true" : "false");
      if (els.inAppNotifValue) els.inAppNotifValue.textContent =
        t(inAppOn ? "notificationsOn" : "notificationsOff");
    }
    if (!els.notificationStatus) return;
    var supported = "Notification" in window;
    var perm = supported ? Notification.permission : "unsupported";
    els.notificationStatus.textContent = t(
      perm === "granted" ? "notificationsGranted" :
      perm === "denied" ? "notificationsDenied" :
      perm === "default" ? "notificationsDefault" : "notificationsUnsupported");
    if (els.notificationEnableBtn) els.notificationEnableBtn.hidden = perm !== "default";
  }
  function renderSettingsChrome() {
    if (els.settingsLangValue) els.settingsLangValue.textContent =
      (prefs.lang === "ar" ? t("langAr") : t("langEn"));
    if (els.settingsMemoryValue) els.settingsMemoryValue.textContent =
      t("memoriesCount").replace("{count}", String((prefs.memories || []).length));
    if (els.settingsThemeValue) els.settingsThemeValue.textContent =
      t(prefs.theme === "light" ? "themeLight" : "themeDark");
    renderNotificationSettings();
    if (els.settingsOwnerRow) {
      els.settingsOwnerRow.hidden =
        !(typeof appConfig !== "undefined" && appConfig &&
          appConfig.ownerDashboard === true);
      if (typeof appConfig !== "undefined" && !appConfig &&
          !ownerConfigRequested && typeof loadAppConfig === "function") {
        ownerConfigRequested = true;
        loadAppConfig().then(function () { renderSettingsChrome(); });
      }
    }
    if(els.settingsAgentName)els.settingsAgentName.textContent=companionName();
    if(els.settingsAgentInitial)els.settingsAgentInitial.dataset.initial=companionName().slice(0,1);
    if(els.settingsAgentMeta)els.settingsAgentMeta.textContent=t("agentCard")+" · "+t("memoriesCount").replace("{count}",String((prefs.memories||[]).length));
    if(els.identityAgentName)els.identityAgentName.textContent=companionName();
    if(els.identityAddressingValue)els.identityAddressingValue.textContent=prefs.addressing?t("addressing"+prefs.addressing.charAt(0).toUpperCase()+prefs.addressing.slice(1)):t("addressingNeutral");
    if(els.storageValue&&navigator.storage&&navigator.storage.estimate){navigator.storage.estimate().then(function(e){if(els.storageValue)els.storageValue.textContent=e&&e.usage!=null?(Math.round(e.usage/1024/102.4)/10)+" MB":t("storageUnknown");}).catch(function(){if(els.storageValue)els.storageValue.textContent=t("storageUnknown");});}else if(els.storageValue)els.storageValue.textContent=t("storageUnknown");
    if (settingsPage !== "root") {
      var page = $("settingsPage-" + settingsPage);
      if (page && els.settingsTitle) els.settingsTitle.textContent = t(page.getAttribute("data-settings-title"));
    } else if (els.settingsTitle) els.settingsTitle.textContent = t("settings");
  }
  function showSettingsPage(page, focus, opts) {
    opts = opts || {};
    var targetPage = page || "root";
    if (!opts.noNav && !opts.fromPop &&
        typeof openPanelId !== "undefined" && openPanelId === "settingsPanel") {
      if (targetPage !== "root" && settingsPage === "root")
        pushNav({ kind: "settingsPage", page: targetPage });
      else if (targetPage !== "root" && settingsPage !== "root" &&
               targetPage !== settingsPage &&
               topNav() && topNav().kind === "settingsPage")
        replaceNav({ kind: "settingsPage", page: targetPage });
      else if (targetPage === "root" && settingsPage !== "root" &&
               topNav() && topNav().kind === "settingsPage")
        consumeNav(1);
    }
    settingsPage = targetPage;
    var root = $("settingsRoot");
    if (root) root.hidden = settingsPage !== "root";
    document.querySelectorAll(".settings-page[id^='settingsPage-']").forEach(function (el) {
      el.hidden = el.id !== "settingsPage-" + settingsPage;
    });
    if (els.settingsBack) els.settingsBack.hidden = settingsPage === "root";
    renderSettingsChrome();
    var panel = document.querySelector("#settingsPanel .panel");
    if (panel) panel.scrollTop = 0;
    if (focus !== false) {
      var target = settingsPage === "root"
        ? (lastSettingsRow && document.contains(lastSettingsRow) &&
           !lastSettingsRow.hidden ? lastSettingsRow
           : document.querySelector("#settingsRoot .settings-plan"))
        : els.settingsBack;
      if (target && !target.disabled) target.focus();
    }
  }

  /* ---------------- safe markdown ---------------- */
  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  var ICON_COPY = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';

  function renderInline(escaped) {
    var codes = [];
    var out = escaped.replace(/`([^`\n]+)`/g, function (_, c) {
      codes.push("<code>" + c + "</code>");
      return "\u0001" + (codes.length - 1) + "\u0001";
    });
    out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    out = out.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    out = out.replace(/\u0001(\d+)\u0001/g, function (_, i) { return codes[Number(i)]; });
    return out;
  }

  function renderMarkdown(src) {
    var blocks = [];
    var text = String(src == null ? "" : src)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
      .replace(/```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g, function (_, lang, code) {
        var id = "c" + (++codeSeq);
        codeStore[id] = code.replace(/\n$/, "");
        var label = escapeHtml((lang || "").trim().slice(0, 30)) || escapeHtml(t("codeLabel"));
        blocks.push('<div class="code-block"><div class="code-head"><span>' + label + "</span>" +
          '<button type="button" class="code-copy" data-copy-code="' + id + '" aria-label="' +
          escapeHtml(t("copyCode")) + '">' + ICON_COPY + "<span>" + escapeHtml(t("copy")) + "</span></button></div>" +
          "<pre><code>" + escapeHtml(codeStore[id]) + "</code></pre></div>");
        return "\n\u0000" + (blocks.length - 1) + "\u0000\n";
      });
    var lines = text.split("\n"), html = [], para = [], list = null, quoteLines = [];
    function flushPara(){ if(para.length){ html.push("<p>"+para.map(function(l){return renderInline(escapeHtml(l));}).join("<br>")+"</p>"); para=[]; } }
    function flushList(){ if(list){ html.push("<"+list.type+(list.type==="ol"&&list.start>1?' start="'+list.start+'"':"")+">"+list.items.map(function(i){return "<li>"+renderInline(escapeHtml(i))+"</li>";}).join("")+"</"+list.type+">"); list=null; } }
    function flushQuote(){ if(quoteLines.length){ html.push("<blockquote>"+quoteLines.map(function(l){return "<p>"+renderInline(escapeHtml(l))+"</p>";}).join("")+"</blockquote>"); quoteLines=[]; } }
    function flushAll(){ flushPara(); flushList(); flushQuote(); }
    function splitRow(line){ return line.trim().replace(/^\||\|$/g,"").split(/(?<!\\)\|/).map(function(c){return c.trim().replace(/\\\|/g,"|");}); }
    function isTableSep(line){ return /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.indexOf("-")>-1 && line.indexOf("|")>-1; }
    for (var i=0;i<lines.length;i++) {
      var line = lines[i];
      var block = line.match(/^\u0000(\d+)\u0000$/);
      if (block) { flushAll(); html.push(blocks[Number(block[1])]); continue; }
      if (/^\s*\|.*\|\s*$/.test(line) && i+1<lines.length && isTableSep(lines[i+1])) {
        flushAll();
        var head = splitRow(line); i++;
        var rows = [];
        while (i+1<lines.length && /^\s*\|.*\|\s*$/.test(lines[i+1])) { i++; rows.push(splitRow(lines[i])); }
        html.push('<div class="md-table-wrap"><table><thead><tr>'+head.map(function(c){return "<th>"+renderInline(escapeHtml(c))+"</th>";}).join("")+"</tr></thead><tbody>"+
          rows.map(function(r){return "<tr>"+head.map(function(_,j){return "<td>"+renderInline(escapeHtml(r[j]||""))+"</td>";}).join("")+"</tr>";}).join("")+"</tbody></table></div>");
        continue;
      }
      var heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) { flushAll(); var lvl=Math.min(heading[1].length+2,6);
        html.push("<h"+lvl+">"+renderInline(escapeHtml(heading[2]))+"</h"+lvl+">"); continue; }
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flushAll(); html.push("<hr>"); continue; }
      var quote = line.match(/^>\s?(.*)$/);
      if (quote) { flushPara(); flushList(); if (quote[1].trim()) quoteLines.push(quote[1]); continue; }
      flushQuote();
      var ul = line.match(/^\s*[-*•]\s+(.*)$/), ol = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
      if (ul || ol) { flushPara(); var type=ul?"ul":"ol";
        if (!list || list.type!==type){ flushList(); list={type:type,items:[],start:ol?Number(ol[1]):1}; }
        list.items.push(ul?ul[1]:ol[2]); continue; }
      if (!line.trim()) { flushAll(); continue; }
      flushList(); para.push(line);
    }
    flushAll();
    return html.join("");
  }

  /* ---------------- rendering: history / messages ---------------- */
  /* One main chat: history list is gone; keep a no-op for legacy calls. */
  function renderHistory() {}
  function companionName() { return prefs.companionName || t("appName"); }
  function companionOptionName(opt) { return prefs.lang === "ar" ? opt.ar : opt.en; }
  function setCompanionName(name) {
    prefs.companionName = String(name || "").trim().slice(0, 40);
    savePrefs(); renderCompanion(); renderMessages();
  }
  function renderCompanion(){if(els.companionSelect){els.companionSelect.textContent="";var o=document.createElement("option");o.value=prefs.companionName;o.textContent=companionName();els.companionSelect.appendChild(o);els.companionSelect.value=prefs.companionName;}document.querySelectorAll(".brand-text strong").forEach(function(el){el.textContent=t("appName");});renderChatIntro();renderSettingsChrome();renderAgentStatus();}
  function chatIntroNeeded() {
    var chat = activeChat();
    return !prefs.identityDone && !prefs.chatIntroDone && !(chat && chat.messages.length);
  }
  function finishChatIntro(greet) {
    prefs.chatIntroDone = true; if(prefs.companionName)prefs.identityDone=true; savePrefs(); renderChatIntro(); updateSendState();
    if (greet) {
      var chat = activeChat();
      var hello = (prefs.memoryName ? prefs.memoryName + "، " : "") + t("introGreeting");
      if (prefs.lang === "en" && prefs.memoryName) hello = prefs.memoryName + ", " + t("introGreeting");
      chat.messages.push(newMessage({ role: "assistant", content: hello, status: "done" }));
      chat.updatedAt = Date.now(); saveChats(); renderMessages({ scroll: "bottom" });
    }
  }
  function renderChatIntro(){
    if(!els.chatIntro)return;var needed=chatIntroNeeded();els.chatIntro.hidden=!needed;
    if(els.suggestions)els.suggestions.hidden=needed;
    if(!needed){els.chatIntro.textContent="";return;}
    els.chatIntro.textContent="";
    var h=document.createElement("h3");h.textContent=t("addressingTitle");
    var desc=document.createElement("p");desc.textContent=t("addressingDesc");els.chatIntro.append(h,desc);
    var row=document.createElement("div");row.className="chat-intro-row";
    var input=document.createElement("input");input.className="input";input.type="text";input.maxLength=60;input.autocomplete="name";input.placeholder=t("introNamePlaceholder");input.value=prefs.memoryName||"";input.setAttribute("aria-label",t("ftueName"));row.appendChild(input);els.chatIntro.appendChild(row);
    var choices=document.createElement("div");choices.className="identity-choices";choices.setAttribute("role","radiogroup");
    var namesBox=document.createElement("div");namesBox.hidden=true;
    var namesTitle=document.createElement("h3");namesTitle.textContent=t("identityNameTitle");
    var namesDesc=document.createElement("p");namesDesc.textContent=t("identityNameDesc");
    var names=document.createElement("div");names.className="identity-names";namesBox.append(namesTitle,namesDesc,names);
    ["female","male","neutral"].forEach(function(kind){
      var b=document.createElement("button");b.type="button";b.setAttribute("role","radio");b.setAttribute("aria-checked",prefs.addressing===kind?"true":"false");b.classList.toggle("is-selected",prefs.addressing===kind);b.textContent=t("addressing"+kind.charAt(0).toUpperCase()+kind.slice(1));
      b.addEventListener("click",function(){
        prefs.addressing=kind;prefs.memoryName=input.value.trim().slice(0,60);savePrefs();
        choices.querySelectorAll("button").forEach(function(x){x.classList.remove("is-selected");x.setAttribute("aria-checked","false");});
        b.classList.add("is-selected");b.setAttribute("aria-checked","true");names.textContent="";
        pickAgentNames(kind).forEach(function(name){var nb=document.createElement("button");nb.type="button";nb.textContent=name;nb.addEventListener("click",function(){prefs.companionName=name;prefs.identityDone=true;prefs.chatIntroDone=true;prefs.memoryName=input.value.trim().slice(0,60);savePrefs();if(els.memoryName)els.memoryName.value=prefs.memoryName;renderProfile();renderCompanion();finishChatIntro(true);});names.appendChild(nb);});
        namesBox.hidden=false;
      });choices.appendChild(b);
    });els.chatIntro.append(choices,namesBox);
  }
  function normMemory(v) { return String(v || "").toLowerCase().replace(/[\u064B-\u065F\u0640]/g, "").replace(/[إأآ]/g, "ا").replace(/\s+/g, " ").trim(); }

  /* ---------------- server sync (tasks + memories) ----------------
     guestId-scoped JSON calls to our own API. Every failure is honest:
     local state stays authoritative on this device, the UI says so, and
     the next load / reconnect retries. Nothing here blocks chat. */
  /* /api/tasks and /api/memories honour the same REQUIRE_SESSION flag as
     chat: on a 401 session_required, start a session once and retry.
     With the flag off (the default) this path is never taken. */
  function apiJson(path, opts) {
    return apiJsonOnce(path, opts).catch(function (err) {
      var code = err && err.data && err.data.error && err.data.error.code;
      if (!err || !((err.status === 401 && code === "session_required") ||
          (err.status === 403 && code === "guest_mismatch")) ||
          (opts && opts._sessionRetried) || typeof ensureSession !== "function") throw err;
      try { localStorage.removeItem("fateen_session_exp_v1"); } catch (e) { /* ignore */ }
      sessionVerifiedThisLoad = false;
      return ensureSession(true).then(function () {
        return apiJsonOnce(path, Object.assign({}, opts || {}, { _sessionRetried: true }));
      }, function () { throw err; });
    });
  }
  function apiJsonOnce(path, opts) {
    opts = opts || {};
    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, opts.timeoutMs || 15000) : null;
    var init = {
      method: opts.method || "GET",
      headers: { "Accept": "application/json" },
      credentials: "same-origin"
    };
    if (opts.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    if (controller) init.signal = controller.signal;
    if (opts.keepalive) init.keepalive = true;
    return fetch(path, init).then(function (res) {
      /* Timer stays armed until the BODY is read: headers arriving
         must not disarm the timeout on a hung body. */
      return res.text().then(function (raw) {
        if (timer) clearTimeout(timer);
        var data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch (e) { /* non-JSON error page */ }
        if (!res.ok) {
          var err = new Error("api " + res.status);
          err.status = res.status; err.data = data;
          throw err;
        }
        return data;
      }, function (e) { if (timer) clearTimeout(timer); throw e; });
    }, function (e) { if (timer) clearTimeout(timer); throw e; });
  }
  function guestQuery() { return "guestId=" + encodeURIComponent(guest.id); }
  /* Error categories: never collapse every failure into "check your
     connection". Network (fetch threw / offline), auth, rate limit,
     backend (5xx) and task-recovery are distinct user messages. */
  function classifyApiError(err) {
    var status = err && typeof err.status === "number" ? err.status : 0;
    if (status === 401 || status === 403) return "auth";
    if (status === 429) return "rate";
    if (status >= 500) return "backend";
    if (status > 0) return "backend";
    return "network"; /* fetch rejected: offline, DNS, abort/timeout */
  }
  function apiErrorMessage(err, fallbackKey) {
    var kind = classifyApiError(err);
    return t(kind === "auth" ? "errorAuth" : kind === "rate" ? "errorRateLimit"
      : kind === "network" ? "errorNetwork" : (fallbackKey || "errorServer"));
  }
  function isRetryableApiError(err) {
    var kind = classifyApiError(err);
    return kind === "network" || kind === "backend" || kind === "rate";
  }
  /* Bounded retry with exponential backoff + jitter. Only for
     idempotent reads (or creates carrying a clientRequestId the
     backend dedupes); auth/validation failures never retry. */
  function apiJsonRetry(path, opts, attempts) {
    attempts = attempts || 3;
    function attempt(n) {
      return apiJson(path, opts).catch(function (err) {
        if (n >= attempts || !isRetryableApiError(err)) throw err;
        var delay = Math.min(8000, 700 * Math.pow(2, n - 1)) +
          Math.floor(Math.random() * 300);
        return new Promise(function (resolve) { setTimeout(resolve, delay); })
          .then(function () { return attempt(n + 1); });
      });
    }
    return attempt(1);
  }

  /* Memory sync: local list is the UI source of truth; the server copy
     (keyed by guestId) merges in on load, adds/edits/deletes push up,
     and a failed delete leaves a tombstone so the server copy cannot
     resurrect on the next merge before the delete is retried. */
  var memorySyncState = navigator.onLine === false ? "local" : "syncing";
  var memoryLoadInFlight = false;
  function renderMemorySyncNote() {
    if (!els.memorySyncNote) return;
    els.memorySyncNote.textContent = t(memorySyncState === "synced" ? "memorySynced"
      : memorySyncState === "syncing" ? "memorySyncing" : "memoryLocalOnly");
    els.memorySyncNote.classList.toggle("is-local", memorySyncState === "local");
  }
  function setMemorySyncState(state) { memorySyncState = state; renderMemorySyncNote(); }
  function loadTombstones() {
    var raw = loadJSON(MEMORY_TOMBSTONES_KEY, []);
    return Array.isArray(raw) ? raw.filter(function (x) { return typeof x === "string" && x; }).slice(0, 100) : [];
  }
  function saveTombstones(list) { saveJSON(MEMORY_TOMBSTONES_KEY, list.slice(0, 100)); }
  function syncMemoryAdd(mem) {
    return apiJson("/api/memories", { method: "POST",
      body: { guestId: guest.id, id: mem.id, text: mem.text } }).then(function (data) {
      var saved = data && (data.memory || data);
      if (saved && typeof saved.id === "string" && saved.id) mem.serverId = saved.id.slice(0, 120);
      else if (!mem.serverId) mem.serverId = mem.id;
      saveTombstones(loadTombstones().filter(function (x) { return x !== mem.serverId; }));
      savePrefs();
      if (!prefs.memories.some(function (m) { return !m.serverId; })) setMemorySyncState("synced");
      return true;
    }, function () { setMemorySyncState("local"); return false; });
  }
  function syncMemoryDelete(serverId, keepalive) {
    if (!serverId) return Promise.resolve(true);
    var tomb = loadTombstones();
    if (tomb.indexOf(serverId) === -1) { tomb.push(serverId); saveTombstones(tomb); }
    return apiJson("/api/memories?" + guestQuery() + "&id=" + encodeURIComponent(serverId),
      { method: "DELETE", keepalive: !!keepalive }).then(function () {
      saveTombstones(loadTombstones().filter(function (x) { return x !== serverId; }));
      return true;
    }, function () { setMemorySyncState("local"); return false; });
  }
  function sanitizeServerMemory(raw) {
    if (!raw || typeof raw !== "object") return null;
    var text = typeof raw.text === "string" ? raw.text
      : typeof raw.content === "string" ? raw.content : "";
    text = text.replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
    if (raw.kind === "task_summary" || /^task summary\s*:/i.test(text)) {
      /* Legacy junk: hide it and delete its server copy. */
      if (typeof raw.id === "string" && raw.id) syncMemoryDelete(raw.id.slice(0, 120));
      return null;
    }
    var id = typeof raw.id === "string" && raw.id ? raw.id.slice(0, 120) : "";
    if (!text || !id) return null;
    var createdAt = typeof raw.createdAt === "number" && isFinite(raw.createdAt)
      ? (raw.createdAt < 1e12 ? raw.createdAt * 1000 : raw.createdAt)
      : (typeof raw.createdAt === "string" && isFinite(Date.parse(raw.createdAt))
        ? Date.parse(raw.createdAt) : Date.now());
    return { serverId: id, text: text, createdAt: createdAt };
  }
  function loadServerMemories() {
    if (memoryLoadInFlight || navigator.onLine === false) {
      if (navigator.onLine === false) setMemorySyncState("local");
      return Promise.resolve(false);
    }
    memoryLoadInFlight = true;
    if (memorySyncState !== "synced") setMemorySyncState("syncing");
    return apiJson("/api/memories?" + guestQuery() + "&limit=" + MEMORY_VIEW_LIMIT).then(function (data) {
      var list = Array.isArray(data) ? data
        : (data && (data.memories || data.items)) || [];
      var tomb = loadTombstones();
      var server = (Array.isArray(list) ? list : [])
        .map(sanitizeServerMemory).filter(Boolean)
        .filter(function (m) { return tomb.indexOf(m.serverId) === -1; });
      /* Retry deletes that failed earlier; their copies stay hidden. */
      tomb.forEach(function (id) { syncMemoryDelete(id); });
      var serverIds = {};
      server.forEach(function (m) { serverIds[m.serverId] = true; });
      /* Synced locally but gone on the server = deleted elsewhere. */
      prefs.memories = prefs.memories.filter(function (m) {
        return !m.serverId || serverIds[m.serverId] || tomb.indexOf(m.serverId) !== -1;
      });
      server.forEach(function (sm) {
        var existing = null;
        prefs.memories.forEach(function (m) {
          if (m.serverId === sm.serverId || normMemory(m.text) === normMemory(sm.text)) existing = m;
        });
        if (existing) existing.serverId = sm.serverId;
        else prefs.memories.push({ id: uid(), serverId: sm.serverId, text: sm.text, createdAt: sm.createdAt });
      });
      prefs.memories.sort(function (a, b) { return b.createdAt - a.createdAt; });
      prefs.memories = prefs.memories.slice(0, MEMORY_VIEW_LIMIT);
      savePrefs(); renderMemories(); renderSuggestions();
      /* Push anything the server has never seen (pre-sync local data,
         offline adds). Sequential: at most 50, usually zero. */
      var unsynced = prefs.memories.filter(function (m) { return !m.serverId; });
      var chain = Promise.resolve(true);
      unsynced.forEach(function (mem) {
        chain = chain.then(function (ok) {
          return syncMemoryAdd(mem).then(function (done) { return ok && done; });
        });
      });
      return chain.then(function (ok) {
        setMemorySyncState(ok ? "synced" : "local");
        return ok;
      });
    }).then(function (ok) { memoryLoadInFlight = false; return ok; },
      function () {
        memoryLoadInFlight = false;
        setMemorySyncState("local"); /* honest fallback: device-only for now */
        return false;
      });
  }
  function addMemory(text) {
    text = String(text || "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
    if (text.length < 3 || /^task summary\s*:/i.test(text)) return false;
    if (prefs.memories.some(function (m) { return normMemory(m.text) === normMemory(text); })) return false;
    var mem = { id: uid(), text: text, createdAt: Date.now() };
    prefs.memories.unshift(mem);
    prefs.memories = prefs.memories.slice(0, MEMORY_VIEW_LIMIT);
    savePrefs(); renderMemories();
    syncMemoryAdd(mem);
    return true;
  }
  function renderMemories() {
    if (els.settingsMemoryValue) els.settingsMemoryValue.textContent =
      t("memoriesCount").replace("{count}", String((prefs.memories || []).length));
    if (!els.memoryList) return;
    els.memoryList.textContent = "";
    if (!prefs.memories.length) {
      var empty = document.createElement("p"); empty.className = "panel-desc"; empty.textContent = t("memoriesEmpty");
      els.memoryList.appendChild(empty); return;
    }
    prefs.memories.forEach(function (mem) {
      var row = document.createElement("div"); row.className = "memory-item";
      var input = document.createElement("input"); input.className = "input"; input.type = "text";
      input.maxLength = 160; input.value = mem.text; input.dir = "auto";
      input.setAttribute("aria-label", t("memoriesTitle"));
      input.addEventListener("change", function () {
        var v = input.value.trim().slice(0, 160);
        if (!v) { input.value = mem.text; return; }
        if (v === mem.text) return;
        /* Edit = delete old server copy + add the new text, so a plain
           create/delete API stays consistent (tombstone covers offline). */
        var oldServerId = mem.serverId;
        mem.text = v; delete mem.serverId; savePrefs();
        if (oldServerId) syncMemoryDelete(oldServerId);
        syncMemoryAdd(mem);
        if (els.savedNote) els.savedNote.textContent = t("saved");
      });
      var del = document.createElement("button"); del.type = "button"; del.className = "icon-btn memory-del";
      del.setAttribute("aria-label", t("memoryDelete") + ": " + mem.text);
      del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      del.addEventListener("click", function () {
        prefs.memories = prefs.memories.filter(function (m) { return m.id !== mem.id; });
        savePrefs(); renderMemories();
        if (mem.serverId) syncMemoryDelete(mem.serverId);
      });
      row.append(input, del); els.memoryList.appendChild(row);
    });
  }
  /* Transparent local extraction: only clear self-statements, never
     guesses. Saved memories are visible/editable in Settings. */
  function extractMemories(text) {
    var src = String(text || "").trim();
    if (!src) return;
    var nameMatch = src.match(/(?:اسمي|أنا اسمي|نادني|my name is|call me)\s+([^\s.,!?؟،؛:]{2,30})/i);
    if (nameMatch && !prefs.memoryName) {
      prefs.memoryName = nameMatch[1].slice(0, 60);
      if (els.memoryName) els.memoryName.value = prefs.memoryName;
      renderProfile();
    }
    var patterns = [
      /(?:تذكّر أن|تذكر أن|احفظ أن|remember that|note that)\s+(.{3,140})/i,
      /(?:هدفي(?: هو)?|أهدافي|my goal is|my goals are)\s+(.{3,140})/i,
      /(?:أفضّل|افضل|أحب|احب|أكره|اكره|لا أحب|i prefer|i like|i love|i hate|i don't like)\s+(.{2,120})/i,
      /(?:أعمل|اعمل|وظيفتي|i work as|my job is)\s+(.{2,120})/i,
      /(?:أعيش في|اعيش في|أسكن في|اسكن في|i live in)\s+(.{2,80})/i,
      /(?:اسمي|أنا اسمي|my name is)\s+(.{2,60})/i
    ];
    patterns.forEach(function (re) {
      var m = src.match(re);
      if (m) addMemory(m[0].replace(/[.!؟?]+$/, "").trim());
    });
    savePrefs();
  }

  function distFromBottom() {
    return els.chatScroll.scrollHeight - els.chatScroll.scrollTop -
      els.chatScroll.clientHeight;
  }
  /* Pin to the latest message: synchronously (layout is valid right after
     a rebuild/unhide) plus one guarded rAF pass for late layout shifts
     (webfont swap, composer resize). The sequence token cancels stale
     pins so a queued frame can never yank a user who has since scrolled
     up, switched view, or opened another conversation. */
  function scrollToBottom() {
    stickToBottom = true;
    if (currentView !== "chat") { pendingChatScroll = "bottom"; return; }
    var seq = ++scrollIntentSeq;
    els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
    savedChatScrollTop = els.chatScroll.scrollTop;
    requestAnimationFrame(function () {
      if (seq !== scrollIntentSeq || currentView !== "chat" || !stickToBottom) return;
      els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
      savedChatScrollTop = els.chatScroll.scrollTop;
    });
  }
  /* Track deliberate scroll intent with hysteresis: unstick after
     scrolling up >160px, re-stick within 80px of the bottom. */
  els.chatScroll.addEventListener("scroll", function () {
    if (restoringScroll || currentView !== "chat") return;
    var dist = distFromBottom();
    if (stickToBottom && dist > 160) stickToBottom = false;
    else if (!stickToBottom && dist < 80) stickToBottom = true;
    savedChatScrollTop = els.chatScroll.scrollTop;
  }, { passive: true });

  /* Rebuilding the message DOM collapses scrollHeight and clamps
     scrollTop to 0, so every render must restore position explicitly:
       {scroll:"bottom"}  -> latest message (load, open, send, return)
       default "preserve" -> bottom if pinned, else the exact position
                             the user was reading (stream finish, delete
                             another chat, language switch, import…)
     While Chat is hidden, metrics are 0: defer via pendingChatScroll. */
  function renderMessages(opts) {
    var mode = (opts && opts.scroll) || "preserve";
    var wasStick = stickToBottom;
    var prevTop = currentView === "chat" ? els.chatScroll.scrollTop : savedChatScrollTop;
    var chat = activeChat();
    els.chatTitle.textContent = companionName(); els.chatTitle.title = companionName();
    els.chatScroll.classList.toggle("has-messages", !!(chat && chat.messages.length));
    if (currentView !== "chat") syncViewChrome();
    els.emptyState.hidden = !!(chat && chat.messages.length);
    restoringScroll = true;
    els.messages.textContent = "";
    if (chat) {
      chat.messages.forEach(function (msg, idx) { els.messages.appendChild(buildMessage(chat, msg, idx)); });
    }
    if (currentView !== "chat") {
      pendingChatScroll = (mode === "bottom" || wasStick) ? "bottom" : prevTop;
    } else if (mode === "bottom" || wasStick) {
      scrollToBottom();
    } else {
      scrollIntentSeq++; /* cancel any queued pin */
      els.chatScroll.scrollTop = Math.min(prevTop,
        Math.max(0, els.chatScroll.scrollHeight - els.chatScroll.clientHeight));
      savedChatScrollTop = els.chatScroll.scrollTop;
    }
    restoringScroll = false;
  }

  /* ---------------- agent tasks + artifacts ----------------
     Server contract (SSE or JSON): {"task":{id,status,step,tool,message,
     steps:[{label,status}]}} and {"artifact":{name,mime,content}}.
     Raw backend task events ({type:"task",event:plan|step|tool|artifact|
     error|done}) and backend task/artifact objects (steps:[{step,tools}],
     filename/mimeType) are normalised here too, so either shape renders
     the same card and downloads the same file. A card appears only once
     a tool or artifact is involved; ordinary chat renders as before.
     All server strings reach the DOM via textContent only. */
  function normTaskStatus(v) {
    var k = String(v || "").toLowerCase().replace(/[\s-]+/g, "_");
    var map = { planning: "planning", plan: "planning", queued: "pending", pending: "pending",
      waiting: "waiting", needs_approval: "waiting", awaiting_approval: "waiting",
      running: "running", in_progress: "running", working: "running", executing: "running",
      tool: "running", active: "running", started: "running",
      completed: "completed", complete: "completed", done: "completed", success: "completed",
      succeeded: "completed", finished: "completed",
      error: "error", failed: "error", failure: "error",
      cancelled: "cancelled", canceled: "cancelled", stopped: "cancelled", aborted: "cancelled",
      paused: "paused", interrupted: "paused", suspended: "paused",
      skipped: "skipped" };
    return map[k] || "running";
  }
  function isTerminalTask(status) {
    return status === "completed" || status === "error" || status === "cancelled" || status === "skipped";
  }
  function taskStatusKey(status) {
    return { planning: "taskPlanning", pending: "taskPending", running: "taskRunning",
      waiting: "taskWaiting", completed: "taskCompleted", error: "taskError",
      cancelled: "taskCancelled", paused: "taskPaused", skipped: "taskSkipped" }[status] || "taskRunning";
  }
  function cleanTaskStr(v, max) {
    return typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, max) : "";
  }
  /* Browser-usage dashboard data. Only counts/durations survive
     sanitising: session ids are signed tokens and args/summaries may
     carry page content, so none of those are ever persisted here. */
  function cleanUsageNumber(v, max) {
    return (typeof v === "number" && isFinite(v) && v >= 0)
      ? Math.min(Math.round(v), max) : null;
  }
  function pickUsageNumber(obj, keys, max) {
    for (var i = 0; i < keys.length; i++) {
      var raw = obj[keys[i]];
      var n = cleanUsageNumber(Array.isArray(raw) ? raw.length : raw, max);
      if (n != null) return n;
    }
    return null;
  }
  /* Normalise task.browserUsage (per-task counts) when the backend sends
     it. Absent fields stay null so the dashboard can infer just those
     from browser_* tool records instead of trusting a partial blob. */
  function sanitizeBrowserUsage(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var src = (raw.totals && typeof raw.totals === "object" && !Array.isArray(raw.totals))
      ? Object.assign({}, raw.totals, raw) : raw;
    var active = pickUsageNumber(src,
      ["activeSessions", "activeSessionCount", "sessionsActive", "openSessions", "active"], 10000);
    if (active == null && Array.isArray(src.sessions)) {
      var open = src.sessions.filter(function (s) {
        return s && /^(active|open|running)$/i.test(String(s.status || ""));
      }).length;
      if (open) active = open;
    }
    if (active == null) /* count ids only; never retain the tokens */
      active = pickUsageNumber(src, ["activeSessionIds", "sessionIds"], 10000);
    var totalMs = pickUsageNumber(src,
      ["totalExecutionMs", "executionMs", "totalDurationMs", "durationMs",
       "totalExecutionTimeMs", "executionTimeMs"], 86400000);
    if (totalMs == null) {
      var secs = pickUsageNumber(src,
        ["totalExecutionSeconds", "executionSeconds", "totalExecutionTimeSeconds",
         "durationSeconds"], 86400);
      if (secs != null) totalMs = secs * 1000;
    }
    var out = {
      activeSessions: active,
      totalExecutionMs: totalMs,
      successful: pickUsageNumber(src,
        ["successful", "successCount", "succeeded", "completed", "completedCount", "successes"], 100000),
      failed: pickUsageNumber(src,
        ["failed", "failureCount", "failures", "errorCount", "errors"], 100000),
      rateLimitEvents: pickUsageNumber(src,
        ["rateLimitEvents", "rateLimitedEvents", "rateLimitCount", "rateLimited", "rateLimits"], 100000)
    };
    var any = Object.keys(out).some(function (k) { return out[k] != null; });
    return any ? out : null;
  }
  function isRateLimitCode(code, message) {
    return /rate[_\s-]?limit|too_many_sessions|action_limit|quota|\b429\b/i
      .test(String(code || "") + " " + String(message || ""));
  }
  function sanitizeToolRecord(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var name = cleanTaskStr(raw.name || raw.tool, 120);
    if (!name) return null;
    var err = (raw.error && typeof raw.error === "object") ? raw.error : {};
    var code = cleanTaskStr(err.code || raw.errorCode || raw.code, 120);
    var message = cleanTaskStr(err.message || raw.errorMessage, 300);
    var httpStatus = cleanUsageNumber(raw.statusCode || raw.httpStatus || err.status, 999);
    if (!code && (httpStatus === 429 || isRateLimitCode("", message))) code = "rate_limited";
    var out = { name: name, status: normTaskStatus(raw.status || "pending") };
    var durationMs = cleanUsageNumber(raw.durationMs, 86400000);
    if (durationMs != null) out.durationMs = durationMs;
    if (code) out.errorCode = code;
    if (httpStatus != null) out.statusCode = httpStatus;
    return out;
  }
  /* Tool records live nested under backend steps, or top-level on tasks
     this app persisted/exported. Prefer nested so a task carrying both
     shapes is never double-counted. */
  function sanitizeToolRecords(raw) {
    var nested = [];
    if (Array.isArray(raw.steps)) raw.steps.slice(0, 30).forEach(function (st) {
      if (st && Array.isArray(st.tools)) st.tools.slice(0, 12).forEach(function (tool) {
        var clean = sanitizeToolRecord(tool);
        if (clean) nested.push(clean);
      });
    });
    if (nested.length) return nested.slice(0, 60);
    var top = Array.isArray(raw.tools) ? raw.tools
      : Array.isArray(raw.toolRecords) ? raw.toolRecords
      : Array.isArray(raw.toolCalls) ? raw.toolCalls : [];
    return top.slice(0, 60).map(sanitizeToolRecord).filter(Boolean);
  }
  function sanitizeTask(raw, fallbackId) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var steps = [];
    var lastTool = "";
    if (Array.isArray(raw.steps)) raw.steps.slice(0, 30).forEach(function (st) {
      if (!st || typeof st !== "object") return;
      /* Frontend steps carry label; backend steps carry a number/phase
         plus nested tool records — flatten both into one checklist. */
      var label = cleanTaskStr(st.label || st.title || st.name, 300) ||
        (st.phase === "verify" ? t("taskVerify")
          : st.phase === "final" ? t("taskFinal")
          : typeof st.step === "number" && isFinite(st.step) ? t("taskStep") + " " + st.step
          : cleanTaskStr(st.step, 300));
      if (label) steps.push({ label: label, status: normTaskStatus(st.status || "pending") });
      if (Array.isArray(st.tools)) st.tools.slice(0, 12).forEach(function (tool) {
        if (!tool || !cleanTaskStr(tool.name, 120)) return;
        lastTool = cleanTaskStr(tool.name, 120);
        steps.push({ label: lastTool, status: normTaskStatus(tool.status || "pending") });
      });
    });
    var step = null;
    if (typeof raw.step === "number" && isFinite(raw.step)) step = Math.max(0, Math.floor(raw.step));
    else if (typeof raw.step === "string" && cleanTaskStr(raw.step, 300)) step = cleanTaskStr(raw.step, 300);
    var status = normTaskStatus(raw.status || "planning");
    var out = {
      id: cleanTaskStr(raw.id, 120) || fallbackId || ("task-" + uid()),
      status: status,
      step: step,
      tool: cleanTaskStr(raw.tool, 120) || (isTerminalTask(status) ? "" : lastTool),
      message: cleanTaskStr(raw.message, 500) ||
        cleanTaskStr(raw.error && raw.error.message, 500),
      title: cleanTaskStr(raw.title, 200),
      steps: steps.slice(0, 30)
    };
    var tools = sanitizeToolRecords(raw);
    if (tools.length) out.tools = tools;
    var browserUsage = sanitizeBrowserUsage(raw.browserUsage);
    if (browserUsage) out.browserUsage = browserUsage;
    var decisionCard = sanitizeDecisionCard(raw.decisionCard);
    if (decisionCard) out.decisionCard = decisionCard;
    if (raw.partial === true) out.partial = true;
    if (raw.rejected === true) out.rejected = true;
    /* Preserve the foreground/background distinction (Hark #42):
       dropping it made foreground mirror tasks look like background
       tasks and duplicated replies into the main chat. */
    if (typeof raw.background === "boolean") out.background = raw.background;
    if (raw.stopReason === "partial_budget" || raw.stopReason === "partial_quota")
      out.stopReason = raw.stopReason;
    if (raw.approvalRequest && typeof raw.approvalRequest === "object" &&
        cleanTaskStr(raw.approvalRequest.id, 80))
      out.approvalRequest = raw.approvalRequest;
    return out;
  }
  function sanitizeArtifactName(name) {
    var n = cleanTaskStr(name, 160).replace(/[\\/:*?"<>|]/g, "-").replace(/^\.+/, "").trim();
    return n || "fateen-artifact.txt";
  }
  function sanitizeArtifact(raw, forStorage) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var content = "";
    if (typeof raw.content === "string") content = raw.content;
    else if (raw.content != null && typeof raw.content === "object") {
      try { content = JSON.stringify(raw.content, null, 2); } catch (e) { return null; }
    } else if (raw.content != null) content = String(raw.content);
    var downloadUrl = cleanTaskStr(raw.downloadUrl || raw.url, 40000);
    if (downloadUrl && !/^\/api\/files\/[A-Za-z0-9-]+\?t=[A-Za-z0-9_.-]+$/.test(downloadUrl)
        && downloadUrl.indexOf(location.origin + "/api/files/") !== 0) downloadUrl = "";
    if (!content && !raw.contentOmitted && !downloadUrl) return null;
    var mime = cleanTaskStr(raw.mime || raw.mimeType, 100).toLowerCase();
    if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(;.*)?$/.test(mime)) mime = "text/plain";
    /* Frontend name/mime, backend filename/mimeType: accept both so a
       created file always downloads under its real name and type. */
    var out = { name: sanitizeArtifactName(raw.name || raw.filename), mime: mime, content: content };
    if (downloadUrl) out.downloadUrl = downloadUrl;
    if (typeof raw.id === "string" && /^[A-Za-z0-9-]{1,80}$/.test(raw.id)) out.id = raw.id;
    if (typeof raw.expiresAt === "string" && isFinite(Date.parse(raw.expiresAt))) out.expiresAt = raw.expiresAt.slice(0, 40);
    if (typeof raw.sizeBytes === "number") out.size = raw.sizeBytes;
    else if (typeof raw.size === "number") out.size = raw.size;
    if (raw.verified === true) out.verified = true;
    if (raw.encoding === "base64") out.encoding = "base64";
    if (forStorage && (raw.contentOmitted || content.length > MAX_ARTIFACT_PERSIST_CHARS)) {
      out.content = ""; out.contentOmitted = true;
      out.size = typeof raw.size === "number" ? raw.size
        : typeof raw.sizeBytes === "number" ? raw.sizeBytes : content.length;
    }
    return out;
  }
  function sanitizeArtifacts(raw, forStorage) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    raw.slice(0, 10).forEach(function (a) {
      var clean = sanitizeArtifact(a, forStorage);
      if (clean) out.push(clean);
    });
    return out;
  }
  function persistedArtifact(a) { return sanitizeArtifact(a, true); }
  function artifactUrlLive(a) {
    return !!(a && a.downloadUrl && (!a.expiresAt || Date.parse(a.expiresAt) > Date.now()));
  }
  function mergeArtifact(list, artifact) {
    var key = artifact.id || artifact.name, existing = null;
    var out = (list || []).filter(function (a) {
      if ((a.id || a.name) === key) { existing = a; return false; }
      return true;
    });
    out.push(existing ? Object.assign({}, existing, artifact,
      { content: artifact.content || existing.content || "" }) : artifact);
    return out;
  }
  function formatBytes(n) {
    if (!n) return "";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / (1024 * 1024)).toFixed(1) + " MB";
  }
  function downloadArtifact(artifact) {
    if (artifactUrlLive(artifact)) {
      var link = document.createElement("a");
      link.href = artifact.downloadUrl; link.download = artifact.name;
      document.body.appendChild(link); link.click(); link.remove();
      return;
    }
    if (!artifact || artifact.contentOmitted || !artifact.content) return;
    var parts = [artifact.content];
    if (artifact.encoding === "base64") {
      try {
        var bin = atob(artifact.content.replace(/\s/g, ""));
        var bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        parts = [bytes];
      } catch (e) { /* fall back to the raw string */ }
    }
    var type = artifact.mime;
    if (/^text\//.test(type) && type.indexOf("charset") === -1) type += ";charset=utf-8";
    var url = URL.createObjectURL(new Blob(parts, { type: type }));
    var a = document.createElement("a");
    a.href = url; a.download = artifact.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }
  /* Inline artifact preview: markdown goes through the escaped
     markdown renderer; code/text render as escaped source in a <pre>
     (textContent). HTML shows its source first and runs ONLY when the
     user presses Run, inside an iframe with sandbox="allow-scripts"
     and no other token (opaque origin — no app DOM, storage, cookies,
     forms, popups or top navigation) whose srcdoc carries the strict
     CSP from CORE.htmlPreviewDocument (inline script/style only, all
     network closed). Switching back to Source removes the iframe, so
     its scripts stop. Expanded/view state and any fetched source
     survive card re-renders (polling) by artifact key; a re-render
     while running recreates the frame, so the page restarts then. */
  var expandedArtifacts = {};
  var htmlPreviewState = {}; /* key -> {view, content, status} */
  var MAX_ARTIFACT_PREVIEW_CHARS = 20000;
  var MAX_HTML_PREVIEW_CHARS = 1000000; /* fetched source cap */
  function artifactKey(artifact) {
    return (artifact.id || artifact.name) + "|" +
      (artifact.size || (artifact.content || "").length);
  }
  function buildSourcePreview(content, mode) {
    var frag = document.createDocumentFragment();
    var truncated = content.length > MAX_ARTIFACT_PREVIEW_CHARS;
    var shown = truncated ? content.slice(0, MAX_ARTIFACT_PREVIEW_CHARS) : content;
    if (mode === "markdown") {
      var md = document.createElement("div"); md.className = "md artifact-preview-md";
      md.dir = "auto"; md.innerHTML = renderMarkdown(shown);
      frag.appendChild(md);
    } else {
      var pre = document.createElement("pre"); pre.className = "artifact-preview-code";
      pre.dir = mode === "text" ? "auto" : "ltr";
      var code = document.createElement("code"); code.textContent = shown;
      pre.appendChild(code); frag.appendChild(pre);
    }
    if (truncated) {
      var cut = document.createElement("p"); cut.className = "artifact-preview-note";
      cut.textContent = t("artifactPreviewTruncated"); frag.appendChild(cut);
    }
    return frag;
  }
  /* Fetch the signed artifact body when no inline content rode along
     (large / restored-from-storage HTML). Only our own signed
     /api/files/<id>?t=… links pass CORE.signedArtifactFetchUrl; the
     body is kept in memory only, never persisted from here. */
  function fetchHtmlArtifactSource(artifact, state, rerender) {
    var url = CORE ? CORE.signedArtifactFetchUrl(artifact, location.origin) : "";
    if (!url) { state.status = "error"; rerender(); return; }
    state.status = "loading"; rerender();
    fetch(url, { credentials: "same-origin", headers: { Accept: "text/html" } })
      .then(function (res) {
        if (!res.ok) throw new Error("http " + res.status);
        return res.text();
      })
      .then(function (text) {
        if (!text || text.length > MAX_HTML_PREVIEW_CHARS) {
          state.status = text ? "too-large" : "error";
        } else {
          state.content = text; state.status = "ready";
        }
        rerender();
      })
      .catch(function () { state.status = "error"; rerender(); });
  }
  function buildHtmlPreview(artifact, preview) {
    var key = artifactKey(artifact);
    var state = htmlPreviewState[key] || (htmlPreviewState[key] = {
      view: "source",
      content: preview.needsFetch ? "" : (artifact.content || ""),
      status: preview.needsFetch ? "idle" : "ready"
    });
    if (!preview.needsFetch && artifact.content) {
      state.content = artifact.content; state.status = "ready";
    }
    var box = document.createElement("div");
    box.className = "artifact-preview is-html";
    var toolbar = document.createElement("div");
    toolbar.className = "artifact-html-toolbar";
    toolbar.setAttribute("role", "group");
    toolbar.setAttribute("aria-label", t("artifactPreview") + ": " + artifact.name);
    var body = document.createElement("div");
    body.className = "artifact-html-body";
    var note = document.createElement("p");
    note.className = "artifact-preview-note artifact-html-note";
    note.textContent = t("artifactHtmlNote");
    var runBtn = document.createElement("button");
    runBtn.type = "button"; runBtn.className = "artifact-html-btn is-run";
    runBtn.textContent = t("artifactRunPreview");
    var sourceBtn = document.createElement("button");
    sourceBtn.type = "button"; sourceBtn.className = "artifact-html-btn";
    sourceBtn.textContent = t("artifactSource");
    var dlBtn = document.createElement("button");
    dlBtn.type = "button"; dlBtn.className = "artifact-html-btn is-download";
    dlBtn.textContent = t("downloadArtifact");
    dlBtn.setAttribute("aria-label", t("downloadArtifact") + ": " + artifact.name);
    dlBtn.addEventListener("click", function () { downloadArtifact(artifact); });
    toolbar.append(runBtn, sourceBtn, dlBtn);
    box.append(toolbar, body, note);
    function render() {
      var running = state.view === "run";
      runBtn.setAttribute("aria-pressed", running ? "true" : "false");
      sourceBtn.setAttribute("aria-pressed", running ? "false" : "true");
      runBtn.classList.toggle("is-active", running);
      sourceBtn.classList.toggle("is-active", !running);
      body.textContent = "";
      if (state.status === "loading" || state.status === "idle") {
        var loading = document.createElement("p");
        loading.className = "artifact-preview-note";
        loading.setAttribute("role", "status");
        loading.textContent = t("artifactPreviewLoading");
        body.appendChild(loading);
        return;
      }
      if (state.status !== "ready") {
        var err = document.createElement("p");
        err.className = "artifact-preview-note";
        err.setAttribute("role", "alert");
        err.textContent = t(state.status === "too-large"
          ? "artifactPreviewTooLarge" : "artifactPreviewLoadError");
        var retry = document.createElement("button");
        retry.type = "button"; retry.className = "artifact-html-btn";
        retry.textContent = t("artifactPreviewRetry");
        retry.addEventListener("click", function () {
          fetchHtmlArtifactSource(artifact, state, render);
        });
        body.append(err, retry);
        return;
      }
      if (running) {
        var frame = document.createElement("iframe");
        frame.className = "artifact-html-frame";
        /* allow-scripts ONLY: adding allow-same-origin here would hand
           the artifact the app origin. Do not extend this list. */
        frame.setAttribute("sandbox", "allow-scripts");
        frame.setAttribute("referrerpolicy", "no-referrer");
        frame.title = t("artifactRunPreview") + ": " + artifact.name;
        /* /preview carries its own CSP: a srcdoc here would inherit
           the app shell CSP and inline artifact scripts would not
           run. Content is postMessaged only to this frame window. */
        var previewHtml = CORE.htmlPreviewDocument(state.content);
        var sent = false;
        var sendPreview = function () {
          if (sent || !frame.contentWindow) return;
          sent = true;
          frame.contentWindow.postMessage(
            { type: "fteen-html-preview", html: previewHtml }, "*");
        };
        var onReady = function (event) {
          if (event.source === frame.contentWindow &&
              event.data && event.data.type === "fteen-html-preview-ready") {
            window.removeEventListener("message", onReady);
            sendPreview();
          }
        };
        window.addEventListener("message", onReady);
        frame.addEventListener("load", function () {
          setTimeout(sendPreview, 300);
        });
        frame.src = "/preview?v=93";
        body.appendChild(frame);
      } else {
        var srcNote = document.createElement("p");
        srcNote.className = "artifact-preview-note";
        srcNote.textContent = t("artifactPreviewSource");
        body.append(srcNote, buildSourcePreview(state.content, "code"));
      }
    }
    runBtn.addEventListener("click", function () {
      state.view = "run"; render();
    });
    sourceBtn.addEventListener("click", function () {
      state.view = "source"; render();
    });
    render();
    if (state.status === "idle")
      fetchHtmlArtifactSource(artifact, state, render);
    return box;
  }
  function buildArtifactPreview(artifact, preview) {
    if (preview.mode === "html" && CORE) return buildHtmlPreview(artifact, preview);
    var box = document.createElement("div"); box.className = "artifact-preview";
    box.appendChild(buildSourcePreview(artifact.content || "", preview.mode));
    return box;
  }
  function artifactButton(artifact) {
    var preview = CORE
      ? CORE.artifactPreview(artifact, { origin: location.origin })
      : { kind: "other", mode: null, previewable: false };
    var downloadable = artifactUrlLive(artifact) ||
      (!artifact.contentOmitted && !!artifact.content);
    var item = document.createElement("div"); item.className = "artifact-item";
    var row = document.createElement("div"); row.className = "artifact-row";
    var b = document.createElement("button");
    b.type = "button"; b.className = "task-artifact-btn";
    var icon = document.createElement("span"); icon.className = "task-artifact-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 3h7l4 4v14H7zM14 3v4h4"/></svg>';
    var meta = document.createElement("span"); meta.className = "task-artifact-meta";
    var name = document.createElement("strong"); name.textContent = artifact.name; name.dir = "auto";
    var sub = document.createElement("small");
    var size = formatBytes(artifact.size || artifact.content.length);
    sub.textContent = artifact.contentOmitted && !artifactUrlLive(artifact)
      ? t("artifactTooLargeStored")
      : preview.previewable
        ? t(preview.mode === "html" ? "artifactRunPreview" : "artifactPreview") +
          (size ? " · " + size : "")
        : t("downloadArtifact") + (size ? " · " + size : "") +
          (downloadable ? " · " + t("artifactPreviewUnavailable") : "");
    meta.append(name, sub);
    b.append(icon, meta);
    row.appendChild(b);
    item.appendChild(row);
    if (!downloadable && !preview.previewable) {
      b.disabled = true; b.title = t("artifactTooLargeStored");
      return item;
    }
    if (preview.previewable) {
      var key = artifactKey(artifact);
      var panel = null;
      var setExpanded = function (open) {
        if (open && !panel) {
          panel = buildArtifactPreview(artifact, preview);
          item.appendChild(panel);
        }
        if (panel) panel.hidden = !open;
        b.setAttribute("aria-expanded", open ? "true" : "false");
        b.setAttribute("aria-label",
          t(open ? "artifactHidePreview" : "artifactPreview") + ": " + artifact.name);
        if (open) expandedArtifacts[key] = true;
        else delete expandedArtifacts[key];
      };
      setExpanded(!!expandedArtifacts[key]);
      b.addEventListener("click", function () {
        setExpanded(b.getAttribute("aria-expanded") !== "true");
      });
      if (downloadable) {
        var dl = document.createElement("button");
        dl.type = "button"; dl.className = "artifact-download-btn";
        dl.setAttribute("aria-label", t("downloadArtifact") + ": " + artifact.name);
        dl.title = t("downloadArtifact");
        dl.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M4 21h16"/></svg>';
        dl.addEventListener("click", function () { downloadArtifact(artifact); });
        row.appendChild(dl);
      }
    } else {
      b.setAttribute("aria-label", t("downloadArtifact") + ": " + artifact.name);
      b.addEventListener("click", function () { downloadArtifact(artifact); });
    }
    return item;
  }
  function buildArtifactList(artifacts) {
    var wrap = document.createElement("div"); wrap.className = "artifact-list";
    var head = document.createElement("div"); head.className = "task-artifacts-title";
    head.textContent = t("artifactsTitle"); wrap.appendChild(head);
    (artifacts || []).forEach(function (a) { wrap.appendChild(artifactButton(a)); });
    return wrap;
  }
  function taskCurrentStepLabel(task) {
    if (typeof task.step === "number" && task.steps[task.step]) return task.steps[task.step].label;
    if (typeof task.step === "string") return task.step;
    for (var i = 0; i < task.steps.length; i++)
      if (task.steps[i].status === "running" || task.steps[i].status === "waiting") return task.steps[i].label;
    return "";
  }
  function taskStepIcon(status) {
    var span = document.createElement("span");
    span.className = "task-step-icon is-" + status;
    span.setAttribute("aria-hidden", "true");
    if (status === "completed")
      span.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
    else if (status === "error")
      span.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    else if (status === "cancelled" || status === "skipped")
      span.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 12h14"/></svg>';
    return span; /* running = CSS spinner, pending/planning = CSS dot */
  }
  /* «يحتاج قرارك» decision cards. Before: summary of what was
     found/prepared + each option's exact effect. After: collapsed
     one-line outcome that expands to the full after-summary
     (chosen, what happened, what stayed untouched) kept in history.
     The client sends only cardId + optionId; the server owns the
     options, actions and resume values. */
  function sanitizeDecisionCard(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var id = cleanTaskStr(raw.id, 80);
    var summary = cleanTaskStr(raw.summary, 400);
    if (!id || !summary || !Array.isArray(raw.options)) return null;
    var options = raw.options.slice(0, 4).map(function (o) {
      if (!o || typeof o !== "object") return null;
      var oid = cleanTaskStr(o.id, 40), label = cleanTaskStr(o.label, 60);
      if (!oid || !label) return null;
      return { id: oid, label: label, effect: cleanTaskStr(o.effect, 240),
        kind: ["choice", "decline", "action"].indexOf(o.kind) !== -1 ? o.kind : "choice" };
    }).filter(Boolean);
    if (options.length < 2) return null;
    var status = ["pending", "decided", "expired"].indexOf(raw.status) !== -1
      ? raw.status : "pending";
    if (status === "pending" && raw.expiresAt &&
        isFinite(Date.parse(raw.expiresAt)) && Date.parse(raw.expiresAt) <= Date.now())
      status = "expired";
    var outcome = null;
    if (raw.outcome && typeof raw.outcome === "object" &&
        cleanTaskStr(raw.outcome.text, 600))
      outcome = { status: cleanTaskStr(raw.outcome.status, 20) || "done",
        text: cleanTaskStr(raw.outcome.text, 600) };
    return { id: id, summary: summary, options: options, status: status,
      expiresAt: typeof raw.expiresAt === "string" ? raw.expiresAt.slice(0, 40) : "",
      chosenOptionId: cleanTaskStr(raw.chosenOptionId, 40) || null,
      outcome: outcome };
  }
  function buildDecisionCard(chat, msg) {
    var card = sanitizeDecisionCard(msg.decisionCard);
    if (!card) return null;
    msg.decisionCard = card;
    var wrap = document.createElement("section");
    wrap.className = "decision-card is-" + card.status;
    wrap.setAttribute("aria-label", t("decisionTitle"));
    var chosen = card.options.filter(function (o) {
      return o.id === card.chosenOptionId; })[0];
    if (card.status === "decided") {
      var details = document.createElement("details");
      details.className = "decision-done";
      var head = document.createElement("summary");
      head.className = "decision-done-line"; head.dir = "auto";
      head.textContent = t("decisionChosen") + ": " +
        (chosen ? chosen.label : "") +
        (card.outcome ? " — " + card.outcome.text : "");
      details.appendChild(head);
      var before = document.createElement("p");
      before.className = "decision-summary"; before.dir = "auto";
      before.textContent = card.summary;
      details.appendChild(before);
      card.options.forEach(function (o) {
        var line = document.createElement("p");
        line.className = "decision-effect" +
          (o.id === card.chosenOptionId ? " is-chosen" : "");
        line.dir = "auto";
        line.textContent = o.label + " — " + o.effect;
        details.appendChild(line);
      });
      wrap.appendChild(details);
      return wrap;
    }
    var title = document.createElement("p");
    title.className = "decision-title"; title.textContent = t("decisionTitle");
    var summary = document.createElement("p");
    summary.className = "decision-summary"; summary.dir = "auto";
    summary.textContent = card.summary;
    wrap.append(title, summary);
    if (card.status === "expired") {
      var expired = document.createElement("p");
      expired.className = "decision-expired";
      expired.textContent = t("decisionExpired");
      wrap.appendChild(expired);
      return wrap;
    }
    var list = document.createElement("div"); list.className = "decision-options";
    var note = document.createElement("p");
    note.className = "decision-note"; note.setAttribute("role", "status");
    card.options.forEach(function (option) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "decision-option" + (option.kind === "decline" ? " is-decline" : "");
      var label = document.createElement("span");
      label.className = "decision-option-label"; label.dir = "auto";
      label.textContent = option.label;
      var effect = document.createElement("span");
      effect.className = "decision-option-effect"; effect.dir = "auto";
      effect.textContent = option.effect;
      b.append(label, effect);
      b.addEventListener("click", function () {
        list.querySelectorAll("button").forEach(function (x) { x.disabled = true; });
        note.textContent = t("decisionWorking");
        apiJson("/api/decisions", { method: "POST",
          body: { cardId: card.id, optionId: option.id } })
          .then(function (data) {
            var fresh = data && sanitizeDecisionCard(data.card);
            if (fresh) msg.decisionCard = fresh;
            saveChats(); renderMessages();
            if (data && typeof data.resumeText === "string" && data.resumeText)
              sendMessage(data.resumeText, []);
            else fetchServerTasks();
          })
          .catch(function (err) {
            var fresh = err && err.data && sanitizeDecisionCard(err.data.card);
            if (fresh) { msg.decisionCard = fresh; saveChats(); renderMessages(); return; }
            list.querySelectorAll("button").forEach(function (x) { x.disabled = false; });
            note.textContent = (err && err.data && err.data.error &&
              err.data.error.message) || t("decisionError");
          });
      });
      list.appendChild(b);
    });
    wrap.append(list, note);
    return wrap;
  }
  function buildTaskCard(task, artifacts, opts) {
    /* Quiet inline progress, like a professional model: no box, no
       status pill, no percentage, no step list. Completed work speaks
       through the answer and its files; only live work, a needed
       decision, or a problem gets a single calm line. */
    var display = CORE ? CORE.taskDisplayState(task, artifacts)
      : { state: task.status, labelKey: taskStatusKey(task.status),
          pct: typeof task.progressPct === "number" ? task.progressPct : null };
    var card = document.createElement("section");
    card.className = "task-progress-line is-" + task.status + " is-state-" + display.state;
    card.dataset.taskId = task.id;
    card.dataset.taskState = display.state;
    var clean = function (v) {
      return CORE && CORE.cleanTaskLabel ? CORE.cleanTaskLabel(v) : String(v || "").trim();
    };
    var current = clean(taskCurrentStepLabel(task));
    var title = clean(task.title);
    var message = clean(task.message);
    var terminal = isTerminalTask(task.status);
    var needsAttention = display.state === "approval" || display.state === "partial" ||
      task.status === "error" || task.status === "paused" ||
      task.status === "cancelled";
    /* In the panel the status line above the card already names
       paused/cancelled/partial — don't say it twice (#80). */
    var panelStatusDup = opts && opts.panel &&
      (task.status === "paused" || task.status === "cancelled" ||
       display.state === "partial");
    if ((!terminal || needsAttention) && !panelStatusDup) {
      var line = document.createElement("div");
      line.className = "task-progress-row";
      var mark = document.createElement("span");
      mark.className = "task-progress-mark" + (!terminal ? " is-live" : "");
      mark.setAttribute("aria-hidden", "true");
      var text = document.createElement("span");
      text.className = "task-progress-text"; text.dir = "auto";
      /* Terminal/paused states name themselves (Hark #41): a cancelled
         card must say «أُلغيت», not keep showing its last step or the
         approval copy it had before the user cancelled. */
      /* Approval copy must not survive approval (Hark #70): the
         acknowledgement message stays in history, but once the
         task leaves the approval state the card names its real
         state instead of repeating «تحتاج موافقتك…». */
      var staleApprovalCopy = display.state !== "approval" && message &&
        /تحتاج موافقتك|needs your approval/i.test(message);
      text.textContent = task.status === "cancelled"
        ? t(task.rejected ? "taskRejectedNote" : "taskCancelledNote")
        : task.status === "paused" ? t("taskPaused")
        : display.state === "partial" ? t("taskPartial")
        : display.state === "approval"
        ? (message && message !== title ? message : t("taskWaiting"))
        : (current && current !== title ? current
          : message && message !== title && !staleApprovalCopy ? message
          : t(display.labelKey));
      line.append(mark, text);
      if (opts && opts.streaming && !terminal) {
        var cancel = document.createElement("button");
        cancel.type = "button"; cancel.className = "task-cancel-btn";
        cancel.textContent = t("taskCancel");
        cancel.addEventListener("click", function () {
          if (opts.backgroundTaskId) runServerTaskAction({ id: opts.backgroundTaskId }, "cancel");
          else stopGeneration();
        });
        line.appendChild(cancel);
      }
      card.appendChild(line);
      if (!terminal && display.pct != null) {
        var bar = document.createElement("div");
        bar.className = "task-progress-track";
        bar.setAttribute("role", "progressbar");
        bar.setAttribute("aria-label", t("taskProgressLabel"));
        bar.setAttribute("aria-valuemin", "0"); bar.setAttribute("aria-valuemax", "100");
        bar.setAttribute("aria-valuenow", String(display.pct));
        var fill = document.createElement("i"); fill.style.width = display.pct + "%";
        bar.appendChild(fill); card.appendChild(bar);
      }
    }
    /* Approval must show what is being approved (Hark #39): the
       exact request and the plan steps, not just «بانتظار موافقتك».
       textContent only, like every other server string. */
    /* Hark #39 follow-up: a background task's stored prompt carries
       server-side context ("Conversation context: … Current request: …",
       functions/api/chat.js maybeCreateBackgroundTask). The card shows
       only the request itself, never the replayed chat history. */
    function approvalRequestText(prompt) {
      var s = typeof prompt === "string" ? prompt : "";
      /* Only the server wrapper is stripped; a plain user request that
         merely mentions the marker stays intact. Stored prompts are
         whitespace-collapsed (cleanShortText in _db.js), so the live
         form is single-line "… Current request: <request>", not the
         newline form chat.js built. A wrapper whose marker was cut
         off by truncation yields "" so the card falls back to the
         title instead of leaking replayed context. */
      if (s.indexOf("Conversation context:") !== 0) return s;
      var marker = "Current request:";
      var i = s.lastIndexOf(marker);
      return i >= 0 ? s.slice(i + marker.length).replace(/^\s+/, "") : "";
    }
    if (display.state === "approval" && !task.decisionCard &&
        !(task.approvalRequest && task.approvalRequest.status === "pending")) {
      var detail = document.createElement("div");
      detail.className = "task-approval-detail";
      var exact = clean(approvalRequestText(task.prompt)) || title;
      if (exact) {
        var reqHead = document.createElement("p");
        reqHead.className = "task-approval-head";
        reqHead.textContent = t("taskApprovalRequest");
        var reqBody = document.createElement("p");
        reqBody.className = "task-approval-request"; reqBody.dir = "auto";
        reqBody.textContent = exact;
        detail.append(reqHead, reqBody);
      }
      var planLabels = (task.steps || []).map(function (st) {
        return clean(st && st.label);
      }).filter(Boolean);
      if (planLabels.length) {
        var planHead = document.createElement("p");
        planHead.className = "task-approval-head";
        planHead.textContent = t("taskApprovalPlan");
        var planList = document.createElement("ol");
        planList.className = "task-approval-plan";
        planLabels.forEach(function (label) {
          var li = document.createElement("li");
          li.dir = "auto"; li.textContent = label;
          planList.appendChild(li);
        });
        detail.append(planHead, planList);
      }
      if (detail.childNodes.length) card.appendChild(detail);
    }
    if (task.decisionCard && task.status !== "cancelled") {
      var dc = buildDecisionCard(null, { decisionCard: task.decisionCard });
      if (dc) card.appendChild(dc);
    } else if (task.approvalRequest && task.approvalRequest.status === "pending" &&
        task.status !== "cancelled") {
      var ap = document.createElement("div"); ap.className = "approval-request";
      var apText = document.createElement("pre"); apText.dir = "auto";
      var apArgs = task.approvalRequest.args || {};
      var apLabels = prefs.lang === "ar" ? {to:"إلى",cc:"نسخة إلى",subject:"الموضوع",body:"النص",text:"النص",title:"العنوان",name:"الاسم",email:"البريد",date:"التاريخ",time:"الوقت"} : {to:"To",cc:"Cc",subject:"Subject",body:"Body",text:"Text",title:"Title",name:"Name",email:"Email",date:"Date",time:"Time"};
      var apOrder = ["to","cc","subject","title","name","email","date","time","body","text"];
      var apKeys = apOrder.filter(function(k){return k in apArgs;}).concat(Object.keys(apArgs).filter(function(k){return apOrder.indexOf(k)<0;}));
      var apLines = apKeys.map(function (k) {
        var v = apArgs[k];
        return (apLabels[k]||k) + ": " + (Array.isArray(v) ? v.join(", ")
          : v && typeof v === "object" ? (v.dateTime || v.date || v.email || v.name || "")
          : String(v == null ? "" : v));
      }).filter(function (line) { return line.split(": ").slice(1).join(": "); });
      apText.textContent = [task.approvalRequest.summary && task.approvalRequest.summary !== task.approvalRequest.tool ? task.approvalRequest.summary : t("decisionTitle")]
        .concat(apLines).join("\n");
      var apRow = document.createElement("div"); apRow.className = "approval-actions";
      ["approve", "reject"].forEach(function(decision) {
        var b = document.createElement("button"); b.type = "button";
        b.textContent = decision === "approve" ? t("approveAction") : t("rejectAction");
        b.addEventListener("click", function() {
          b.disabled = true;
          apiJson("/api/approvals", { method: "POST", body: { requestId: task.approvalRequest.id, decision: decision } })
            .then(function() { task.approvalRequest.status = decision === "approve" ? "approved" : "rejected"; renderMessages(); fetchServerTasks(); })
            .catch(function() { b.disabled = false; });
        });
        apRow.appendChild(b);
      });
      ap.append(apText, apRow); card.appendChild(ap);
    }
    if (artifacts && artifacts.length) card.appendChild(buildArtifactList(artifacts));
    if (!card.childNodes.length) card.hidden = true;
    return card;
  }
  /* Live card update without touching the streaming text node. */
  function updateStreamingTaskDom(chat, assistant) {
    var idx = chat.messages.indexOf(assistant);
    if (idx === -1) return;
    var wrap = els.messages.querySelector('[data-msg-index="' + idx + '"]');
    if (!wrap) return;
    var cancelFocused = !!(document.activeElement && wrap.contains(document.activeElement) &&
      document.activeElement.classList.contains("task-cancel-btn"));
    wrap.querySelectorAll(".task-card,.task-progress-line,.artifact-list").forEach(function (n) { n.remove(); });
    var node = assistant.backgroundTaskId && assistant.task
      ? buildServerTask(Object.assign({}, assistant.task,
          { artifacts: assistant.artifacts || assistant.task.artifacts || [] }), { inline: true })
      : assistant.task
      ? buildTaskCard(assistant.task, assistant.artifacts || [],
          { streaming: true, backgroundTaskId: assistant.backgroundTaskId })
      : (assistant.artifacts && assistant.artifacts.length ? buildArtifactList(assistant.artifacts) : null);
    if (!node) return;
    var body = wrap.querySelector(".msg-body");
    if (body) wrap.insertBefore(node, body); else wrap.appendChild(node);
    if (cancelFocused) {
      var nextCancel = node.querySelector(".task-cancel-btn");
      if (nextCancel) nextCancel.focus();
    }
    if (stickToBottom && currentView === "chat") {
      els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
      savedChatScrollTop = els.chatScroll.scrollTop;
    }
  }
  function stopGeneration() {
    if (activeStreamStop) activeStreamStop();
    else if (abortController) abortController.abort();
  }

  /* Task history: persisted on this device, newest first, capped. */
  var selectedTaskId = null;
  var taskHeadingSeq = 0; /* unique aria-describedby targets per rendered card */
  var taskHistory = (function () {
    var raw = loadJSON(TASKS_KEY, []);
    if (!Array.isArray(raw)) return [];
    return raw.map(function (e) { return sanitizeTaskEntry(e); })
      .filter(Boolean)
      .sort(function (a, b) { return b.updatedAt - a.updatedAt; })
      .slice(0, MAX_TASK_HISTORY);
  })();
  function sanitizeTaskEntry(raw) {
    var task = sanitizeTask(raw);
    if (!task) return null;
    task.prompt = cleanTaskStr(raw.prompt, 300);
    task.createdAt = typeof raw.createdAt === "number" && isFinite(raw.createdAt) ? raw.createdAt : Date.now();
    task.updatedAt = typeof raw.updatedAt === "number" && isFinite(raw.updatedAt) ? raw.updatedAt : task.createdAt;
    task.artifacts = sanitizeArtifacts(raw.artifacts, true);
    return task;
  }
  function saveTaskHistory() { saveJSON(TASKS_KEY, taskHistory); }
  function upsertTaskHistory(task, artifacts, prompt) {
    if (!task) return;
    var now = Date.now(), existing = null;
    taskHistory.forEach(function (e) { if (e.id === task.id) existing = e; });
    var merged = existing ? existing.artifacts.slice() : [];
    (artifacts || []).forEach(function (a) {
      var clean = persistedArtifact(a);
      if (!clean) return;
      merged = mergeArtifact(merged, clean);
    });
    var entry = Object.assign({}, task, {
      prompt: (existing && existing.prompt) || cleanTaskStr(prompt, 300),
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
      artifacts: merged.slice(0, 10)
    });
    taskHistory = taskHistory.filter(function (e) { return e.id !== task.id; });
    taskHistory.unshift(entry);
    taskHistory = taskHistory.slice(0, MAX_TASK_HISTORY);
    saveTaskHistory(); renderTaskHistory();
  }
  function deleteTaskHistory(id) {
    taskHistory = taskHistory.filter(function (e) { return e.id !== id; });
    if (selectedTaskId === id) selectedTaskId = null;
    saveTaskHistory(); renderTaskHistory();
  }
  function taskEntryTitle(entry) {
    return entry.title || entry.prompt || entry.message ||
      taskCurrentStepLabel(entry) || t("taskUntitled");
  }
  function taskDateLabel(ts) {
    try {
      return new Intl.DateTimeFormat(prefs.lang === "ar" ? "ar" : "en",
        { dateStyle: "medium", timeStyle: "short" }).format(new Date(ts));
    } catch (e) { return new Date(ts).toLocaleString(); }
  }
  function buildTaskHistoryRow(entry) {
    var row = document.createElement("div");
    row.className = "task-history-item is-" + entry.status +
      (entry.id === selectedTaskId ? " is-selected" : "");
    var open = document.createElement("button");
    open.type = "button"; open.className = "task-history-open";
    /* Accessible name comes from the row content (title + status);
       no verbose aria-label repeating the whole request (#80). */
    var dot = document.createElement("span");
    dot.className = "task-status-dot is-" + entry.status; dot.setAttribute("aria-hidden", "true");
    var meta = document.createElement("span"); meta.className = "task-history-meta";
    var title = document.createElement("strong"); title.textContent = taskEntryTitle(entry); title.dir = "auto";
    title.id = "task-heading-" + (++taskHeadingSeq);
    var sub = document.createElement("small");
    sub.textContent = t(taskStatusKey(entry.status)) + " · " + taskDateLabel(entry.updatedAt);
    meta.append(title, sub);
    open.append(dot, meta);
    open.addEventListener("click", function () {
      selectedTaskId = entry.id;
      renderTaskHistory();
      if (openPanelId !== "tasksPanel") openPanel("tasksPanel");
      else if (els.taskDetail) els.taskDetail.scrollIntoView({ block: "nearest" });
    });
    var del = document.createElement("button");
    del.type = "button"; del.className = "task-history-del";
    del.setAttribute("aria-label", t("taskDelete"));
    del.setAttribute("aria-describedby", title.id);
    del.title = t("taskDelete");
    del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';
    del.addEventListener("click", function () {
      if (window.confirm(t("confirmDeleteTask"))) deleteTaskHistory(entry.id);
    });
    row.append(open, del);
    return row;
  }
  function renderTaskHistory() {
    /* ONE task list (#80): local device entries merge into the
       server list in renderServerTasks (deduped by id); this only
       renders the selected local entry's detail below that list.
       Local data itself is untouched — nothing is wiped. */
    if (typeof serverTasks !== "undefined" && Array.isArray(serverTasks))
      renderServerTasks(true);
    if (!els.taskDetail) return;
    els.taskDetail.textContent = "";
    var selected = null;
    taskHistory.forEach(function (e) { if (e.id === selectedTaskId) selected = e; });
    if (!selected) return;
    var detail = document.createElement("div"); detail.className = "task-detail";
    if (selected.prompt) {
      var prompt = document.createElement("p"); prompt.className = "task-detail-prompt";
      prompt.textContent = selected.prompt; prompt.dir = "auto"; detail.appendChild(prompt);
    }
    detail.appendChild(buildTaskCard(selected, selected.artifacts, { streaming: false }));
    var foot = document.createElement("div"); foot.className = "task-detail-foot";
    var when = document.createElement("span");
    when.textContent = t("taskUpdated") + ": " + taskDateLabel(selected.updatedAt);
    var del = document.createElement("button");
    del.type = "button"; del.className = "btn btn-ghost btn-danger-text btn-small";
    del.textContent = t("taskDelete");
    del.addEventListener("click", function () {
      if (window.confirm(t("confirmDeleteTask"))) deleteTaskHistory(selected.id);
    });
    foot.append(when, del);
    detail.appendChild(foot);
    els.taskDetail.appendChild(detail);
  }


  /* ---------------- background tasks (server tasks) ----------------
     The main conversation is central: server tasks render as cards
     inside it (keyed by backgroundTaskId) and update in place. The
     tasks panel is now only an optional history view of the same list.
     Polling runs every 5s while any task is nonterminal, panel open or
     not; a failed fetch keeps the last known state and says so instead
     of pretending the server answered. */
  var SERVER_TASKS_CACHE_KEY = "alwakil_server_tasks_v1";
  /* Last known server tasks survive reload/close on this device, so
     reopening shows results/artifacts immediately even if the first
     recovery fetch fails; the fetch then merges fresh state in. */
  var serverTasks = (function () {
    var raw = loadJSON(SERVER_TASKS_CACHE_KEY, []);
    var clean = (Array.isArray(raw) ? raw : []).map(sanitizeServerTask).filter(Boolean);
    return CORE ? CORE.capTasks(clean, 50) : clean.slice(0, 50);
  })();
  var serverTasksState = serverTasks.length ? "ok" : "idle"; /* idle | loading | ok | error */
  var serverTasksErrorKind = "";
  var CLEARED_TASKS_KEY = "fateen_cleared_task_ids_v1";
  function clearedTaskIds() {
    var raw = loadJSON(CLEARED_TASKS_KEY, []);
    return Array.isArray(raw) ? raw.filter(function (x) {
      return typeof x === "string" && x; }).slice(-200) : [];
  }
  function rememberClearedTasks(ids) {
    var merged = clearedTaskIds();
    (ids || []).forEach(function (id) {
      if (id && merged.indexOf(id) === -1) merged.push(id);
    });
    saveJSON(CLEARED_TASKS_KEY, merged.slice(-200));
  }
  function cacheServerTasks() {
    serverTasks = CORE ? CORE.capTasks(serverTasks, 50) : serverTasks.slice(0, 50);
    saveJSON(SERVER_TASKS_CACHE_KEY, serverTasks);
  }
  /* Union merge by id, newer updatedAt wins: a stale/empty/eventually-
     consistent list response can never discard a known completed
     result or its artifacts. */
  function mergeServerTasks(incoming) {
    /* CORE merge: stale/equal copies never regress terminal state,
       and the 50-cap evicts terminal tasks before live ones. */
    if (CORE) serverTasks = CORE.mergeTaskLists(serverTasks, incoming, 50);
    else {
      var byId = {};
      serverTasks.concat(incoming).forEach(function (task) {
        if (!byId[task.id] || task.updatedAt > byId[task.id].updatedAt)
          byId[task.id] = task;
      });
      serverTasks = Object.keys(byId).map(function (id) { return byId[id]; })
        .sort(function (a, b) { return b.updatedAt - a.updatedAt; }).slice(0, 50);
    }
    cacheServerTasks();
  }
  var serverTasksInFlight = false;
  var serverTaskPollTimer = null;
  var serverTaskActionPending = {};
  var clarifyOpen = {};   /* taskId -> true; survives polling re-renders */
  var clarifyDrafts = {}; /* taskId -> unsent clarification text */
  var serverTaskCreating = false;
  var serverTaskRenderSig = "";
  function taskTimestamp(v) {
    if (typeof v === "number" && isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
    if (typeof v === "string" && isFinite(Date.parse(v))) return Date.parse(v);
    return null;
  }
  function taskProgressPct(raw, task) {
    var pct = null;
    var p = raw.progress;
    if (typeof p === "number" && isFinite(p)) pct = p <= 1 ? p * 100 : p;
    else if (p && typeof p === "object") {
      if (typeof p.percent === "number" && isFinite(p.percent)) pct = p.percent;
      else if (typeof p.percentage === "number" && isFinite(p.percentage)) pct = p.percentage;
      else {
        var done = typeof p.done === "number" ? p.done : p.completed;
        if (typeof done === "number" && typeof p.total === "number" && p.total > 0)
          pct = (done / p.total) * 100;
      }
    }
    if (pct == null && typeof raw.progressPercent === "number" && isFinite(raw.progressPercent))
      pct = raw.progressPercent;
    if (pct == null && task.steps.length)
      pct = (task.steps.filter(function (st) { return st.status === "completed"; }).length
        / task.steps.length) * 100;
    if (task.status === "completed") pct = 100;
    return pct == null ? null : Math.max(0, Math.min(100, Math.round(pct)));
  }
  function sanitizeServerArtifacts(raw) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    raw.slice(0, 10).forEach(function (a) {
      var clean = sanitizeArtifact(a, false);
      if (clean) { out.push(clean); return; }
      /* Name-only server artifact: list it honestly as not downloadable
         here instead of dropping it or faking a download. */
      if (a && typeof a === "object" && cleanTaskStr(a.name || a.filename, 160)) {
        out.push({ name: sanitizeArtifactName(a.name || a.filename),
          mime: "text/plain", content: "", contentOmitted: true,
          size: typeof a.sizeBytes === "number" ? a.sizeBytes
            : typeof a.size === "number" ? a.size : 0 });
      }
    });
    return out;
  }
  function sanitizeServerTask(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if ((typeof raw.id !== "string" || !raw.id) &&
        typeof (raw.taskId || raw.backgroundTaskId) === "string" &&
        (raw.taskId || raw.backgroundTaskId))
      raw = Object.assign({}, raw, { id: raw.taskId || raw.backgroundTaskId });
    if (typeof raw.id !== "string" || !raw.id) return null;
    var task = sanitizeTask(raw);
    if (!task) return null;
    var prompt = cleanTaskStr(raw.prompt || raw.goal || raw.input || raw.description, 2000);
    if (!task.title) task.title = prompt.slice(0, 200);
    var result = "";
    var rawResult = raw.result != null ? raw.result
      : raw.output != null ? raw.output
      : raw.answer != null ? raw.answer
      : raw.finalAnswer != null ? raw.finalAnswer : raw.summary;
    if (typeof rawResult === "string") result = rawResult;
    else if (rawResult != null && typeof rawResult === "object") {
      try { result = JSON.stringify(rawResult, null, 2); } catch (e) { result = ""; }
    }
    task.prompt = prompt;
    task.result = cleanTaskStr(result, 8000);
    task.progressPct = taskProgressPct(raw, task);
    task.createdAt = taskTimestamp(raw.createdAt) || taskTimestamp(raw.created_at) || Date.now();
    task.updatedAt = taskTimestamp(raw.updatedAt) || taskTimestamp(raw.updated_at) || task.createdAt;
    task.artifacts = sanitizeServerArtifacts(raw.artifacts);
    task.needsApproval = raw.needsApproval === true || raw.approvalRequired === true ||
      /approval/.test(String(raw.status || "").toLowerCase());
    /* Conversation linkage: top-level or under metadata. Only the two
       routing strings survive sanitising, never arbitrary metadata. */
    var meta = (raw.metadata && typeof raw.metadata === "object" &&
      !Array.isArray(raw.metadata)) ? raw.metadata : {};
    task.conversationId = cleanTaskStr(raw.conversationId || meta.conversationId, 120);
    task.source = cleanTaskStr(meta.source || raw.source, 60);
    task.metadata = {};
    if (task.source) task.metadata.source = task.source;
    if (task.conversationId) task.metadata.conversationId = task.conversationId;
    if (!task.message && typeof raw.progress === "string")
      task.message = cleanTaskStr(raw.progress, 500);
    return task;
  }
  function extractServerTaskList(data) {
    var list = Array.isArray(data) ? data
      : (data && (data.tasks || data.items || (data.task ? [data.task] : null))) || [];
    var clean = (Array.isArray(list) ? list : []).map(sanitizeServerTask).filter(Boolean);
    return CORE ? CORE.capTasks(clean, 50)
      : clean.sort(function (a, b) { return b.updatedAt - a.updatedAt; }).slice(0, 50);
  }
  function renderServerTaskNote() {
    if (!els.serverTaskNote) return;
    els.serverTaskNote.textContent = serverTasksState === "loading" && !serverTasks.length
      ? t("taskServerLoading")
      : serverTasksState === "error"
        ? (serverTasks.length ? t("errorTaskRecovery")
          : apiErrorMessage({ status: serverTasksErrorKind === "auth" ? 403
              : serverTasksErrorKind === "rate" ? 429
              : serverTasksErrorKind === "backend" ? 503 : 0 }, "taskServerError"))
        : "";
    els.serverTaskNote.classList.toggle("is-local", serverTasksState === "error");
  }
  /* Exactly the transitions the tasks API accepts (core-ui.js mirrors
     functions/_db.js): approve/pause/resume/clarify/cancel, each only
     from the statuses the backend allows — no fake controls. */
  function serverTaskActions(task) {
    if (CORE) return CORE.taskActionsFor(task);
    var actions = [];
    if (task.status === "waiting") { actions.push("approve"); actions.push("reject"); actions.push("pause"); }
    if (task.status === "pending" || task.status === "running") actions.push("pause");
    if (task.status === "paused" || task.status === "error" || task.status === "cancelled")
      actions.push("resume");
    if (task.status !== "completed" && task.status !== "cancelled") {
      actions.push("clarify"); actions.push("cancel");
    }
    return actions;
  }
  function buildServerTask(task, opts) {
    var inline = !!(opts && opts.inline); /* inside the main conversation */
    var wrap = document.createElement("div");
    wrap.className = "server-task" + (inline ? " is-inline" : "");
    wrap.dataset.backgroundTaskId = task.id;
    /* Task title once, as the card heading (#80); action buttons
       point here with aria-describedby instead of repeating the
       whole request in every accessible name. Inline in chat the
       heading is screen-reader-only (the message is the context). */
    var heading = document.createElement("h4");
    heading.className = "server-task-title" + (inline ? " visually-hidden" : "");
    heading.id = "task-heading-" + (++taskHeadingSeq);
    heading.dir = "auto";
    heading.textContent = task.title || task.prompt || t("taskUntitled");
    wrap.appendChild(heading);
    if (!inline) {
      /* Status label always in the current UI language; it
         re-renders on language switch via applyI18n. Task content
         (title/result) may stay in its own language. */
      var statusLine = document.createElement("p");
      statusLine.className = "server-task-status";
      var displayState = CORE ? CORE.taskDisplayState(task, task.artifacts)
        : { labelKey: taskStatusKey(task.status) };
      statusLine.textContent = t(displayState.labelKey) + " · " +
        taskDateLabel(task.updatedAt);
      wrap.appendChild(statusLine);
    }
    wrap.appendChild(buildTaskCard(task, task.artifacts,
      { streaming: false, panel: !inline }));
    /* Progress bar + label live on the card itself (inline and panel);
       inline, the result is the message body — no duplicate blocks. */
    if (!inline && task.result && task.result !== task.message) {
      var result = document.createElement("div"); result.className = "server-task-result";
      var head = document.createElement("div"); head.className = "task-artifacts-title";
      head.textContent = t("taskResult");
      var body = document.createElement("div"); body.className = "server-task-result-body";
      body.dir = "auto"; body.innerHTML = renderMarkdown(task.result);
      result.append(head, body);
      wrap.appendChild(result);
    }
    var actions = serverTaskActions(task);
    if (actions.length) {
      var row = document.createElement("div"); row.className = "server-task-actions";
      actions.forEach(function (action) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-small " + (action === "approve" ? "btn-primary"
          : action === "cancel" || action === "reject" ? "btn-ghost btn-danger-text" : "btn-ghost");
        btn.textContent = t(action === "approve" ? "taskApprove"
          : action === "reject" ? "rejectAction"
          : action === "resume" ? "taskResume"
          : action === "pause" ? "taskPause"
          : action === "clarify" ? "taskClarify" : "taskCancel");
        btn.disabled = !!serverTaskActionPending[task.id];
        btn.dataset.taskAction = action;
        btn.setAttribute("aria-describedby", heading.id);
        if (action === "clarify") {
          btn.setAttribute("aria-expanded", clarifyOpen[task.id] ? "true" : "false");
          btn.addEventListener("click", function () {
            if (clarifyOpen[task.id]) delete clarifyOpen[task.id];
            else clarifyOpen[task.id] = true;
            renderServerTasks(true);
            refreshBackgroundTaskDom(task.id);
            var input = document.querySelector("[data-clarify-input=\"" +
              (window.CSS && CSS.escape ? CSS.escape(task.id) : task.id) + "\"]");
            if (input && clarifyOpen[task.id] && finePointer()) input.focus();
          });
        } else {
          btn.addEventListener("click", function () { runServerTaskAction(task, action); });
        }
        row.appendChild(btn);
      });
      wrap.appendChild(row);
      if (actions.indexOf("clarify") !== -1 && clarifyOpen[task.id]) {
        var form = document.createElement("form"); form.className = "task-clarify-form";
        var input = document.createElement("textarea");
        input.className = "input task-clarify-input"; input.rows = 2;
        input.maxLength = 1000; /* backend clarification cap */
        input.dir = "auto";
        input.placeholder = t("taskClarifyPlaceholder");
        input.setAttribute("aria-label", t("taskClarify"));
        input.setAttribute("aria-describedby", heading.id);
        input.dataset.clarifyInput = task.id;
        input.value = clarifyDrafts[task.id] || "";
        input.addEventListener("input", function () {
          clarifyDrafts[task.id] = input.value;
        });
        var send = document.createElement("button");
        send.type = "submit"; send.className = "btn btn-primary btn-small";
        send.textContent = t("taskClarifySend");
        send.disabled = !!serverTaskActionPending[task.id];
        form.append(input, send);
        form.addEventListener("submit", function (e) {
          e.preventDefault();
          var text = input.value.trim().slice(0, 1000);
          if (!text) return;
          runServerTaskAction(task, "clarify", text).then(function (ok) {
            if (ok) { delete clarifyDrafts[task.id]; delete clarifyOpen[task.id]; }
            renderServerTasks(true);
            refreshBackgroundTaskDom(task.id);
          });
        });
        wrap.appendChild(form);
      }
    }
    return wrap;
  }
  function renderServerTasks(force) {
    renderServerTaskNote();
    if (!els.serverTaskList) return;
    /* Skip identical re-renders so polling never steals focus from an
       action button or resets scroll inside the panel. */
    var sig = prefs.lang + "|" + serverTasksState + "|" +
      JSON.stringify(serverTasks.map(function (task) {
        return [task.id, task.status, task.progressPct, task.updatedAt,
          task.message, task.result, task.steps, task.artifacts.length,
          !!serverTaskActionPending[task.id]];
      })) + "|" + JSON.stringify((typeof taskHistory !== "undefined"
        ? taskHistory : []).map(function (entry) {
          return [entry.id, entry.status, entry.updatedAt,
            entry.id === selectedTaskId];
        }));
    if (!force && sig === serverTaskRenderSig) return;
    serverTaskRenderSig = sig;
    els.serverTaskList.textContent = "";
    /* ONE list (#80): visible server tasks + local device entries
       that are not already there, newest first. Foreground mirrors
       (background === false) stay out of the panel (Hark #42/#45);
       their local history entry still shows. Local entries keep
       their detail/delete path; nothing local is wiped. */
    var visibleServer = serverTasks.filter(function (task) {
      return task.background !== false;
    });
    var serverIds = {};
    visibleServer.forEach(function (task) { serverIds[task.id] = true; });
    var merged = visibleServer.map(function (task) {
      return { task: task, local: false };
    }).concat((typeof taskHistory !== "undefined" ? taskHistory : [])
      .filter(function (entry) { return !serverIds[entry.id]; })
      .map(function (entry) { return { task: entry, local: true }; }))
      .sort(function (a, b) {
        return (b.task.updatedAt || 0) - (a.task.updatedAt || 0);
      });
    if (!merged.length) {
      if (serverTasksState === "ok") {
        var empty = document.createElement("p");
        empty.className = "task-history-empty";
        empty.textContent = t("taskServerEmpty");
        els.serverTaskList.appendChild(empty);
      }
      return;
    }
    merged.forEach(function (item) {
      els.serverTaskList.appendChild(item.local
        ? buildTaskHistoryRow(item.task) : buildServerTask(item.task));
    });
  }
  /* ---- merge server tasks into the ONE main conversation ----
     Eligible: metadata.source "chat", conversationId "main", or legacy
     tasks carrying neither (created before linkage existed). Each task
     is one assistant message keyed by backgroundTaskId, updated in
     place (progress/result/artifacts) — never duplicated. Restored on
     reopen from the local cache first, then refreshed by fetch. */
  function isMainConversationTask(task) {
    if (CORE && CORE.isMainConversationTask)
      return CORE.isMainConversationTask(task, MAIN_CHAT_ID);
    if (!task || task.background === false) return false;
    if (task.conversationId === MAIN_CHAT_ID || task.source === "chat") return true;
    return !task.conversationId && !task.source; /* legacy */
  }
  function hasNonterminalServerTask() {
    return serverTasks.some(function (task) { return !isTerminalTask(task.status); });
  }
  function refreshBackgroundMessageDom(chat, msg) {
    var idx = chat.messages.indexOf(msg);
    if (idx === -1 || !els.messages) return false;
    var wrap = els.messages.querySelector('[data-msg-index="' + idx + '"]');
    if (!wrap) return false;
    var active = document.activeElement;
    var focusAction = active && wrap.contains(active) && active.dataset
      ? active.dataset.taskAction : "";
    var focusClarify = !!(active && wrap.contains(active) &&
      active.dataset && active.dataset.clarifyInput);
    var clarifySel = focusClarify && typeof active.selectionStart === "number"
      ? active.selectionStart : null;
    wrap.replaceWith(buildMessage(chat, msg, idx));
    if (focusAction) {
      var next = els.messages.querySelector('[data-msg-index="' + idx +
        '"] [data-task-action="' + focusAction + '"]');
      if (next && !next.disabled) next.focus();
    } else if (focusClarify) {
      var area = els.messages.querySelector('[data-msg-index="' + idx +
        '"] [data-clarify-input]');
      if (area) {
        area.focus();
        if (clarifySel != null) { try { area.setSelectionRange(clarifySel, clarifySel); } catch (e) {} }
      }
    }
    if (stickToBottom && currentView === "chat") {
      els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
      savedChatScrollTop = els.chatScroll.scrollTop;
    }
    return true;
  }
  function syncBackgroundTasksToConversation(opts) {
    opts = opts || {};
    var chat = ensureChat();
    var cleared = clearedTaskIds();
    var eligible = serverTasks.filter(function (task) {
      return isMainConversationTask(task) && cleared.indexOf(task.id) === -1;
    }).slice()
      .sort(function (a, b) { return (a.createdAt - b.createdAt) || (a.updatedAt - b.updatedAt); });
    var changed = false, inserted = false, updated = [];
    /* Heal transcripts a pre-fix client already duplicated (Hark #42):
       drop assistant messages keyed to foreground mirror tasks. The
       genuine reply has no backgroundTaskId and is never touched. */
    if (CORE && CORE.pruneForegroundMirrorMessages) {
      var pruned = CORE.pruneForegroundMirrorMessages(chat.messages, serverTasks);
      if (pruned.removed) {
        chat.messages = pruned.messages;
        changed = true; inserted = true; /* full re-render */
      }
    }
    eligible.forEach(function (task) {
      var msg = null;
      chat.messages.forEach(function (m) {
        if (m.role === "assistant" && m.backgroundTaskId === task.id) msg = m;
      });
      var artifacts = msg && msg.artifacts ? msg.artifacts.slice() : [];
      (task.artifacts || []).forEach(function (a) { artifacts = mergeArtifact(artifacts, a); });
      artifacts = artifacts.slice(0, 10);
      var content = task.result || (msg && msg.content) || "";
      var before = msg ? JSON.stringify([msg.task, msg.artifacts, msg.content]) : "";
      var after = JSON.stringify([task, artifacts, content]);
      if (!msg) {
        msg = newMessage({ role: "assistant", content: content, status: "done",
          createdAt: task.createdAt || Date.now(),
          backgroundTaskId: task.id, task: task, artifacts: artifacts });
        /* Keep a live streaming reply last: its DOM/typewriter lookups
           address the final message. */
        var last = chat.messages[chat.messages.length - 1];
        if (generating && last && last.status === "streaming")
          chat.messages.splice(chat.messages.length - 1, 0, msg);
        else chat.messages.push(msg);
        changed = true; inserted = true;
      } else if (before !== after) {
        msg.task = task; msg.artifacts = artifacts; msg.content = content;
        if (msg.status !== "streaming") msg.status = "done";
        delete msg.errorKind; delete msg.errorMessage;
        changed = true; updated.push(msg);
      }
    });
    if (changed) {
      chat.updatedAt = Date.now();
      saveChats();
      if (!opts.skipRender) {
        if (inserted) renderMessages();
        else updated.forEach(function (msg) {
          if (!refreshBackgroundMessageDom(chat, msg)) renderMessages();
        });
        if (els.emptyState) els.emptyState.hidden = !!chat.messages.length;
      }
    }
    ensureServerTaskPolling();
    return changed;
  }
  /* The task a plain-language command refers to: newest nonterminal
     main-conversation task, from the server list or a just-created
     in-conversation card not yet echoed back by a fetch. */
  function activeBackgroundTask() {
    var best = null;
    var clearedIds = clearedTaskIds();
    serverTasks.forEach(function (task) {
      if (isMainConversationTask(task) && clearedIds.indexOf(task.id) === -1 &&
          !isTerminalTask(task.status) &&
          (!best || task.updatedAt >= best.updatedAt)) best = task;
    });
    if (best) return best;
    var chat = activeChat();
    if (chat) for (var i = chat.messages.length - 1; i >= 0; i--) {
      var m = chat.messages[i];
      if (m.role === "assistant" && m.backgroundTaskId && m.task &&
          !isTerminalTask(m.task.status)) return m.task;
    }
    return null;
  }
  function normalizeTaskCommand(text) {
    return String(text || "").trim().toLowerCase()
      .replace(/[\u064b-\u065f\u0640]/g, "")
      .replace(/[إأآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه")
      .replace(/^(please|لو سمحت|من فضلك|رجاء)[\s،,]+/, "")
      .replace(/[.!؟?،,؛;:]+$/, "").replace(/\s+/g, " ").trim();
  }
  /* Obvious commands only — exact short phrases (ar/en). Anything else
     is ordinary chat, even while a background task is active. A
     prefixed clarification ("توضيح: …" / "clarify: …") always routes
     to the task. Returns {action, message?} or null. */
  function parseBackgroundTaskCommand(text, task) {
    var raw = String(text || "").trim();
    var clarify = raw.match(/^(?:توضيح|clarify|clarification)\s*[:：-]\s*([\s\S]+)$/i);
    if (clarify && clarify[1].trim())
      return { action: "clarify", message: clarify[1].trim().slice(0, 2000) };
    var n = normalizeTaskCommand(raw);
    var waiting = task && (task.status === "waiting" || task.needsApproval);
    var phrases = {
      cancel: ["cancel", "cancel it", "cancel the task", "cancel task",
        "stop", "stop it", "stop the task", "stop task", "abort", "abort the task",
        "الغي", "الغاء", "الغيها", "الغاءها", "الغي المهمه", "الغاء المهمه",
        "وقف", "اوقف", "توقف",
        "اوقف المهمه", "وقف المهمه", "اوقفها نهائيا", "الغي المهمه الخلفيه"],
      pause: ["pause", "pause it", "pause the task", "pause task", "hold the task",
        "ايقاف مؤقت", "اوقف مؤقتا", "وقفها مؤقتا", "اوقفها مؤقتا",
        "علق المهمه", "ايقاف المهمه مؤقتا"],
      resume: ["resume", "resume it", "resume the task", "resume task",
        "continue", "continue the task", "carry on", "keep going",
        "استئناف", "استانف", "استانف المهمه", "تابع", "تابع المهمه",
        "اكمل", "كمل", "كملها", "اكمل المهمه", "واصل", "واصل المهمه"],
      approve: ["approve", "approved", "approve it", "approve the task",
        "go ahead", "yes approve",
        "موافقه", "اوافق", "وافق", "وافق عليها", "اعتمد", "موافق", "تمام وافق"]
    };
    for (var action in phrases) {
      if (phrases[action].indexOf(n) !== -1) {
        /* While waiting on approval, "continue" means approve. */
        if (action === "resume" && waiting) action = "approve";
        return { action: action };
      }
    }
    if (waiting && ["yes", "نعم", "ايوه", "ايوا"].indexOf(n) !== -1)
      return { action: "approve" };
    return null;
  }
  /* Route a command/clarification to the active task and acknowledge
     it in the conversation itself (user line + assistant ack). */
  function handleBackgroundTaskCommand(text, task, cmd) {
    var chat = ensureChat();
    var ackKeys = { cancel: "taskAckCancel", pause: "taskAckPause",
      resume: "taskAckResume", approve: "taskAckApprove", clarify: "taskAckClarify" };
    var ack = newMessage({ role: "assistant", content: t(ackKeys[cmd.action] || "taskAckClarify"),
      status: "done" });
    var pair = [newMessage({ role: "user", content: text }), ack];
    var last = chat.messages[chat.messages.length - 1];
    if (generating && last && last.status === "streaming")
      chat.messages.splice.apply(chat.messages,
        [chat.messages.length - 1, 0].concat(pair));
    else chat.messages.push.apply(chat.messages, pair);
    chat.updatedAt = Date.now();
    saveChats(); renderMessages({ scroll: "bottom" });
    if (els.liveStatus) els.liveStatus.textContent = ack.content;
    runServerTaskAction(task, cmd.action, cmd.message).then(function (ok) {
      if (ok) return;
      ack.content = t("taskActionError");
      saveChats(); renderMessages();
      if (els.liveStatus) els.liveStatus.textContent = ack.content;
    });
  }

  function fetchServerTasks() {
    if (serverTasksInFlight) return Promise.resolve(false);
    serverTasksInFlight = true;
    if (serverTasksState === "idle") { serverTasksState = "loading"; renderServerTasks(); }
    /* Independent of chat restoration; bounded retry so a transient
       failure on reopen recovers by itself. */
    return apiJsonRetry("/api/tasks?" + guestQuery(), {}, 3).then(function (data) {
      mergeServerTasks(extractServerTaskList(data));
      serverTasksState = "ok"; serverTasksErrorKind = "";
      serverTasksInFlight = false;
      renderServerTasks();
      syncBackgroundTasksToConversation();
      renderSuggestions(); /* loaded tasks may now lead the start screen */
      return true;
    }, function (err) {
      serverTasksState = "error"; /* keep last known list + results */
      serverTasksErrorKind = classifyApiError(err);
      serverTasksInFlight = false;
      renderServerTasks(true);
      ensureServerTaskPolling(); /* retry on the backoff tick while nonterminal */
      return false;
    });
  }
  function upsertServerTask(raw) {
    if (raw && (Array.isArray(raw.tasks) || Array.isArray(raw.items))) {
      mergeServerTasks(extractServerTaskList(raw));
      serverTasksState = "ok";
      renderServerTasks(true);
      syncBackgroundTasksToConversation();
      return true;
    }
    var task = sanitizeServerTask(raw && (raw.backgroundTask || raw.task || raw));
    if (!task) return false;
    mergeServerTasks([task]);
    serverTasksState = "ok";
    renderServerTasks(true);
    syncBackgroundTasksToConversation();
    if (!isTerminalTask(task.status)) resetServerTaskPollDelay(); /* new live task: fast poll */
    return true;
  }
  function runServerTaskAction(task, action, message) {
    if (serverTaskActionPending[task.id]) return Promise.resolve(false);
    serverTaskActionPending[task.id] = true;
    renderServerTasks(true);
    refreshBackgroundTaskDom(task.id);
    var body = { guestId: guest.id, action: action, taskId: task.id, id: task.id,
      conversationId: MAIN_CHAT_ID };
    if (message) { body.message = message; body.text = message; body.clarification = message; }
    return apiJson("/api/tasks", { method: "POST", body: body })
      .then(function (data) {
        delete serverTaskActionPending[task.id];
        if (!upsertServerTask(data)) { renderServerTasks(true); fetchServerTasks(); }
        refreshBackgroundTaskDom(task.id);
        resetServerTaskPollDelay();
        return true;
      }, function (err) {
        delete serverTaskActionPending[task.id];
        renderServerTasks(true);
        refreshBackgroundTaskDom(task.id);
        if (els.serverTaskNote) {
          els.serverTaskNote.textContent = apiErrorMessage(err, "taskActionError");
          els.serverTaskNote.classList.add("is-local");
        }
        return false;
      });
  }
  function refreshBackgroundTaskDom(taskId) {
    var chat = activeChat();
    if (!chat) return;
    chat.messages.forEach(function (msg) {
      if (msg.role === "assistant" && msg.backgroundTaskId === taskId)
        refreshBackgroundMessageDom(chat, msg);
    });
  }
  function createServerTask(prompt) {
    if (serverTaskCreating) return;
    serverTaskCreating = true;
    if (els.bgTaskBtn) { els.bgTaskBtn.disabled = true; els.bgTaskBtn.textContent = t("taskCreating"); }
    /* clientRequestId makes a retried create idempotent server-side:
       if the first POST landed but its response was lost (page
       closed), the retry returns the same task, never a duplicate. */
    /* Fresh id per panel start (retry ids belong to chat sends;
       referencing that parameter here threw ReferenceError and
       stuck the button on the creating label — Hark #71). */
    var clientRequestId = "req-" + uid() + uid();
    var request;
    try {
      request = apiJsonRetry("/api/tasks", { method: "POST", timeoutMs: 30000,
      body: { guestId: guest.id, prompt: prompt, lang: prefs.lang,
        conversationId: MAIN_CHAT_ID,
        metadata: { source: "chat", conversationId: MAIN_CHAT_ID },
        clientRequestId: clientRequestId } }, 3);
    } catch (err) {
      serverTaskCreating = false;
      if (els.bgTaskBtn) { els.bgTaskBtn.disabled = false; els.bgTaskBtn.textContent = t("taskCreateBtn"); }
      if (els.serverTaskNote) {
        els.serverTaskNote.textContent = apiErrorMessage(err, "taskCreateError");
        els.serverTaskNote.classList.add("is-local");
      }
      return;
    }
    request.then(function (data) {
        serverTaskCreating = false;
        if (els.bgTaskBtn) { els.bgTaskBtn.disabled = false; els.bgTaskBtn.textContent = t("taskCreateBtn"); }
        if (els.bgTaskInput) els.bgTaskInput.value = "";
        if (!upsertServerTask(data)) fetchServerTasks();
        resetServerTaskPollDelay();
      }, function (err) {
        serverTaskCreating = false;
        if (els.bgTaskBtn) { els.bgTaskBtn.disabled = false; els.bgTaskBtn.textContent = t("taskCreateBtn"); }
        if (els.serverTaskNote) {
          els.serverTaskNote.textContent = apiErrorMessage(err, "taskCreateError");
          els.serverTaskNote.classList.add("is-local");
        }
      });
  }
  if (els.bgTaskForm) els.bgTaskForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var prompt = els.bgTaskInput ? els.bgTaskInput.value.trim().slice(0, 2000) : "";
    if (prompt) createServerTask(prompt);
  });
  if (els.bgTaskInput) els.bgTaskInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (els.bgTaskForm.requestSubmit) els.bgTaskForm.requestSubmit();
    }
  });
  /* KV budget (Dec 2026): the old fixed 5s interval spent ~17k
     /api/tasks reads per open tab per day. Poll with backoff instead:
     5s after a change or user action, then x1.5 per unchanged poll up
     to 30s, and never while the tab is hidden (the visibilitychange
     handler refreshes on return). */
  var SERVER_TASK_POLL_MIN_MS = 5000, SERVER_TASK_POLL_MAX_MS = 30000;
  var serverTaskPollDelay = SERVER_TASK_POLL_MIN_MS;
  var serverTaskPollSig = "";
  function serverTaskSignature() {
    return serverTasks.map(function (task) {
      return task.id + ":" + task.status + ":" + (task.updatedAt || "");
    }).join("|");
  }
  function resetServerTaskPollDelay() {
    serverTaskPollDelay = SERVER_TASK_POLL_MIN_MS;
    if (serverTaskPollTimer) { clearTimeout(serverTaskPollTimer); serverTaskPollTimer = null; }
    ensureServerTaskPolling();
  }
  function ensureServerTaskPolling() {
    if (serverTaskPollTimer) return;
    serverTaskPollTimer = setTimeout(function serverTaskPollTick() {
      serverTaskPollTimer = null;
      /* Poll while any task is nonterminal — panel closed or not — so
         the in-conversation card stays live; the optional history
         panel also refreshes while open. Idle once all terminal. */
      var wanted = openPanelId === "tasksPanel" || hasNonterminalServerTask();
      if (!wanted) { serverTaskPollDelay = SERVER_TASK_POLL_MIN_MS; return; }
      if (document.hidden) { ensureServerTaskPolling(); return; }
      var before = serverTaskSignature();
      Promise.resolve(fetchServerTasks()).then(function () {
        var after = serverTaskSignature();
        serverTaskPollDelay = after !== before || after !== serverTaskPollSig
          ? SERVER_TASK_POLL_MIN_MS
          : Math.min(SERVER_TASK_POLL_MAX_MS, Math.round(serverTaskPollDelay * 1.5));
        serverTaskPollSig = after;
        ensureServerTaskPolling();
      });
    }, serverTaskPollDelay);
  }
  function startServerTaskPolling() {
    fetchServerTasks();
    ensureServerTaskPolling();
  }
  function stopServerTaskPolling() {
    /* Closing the panel no longer stops recovery: nonterminal tasks
       keep polling for the conversation card. The tick itself idles
       once everything is terminal and the panel is closed. */
    ensureServerTaskPolling();
  }

  function buildMessage(chat, msg, idx) {
    var wrap = document.createElement("article");
    wrap.className = "msg msg-" + (msg.role === "user" ? "user" : "assistant");
    wrap.dataset.msgIndex = String(idx);
    if (msg.backgroundTaskId) wrap.dataset.backgroundTaskId = msg.backgroundTaskId;

    var srRole = document.createElement("span"); srRole.className = "visually-hidden";
    srRole.textContent = t(msg.role === "assistant" ? "assistant" : "you") + ": "; /* separator: no joined node for SR/copy (Hark #45.6) */
    wrap.appendChild(srRole);

    if (msg.attachments && msg.attachments.length) {
      var atts = document.createElement("div"); atts.className = "msg-attachments";
      msg.attachments.forEach(function (a) {
        var chip = document.createElement("span"); chip.className = "msg-attachment";
        chip.textContent = a.name; chip.title = t("attachmentNote") + ": " + a.name;
        atts.appendChild(chip);
      });
      wrap.appendChild(atts);
    }

    if (msg.role === "assistant" && msg.backgroundTaskId && msg.task) {
      /* Background task card inside the conversation, with inline
         cancel/approve/resume actions (buildServerTask). */
      wrap.appendChild(buildServerTask(Object.assign({}, msg.task,
        { artifacts: msg.artifacts || msg.task.artifacts || [] }), { inline: true }));
    } else if (msg.role === "assistant" && msg.task) {
      wrap.appendChild(buildTaskCard(msg.task, msg.artifacts || [],
        { streaming: msg.status === "streaming" }));
    } else if (msg.role === "assistant" && msg.artifacts && msg.artifacts.length) {
      wrap.appendChild(buildArtifactList(msg.artifacts));
    }
    var body = document.createElement("div");
    body.className = "msg-body";
    body.dir = "auto";
    if (msg.role === "user") {
      body.textContent = msg.content;
    } else if (msg.status === "streaming" && !msg.content && !msg.task) {
      body.innerHTML = '<span class="typing" role="status" aria-label="' + escapeHtml(t("thinking")) + '">' +
        '<span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span></span>';
    } else if (msg.content) {
      body.classList.add("md");
      body.innerHTML = renderMarkdown(msg.content);
    }
    wrap.appendChild(body);

    if (msg.role === "assistant" && msg.decisionCard) {
      var decisionNode = buildDecisionCard(chat, msg);
      if (decisionNode) wrap.appendChild(decisionNode);
    }
    if (msg.status === "stopped") {
      var note = document.createElement("div"); note.className = "msg-note";
      note.textContent = t(msg.content || (msg.artifacts && msg.artifacts.length) || msg.task
        ? "stopped" : "stoppedEmpty");
      wrap.appendChild(note);
    }
    /* Honest partial state (Hark #33/#43): a run that stopped early
       says so under the answer, with a way to continue it. */
    if (msg.role === "assistant" && msg.partial === true && msg.status !== "streaming") {
      var pnote = document.createElement("div"); pnote.className = "msg-note msg-partial-note";
      pnote.setAttribute("role", "status");
      pnote.textContent = t(msg.stopReason === "partial_quota" ? "partialQuota" : "partialResult");
      wrap.appendChild(pnote);
    }
    /* One error state per conversation tail: stale error cards from
       earlier failed turns collapse away once a newer message
       exists, instead of stacking above and below the user. */
    if (msg.status === "error" && idx === chat.messages.length - 1) {
      var err = document.createElement("div"); err.className = "msg-error"; err.setAttribute("role", "alert");
      var strong = document.createElement("strong"); strong.textContent = t("errorTitle");
      var p = document.createElement("span");
      p.textContent = msg.errorKind === "interrupted" ? t("errorInterrupted")
        : msg.errorMessage || t("errorGeneric");
      err.append(strong, " ", p); wrap.appendChild(err); /* space: no joined node (Hark #45.6) */
    }

    if (msg.role === "assistant" && msg.status !== "streaming") {
      var actions = document.createElement("div"); actions.className = "msg-actions";
      if (msg.content) actions.appendChild(actionBtn(t("copy"), ICON_COPY, function (btn) {
        copyText(msg.content, btn);
      }));
      var isLast = idx === chat.messages.length - 1;
      if (isLast && msg.partial === true && !msg.backgroundTaskId) {
        var cont = document.createElement("button");
        cont.type = "button"; cont.className = "msg-continue-btn";
        cont.textContent = t("continueTask");
        cont.addEventListener("click", function () {
          if (generating) { showNotice(t("busyGenerating")); return; }
          /* #28: hand the single-use token back exactly once, then
             clear it locally whatever the outcome. Without a token
             this stays the plain continue prompt (pre-#28 partials,
             quota partials, expired checkpoints). */
          var token = typeof msg.continuationToken === "string" &&
            msg.continuationToken ? msg.continuationToken : null;
          if (token) { delete msg.continuationToken; saveChats(); }
          sendMessage(t("continuePrompt"), [],
            token ? { continuationToken: token } : undefined);
        });
        actions.appendChild(cont);
      }
      if (isLast && !msg.backgroundTaskId) {
        actions.appendChild(actionBtn(msg.status === "error" ? t("retry") : t("regenerate"),
          '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.6-6.4M21 4v5h-5"/></svg>',
          function () { regenerate(); }));
      }
      if (actions.children.length) wrap.appendChild(actions);
    }
    return wrap;
  }
  function actionBtn(label, icon, onClick) {
    var b = document.createElement("button");
    b.type = "button"; b.className = "msg-action";
    b.setAttribute("aria-label", label); b.title = label;
    b.innerHTML = icon;
    var s = document.createElement("span"); s.className = "visually-hidden";
    s.textContent = label; b.appendChild(s);
    b.addEventListener("click", function () { onClick(b); });
    return b;
  }
  function copyText(text, btn) {
    function done() {
      if (!btn) return;
      var span = btn.querySelector("span"); if (!span) return;
      var old = span.textContent; span.textContent = t("copied");
      var oldTitle = btn.title; btn.title = t("copied");
      btn.classList.add("is-copied");
      setTimeout(function () {
        span.textContent = old; btn.title = oldTitle;
        btn.classList.remove("is-copied");
      }, 1600);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
    } else { fallbackCopy(text); done(); }
  }
  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); } catch (e) { /* clipboard unavailable */ }
    ta.remove();
  }
  els.messages.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-copy-code]");
    if (btn && codeStore[btn.getAttribute("data-copy-code")] != null) {
      copyText(codeStore[btn.getAttribute("data-copy-code")], btn);
    }
  });

  var SUGGESTION_ICONS = {
    task: "M4 4h16v16H4zM8.5 12.5l2.5 2.5 4.5-5",
    memory: "M12 3a7 7 0 0 1 7 7c0 2.4-1.2 4.2-2.6 5.6-.9.9-1.4 2-1.4 3.4h-6c0-1.4-.5-2.5-1.4-3.4C6.2 14.2 5 12.4 5 10a7 7 0 0 1 7-7zM9 22h6",
    time: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2",
    generic: "M9 18h6M10 21h4M12 3a6 6 0 0 1 3.5 10.9c-.7.5-1 1.2-1.2 2.1h-4.6c-.2-.9-.5-1.6-1.2-2.1A6 6 0 0 1 12 3z"
  };
  function fillTemplate(text, values) {
    return String(text || "").replace(/\{(\w+)\}/g, function (_, key) {
      return values && values[key] != null ? values[key] : "";
    });
  }
  /* Empty/start screen: «ماذا ننجز اليوم؟» with a time-aware greeting
     (name only when the user actually gave one). */
  function renderEmptyGreeting() {
    if (!els.emptyGreeting) return;
    var bucket = CORE ? CORE.timeBucket(new Date().getHours()) : "morning";
    var cap = bucket[0].toUpperCase() + bucket.slice(1);
    var name = (prefs.memoryName || "").trim();
    els.emptyGreeting.textContent = name
      ? fillTemplate(t("greeting" + cap + "Name"), { name: name })
      : t("greeting" + cap);
  }
  /* Smart suggestions (core-ui.js): a loaded task needing approval /
     resume / follow-up and a saved memory come first — quoted from
     real loaded data only — then time-of-day starters, then generic. */
  function renderSuggestions() {
    renderEmptyGreeting();
    if (!els.suggestions) return;
    els.suggestions.textContent = "";
    var items = CORE ? CORE.smartSuggestions({
      hour: new Date().getHours(),
      tasks: (typeof serverTasks !== "undefined" ? serverTasks : [])
        .concat(typeof taskHistory !== "undefined" ? taskHistory : []),
      memories: prefs.memories || [],
      limit: 4
    }) : ["suggestion1", "suggestion2", "suggestion3", "suggestion4"].map(
      function (key) { return { id: key, kind: "generic", labelKey: key, promptKey: key }; });
    items.forEach(function (item) {
      var label = item.labelKey
        ? fillTemplate(t(item.labelKey), { memory: item.labelText || "" })
        : (item.labelText || "");
      var prompt = item.promptKey
        ? fillTemplate(t(item.promptKey), { memory: item.promptText || "" })
        : "";
      var b = document.createElement("button");
      b.type = "button"; b.className = "suggestion is-" + item.kind;
      var icon = document.createElement("span"); icon.className = "suggestion-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="' +
        (SUGGESTION_ICONS[item.kind] || SUGGESTION_ICONS.generic) + '"/></svg>';
      var text = document.createElement("span"); text.className = "suggestion-label";
      var main = document.createElement("span"); main.textContent = label; main.dir = "auto";
      text.appendChild(main);
      if (item.subKey) {
        var sub = document.createElement("small"); sub.className = "suggestion-sub";
        sub.textContent = t(item.subKey);
        text.appendChild(sub);
      }
      var arrow = document.createElement("span"); arrow.className = "suggestion-arrow";
      arrow.setAttribute("aria-hidden", "true");
      arrow.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
      b.append(icon, text, arrow);
      b.addEventListener("click", function () {
        if (item.kind === "task") {
          /* Open the real task (history detail when it is a local
             entry; the panel lists server tasks with their actions). */
          if (item.taskId && typeof taskHistory !== "undefined" &&
              taskHistory.some(function (e) { return e.id === item.taskId; })) {
            selectedTaskId = item.taskId;
            renderTaskHistory();
          }
          openPanel("tasksPanel");
        } else if (prompt) sendMessage(prompt, []);
      });
      els.suggestions.appendChild(b);
    });
  }

  /* ---------------- global search ----------------
     Searches ONLY data already loaded on this device: the one main
     conversation, its artifacts, local task history, loaded server
     tasks, and memories (local + server-loaded, merged in prefs).
     Matching/highlight ranges come from core-ui.js; all result text
     is built with text nodes + <mark>, never innerHTML. */
  function buildSearchEntries() {
    var entries = [];
    var chat = activeChat();
    var artifactSeen = {};
    function addArtifact(artifact, ref) {
      if (!artifact || !artifact.name) return;
      var key = (artifact.id || artifact.name) + "|" +
        (ref.msgIndex != null ? "m" + ref.msgIndex : ref.taskId || "");
      if (artifactSeen[key]) return;
      artifactSeen[key] = true;
      entries.push(Object.assign({
        kind: "artifact", id: "artifact-" + key, title: artifact.name,
        body: (artifact.name + "\n" + (artifact.content || "")).slice(0, 20000),
        sub: t("artifactsTitle"), _artifact: artifact
      }, ref));
    }
    if (chat) {
      for (var i = chat.messages.length - 1; i >= 0; i--) {
        var msg = chat.messages[i];
        var taskText = msg.task
          ? [msg.task.title, msg.task.message, msg.task.result].filter(Boolean).join("\n")
          : "";
        entries.push({ kind: "message", id: "msg-" + i, msgIndex: i,
          title: t(msg.role === "user" ? "you" : "assistant"),
          body: [msg.content, taskText].filter(Boolean).join("\n").slice(0, 20000),
          sub: t("mainChat") });
        (msg.artifacts || []).forEach(function (a) { addArtifact(a, { msgIndex: i }); });
        if (msg.task && msg.task.artifacts)
          msg.task.artifacts.forEach(function (a) { addArtifact(a, { msgIndex: i }); });
      }
    }
    var taskSeen = {};
    (typeof serverTasks !== "undefined" ? serverTasks : []).forEach(function (task) {
      taskSeen[task.id] = true;
      entries.push({ kind: "task", id: "task-" + task.id, taskId: task.id,
        source: "server", title: taskEntryTitle(task),
        body: [task.prompt, task.message, task.result,
          (task.steps || []).map(function (st) { return st.label; }).join("\n")]
          .filter(Boolean).join("\n").slice(0, 20000),
        sub: t("searchTaskServer") + " · " +
          t(CORE ? CORE.taskDisplayState(task).labelKey : taskStatusKey(task.status)) });
      (task.artifacts || []).forEach(function (a) {
        addArtifact(a, { taskId: task.id, source: "server" });
      });
    });
    (typeof taskHistory !== "undefined" ? taskHistory : []).forEach(function (entry) {
      (entry.artifacts || []).forEach(function (a) {
        addArtifact(a, { taskId: entry.id, source: "local" });
      });
      if (taskSeen[entry.id]) return;
      entries.push({ kind: "task", id: "task-" + entry.id, taskId: entry.id,
        source: "local", title: taskEntryTitle(entry),
        body: [entry.prompt, entry.message,
          (entry.steps || []).map(function (st) { return st.label; }).join("\n")]
          .filter(Boolean).join("\n").slice(0, 20000),
        sub: t("searchTaskLocal") + " · " +
          t(CORE ? CORE.taskDisplayState(entry).labelKey : taskStatusKey(entry.status)) });
    });
    (prefs.memories || []).forEach(function (mem) {
      entries.push({ kind: "memory", id: "memory-" + mem.id, memoryId: mem.id,
        title: mem.text, body: mem.text,
        sub: t(mem.serverId ? "searchMemoryServer" : "searchMemoryLocal") });
    });
    return entries;
  }
  function highlightedFragment(text, query) {
    var frag = document.createDocumentFragment();
    var src = String(text || "");
    var ranges = CORE ? CORE.matchRanges(src, query) : [];
    var at = 0;
    ranges.forEach(function (range) {
      if (range[0] > at) frag.appendChild(document.createTextNode(src.slice(at, range[0])));
      var mark = document.createElement("mark");
      mark.textContent = src.slice(range[0], range[1]);
      frag.appendChild(mark);
      at = range[1];
    });
    if (at < src.length) frag.appendChild(document.createTextNode(src.slice(at)));
    return frag;
  }
  function prefersReducedMotion() {
    return !!(window.matchMedia &&
      matchMedia("(prefers-reduced-motion: reduce)").matches);
  }
  function navigateToMessage(idx) {
    closePanels(true);
    setView("chat");
    stickToBottom = false;
    var wrap = els.messages.querySelector('[data-msg-index="' + idx + '"]');
    if (!wrap) { renderMessages(); wrap = els.messages.querySelector('[data-msg-index="' + idx + '"]'); }
    if (!wrap) return;
    wrap.scrollIntoView({ block: "center",
      behavior: prefersReducedMotion() ? "auto" : "smooth" });
    wrap.classList.remove("is-search-hit");
    void wrap.offsetWidth; /* restart the highlight animation */
    wrap.classList.add("is-search-hit");
    setTimeout(function () { wrap.classList.remove("is-search-hit"); }, 2600);
    if (els.liveStatus) els.liveStatus.textContent = t("searchTitle");
  }
  function openSearchResult(result) {
    if (result.kind === "message") { navigateToMessage(result.msgIndex); return; }
    if (result.kind === "artifact") {
      if (result.msgIndex != null) {
        if (result._artifact) expandedArtifacts[artifactKey(result._artifact)] = true;
        renderMessages();
        navigateToMessage(result.msgIndex);
      } else {
        if (result.source === "local" && result.taskId) {
          selectedTaskId = result.taskId; renderTaskHistory();
        }
        openPanel("tasksPanel");
      }
      return;
    }
    if (result.kind === "task") {
      var chat = activeChat();
      var idx = -1;
      if (chat) chat.messages.forEach(function (m, i) {
        if (m.backgroundTaskId === result.taskId) idx = i;
      });
      if (idx !== -1) { navigateToMessage(idx); return; }
      if (result.source === "local") {
        selectedTaskId = result.taskId; renderTaskHistory();
      }
      openPanel("tasksPanel");
      return;
    }
    if (result.kind === "memory") {
      openPanel("settingsPanel");
      showSettingsPage("memory", false);
      var rows = els.memoryList ? els.memoryList.querySelectorAll(".memory-item") : [];
      (prefs.memories || []).forEach(function (mem, i) {
        if (mem.id !== result.memoryId || !rows[i]) return;
        rows[i].scrollIntoView({ block: "center",
          behavior: prefersReducedMotion() ? "auto" : "smooth" });
        rows[i].classList.add("is-search-hit");
        setTimeout(function () { rows[i].classList.remove("is-search-hit"); }, 2600);
      });
    }
  }
  var searchTimer = null;
  function renderSearchResults() {
    if (!els.searchResults) return;
    var query = els.searchInput ? els.searchInput.value.trim() : "";
    els.searchResults.textContent = "";
    if (query.length < 2) {
      if (els.searchStatus) els.searchStatus.textContent = "";
      return;
    }
    var results = CORE ? CORE.searchEntries(buildSearchEntries(), query, 60) : [];
    if (els.searchStatus)
      els.searchStatus.textContent = results.length
        ? String(results.length) : t("searchNoResults");
    if (!results.length) {
      var empty = document.createElement("p"); empty.className = "search-empty";
      empty.textContent = t("searchNoResults");
      els.searchResults.appendChild(empty);
      return;
    }
    var kindOrder = ["message", "artifact", "task", "memory"];
    var kindKey = { message: "searchKindMessage", artifact: "searchKindArtifact",
      task: "searchKindTask", memory: "searchKindMemory" };
    kindOrder.forEach(function (kind) {
      var group = results.filter(function (r) { return r.kind === kind; });
      if (!group.length) return;
      var head = document.createElement("h3"); head.className = "search-group-title";
      head.textContent = t(kindKey[kind]) + " · " + group.length;
      els.searchResults.appendChild(head);
      group.forEach(function (result) {
        var row = document.createElement("div"); row.className = "search-result-row";
        var btn = document.createElement("button");
        btn.type = "button"; btn.className = "search-result search-result-main";
        var title = document.createElement("strong"); title.dir = "auto";
        title.appendChild(highlightedFragment(
          CORE ? CORE.truncate(result.title, 90) : result.title, query));
        var snippet = document.createElement("span");
        snippet.className = "search-snippet"; snippet.dir = "auto";
        snippet.appendChild(highlightedFragment(result.snippet || "", query));
        var sub = document.createElement("small"); sub.textContent = result.sub || "";
        btn.append(title, snippet, sub);
        btn.addEventListener("click", function () { openSearchResult(result); });
        row.appendChild(btn);
        if (result.kind === "artifact" && result._artifact &&
            (artifactUrlLive(result._artifact) ||
             (!result._artifact.contentOmitted && result._artifact.content))) {
          var dl = document.createElement("button");
          dl.type = "button"; dl.className = "artifact-download-btn";
          dl.setAttribute("aria-label",
            t("downloadArtifact") + ": " + result._artifact.name);
          dl.title = t("downloadArtifact");
          dl.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M4 21h16"/></svg>';
          dl.addEventListener("click", function () {
            downloadArtifact(result._artifact);
          });
          row.appendChild(dl);
        }
        els.searchResults.appendChild(row);
      });
    });
  }
  if (els.searchInput) {
    els.searchInput.addEventListener("input", function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(renderSearchResults, 120);
    });
    els.searchInput.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowDown") return;
      var first = els.searchResults &&
        els.searchResults.querySelector(".search-result-main");
      if (first) { e.preventDefault(); first.focus(); }
    });
  }
  if (els.searchResults) {
    els.searchResults.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      var items = Array.prototype.slice.call(
        els.searchResults.querySelectorAll(".search-result-main"));
      var idx = items.indexOf(document.activeElement);
      if (idx === -1) return;
      e.preventDefault();
      var next = e.key === "ArrowDown"
        ? Math.min(items.length - 1, idx + 1) : Math.max(0, idx - 1);
      if (next === idx && e.key === "ArrowUp" && els.searchInput)
        els.searchInput.focus();
      else items[next].focus();
    });
  }

  /* ---------------- explore tools (honest availability) ---------------- */
  var TOOLS = [
    { icon: "M21 12a8 8 0 0 1-8 8H4l2-3a8 8 0 1 1 15-5z", title: "toolChat", desc: "toolChatDesc", status: "available", action: "focus" },
    { icon: "M4 5h16v14H4zM4 15l5-5 4 4 3-3 4 4M9 9h.01", title: "toolImage", desc: "toolImageDesc", status: "available", action: "image" },
    { icon: "M7 3h7l4 4v14H7zM14 3v4h4", title: "toolFile", desc: "toolFileDesc", status: "available", action: "file" },
    { icon: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z", title: "toolWriting", desc: "toolWritingDesc", status: "via", action: "writing" },
    { icon: "M8 6l-6 6 6 6M16 6l6 6-6 6", title: "toolCode", desc: "toolCodeDesc", status: "via", action: "code" },
    { icon: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z", title: "toolImageGen", desc: "toolImageGenDesc", status: "soon" },
    { icon: "M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5 11a7 7 0 0 0 14 0M12 18v3", title: "toolVoice", desc: "toolVoiceDesc", status: "available", action: "voice" },
    { icon: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z", title: "toolSearch", desc: "toolSearchDesc", status: "via", action: "search" },
    { icon: "M12 3v3M5 21v-3a7 7 0 0 1 14 0v3M12 10a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", title: "toolAgents", desc: "toolAgentsDesc", status: "via", action: "agents" }
  ];
  function renderTools(container) {
    var grid = container || els.toolGrid;
    if (!grid) return;
    grid.textContent = "";
    TOOLS.forEach(function (tool) {
      var soon = tool.status === "soon";
      var card = document.createElement(soon ? "article" : "button");
      if (!soon) card.type = "button";
      card.className = "tool-card" + (soon ? " is-soon" : "");
      if (soon) card.setAttribute("aria-disabled", "true");
      var icon = document.createElement("span"); icon.className = "tool-icon"; icon.setAttribute("aria-hidden", "true");
      icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="' + tool.icon + '"/></svg>';
      var meta = document.createElement("span"); meta.className = "tool-meta";
      var strong = document.createElement("strong"); strong.textContent = t(tool.title);
      var p = document.createElement("p"); p.textContent = t(tool.desc);
      meta.append(strong, p);
      var badge = document.createElement("span");
      badge.className = "badge " + (soon ? "badge-soon" : tool.status === "via" ? "badge-via" : "badge-available");
      badge.textContent = soon ? t("soon") : tool.status === "via" ? t("viaChat") : t("available");
      card.append(icon, meta, badge);
      if (!soon) card.addEventListener("click", function () { useTool(tool.action); });
      grid.appendChild(card);
    });
  }
  function useTool(action) {
    closePanels(); setView("chat");
    if (action === "image" || action === "file") {
      if (!els.composerInput.value.trim()) {
        els.composerInput.value = t(action === "image" ? "promptImage" : "promptFile");
        saveComposerDraft();
        autoResize();
      }
      els.fileInput.click();
    } else if (action === "voice") {
      /* Dictation writes into the composer without focusing it, so the
         on-screen keyboard does not pop up over the mic flow. */
      startDictation();
    } else if (action === "writing" || action === "code" || action === "search" || action === "agents") {
      var prompt = t(action === "writing" ? "promptWriting"
        : action === "code" ? "promptCode"
        : action === "search" ? "promptSearch" : "promptAgents");
      /* Never wipe an unsent draft: template goes after it. */
      els.composerInput.value = els.composerInput.value.trim()
        ? els.composerInput.value.replace(/\s+$/, "") + "\n" + prompt
        : prompt;
      saveComposerDraft();
      autoResize(); els.composerInput.focus();
    } else {
      els.composerInput.focus();
    }
    updateSendState();
  }

  /* ---------------- attachments ---------------- */
  var EXT_MIME = { pdf: "application/pdf", txt: "text/plain", md: "text/markdown", markdown: "text/markdown",
    json: "application/json", csv: "text/csv", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
    gif: "image/gif", webp: "image/webp" };
  function fileMime(file) {
    if (file.type) return file.type;
    var ext = (file.name.split(".").pop() || "").toLowerCase();
    return EXT_MIME[ext] || "";
  }
  var SUPPORTED_IMAGES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
  function isSupported(mime) {
    return SUPPORTED_IMAGES.indexOf(mime) !== -1 || mime.indexOf("text/") === 0 ||
      mime === "application/pdf" || mime === "application/json";
  }
  /* Backend accepts text/plain only for text: normalise .md/.csv/.json etc. */
  function sendMime(mime) {
    return (mime.indexOf("text/") === 0 || mime === "application/json") ? "text/plain" : mime;
  }
  function formatSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }
  function showNotice(text) {
    if (!text) { els.notice.hidden = true; els.notice.textContent = ""; }
    else { els.notice.textContent = text; els.notice.hidden = false; }
    if (stickToBottom && currentView === "chat") scrollToBottom();
  }
  function readFileAsBase64(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var result = String(reader.result || "");
        resolve(result.indexOf(",") >= 0 ? result.split(",")[1] : result);
      };
      reader.onerror = function () { reject(new Error("read")); };
      reader.readAsDataURL(file);
    });
  }
  var attachmentEpoch = 0;
  function handleFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    var epoch = attachmentEpoch;
    var errors = [];
    attachmentsLoading++;
    updateSendState();
    var queue = Promise.resolve();
    files.forEach(function (file) {
      queue = queue.then(function () {
        if (pendingAttachments.length >= MAX_ATTACHMENTS) { errors.push(t("attachTooMany")); return; }
        var mime = fileMime(file);
        if (!isSupported(mime)) { errors.push(t("attachBadType") + " " + file.name); return; }
        if (file.size > MAX_ATTACHMENT_BYTES) { errors.push(t("attachTooLarge") + " " + file.name); return; }
        return readFileAsBase64(file).then(function (data) {
          /* Epoch changed = composer was sent/cleared meanwhile:
             never resurrect attachments into the next message. */
          if (epoch !== attachmentEpoch) return;
          pendingAttachments.push({ name: file.name, mimeType: mime, data: data, size: file.size });
          renderAttachPreview();
        }, function () { errors.push(t("attachReadError") + " " + file.name); });
      });
    });
    queue.then(function () {
      attachmentsLoading = Math.max(0, attachmentsLoading - 1);
      if (epoch === attachmentEpoch && errors.length)
        showNotice(Array.from(new Set(errors)).join(" "));
      renderAttachPreview(); updateSendState();
    });
  }
  function renderAttachPreview() {
    els.attachPreview.textContent = "";
    els.attachPreview.hidden = pendingAttachments.length === 0;
    pendingAttachments.forEach(function (att, i) {
      var chip = document.createElement("div"); chip.className = "attach-chip";
      if (att.mimeType.indexOf("image/") === 0) {
        var img = document.createElement("img");
        img.src = "data:" + att.mimeType + ";base64," + att.data;
        img.alt = att.name; chip.appendChild(img);
      }
      var meta = document.createElement("span");
      var name = document.createElement("span"); name.className = "attach-name"; name.textContent = att.name; name.title = att.name;
      var size = document.createElement("span"); size.className = "attach-size"; size.textContent = " " + formatSize(att.size);
      meta.append(name, size); chip.appendChild(meta);
      var rm = document.createElement("button");
      rm.type = "button"; rm.className = "attach-remove";
      rm.setAttribute("aria-label", t("removeAttachment") + ": " + att.name);
      rm.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      rm.addEventListener("click", function () {
        pendingAttachments.splice(i, 1); renderAttachPreview(); updateSendState();
      });
      chip.appendChild(rm);
      els.attachPreview.appendChild(chip);
    });
    if (stickToBottom && currentView === "chat") scrollToBottom();
  }

  /* ---------------- chat request ---------------- */
  function memoryHint() {
    var parts = ["You are Fteen (فطين), the user's AI agent and companion. Focus on helping them think, plan, and get things done. Do not introduce yourself or open a reply with your name unless the user explicitly asks who you are."];
    if (prefs.companionName) parts.push("Your companion name chosen by the user is " + prefs.companionName.replace(/[\u0000-\u001f]/g, " ") + "; that is your one name in this conversation — never call yourself Fteen or any other name.");
    if (prefs.memoryClearedAt) parts.push("The user cleared their memory: ignore personal facts from earlier messages in this conversation and treat them as unknown unless stated again after the clear. Their name and reply style remain valid.");
    if (prefs.memories.length) parts.push("What you remember about the user (use naturally, never recite as a list unless asked): " +
      prefs.memories.slice(0, 20).map(function (m) { return m.text.replace(/[\u0000-\u001f]/g, " "); }).join("; ") + ".");
    if(prefs.addressing==="female")parts.push("Address the user in Arabic with feminine grammar.");
    else if(prefs.addressing==="male")parts.push("Address the user in Arabic with masculine grammar.");
    else parts.push("Use gender-neutral Arabic phrasing; do not assume the user's gender.");
    if (prefs.memoryName.trim()) parts.push("The user's name is " + prefs.memoryName.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 60) + ".");
    var styles = {
      concise: "Reply concisely and directly.",
      detailed: "Reply in detail with examples.",
      friendly: "Reply in a friendly, simple tone.",
      formal: "Reply in a formal, professional tone."
    };
    if (styles[prefs.memoryStyle]) parts.push(styles[prefs.memoryStyle]);
    parts.push("Reply in the language of the user's latest message, even if it differs from earlier messages or the interface language (" + (prefs.lang === "ar" ? "Arabic" : "English") + " interface is only the fallback when the latest message's language is unclear).");
    return parts.join(" ");
  }

  var agentStatusTimer=null;
  function agentStatusKey(){var chat=activeChat(),last=chat&&chat.messages[chat.messages.length-1];var task=(last&&last.task)||(typeof activeBackgroundTask==="function"?activeBackgroundTask():null);
    if(task&&task.status==="waiting")return"statusWaiting";
    if(task&&!isTerminalTask(task.status)){var tool=String(task.tool||"").toLowerCase();var stepLabel=String(taskCurrentStepLabel(task)||"").toLowerCase();
      if(/search|fetch|browser_open|browser_inspect|browser_page|browser_screenshot/.test(tool))return"statusSearching";
      if(/browser_click|browser_type|run_code|create_file|gmail_send|gmail_create|gmail_delete|gmail_trash|calendar_create|calendar_update|calendar_delete|drive_create|drive_update|drive_trash|drive_delete|schedule_create|schedule_cancel/.test(tool))return"statusExecuting";
      if(/gmail|calendar|drive|schedule/.test(tool))return"statusProcessing";
      if(task.status==="planning"||/analy|plan|تحليل|تخطيط/.test(stepLabel))return"statusAnalyzing";
      return"statusExecuting";}
    if(task&&task.status==="completed"&&generating)return"statusDone";
    if(!generating)return"";return last&&last.content?"statusWriting":"statusThinking";}
  function renderAgentStatus(){if(!els.agentStatus)return;var key=currentView==="chat"?agentStatusKey():"";els.agentStatus.hidden=!key;els.agentStatus.textContent=key?t(key)+"…":"";document.body.classList.toggle("agent-working",!!key);}
  function flashAgentDone(){if(!els.agentStatus||currentView!=="chat")return;els.agentStatus.hidden=false;els.agentStatus.textContent=t("statusDone");clearTimeout(agentStatusTimer);agentStatusTimer=setTimeout(renderAgentStatus,2400);}
  var thinkingTimer = null, thinkingPhase = 0;
  function setGenerating(on){generating=on;if(on){stopDictation();clearTimeout(agentStatusTimer);}renderAgentStatus();updateSendState();}
  /* Composer has exactly three actions: + on one side, mic beside send
     on the other. Send stays visible (quiet/disabled when empty) so the
     layout never jumps; while generating it becomes the stop square. */
  function updateSendState() {
    var has = els.composerInput.value.trim().length > 0 || pendingAttachments.length > 0;
    els.stopBtn.hidden = !generating;
    els.sendBtn.hidden = generating;
    els.sendBtn.disabled = generating || !has || chatIntroNeeded() ||
      attachmentsLoading > 0;
    if (els.micBtn) els.micBtn.hidden = generating;
    var ae = document.activeElement;
    if (ae && ae.hidden) {
      /* Focus rescue when the focused control hides (Send/Mic -> Stop ->
         done). Touch users must NEVER be refocused into the composer:
         that reopens the keyboard after the reply finishes. They get a
         blur (keyboard stays down until they tap the composer);
         keyboard / fine-pointer users keep sensible focus. */
      if (keyboardModality || finePointer()) {
        var next = generating ? els.stopBtn : els.composerInput;
        if (next && !next.hidden) next.focus();
      } else if (ae.blur) {
        ae.blur();
      }
    }
  }
  function autoResize() {
    els.composerInput.style.height = "auto";
    var h = els.composerInput.scrollHeight;
    els.composerInput.style.height = Math.min(h, 180) + "px";
    els.composerForm.classList.toggle("is-multiline", h > 58);
    /* Composer growth shrinks the messages area; stay pinned if pinned. */
    if (stickToBottom && currentView === "chat") scrollToBottom();
  }

  /* ---------------- voice dictation (speech-to-text into composer) ----
     Web Speech API only; this is dictation, NOT a voice conversation.
     Unsupported browsers get an honest notice and typing is unaffected. */
  var recognition = null, listening = false, wantListening = false;
  var dictateBase = "", dictateFinal = "", dictateSession = 0, dictateFatal = false, dictateEmptyRestarts = 0;
  function syncDictationUI() {
    [els.micBtn].forEach(function (btn) {
      if (!btn) return;
      btn.classList.toggle("is-listening", listening);
      btn.setAttribute("aria-pressed", listening ? "true" : "false");
      btn.setAttribute("aria-label", t(listening ? "dictateStop" : "dictate"));
      btn.title = t(listening ? "dictateStop" : "dictate");
    });
    if (els.liveStatus) els.liveStatus.textContent = listening ? t("dictateListening") : "";
    updateSendState();
  }
  function stopDictation() {
    wantListening = false;
    dictateSession++;
    if (recognition) { try { recognition.stop(); } catch (e) {} recognition = null; }
    if (listening) { listening = false; syncDictationUI(); }
  }
  function startDictation() {
    if (listening) { stopDictation(); return; }
    if (generating) return;
    var Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Ctor || !window.isSecureContext) { showNotice(t("dictateUnsupported")); return; }
    showNotice("");
    dictateBase = els.composerInput.value;
    dictateFinal = ""; dictateFatal = false; dictateEmptyRestarts = 0; wantListening = true;
    var session = ++dictateSession;
    function launch() {
      if (!wantListening || session !== dictateSession) return;
      recognition = new Ctor();
      recognition.lang = prefs.lang === "ar" ? "ar-SA" : "en-US";
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.onresult = function (e) {
        if (session !== dictateSession) return;
        var interim = "";
        for (var i = e.resultIndex; i < e.results.length; i++) {
          var text = e.results[i][0].transcript;
          if (e.results[i].isFinal) dictateFinal += (dictateFinal && !/\s$/.test(dictateFinal) && !/^[\s.,!?؟،؛:]/.test(text) ? " " : "") + text;
          else interim += text;
        }
        dictateEmptyRestarts = 0;
        var spoken = (dictateFinal + interim).replace(/^\s+/, "");
        var sep = dictateBase && !/\s$/.test(dictateBase) && spoken ? " " : "";
        els.composerInput.value = (dictateBase + sep + spoken).slice(0, COMPOSER_MAX_CHARS); saveComposerDraftSoon();
        autoResize(); updateSendState();
      };
      recognition.onerror = function (e) {
        if (session !== dictateSession) return;
        if (e.error === "not-allowed" || e.error === "service-not-allowed") {
          dictateFatal = true; wantListening = false; showNotice(t("dictateDenied"));
        } else if (e.error === "network" || e.error === "audio-capture" || e.error === "language-not-supported") {
          dictateFatal = true; wantListening = false; showNotice(t("dictateError"));
        }
        /* no-speech / aborted: onend decides whether to relaunch */
      };
      recognition.onend = function () {
        if (session !== dictateSession) return;
        recognition = null;
        if (wantListening && !dictateFatal && dictateEmptyRestarts < 5) {
          /* Chrome ends sessions on pauses; relaunch to keep dictating.
             Base excludes interim text so words are not duplicated, and
             empty relaunches are capped so a silent mic does not loop. */
          dictateEmptyRestarts++;
          var done = dictateFinal.replace(/^\s+/, "");
          dictateBase = dictateBase + (dictateBase && !/\s$/.test(dictateBase) && done ? " " : "") + done;
          dictateFinal = "";
          els.composerInput.value = dictateBase; autoResize(); updateSendState();
          setTimeout(launch, 250);
        } else {
          listening = false; wantListening = false; syncDictationUI();
        }
      };
      try { recognition.start(); }
      catch (err) {
        listening = false; wantListening = false; recognition = null;
        showNotice(t("dictateError")); syncDictationUI(); return;
      }
      listening = true; syncDictationUI();
    }
    launch();
  }

  function ensureChat() {
    var chat = activeChat();
    if (!chat) { chat = { id: MAIN_CHAT_ID, title: "", createdAt: Date.now(), updatedAt: Date.now(), messages: [] }; chats = [chat]; activeChatId = MAIN_CHAT_ID; }
    return chat;
  }

  function sendMessage(text, attachments, opts) {
    text = String(text || "").trim();
    attachments = attachments || [];
    var continuationToken = opts && typeof opts.continuationToken === "string" &&
      opts.continuationToken ? opts.continuationToken : null;
    /* While a background task is active, an obvious cancel/pause/
       resume/approve phrase — or a prefixed clarification — goes to
       that task, not to a new chat reply. Everything else is normal
       chat. Works even mid-stream: the ack slots before the live reply. */
    if (text && !attachments.length && !continuationToken) {
      var bgTask = activeBackgroundTask();
      var bgCmd = bgTask && parseBackgroundTaskCommand(text, bgTask);
      if (bgTask && bgCmd) {
        if (navigator.onLine === false) { showNotice(t("offline")); return; }
        showNotice("");
        handleBackgroundTaskCommand(text, bgTask, bgCmd);
        return;
      }
    }
    if (generating) { showNotice(t("busyGenerating")); return; }
    if (attachmentsLoading > 0 && !attachments.length) {
      showNotice(t("attachLoading")); return;
    }
    if (!text && attachments.length) {
      text = t(attachments.some(function (a) { return a.mimeType.indexOf("image/") === 0; }) ? "promptImage" : "promptFile");
    }
    if (!text) return;
    if (pointsExhausted()) { showNotice(t("pointsExhausted")); return; }
    if (navigator.onLine === false) { showNotice(t("offline")); return; }
    showNotice("");
    extractMemories(text);
    var chat = ensureChat();
    chat.messages.push(newMessage({
      role: "user", content: text,
      attachments: attachments.map(function (a) { return { name: a.name, mimeType: a.mimeType }; })
    }));
    chat.updatedAt = Date.now();
    lastRequest = { chatId: chat.id, userContent: text, attachments: attachments.slice() };
    saveChats(); savePrefs(); renderHistory(); renderMessages({ scroll: "bottom" });
    try { document.dispatchEvent(new CustomEvent("fateen:user-message", { detail: { text: text } })); } catch (e) {}
    performRequest(chat, attachments, null, continuationToken);
  }

  function regenerate() {
    if (generating || attachmentsLoading > 0) return;
    var chat = activeChat(); if (!chat) return;
    var last = chat.messages[chat.messages.length - 1];
    if (!last || last.role !== "assistant" || last.backgroundTaskId) return;
    var userMsg = chat.messages[chat.messages.length - 2];
    if (!userMsg || userMsg.role !== "user") return;
    if (pointsExhausted()) { showNotice(t("pointsExhausted")); return; }
    if (navigator.onLine === false) { showNotice(t("offline")); return; }
    showNotice("");
    chat.messages.pop();
    var attachments = [];
    if (lastRequest && lastRequest.chatId === chat.id && lastRequest.userContent === userMsg.content) {
      attachments = lastRequest.attachments;
    } else if (userMsg.attachments && userMsg.attachments.length) {
      showNotice(t("attachmentsNotStored"));
    }
    var retryKey = typeof last.clientRequestId === "string" && last.clientRequestId
      ? last.clientRequestId : null;
    saveChats(); renderMessages();
    performRequest(chat, attachments, retryKey);
  }

  function performRequest(chat, attachments, retryClientRequestId, continuationToken) {
    incrementUsage();
    var assistant = newMessage({ role: "assistant", content: "", status: "streaming" });
    chat.messages.push(assistant);
    chat.updatedAt = Date.now();
    saveChats(); renderMessages({ scroll: "bottom" });
    setGenerating(true);
    renderAgentStatus();
    abortController = typeof AbortController !== "undefined" ? new AbortController() : null;

    var historyMsgs = [];
    for (var hi = 0; hi < chat.messages.length; hi++) {
      var hm = chat.messages[hi];
      if (hm === assistant || !hm.content) continue;
      var nextMsg = chat.messages[hi + 1];
      /* A prompt whose reply failed must not be replayed as if it
         were answered context on every later send (duplicated,
         unanswered turns). The current prompt — last user message,
         followed only by this streaming assistant — always stays. */
      if (hm.role === "user" && nextMsg && nextMsg !== assistant &&
          nextMsg.role === "assistant" && nextMsg.status === "error") continue;
      if (hm.status === "error") continue;
      historyMsgs.push(hm);
    }
    var history = historyMsgs
      .map(function (m) { return { role: m.role, content: m.content }; })
      .slice(-50); // backend accepts at most 50 messages
    while (history.length && history[0].role !== "user") history.shift();
    var clientRequestId = retryClientRequestId || ("req-" + uid() + uid());
    assistant.clientRequestId = clientRequestId;
    var payload = {
      messages: history,
      model: prefs.model,
      attachments: (attachments || []).map(function (a) {
        return { mimeType: sendMime(a.mimeType), data: a.data, name: String(a.name).slice(0, 200) };
      }),
      memory: memoryHint(),
      guestId: guest.id,
      timezone: prefs.timezone || "Asia/Riyadh",
      conversationId: MAIN_CHAT_ID,
      clientRequestId: clientRequestId
    };
    if (continuationToken) payload.continuationToken = continuationToken;

    /* Typewriter smoothing: SSE deltas (or one big JSON reply) land in
       `received`; the screen reveals them at a fast, adaptive pace so the
       answer visibly types out instead of appearing all at once. Speed
       scales with the backlog, so long answers never lag behind. No
       flashing cursor. Reduced motion = instant. Stop freezes exactly
       what is on screen; finishing reveals the exact full text. */
    var received = "", shown = 0, streamDone = false, stopRequested = false;
    var rafId = null, lastTick = 0, lastRender = 0, drainResolve = null;
    var motionQuery = window.matchMedia ?
      matchMedia("(prefers-reduced-motion: reduce)") : null;
    function reducedMotion() { return !!(motionQuery && motionQuery.matches); }

    /* Fading tail: newly revealed words fade in (opacity only) while the
       writing stays continuous. renderShown replaces innerHTML, so fade
       chunks are kept in a small ledger and re-applied after each render
       with a negative animation-delay — recreated spans resume mid-fade
       instead of restarting, giving a smooth gradient tail. Chunks start
       at word boundaries (never per-char) so Arabic joining/ligatures
       stay intact, and any chunk that no longer validates against the
       rendered text (markdown flip, code/link/table) is dropped opaque.
       Purely presentational: content/copy/history never touch the DOM. */
    var FADE_MS = 450;
    var fadeChunks = [], fadeBlockIndex = -1, fadeBlockText = "", streamNode = null;
    function fadeTextNodes(block) {
      var out = [], walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      var n;
      while ((n = walker.nextNode())) {
        var el = n.parentElement, skip = false;
        while (el && el !== block) {
          if (/^(A|CODE|PRE|TABLE)$/.test(el.tagName)) { skip = true; break; }
          el = el.parentElement;
        }
        if (!skip && n.nodeValue) out.push(n);
      }
      return out;
    }
    function wrapFadeChunks(node) {
      var block = node.lastElementChild;
      if (!block || !fadeChunks.length) return;
      var text = block.textContent;
      var now = Date.now();
      fadeChunks = fadeChunks.filter(function (c) {
        return now - c.born < FADE_MS && text.slice(c.start, c.end) === c.text;
      }).slice(-8);
      if (!fadeChunks.length) return;
      /* Partition the tail into non-overlapping segments; each segment's
         fade age is the newest chunk covering it (gradient tail). */
      var bounds = {};
      fadeChunks.forEach(function (c) { bounds[c.start] = 1; bounds[c.end] = 1; });
      var points = Object.keys(bounds).map(Number).sort(function (a, b) { return a - b; });
      var segments = [];
      for (var i = 0; i + 1 < points.length; i++) {
        var born = 0;
        fadeChunks.forEach(function (c) {
          if (c.start <= points[i] && c.end >= points[i + 1]) born = Math.max(born, c.born);
        });
        if (born) segments.push({ start: points[i], end: points[i + 1], born: born });
      }
      /* Wrap back-to-front so earlier offsets stay valid. */
      for (var s = segments.length - 1; s >= 0; s--) {
        var seg = segments[s], offset = 0, nodes = fadeTextNodes(block), done = false;
        for (var j = 0; j < nodes.length && !done; j++) {
          var len = nodes[j].nodeValue.length;
          if (seg.start >= offset && seg.end <= offset + len) {
            var target = nodes[j];
            if (seg.end - offset < len) target.splitText(seg.end - offset);
            if (seg.start - offset > 0) target = target.splitText(seg.start - offset);
            var span = document.createElement("span");
            span.className = "stream-fade";
            span.style.animationDelay = (-(now - seg.born)) + "ms";
            target.parentNode.insertBefore(span, target);
            span.appendChild(target);
            done = true;
          }
          offset += len;
        }
      }
    }
    function updateFadeLedger(node) {
      var block = node.lastElementChild;
      if (!block) { fadeChunks = []; fadeBlockText = ""; return; }
      var blockIndex = node.children.length - 1, text = block.textContent;
      if (blockIndex !== fadeBlockIndex) {
        fadeChunks = []; fadeBlockIndex = blockIndex; fadeBlockText = "";
      }
      var start = 0, maxCommon = Math.min(fadeBlockText.length, text.length);
      while (start < maxCommon && fadeBlockText[start] === text[start]) start++;
      if (text.length > start) {
        var chunkStart = start;
        while (chunkStart > 0 && !/\s/.test(text[chunkStart - 1])) chunkStart--;
        if (text.length - chunkStart > 100) { /* bulk delta: fade only the tail */
          chunkStart = text.length - 40;
          while (chunkStart < text.length && !/\s/.test(text[chunkStart - 1])) chunkStart++;
        }
        if (chunkStart < text.length) {
          fadeChunks.push({ start: chunkStart, end: text.length,
            text: text.slice(chunkStart), born: Date.now() });
        }
      }
      fadeBlockText = text;
      wrapFadeChunks(node);
    }
    function unwrapStreamFade(node) {
      if (!node || !node.isConnected) return;
      node.querySelectorAll(".stream-fade").forEach(function (span) {
        span.replaceWith.apply(span, Array.prototype.slice.call(span.childNodes));
      });
      node.normalize();
    }
    var lastPartialSave = 0;
    function persistPartial(force) {
      var now = Date.now();
      if (!force && now - lastPartialSave < 1000) return;
      lastPartialSave = now;
      var visible = assistant.content;
      assistant.content = received; /* persist full partial… */
      saveChats();
      assistant.content = visible; /* …without jumping the typewriter */
    }
    function keptOnStop() {
      if (received && received.trim()) return received;
      if (assistant.content) return assistant.content;
      var txt = streamNode && streamNode.isConnected ? (streamNode.textContent||"").trim() : "";
      return txt;
    }
    function renderShown() {
      assistant.content = received.slice(0, shown);
      persistPartial(false);
      if (!streamNode || !streamNode.isConnected) {
        streamNode = els.messages.querySelector(
          '[data-msg-index="' + (chat.messages.length - 1) + '"] .msg-body');
      }
      if (streamNode && assistant.content) {
        streamNode.className = "msg-body md"; renderAgentStatus(); streamNode.dir = "auto";
        streamNode.innerHTML = renderMarkdown(assistant.content);
        if (!reducedMotion()) updateFadeLedger(streamNode);
      }
      /* Follow the stream only while pinned; a user who scrolled up to
         re-read is left exactly where they are. Hidden Chat: metrics are
         0, so never write scrollTop there (return-to-Chat re-pins). */
      if (stickToBottom && currentView === "chat") {
        els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
        savedChatScrollTop = els.chatScroll.scrollTop;
      }
    }
    function finishDrain() {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = null;
      if (drainResolve) { var r = drainResolve; drainResolve = null; r(); }
    }
    function tick(now) {
      rafId = null;
      if (stopRequested) { finishDrain(); return; }
      var backlog = received.length - shown;
      if (backlog <= 0) { if (streamDone) finishDrain(); return; }
      var dt = lastTick ? Math.min(100, now - lastTick) : 16;
      lastTick = now;
      /* ~110 chars/s minimum (calm typing), up to 2600/s when a big chunk
         is waiting: backlog drains in well under a second, never a jump. */
      var rate = Math.max(110, Math.min(2600, backlog * 2.4));
      shown = Math.min(received.length, shown + Math.max(1, Math.round(rate * dt / 1000)));
      if (shown < received.length) { /* never split surrogate/grapheme */
        var c = received.charCodeAt(shown - 1);
        if (c >= 0xd800 && c <= 0xdbff) shown++;
        while (shown < received.length &&
               /[\u0300-\u036f\u064b-\u065f\u0670\u20d0-\u20ff\ufe00-\ufe0f\u200d]/.test(received[shown])) shown++;
        if (shown < received.length && received[shown - 1] === "\u200d") shown++;
      }
      if (now - lastRender >= 28 || shown >= received.length) {
        lastRender = now; renderShown();
      }
      if (shown < received.length || !streamDone) rafId = requestAnimationFrame(tick);
      else finishDrain();
    }
    function startTicker() {
      if (!rafId && !reducedMotion() && !stopRequested) {
        lastTick = 0; rafId = requestAnimationFrame(tick);
      }
    }
    function pushDelta(delta) {
      received += delta;
      if (reducedMotion()) { shown = received.length; renderShown(); }
      else startTicker();
    }
    function waitDrain() {
      streamDone = true;
      if (reducedMotion() || stopRequested || shown >= received.length ||
          document.hidden) {
        /* Hidden tab: rAF is paused, draining would hang forever and
           generating would never clear. Reveal instantly instead. */
        if (!stopRequested) { shown = received.length; renderShown(); }
        return Promise.resolve();
      }
      return new Promise(function (resolve) {
        drainResolve = resolve; startTicker();
        /* Hard cap even if rAF stalls (backgrounded mid-drain). */
        setTimeout(function () {
          if (!drainResolve) return;
          shown = received.length; renderShown(); finishDrain();
        }, 4000);
      });
    }
    document.addEventListener("visibilitychange", function onVis() {
      if (document.hidden) {
        persistPartial(true);
        if (streamDone && drainResolve) {
          shown = received.length; renderShown(); finishDrain();
        }
      }
    });
    window.addEventListener("pagehide", function () { persistPartial(true); });
    activeStreamStop = function () {
      stopRequested = true;
      if (abortController) abortController.abort();
      assistant.content = keptOnStop(); /* freeze what's visible */
      finishDrain();
    };

    /* Agent task/artifact events (optional; ordinary chat sends none). */
    var promptText = "";
    for (var pi = chat.messages.length - 2; pi >= 0; pi--) {
      if (chat.messages[pi].role === "user") { promptText = chat.messages[pi].content; break; }
    }
    function onTaskEvent(rawTask) {
      var task = sanitizeTask(rawTask, assistant.task && assistant.task.id);
      if (!task) return;
      assistant.task = task;
      upsertTaskHistory(task, assistant.artifacts || [], promptText);
      updateStreamingTaskDom(chat, assistant);
      saveChats();
      var announce = task.message || taskCurrentStepLabel(task) || t(taskStatusKey(task.status));
      if (els.liveStatus) els.liveStatus.textContent = announce; renderAgentStatus();
    }
    function onArtifactEvent(rawArtifact) {
      var artifact = sanitizeArtifact(rawArtifact, false);
      if (!artifact) return;
      assistant.artifacts = assistant.artifacts || [];
      assistant.artifacts = mergeArtifact(assistant.artifacts, artifact);
      assistant.artifacts = assistant.artifacts.slice(0, 10);
      if (assistant.task) upsertTaskHistory(assistant.task, assistant.artifacts, promptText);
      updateStreamingTaskDom(chat, assistant);
      saveChats();
    }
    function onOutcomeEvent(data) {
      if (!data || data.partial !== true) return;
      assistant.partial = true;
      /* #28: opaque single-use resume token, persisted with the
         message so «كمّل» survives a reload within its 1 h TTL. */
      if (typeof data.continuationToken === "string" &&
          data.continuationToken.length <= 1024 &&
          /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(data.continuationToken))
        assistant.continuationToken = data.continuationToken;
      else delete assistant.continuationToken;
      if (data.stopReason === "partial_budget" || data.stopReason === "partial_quota")
        assistant.stopReason = data.stopReason;
      if (assistant.task) {
        assistant.task.partial = true;
        if (assistant.stopReason) assistant.task.stopReason = assistant.stopReason;
      }
      saveChats();
    }
    function onDecisionEvent(rawCard) {
      var card = sanitizeDecisionCard(rawCard);
      if (!card) return;
      assistant.decisionCard = card;
      saveChats(); renderMessages();
      if (els.liveStatus) els.liveStatus.textContent = t("decisionTitle");
    }
    function onBackgroundTask(rawTask) {
      var task = sanitizeServerTask(rawTask);
      if (!task) return;
      if (!task.conversationId) task.conversationId = MAIN_CHAT_ID;
      if (!task.source) task.source = "chat";
      task.metadata = { source: task.source, conversationId: task.conversationId };
      assistant.backgroundTaskId = task.id;
      assistant.task = task;
      if (task.artifacts && task.artifacts.length) {
        assistant.artifacts = assistant.artifacts || [];
        task.artifacts.forEach(function (a) {
          assistant.artifacts = mergeArtifact(assistant.artifacts, a);
        });
        assistant.artifacts = assistant.artifacts.slice(0, 10);
      }
      if (task.result && !received.trim()) assistant.content = task.result;
      /* Register in the server list + cache: polling and reopen
         restore take over from here, card updates in place. */
      mergeServerTasks([task]);
      serverTasksState = "ok";
      renderServerTasks(true);
      updateStreamingTaskDom(chat, assistant);
      saveChats();
      ensureServerTaskPolling();
      if (els.liveStatus)
        els.liveStatus.textContent = task.message || t(taskStatusKey(task.status));
    }
    function finalizeTask(finalStatus, errorMessage) {
      /* A background task outlives this stream: never terminalise it
         because the foreground reply ended/stopped/failed. */
      if (assistant.backgroundTaskId) return;
      if (!assistant.task) return;
      if (!isTerminalTask(assistant.task.status)) {
        assistant.task.status = finalStatus;
        assistant.task.steps.forEach(function (st) {
          if (st.status === "running" || st.status === "waiting") {
            st.status = finalStatus === "completed" ? "completed"
              : finalStatus === "error" ? "error" : "cancelled";
          }
        });
        (assistant.task.tools || []).forEach(function (tool) {
          if (tool.status === "running" || tool.status === "waiting") {
            tool.status = finalStatus === "completed" ? "completed"
              : finalStatus === "error" ? "error" : "cancelled";
          }
        });
        if (finalStatus === "error" && errorMessage && !assistant.task.message)
          assistant.task.message = cleanTaskStr(errorMessage, 500);
      }
      upsertTaskHistory(assistant.task, assistant.artifacts || [], promptText);
    }

    postChat(payload, abortController ? abortController.signal : undefined).then(function (res) {
      return readResponse(res, pushDelta, { onTask: onTaskEvent,
        onArtifact: onArtifactEvent, onBackgroundTask: onBackgroundTask,
        onDecision: onDecisionEvent, onOutcome: onOutcomeEvent });
    }).then(function (fullText) {
      if (fullText != null && fullText) pushDelta(fullText); /* JSON reply types out too */
      return waitDrain();
    }).then(function () {
      if (assistant.backgroundTaskId) {
        /* Handed off: card stays live via polling, whatever the
           foreground stream did (stop/empty/short ack text). */
        assistant.content = received.trim() ? received
          : (assistant.task && assistant.task.result) || assistant.content || "";
        assistant.status = "done";
        delete assistant.errorKind; delete assistant.errorMessage;
        ensureServerTaskPolling();
      } else if (stopRequested) {
        assistant.content = keptOnStop();
        finalizeTask("cancelled");
        assistant.status = "stopped";
        delete assistant.errorKind; delete assistant.errorMessage;
      } else if (!received.trim() && !assistant.decisionCard && !(assistant.artifacts && assistant.artifacts.length) &&
                 !(assistant.task && assistant.task.status === "completed")) {
        assistant.content = ""; assistant.status = "error";
        assistant.errorMessage = t("emptyResponse");
        finalizeTask("error", assistant.errorMessage);
      } else {
        assistant.content = received; /* exact final text for copy/history */
        assistant.status = "done";
        finalizeTask("completed");
        if (assistant.partial === true && assistant.task) {
          assistant.task.partial = true;
          if (assistant.stopReason) assistant.task.stopReason = assistant.stopReason;
          upsertTaskHistory(assistant.task, assistant.artifacts || [], promptText);
        }
      }
    }).catch(function (err) {
      if (rafId) cancelAnimationFrame(rafId); rafId = null;
      if (assistant.backgroundTaskId) {
        /* Interrupted stream, live background task: not an error and
           not cancelled — polling reconciles the card. */
        assistant.content = received || assistant.content || "";
        assistant.status = "done";
        delete assistant.errorKind; delete assistant.errorMessage;
        ensureServerTaskPolling();
        fetchServerTasks();
      } else if ((err && err.name === "AbortError") || stopRequested) {
        assistant.content = keptOnStop();
        finalizeTask("cancelled");
        assistant.status = "stopped";
        delete assistant.errorKind; delete assistant.errorMessage;
      } else {
        assistant.content = received; /* keep whatever partial answer arrived */
        assistant.status = "error";
        assistant.errorMessage = (err && err.userMessage) || t("errorGeneric");
        /* #28 expired/refused resume: neutral notice, not a generic
           failure — the checkpoint is gone, a new request is next. */
        if (err && err.code === "continuation_expired")
          showNotice(t("continuationExpired"));
        finalizeTask("error", assistant.errorMessage);
      }
    }).then(function () {
      abortController = null;
      activeStreamStop = null;
      setGenerating(false); if(assistant.status!=="error")flashAgentDone();
      chat.updatedAt = Date.now();
      saveChats(); savePrefs(); renderHistory(); renderMessages(); renderUsage();
      if (assistant.status === "done" && !reducedMotion() && fadeChunks.length) {
        var finalNode = els.messages.querySelector(
          '[data-msg-index="' + (chat.messages.length - 1) + '"] .msg-body');
        if (finalNode) {
          wrapFadeChunks(finalNode);
          setTimeout(function () { unwrapStreamFade(finalNode); }, FADE_MS + 60);
        }
      }
      els.liveStatus.textContent = assistant.status === "error" ? t("errorTitle") : t("assistant");
      if (currentView !== "chat") {
        if (els.viewAnnouncer) els.viewAnnouncer.textContent =
          assistant.status === "error" ? t("errorTitle") : t("replyReady");
      }
      /* No composer focus here, ever: renderMessages() above already
         restored bottom-if-pinned / preserved-if-scrolled-up, and
         refocusing would reopen the on-screen keyboard the user had
         dismissed. Keyboard stays down until they tap the composer. */
    });
  }

  /* ---- Bot protection (Phase 1, owner-flagged) ----------------------
     GET /api/config says whether the owner turned on guest sessions
     (REQUIRE_SESSION) and Turnstile (TURNSTILE_SITE_KEY). With both off
     (the default) chat is posted exactly as before. When a session is
     required, a signed HttpOnly cookie is obtained from POST
     /api/session, after an (often invisible) Turnstile check when a site
     key is configured. A 401 session_required from /api/chat refreshes
     the session once and retries, so flipping the flag mid-visit works. */
  var SESSION_STAMP_KEY = "fateen_session_exp_v1";
  var sessionVerifiedThisLoad = false;
  var TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  var appConfig = null, appConfigPromise = null, turnstilePromise = null;
  var ownerConfigRequested = false;
  function loadAppConfig(force) {
    if (appConfigPromise && !force) return appConfigPromise;
    appConfigPromise = fetch("/api/config", { headers: { "Accept": "application/json" }, cache: "no-store", signal: withTimeoutSignal(null, 10000) })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (cfg) {
        appConfig = (cfg && typeof cfg === "object") ? {
          turnstileSiteKey: typeof cfg.turnstileSiteKey === "string" ? cfg.turnstileSiteKey : "",
          sessionRequired: cfg.sessionRequired === true,
          ownerDashboard: cfg.ownerDashboard === true
        } : null;
        return appConfig;
      })
      .catch(function () { appConfig = null; return null; });
    return appConfigPromise;
  }
  function sessionStampValid() {
    try { return Number(localStorage.getItem(SESSION_STAMP_KEY) || 0) > Date.now() + 60000; }
    catch (e) { return false; }
  }
  function loadTurnstile() {
    if (window.turnstile) return Promise.resolve(window.turnstile);
    if (turnstilePromise) return turnstilePromise;
    turnstilePromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = TURNSTILE_SRC; s.async = true; s.defer = true;
      s.onload = function () { window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile")); };
      s.onerror = function () { turnstilePromise = null; reject(new Error("turnstile")); };
      document.head.appendChild(s);
    });
    return turnstilePromise;
  }
  function turnstileToken(siteKey) {
    return loadTurnstile().then(function (ts) {
      return new Promise(function (resolve, reject) {
        var box = document.createElement("div");
        box.className = "turnstile-box";
        document.body.appendChild(box);
        var widgetId = null, settled = false;
        var timer = setTimeout(function () {
          var e = new Error("turnstile timeout"); e.turnstile = true;
          done(reject, e);
        }, 25000);
        function done(fn, value) {
          if (settled) return; settled = true; clearTimeout(timer);
          try { if (widgetId != null) ts.remove(widgetId); } catch (e) { /* ignore */ }
          if (box.parentNode) box.parentNode.removeChild(box);
          fn(value);
        }
        try {
          widgetId = ts.render(box, {
            sitekey: siteKey,
            appearance: "interaction-only",
            language: prefs.lang === "en" ? "en" : "ar",
            callback: function (token) { done(resolve, token); },
            "error-callback": function () { var e = new Error("turnstile"); e.turnstile = true; done(reject, e); },
            "expired-callback": function () { var e = new Error("turnstile"); e.turnstile = true; done(reject, e); },
            "timeout-callback": function () { var e = new Error("turnstile"); e.turnstile = true; done(reject, e); }
          });
        } catch (e) { done(reject, e); }
      });
    });
  }
  function startSession(cfg, signal) {
    var tokenStep = cfg && cfg.turnstileSiteKey
      ? turnstileToken(cfg.turnstileSiteKey) : Promise.resolve("");
    return tokenStep.then(function (token) {
      return fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({ turnstileToken: token, guestId: guest.id }),
        credentials: "same-origin",
        signal: withTimeoutSignal(signal, 15000)
      });
    }).then(function (res) {
      if (!res.ok) {
        var e = new Error("session " + res.status);
        e.sessionStatus = res.status;
        throw e;
      }
      return res.json();
    }).then(function (data) {
      var exp = Date.parse(data && data.expiresAt);
      sessionVerifiedThisLoad = true;
      try { localStorage.setItem(SESSION_STAMP_KEY, String(isFinite(exp) ? exp : Date.now() + 3600000)); }
      catch (e) { /* storage full/blocked: cookie still works */ }
    });
  }
  /* Resolves when chat may be posted. Only rejects (with a user-facing
     message) when a session is required and could not be obtained. */
  var sessionRenewalPromise = null, sessionRenewalForced = false;
  function ensureSession(force, signal) {
    /* Single-flight: chat, task sync and memory sync can all discover
       a stale/mismatched cookie at once. Parallel renewals spawned
       parallel Turnstile widgets and raced Set-Cookie writes, so the
       retry could still carry the old binding. Everyone shares one
       renewal; it is deliberately not tied to one caller's abort
       signal (a stopped chat must not cancel renewal for the rest).
       A forced caller joining a non-forced in-flight check chains a
       real renewal after it instead of inheriting its early return. */
    function present(promise) {
      return promise.catch(function (err) {
        if (signal && signal.aborted) throw err;
        var e = new Error("session failed");
        e.userMessage = t("verifyFailed");
        throw e;
      });
    }
    if (sessionRenewalPromise) {
      if (!force || sessionRenewalForced) return present(sessionRenewalPromise);
      return present(sessionRenewalPromise.catch(function () {}).then(function () {
        return ensureSession(true, null);
      }));
    }
    var cfgStep = (appConfig && !force) ? Promise.resolve(appConfig) : loadAppConfig(force);
    var renewal = cfgStep.then(function (cfg) {
      if (!force && !(cfg && cfg.sessionRequired)) return;
      if (!force && sessionStampValid()) return;
      function attempt(n) {
        return startSession(cfg, null).catch(function (err) {
          var transient = !err || (!err.turnstile &&
            (typeof err.sessionStatus !== "number" ||
             err.sessionStatus === 429 || err.sessionStatus >= 500));
          if (n < 1 && transient) {
            return new Promise(function (resolve) { setTimeout(resolve, 600); })
              .then(function () { return attempt(n + 1); });
          }
          throw err;
        });
      }
      return attempt(0);
    });
    sessionRenewalForced = !!force;
    sessionRenewalPromise = renewal.then(function (v) {
      sessionRenewalPromise = null; sessionRenewalForced = false; return v;
    }, function (err) {
      sessionRenewalPromise = null; sessionRenewalForced = false; throw err;
    });
    return present(sessionRenewalPromise);
  }
  /* Timeout that can be disarmed: { signal, clear }. clear() stops the
     timer without aborting; the caller's own signal still aborts. */
  function withTimeoutControl(signal, ms) {
    if (typeof AbortController === "undefined") return { signal: signal, clear: function () {} };
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, ms);
    if (signal) {
      if (signal.aborted) ctl.abort();
      else signal.addEventListener("abort", function () {
        clearTimeout(timer); ctl.abort();
      }, { once: true });
    }
    ctl.signal.addEventListener("abort", function () { clearTimeout(timer); },
      { once: true });
    return { signal: ctl.signal, clear: function () { clearTimeout(timer); } };
  }
  function withTimeoutSignal(signal, ms) {
    return withTimeoutControl(signal, ms).signal;
  }
  function postChat(payload, signal) {
    function send() {
      var acct = loadJSON("fateen_account_v1", null);
      var headers = { "Content-Type": "application/json",
        "Accept": "text/event-stream, application/json" };
      if (acct && acct.accessToken && acct.expiresAt > Date.now())
        headers.Authorization = "Bearer " + acct.accessToken;
      /* 180s to first response headers only: the server may wait out
         a per-minute provider bucket inside the request (calm
         thinking state) instead of erroring. Once headers arrive the
         timer is disarmed, so a long live agent run is never cut at
         180s; the body is bounded by readStream's 60s idle timeout,
         which the server's 15s ": ping" keep-alive resets while the
         run is healthy. User stop still aborts immediately. */
      var headerTimeout = withTimeoutControl(signal, 180000);
      return fetch("/api/chat", {
        method: "POST",
        headers: headers,
        body: JSON.stringify(payload),
        credentials: "same-origin",
        signal: headerTimeout.signal
      }).then(function (res) {
        headerTimeout.clear();
        return res;
      }, function (err) {
        headerTimeout.clear();
        throw err;
      });
    }
    return ensureSession(false, signal).then(send).then(function (res) {
      if (res.status !== 401 && res.status !== 403) return res;
      return res.clone().json().catch(function () { return null; }).then(function (data) {
        var code = data && data.error && data.error.code;
        /* guest_mismatch: the cookie is bound to a previous guestId
           (account adoption / identity reset). Rebind it to the
           current guest and resend the exact same payload once —
           the first attempt was refused before execution, so no
           duplicate work or double points charge can occur. */
        if (code !== "session_required" && code !== "guest_mismatch") return res;
        try { localStorage.removeItem(SESSION_STAMP_KEY); } catch (e) { /* ignore */ }
        sessionVerifiedThisLoad = false;
        return ensureSession(true, signal).then(send);
      });
    });
  }

  function serverError(status, data) {
    var code = data && data.error && typeof data.error === "object"
      ? data.error.code : "";
    var msg = data && (data.error || data.message);
    if (typeof msg === "object" && msg) msg = msg.message;
    var err = new Error("request failed");
    err.status = status;
    err.code = code;
    /* Known codes render in the UI language; never dump raw server
       English into an Arabic conversation. */
    /* Raw server messages are English internals; only surface them
       in English UI. Arabic UI gets the localised category message. */
    err.userMessage = code === "continuation_expired"
      ? t("continuationExpired")
      : code === "privacy_route_unavailable"
      ? t("errorPrivacyRoute")
      : (code === "provider_quota_exceeded" || code === "provider_unavailable" ||
         code === "provider_busy" || code === "provider_timeout")
        ? t("errorProvidersBusy")
      : (prefs.lang === "en" && typeof msg === "string" && msg.trim())
        ? msg.trim().slice(0, 300)
        : apiErrorMessage(err);
    return err;
  }

  /* Fallback accumulator for raw backend events
     {type:"task",event:plan|step|tool|artifact|error|done}: chat.js
     normally sends the accumulated {task:{...}} snapshot itself, but
     if only raw events arrive they are folded into the same snapshot
     shape here, per request (keyed by the handlers object). No card
     is emitted until a tool or artifact is involved. */
  var rawTaskStates = typeof WeakMap !== "undefined" ? new WeakMap() : null;
  function accumulateRawTaskEvent(data, handlers) {
    if (!rawTaskStates) return null;
    var st = rawTaskStates.get(handlers);
    if (!st) {
      st = { id: "", status: "planning", tool: "", message: "",
        steps: [], seenTool: false, seq: 0, browserUsage: null };
      rawTaskStates.set(handlers, st);
    }
    if (data.taskId) st.id = cleanTaskStr(data.taskId, 120);
    if (data.browserUsage) st.browserUsage = data.browserUsage;
    function upsert(key, label, status) {
      for (var i = 0; i < st.steps.length; i++) {
        if (st.steps[i].key === key) {
          if (label) st.steps[i].label = label;
          st.steps[i].status = status;
          return st.steps[i];
        }
      }
      var entry = { key: key, label: label, status: status };
      st.steps.push(entry);
      return entry;
    }
    function settle(status) {
      st.steps.forEach(function (s) { if (s.status === "running") s.status = status; });
    }
    if (data.event === "plan") {
      st.status = "planning";
    } else if (data.event === "step" && data.phase === "verify") {
      upsert("verify", t("taskVerify"), data.status === "failed" ? "error" : "completed");
    } else if (data.event === "step" && typeof data.step === "number") {
      var stepLabel = data.phase === "final" ? t("taskFinal") : t("taskStep") + " " + data.step;
      if (data.status === "started") { st.status = "running"; st.tool = ""; }
      upsert("step:" + data.step, stepLabel,
        data.status === "started" ? "running" : normTaskStatus(data.status));
    } else if (data.event === "tool") {
      st.seenTool = true; st.status = "running";
      st.tool = cleanTaskStr(data.tool, 120) || st.tool;
      var entry = null;
      for (var i = st.steps.length - 1; i >= 0; i--) {
        if (st.steps[i].toolName === data.tool && st.steps[i].stepNo === data.step &&
            st.steps[i].status === "running") { entry = st.steps[i]; break; }
      }
      if (!entry || data.status === "started") {
        st.seq += 1;
        entry = upsert("tool:" + st.seq, st.tool || "tool", "running");
        entry.toolName = data.tool; entry.stepNo = data.step;
      }
      if (data.status === "started") {
        entry.status = "running";
        if (data.argsPreview) st.message = cleanTaskStr(data.argsPreview, 500);
      } else if (data.status === "retrying") {
        entry.status = "running"; st.message = t("taskRetrying") + " " + (st.tool || t("taskStep")) + "…";
      } else if (data.status === "completed") {
        entry.status = "completed";
        if (data.summary) st.message = cleanTaskStr(data.summary, 500);
      } else if (data.status === "failed") {
        entry.status = "error";
        if (data.error && data.error.message) st.message = cleanTaskStr(data.error.message, 500);
      }
      /* Timing/error code stay on the task record; the raw
         summary/args never persist. */
      if (typeof data.durationMs === "number") entry.durationMs = data.durationMs;
      if (data.error && (data.error.code || data.error.message)) {
        entry.errorCode = cleanTaskStr(data.error.code, 120) ||
          (isRateLimitCode("", data.error.message) ? "rate_limited" : "");
      }
    } else if (data.event === "artifact") {
      st.seenTool = true;
      var artName = sanitizeArtifactName(data.artifact &&
        (data.artifact.name || data.artifact.filename));
      upsert("artifact:" + artName, artName, "completed");
      st.message = t("taskCreatedFile") + " " + artName;
    } else if (data.event === "done") {
      st.status = "completed"; st.tool = ""; st.message = ""; settle("completed");
    } else if (data.event === "error" && data.status === "fallback") {
      /* Pre-tool failure answered by plain providers: not a failed
         task, it continues without tools. */
      st.status = "running"; st.tool = ""; st.message = ""; settle("completed");
      upsert("fallback", t("taskNoTools"), "running");
    } else if (data.event === "error") {
      st.status = normTaskStatus(data.status || "error"); st.tool = "";
      if (data.error && data.error.message) st.message = cleanTaskStr(data.error.message, 500);
      settle(st.status === "cancelled" ? "cancelled" : "error");
    }
    if (!st.seenTool) return null;
    var current = null;
    st.steps.forEach(function (s) { if (!current && s.status === "running") current = s; });
    if (!current) current = st.steps[st.steps.length - 1];
    var snapshot = {
      id: st.id, status: st.status, step: current ? current.label : "",
      tool: st.tool, message: st.message,
      steps: st.steps.map(function (s) { return { label: s.label, status: s.status }; }),
      tools: st.steps.filter(function (s) { return s.toolName; }).map(function (s) {
        var tool = { name: s.toolName, status: s.status };
        if (typeof s.durationMs === "number") tool.durationMs = s.durationMs;
        if (s.errorCode) tool.errorCode = s.errorCode;
        return tool;
      })
    };
    if (st.browserUsage) snapshot.browserUsage = st.browserUsage;
    return snapshot;
  }
  function dispatchAgentEvents(data, handlers) {
    if (!data || !handlers) return;
    var bgRaw = data.backgroundTask ||
      (data.backgroundTaskId
        ? (data.task ? Object.assign({}, data.task, { id: data.backgroundTaskId })
                     : { id: data.backgroundTaskId, status: data.status || "running" })
        : null);
    if (bgRaw && handlers.onBackgroundTask) handlers.onBackgroundTask(
      typeof bgRaw === "string" ? { id: bgRaw, status: "running" } : bgRaw);
    else if (data.task && handlers.onTask) {
      handlers.onTask(data.browserUsage && !data.task.browserUsage
        ? Object.assign({}, data.task, { browserUsage: data.browserUsage })
        : data.task);
    }
    else if (data.type === "task" && data.event && handlers.onTask) {
      var accumulated = accumulateRawTaskEvent(data, handlers);
      if (accumulated) handlers.onTask(accumulated);
    }
    if (data.decisionCard && handlers.onDecision) handlers.onDecision(data.decisionCard);
    if (Array.isArray(data.decisionCards) && handlers.onDecision)
      data.decisionCards.forEach(function (c) { handlers.onDecision(c); });
    if (data.type === "outcome" && handlers.onOutcome) handlers.onOutcome(data);
    else if (data.partial === true && data.stopReason && handlers.onOutcome)
      handlers.onOutcome(data);
    if (data.billing) applyBilling(data.billing);
    if (data.type === "billing") applyBilling(data);
    if (data.artifact && handlers.onArtifact) handlers.onArtifact(data.artifact);
    if (Array.isArray(data.artifacts) && handlers.onArtifact)
      data.artifacts.forEach(function (a) { handlers.onArtifact(a); });
  }
  function readResponse(res, onDelta, handlers) {
    var type = (res.headers.get("content-type") || "").toLowerCase();
    if (type.indexOf("text/event-stream") !== -1 && res.body && res.body.getReader) {
      if (!res.ok) return res.text().then(function () { throw serverError(res.status, null); });
      return readStream(res.body.getReader(), onDelta, handlers).then(function () { return null; });
    }
    return res.text().then(function (raw) {
      var data = null;
      try { data = JSON.parse(raw); } catch (e) { /* non-JSON body */ }
      /* Dispatch even on error replies: a post-tool failure can still
         carry the task state and downloadable artifacts. */
      if (data) dispatchAgentEvents(data, handlers);
      if (!res.ok || (data && data.error)) throw serverError(res.status, data);
      if (data && typeof data.text === "string") return data.text;
      if (data && typeof data.content === "string") return data.content;
      if (raw && raw.trim() && !data) return raw;
      return "";
    });
  }

  function readStream(reader, onDelta, handlers) {
    var decoder = new TextDecoder();
    var buffer = "";
    var sawDone = false, sawAny = false;
    var lastChunkAt = Date.now();
    function handleEvent(block) {
      var dataLines = [];
      block.split(/\r?\n/).forEach(function (line) {
        if (line.indexOf("data:") === 0) dataLines.push(line.slice(5).replace(/^ /, ""));
      });
      if (!dataLines.length) return;
      var data = dataLines.join("\n").trim();
      if (!data) return;
      if (data === "[DONE]") { sawDone = true; return; }
      sawAny = true;
      var parsed;
      try { parsed = JSON.parse(data); } catch (e) { onDelta(data); return; }
      if (parsed && (parsed.task || parsed.backgroundTask || parsed.backgroundTaskId ||
          parsed.artifact || parsed.artifacts || parsed.type === "task" ||
          parsed.type === "outcome" ||
          parsed.billing || parsed.type === "billing"))
        dispatchAgentEvents(parsed, handlers);
      /* A task-event error is progress, not the reply failing: the
         pre-tool fallback error is followed by plain-provider text,
         and a post-tool failure is re-sent as a plain {error} event
         (with task/artifacts) which is the one that throws. */
      if (parsed && parsed.error && parsed.type !== "task")
        throw serverError(500, parsed);
      var delta = parsed && (typeof parsed.text === "string" ? parsed.text
        : typeof parsed.delta === "string" ? parsed.delta
        : typeof parsed.content === "string" ? parsed.content : "");
      if (delta) onDelta(delta);
    }
    function pump() {
      /* Idle timeout: a silently hung stream must fail (keeping the
         partial) instead of spinning generating forever. */
      var idle = new Promise(function (_, reject) {
        setTimeout(function () {
          if (Date.now() - lastChunkAt >= 60000) {
            try { reader.cancel(); } catch (e) {}
            var err = new Error("stream idle timeout");
            err.code = "stream_truncated";
            err.userMessage = t("streamTruncated");
            reject(err);
          }
        }, 61000);
      });
      return Promise.race([reader.read(), idle]).then(function (result) {
        lastChunkAt = Date.now();
        if (result.done) {
          if (buffer.trim()) handleEvent(buffer);
          /* EOF without [DONE] = truncated upstream/proxy cut. The
             partial is kept and marked error so retry is offered,
             never presented as a complete answer. */
          if (!sawDone && sawAny) {
            var err = new Error("stream truncated");
            err.code = "stream_truncated";
            err.userMessage = t("streamTruncated");
            throw err;
          }
          return;
        }
        buffer += decoder.decode(result.value, { stream: true });
        var parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop();
        parts.forEach(handleEvent);
        return pump();
      });
    }
    return pump();
  }



  /* ---------------- Ideas & Goals ----------------
     Ideas: real starters that send a prompt now, honest connector
     states, and saved ideas on this device. Goals: user-added goals
     on this device plus real task achievements already loaded. */
  var IDEAS_KEY = "fateen_ideas_v1", GOALS_KEY = "fateen_goals_v1";
  function loadSavedList(key) {
    var raw = loadJSON(key, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter(function (x) { return x && typeof x.text === "string" && x.text.trim(); })
      .map(function (x) { return { id: String(x.id || uid()), text: x.text.slice(0, 240),
        done: !!x.done, createdAt: Number(x.createdAt) || Date.now() }; }).slice(0, 60);
  }
  var savedIdeas = loadSavedList(IDEAS_KEY);
  var savedGoals = loadSavedList(GOALS_KEY);
  function productHead(titleKey, descKey, id) {
    var head = document.createElement("header"); head.className = "product-head";
    var h = document.createElement("h2"); h.id = id; h.tabIndex = -1; h.textContent = t(titleKey);
    var p = document.createElement("p"); p.textContent = t(descKey);
    head.append(h, p); return head;
  }
  function productSection(titleKey) {
    var sec = document.createElement("section"); sec.className = "product-section";
    var h = document.createElement("h3"); h.textContent = t(titleKey); sec.appendChild(h);
    return sec;
  }
  function startPrompt(prompt) {
    setView("chat");
    if (generating) { showNotice(t("busyGenerating")); return; }
    sendMessage(prompt, []);
  }
  function captureProductFocus(box) {
    var scroller = box.closest("[data-view-panel]") || box;
    var active = document.activeElement;
    return { scrollTop: scroller.scrollTop, scroller: scroller,
      addInput: !!(active && box.contains(active) &&
        active.classList && active.classList.contains("input")),
      goalId: active && active.dataset ? active.dataset.goalId : null };
  }
  function restoreProductFocus(box, saved) {
    if (!saved) return;
    saved.scroller.scrollTop = saved.scrollTop;
    if (saved.addInput) {
      var input = box.querySelector(".product-add .input");
      if (input) input.focus();
    } else if (saved.goalId) {
      var toggle = box.querySelector('[data-goal-id="' + saved.goalId + '"]');
      if (toggle) toggle.focus();
    }
  }
  var IDEA_CARDS = [
    ["ideaGmailUseTitle","ideaGmailUseDesc","ideaGmailUsePrompt"],
    ["ideaCalendarUseTitle","ideaCalendarUseDesc","ideaCalendarUsePrompt"],
    ["ideaDriveUseTitle","ideaDriveUseDesc","ideaDriveUsePrompt"],
    ["ideaWhatsAppTitle","ideaWhatsAppDesc","ideaWhatsAppPrompt"],
    ["ideaBillsTitle","ideaBillsDesc","ideaBillsPrompt"],
    ["ideaTasksTitle","ideaTasksDesc","ideaTasksPrompt"],
    ["ideaDayTitle","ideaDayDesc","ideaDayPrompt"],
    ["ideaResearchTitle","ideaResearchDesc","ideaResearchPrompt"],
    ["ideaFileTitle","ideaFileDesc","ideaFilePrompt"],
    ["ideaPlanTitle","ideaPlanDesc","ideaPlanPrompt"]
  ];
  function renderIdeas() {
    if (!els.ideasContent) return;
    var box = els.ideasContent;
    var savedFocus = captureProductFocus(box);
    box.textContent = "";
    box.appendChild(productHead("ideasTitle", "ideasDesc", "ideasTitle"));
    var start = productSection("ideasBenefit");
    var grid = document.createElement("div"); grid.className = "idea-grid";
    IDEA_CARDS.forEach(function (keys) {
      var b = document.createElement("button"); b.type = "button"; b.className = "idea-card";
      var strong = document.createElement("strong"); strong.textContent = t(keys[0]);
      var span = document.createElement("span"); span.textContent = t(keys[1]);
      var cta = document.createElement("small"); cta.className = "idea-cta";
      cta.textContent = t("ideaTry") + " ←";
      b.append(strong, span, cta);
      b.addEventListener("click", function () { startPrompt(t(keys[2])); });
      grid.appendChild(b);
    });
    start.appendChild(grid); box.appendChild(start);
    var saved = productSection("ideasSaved");
    var form = document.createElement("form"); form.className = "product-add";
    var input = document.createElement("input"); input.className = "input";
    input.maxLength = 240; input.dir = "auto"; input.placeholder = t("ideaAddPlaceholder");
    input.setAttribute("aria-label", t("ideaAddPlaceholder"));
    var add = document.createElement("button"); add.type = "submit";
    add.className = "btn btn-primary"; add.textContent = t("ideaSave");
    form.append(input, add);
    form.addEventListener("submit", function (e) {
      e.preventDefault(); var text = input.value.trim(); if (!text) return;
      savedIdeas.unshift({ id: uid(), text: text, createdAt: Date.now() });
      saveJSON(IDEAS_KEY, savedIdeas.slice(0, 60)); renderIdeas();
    });
    saved.appendChild(form);
    if (!savedIdeas.length) {
      var empty = document.createElement("p"); empty.className = "product-empty";
      empty.textContent = t("ideasSavedEmpty"); saved.appendChild(empty);
    }
    savedIdeas.forEach(function (idea) {
      var row = document.createElement("div"); row.className = "saved-row";
      var text = document.createElement("span"); text.textContent = idea.text; text.dir = "auto";
      var go = document.createElement("button"); go.type = "button";
      go.className = "btn btn-ghost btn-small"; go.textContent = t("ideaStart");
      go.addEventListener("click", function () { startPrompt(t("ideaPlanPrompt") + "\n" + idea.text); });
      var del = document.createElement("button"); del.type = "button";
      del.className = "icon-btn saved-delete"; del.textContent = "×";
      del.setAttribute("aria-label", t("ideaDelete"));
      del.addEventListener("click", function () {
        savedIdeas = savedIdeas.filter(function (x) { return x.id !== idea.id; });
        saveJSON(IDEAS_KEY, savedIdeas); renderIdeas();
      });
      row.append(text, go, del); saved.appendChild(row);
    });
    box.appendChild(saved);
    restoreProductFocus(box, savedFocus);
  }
  function connectorRow(service, titleKey, descKey) {
    var row = document.createElement("div"); row.className = "connector-row";
    if (service) row.dataset.connector = service;
    var meta = document.createElement("div"); meta.className = "connector-meta";
    var strong = document.createElement("strong"); strong.textContent = t(titleKey);
    meta.appendChild(strong);
    if (descKey) {
      var span = document.createElement("span"); span.textContent = t(descKey);
      meta.appendChild(span);
    }
    var email = document.createElement("span");
    email.className = "connector-email"; email.dir = "ltr"; email.hidden = true;
    meta.appendChild(email);
    var actions = document.createElement("div"); actions.className = "connector-actions";
    var badge = document.createElement("span"); badge.className = "connector-state";
    badge.textContent = t(service ? "connectorNotConnected" : "connectorMessagingSoon");
    actions.appendChild(badge);
    row.append(meta, actions);
    return row;
  }
  function renderConnectors() {
    if (!els.connectorsContent) return;
    var box = els.connectorsContent;
    box.textContent = "";
    box.appendChild(productHead("connectorsTitle", "connectorsDesc", "connectorsTitle"));
    var google = productSection("connectorsGoogle");
    var list = document.createElement("div"); list.className = "connector-list";
    [["gmail","ideaGmailTitle","ideaGmailDesc"],
     ["calendar","ideaCalendarTitle","ideaCalendarDesc"],
     ["drive","ideaDriveTitle","ideaDriveDesc"]]
    .forEach(function (keys) { list.appendChild(connectorRow(keys[0], keys[1], keys[2])); });
    var note = document.createElement("p");
    note.className = "product-note connector-note";
    note.textContent = t("connectorSoonNote");
    google.append(list, note); box.appendChild(google);
    if (window.FATEEN_CONNECTORS) window.FATEEN_CONNECTORS.hydrate(list, note);
    var messaging = productSection("connectorsMessaging");
    var mlist = document.createElement("div"); mlist.className = "connector-list";
    mlist.appendChild(connectorRow(null, "connectorWhatsApp", "ideaWhatsAppDesc"));
    mlist.appendChild(connectorRow(null, "connectorTelegram", "connectorMessagingSoon"));
    messaging.appendChild(mlist); box.appendChild(messaging);
  }
  function renderLibrary() {
    if (!els.libraryContent) return;
    var box = els.libraryContent;
    box.textContent = "";
    box.appendChild(productHead("libraryTitle", "libraryDesc", "libraryTitle"));
    var tools = productSection("libraryTools");
    var grid = document.createElement("div"); grid.className = "tool-grid";
    tools.appendChild(grid); box.appendChild(tools);
    renderTools(grid);
    var files = productSection("libraryFiles");
    var tasks = allKnownTasks().filter(function (task) {
      return task && (task.artifacts && task.artifacts.length ||
        task.files && task.files.length || task.result);
    });
    if (!tasks.length) {
      var empty = document.createElement("p"); empty.className = "product-empty";
      empty.textContent = t("libraryFilesEmpty"); files.appendChild(empty);
    }
    tasks.slice(0, 12).forEach(function (task) {
      var row = document.createElement("button"); row.type = "button"; row.className = "mission-row";
      var meta = document.createElement("span"); meta.className = "mission-meta";
      var title = document.createElement("strong");
      title.textContent = (CORE && CORE.cleanTaskLabel ? CORE.cleanTaskLabel(task.title || task.prompt) : task.title) || t("taskUntitled");
      title.dir = "auto";
      var sub = document.createElement("small");
      sub.textContent = taskDateLabel(task.updatedAt || task.createdAt || Date.now());
      meta.append(title, sub); row.appendChild(meta);
      row.addEventListener("click", function () { setView("chat"); });
      files.appendChild(row);
    });
    var all = document.createElement("button"); all.type = "button";
    all.className = "btn btn-ghost btn-small"; all.textContent = t("libraryOpenTasks");
    all.addEventListener("click", function () { openPanel("tasksPanel"); });
    files.appendChild(all); box.appendChild(files);
    if (savedIdeas.length) {
      var saved = productSection("librarySavedIdeas");
      savedIdeas.slice(0, 8).forEach(function (idea) {
        var row = document.createElement("div"); row.className = "saved-row";
        var text = document.createElement("span"); text.textContent = idea.text; text.dir = "auto";
        var go = document.createElement("button"); go.type = "button";
        go.className = "btn btn-ghost btn-small"; go.textContent = t("ideaStart");
        go.addEventListener("click", function () { startPrompt(t("ideaPlanPrompt") + "\n" + idea.text); });
        row.append(text, go); saved.appendChild(row);
      });
      box.appendChild(saved);
    }
  }
  function allKnownTasks() {
    var byId = {}, out = [];
    (typeof serverTasks !== "undefined" ? serverTasks : []).concat(
      typeof taskHistory !== "undefined" ? taskHistory : []).forEach(function (task) {
      if (!task || !task.id || byId[task.id]) return;
      byId[task.id] = true; out.push(task);
    });
    return out.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
  }
  function renderGoals() {
    if (!els.goalsContent) return;
    var box = els.goalsContent;
    var savedFocus = captureProductFocus(box);
    box.textContent = "";
    box.appendChild(productHead("goalsTitle", "goalsDesc", "goalsTitle"));
    var tasks = allKnownTasks();
    var summary = CORE && CORE.goalSummary ? CORE.goalSummary(savedGoals, tasks)
      : { activeGoals: 0, doneGoals: 0, activeTasks: 0, doneTasks: 0 };
    var stats = document.createElement("div"); stats.className = "goal-stats";
    [["goalsActive",summary.activeGoals],["goalsDoneCount",summary.doneGoals],
     ["tasksActiveCount",summary.activeTasks],["tasksDoneCount",summary.doneTasks]]
    .forEach(function (pair) {
      var item = document.createElement("div"); item.className = "goal-stat";
      var num = document.createElement("strong"); num.textContent = String(pair[1]);
      var label = document.createElement("span"); label.textContent = t(pair[0]);
      item.append(num, label); stats.appendChild(item);
    });
    box.appendChild(stats);
    var form = document.createElement("form"); form.className = "product-add";
    var input = document.createElement("input"); input.className = "input";
    input.maxLength = 240; input.dir = "auto"; input.placeholder = t("goalAddPlaceholder");
    input.setAttribute("aria-label", t("goalAddPlaceholder"));
    var add = document.createElement("button"); add.type = "submit";
    add.className = "btn btn-primary"; add.textContent = t("goalAdd");
    form.append(input, add);
    form.addEventListener("submit", function (e) {
      e.preventDefault(); var text = input.value.trim(); if (!text) return;
      savedGoals.unshift({ id: uid(), text: text, done: false, createdAt: Date.now() });
      saveJSON(GOALS_KEY, savedGoals.slice(0, 60)); renderGoals();
    });
    box.appendChild(form);
    if (!savedGoals.length) {
      var empty = document.createElement("p"); empty.className = "product-empty";
      empty.textContent = t("goalsEmpty"); box.appendChild(empty);
    }
    savedGoals.forEach(function (goal) {
      var row = document.createElement("div");
      row.className = "saved-row goal-row" + (goal.done ? " is-done" : "");
      var toggle = document.createElement("button"); toggle.type = "button";
      toggle.className = "goal-check"; toggle.dataset.goalId = goal.id; toggle.textContent = goal.done ? "✓" : "";
      toggle.setAttribute("aria-label", t(goal.done ? "goalReopen" : "goalDone"));
      toggle.addEventListener("click", function () {
        goal.done = !goal.done; saveJSON(GOALS_KEY, savedGoals); renderGoals();
      });
      var text = document.createElement("span"); text.textContent = goal.text; text.dir = "auto";
      var go = document.createElement("button"); go.type = "button";
      go.className = "btn btn-ghost btn-small"; go.textContent = t("goalStart");
      go.addEventListener("click", function () { startPrompt(t("goalPrompt") + goal.text); });
      var del = document.createElement("button"); del.type = "button";
      del.className = "icon-btn saved-delete"; del.textContent = "×";
      del.setAttribute("aria-label", t("goalDelete"));
      del.addEventListener("click", function () {
        savedGoals = savedGoals.filter(function (x) { return x.id !== goal.id; });
        saveJSON(GOALS_KEY, savedGoals); renderGoals();
      });
      row.append(toggle, text, go, del); box.appendChild(row);
    });
    var missions = productSection("goalsMissions");
    if (!tasks.length) {
      var none = document.createElement("p"); none.className = "product-empty";
      none.textContent = t("goalsMissionsEmpty"); missions.appendChild(none);
    }
    tasks.slice(0, 20).forEach(function (task) {
      var row = document.createElement("button"); row.type = "button"; row.className = "mission-row";
      var dot = document.createElement("span");
      dot.className = "mission-dot is-" + task.status; dot.setAttribute("aria-hidden", "true");
      var meta = document.createElement("span"); meta.className = "mission-meta";
      var title = document.createElement("strong");
      title.textContent = (CORE && CORE.cleanTaskLabel ? CORE.cleanTaskLabel(task.title || task.prompt) : task.title) || t("taskUntitled");
      title.dir = "auto";
      var sub = document.createElement("small");
      sub.textContent = taskDateLabel(task.updatedAt || task.createdAt || Date.now());
      meta.append(title, sub); row.append(dot, meta);
      row.addEventListener("click", function () { setView("chat"); });
      missions.appendChild(row);
    });
    box.appendChild(missions);
    restoreProductFocus(box, savedFocus);
  }

  /* ---------------- primary views: Chat / Ideas / Goals ----------------
     Switching only flips `hidden` on existing nodes: draft, attachments,
     message DOM, history and streaming all survive untouched. */
  function syncViewChrome() {
    document.querySelectorAll("[data-view-target]").forEach(function (btn) {
      var active = !btn.hasAttribute("data-nav-deep") &&
        btn.getAttribute("data-view-target") === currentView;
      btn.classList.toggle("is-active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
    if (!els.chatTitle) return;
    if (currentView === "ideas") els.chatTitle.textContent = t("navIdeas");
    else if (currentView === "goals") els.chatTitle.textContent = t("navGoals");
    else if (currentView === "schedules") els.chatTitle.textContent = t("navSchedules");
    else if (currentView === "library") els.chatTitle.textContent = t("library");
    else if (currentView === "connectors") els.chatTitle.textContent = t("connectors");
    else {
      var chat = activeChat();
      els.chatTitle.textContent = companionName(); els.chatTitle.title = companionName();
    els.chatScroll.classList.toggle("has-messages", !!(chat && chat.messages.length));
    }
    renderAgentStatus();
    if (els.skipLink) {
      els.skipLink.href = currentView === "chat" ? "#composerInput"
        : currentView === "ideas" ? "#ideasTitle" : currentView === "schedules" ? "#schedulesTitle"
        : currentView === "library" ? "#libraryTitle" : currentView === "connectors" ? "#connectorsTitle" : "#goalsTitle";
      els.skipLink.textContent = t(currentView === "chat" ? "skipToChat" : "skipToContent");
    }
  }
  function setView(view, opts) {
    opts = opts || {};
    if (["chat", "ideas", "goals", "schedules", "library", "connectors"].indexOf(view) === -1 || view === currentView) return;
    if (!opts.fromPop && typeof navStack !== "undefined") {
      if (view !== "chat") {
        if (topNav() && (topNav().kind === "sidebar" ||
            topNav().kind === "view"))
          replaceNav({ kind: "view", view: view });
        else if (!(typeof openPanelId !== "undefined" && openPanelId))
          pushNav({ kind: "view", view: view });
      } else if (topNav() && topNav().kind === "view") consumeNav(1);
    }
    if (currentView === "chat") {
      savedChatScrollTop = els.chatScroll.scrollTop;
    }
    if (view !== "chat") stopDictation();
    currentView = view;
    if (els.settingsReturnBtn && typeof settingsReturnView !== "undefined" &&
        view !== settingsReturnView) {
      els.settingsReturnBtn.hidden = true;
      settingsReturnPage = null; settingsReturnView = null;
    }
    document.body.dataset.view = view;
    document.querySelectorAll("[data-view-panel]").forEach(function (panel) {
      panel.hidden = panel.getAttribute("data-view-panel") !== view;
    });
    document.querySelectorAll("[data-view-target]").forEach(function (btn) {
      var active = !btn.hasAttribute("data-nav-deep") &&
        btn.getAttribute("data-view-target") === view;
      btn.classList.toggle("is-active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
    closeSidebar({ keepNav: true, keepFocus: true });
    if (view === "ideas") renderIdeas();
    if (view === "goals") renderGoals();
    if (view === "library") renderLibrary();
    if (view === "connectors") renderConnectors();
    if (view === "schedules" && window.FATEEN_SCHEDULES) window.FATEEN_SCHEDULES.open();
    syncViewChrome();
    if (els.viewAnnouncer) els.viewAnnouncer.textContent =
      t(view === "chat" ? "navChat" : view === "ideas" ? "navIdeas" : view === "schedules" ? "navSchedules"
        : view === "library" ? "library" : view === "connectors" ? "connectors" : "navGoals");
    if (view === "chat") {
      /* Returning to Chat lands on the latest message. autoResize first
         (composer height changes clientHeight), then pin; the guarded
         rAF inside scrollToBottom covers late layout. Any deferred
         pendingChatScroll from renders while hidden is consumed here. */
      pendingChatScroll = null;
      stickToBottom = true;
      autoResize();
      scrollToBottom();
    }
  }
  if (els.bottomNav) {
    els.bottomNav.addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-view-target]") : null;
      if (btn) setView(btn.getAttribute("data-view-target"));
    });
    els.bottomNav.addEventListener("keydown", function (e) {
      var keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
      if (keys.indexOf(e.key) === -1) return;
      var btns = Array.prototype.slice.call(
        els.bottomNav.querySelectorAll("[data-view-target]"));
      var idx = btns.indexOf(document.activeElement);
      if (idx === -1) return;
      e.preventDefault();
      var next = idx;
      if (e.key === "Home") next = 0;
      else if (e.key === "End") next = btns.length - 1;
      else {
        /* DOM is Goals|Chat|Ideas and the grid mirrors by language
           (Arabic: Goals right/Ideas left; English: Goals left/Ideas
           right), so ArrowRight steps +1 in LTR and -1 in RTL —
           arrows always move in the visual direction. */
        var rtl = document.documentElement.dir === "rtl";
        var step = (e.key === "ArrowRight" ? 1 : -1) * (rtl ? -1 : 1);
        next = (idx + step + btns.length) % btns.length;
      }
      btns[next].focus();
    });
  }

  /* Sidebar TABS duplicate the bottom nav (one main chat surface);
     setView early-returns on the current view, so close explicitly. */
  els.sidebar.addEventListener("click", function (e) {
    var btn = e.target.closest ? e.target.closest("[data-view-target]") : null;
    if (!btn) return;
    setView(btn.getAttribute("data-view-target"));
    closeSidebar();
  });
  var settingsReturnPage = null, settingsReturnView = null;
  document.querySelectorAll(".settings-row[data-view-target]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      settingsReturnPage = settingsPage;
      settingsReturnView = btn.getAttribute("data-view-target");
      closePanels(true);
      setView(settingsReturnView);
      if (els.settingsReturnBtn) els.settingsReturnBtn.hidden = false;
    });
  });
  if (els.settingsReturnBtn) els.settingsReturnBtn.addEventListener("click", function () {
    els.settingsReturnBtn.hidden = true;
    var page = settingsReturnPage;
    settingsReturnPage = null; settingsReturnView = null;
    openPanel("settingsPanel");
    if (page && page !== "root") showSettingsPage(page);
  });

  /* ---------------- sidebar & panels ---------------- */
  /* Unified navigation history: every layer (view, sidebar, panel,
     settings subpage, panel-return, FTUE) pushes ONE entry, so
     Android/browser Back unwinds the layer instead of ejecting the
     app. Programmatic closes consume their entry with a suppressed
     history.go(-n); unsuppressed popstate unwinds the top layer. */
  var navStack = [];
  var suppressPops = 0;
  var panelReturnFocus = null;
  var lastSettingsRow = null;
  var ftueOverApp = false;
  var ftueScreenName = "welcome";
  function topNav() { return navStack[navStack.length - 1] || null; }
  function pushNav(entry) {
    try { history.pushState({ fateenNav: entry }, ""); navStack.push(entry); }
    catch (e) { /* sandboxed iframe: layers still work without Back */ }
  }
  function replaceNav(entry) {
    try { history.replaceState({ fateenNav: entry }, ""); } catch (e) {}
    if (navStack.length) navStack[navStack.length - 1] = entry;
    else navStack.push(entry);
  }
  function consumeNav(count) {
    var n = Math.min(count || 1, navStack.length);
    if (!n) return;
    navStack.splice(navStack.length - n, n);
    suppressPops++;
    try { history.go(-n); } catch (e) { suppressPops--; }
  }
  function focusableIn(root) {
    if (!root) return [];
    return Array.prototype.filter.call(
      root.querySelectorAll(
        "button,select,input,textarea,a[href],summary,[tabindex]"),
      function (el) {
        return !el.disabled && el.tabIndex !== -1 &&
          !el.closest("[hidden]") && el.getClientRects().length > 0;
      });
  }
  function isFocusableTarget(el) {
    return !!(el && el.focus && document.contains(el) && !el.disabled &&
      el.tabIndex !== -1 && !el.closest("[hidden]") &&
      el.getClientRects().length > 0);
  }
  function syncSidebarInert() {
    /* Closed off-canvas sidebar must not be tabbable/announced on
       mobile; a modal panel makes it inert on every size. Desktop
       rail is visible, so never inert there (panel aside). */
    var mobile = window.innerWidth < 900;
    var closed = !els.sidebar.classList.contains("open");
    var panelOpen = typeof openPanelId !== "undefined" && !!openPanelId;
    var inert = panelOpen || (mobile && closed);
    if ("inert" in els.sidebar) els.sidebar.inert = inert;
    if (inert) els.sidebar.setAttribute("aria-hidden", "true");
    else els.sidebar.removeAttribute("aria-hidden");
    var main = document.querySelector(".main");
    if (main && "inert" in main)
      main.inert = !panelOpen && mobile && !closed &&
        !document.body.classList.contains("ftue-open");
  }
  function syncModalInert() {
    var appEl = $("app");
    var panelOpen = typeof openPanelId !== "undefined" && !!openPanelId;
    var ftueOpen = document.body.classList.contains("ftue-open");
    if (appEl && "inert" in appEl) appEl.inert = panelOpen || ftueOpen;
    syncSidebarInert();
  }
  function openSidebar() {
    stopDictation();
    var wasOpen = els.sidebar.classList.contains("open");
    els.sidebar.classList.add("open"); els.scrim.hidden = false;
    els.menuBtn.setAttribute("aria-expanded", "true");
    if (!wasOpen && window.innerWidth < 900 &&
        !(topNav() && topNav().kind === "sidebar"))
      pushNav({ kind: "sidebar" });
    syncModalInert();
    if (window.innerWidth < 900) {
      var first = els.sidebar.querySelector(".nav-item");
      if (first) first.focus();
    }
  }
  function closeSidebar(opts) {
    opts = opts || {};
    var wasOpen = els.sidebar.classList.contains("open");
    els.sidebar.classList.remove("open"); els.scrim.hidden = true;
    els.menuBtn.setAttribute("aria-expanded", "false");
    if (wasOpen && !opts.fromPop && !opts.keepNav &&
        topNav() && topNav().kind === "sidebar") consumeNav(1);
    syncModalInert();
    if (wasOpen && !opts.keepFocus && window.innerWidth < 900 &&
        els.sidebar.contains(document.activeElement) &&
        !(typeof openPanelId !== "undefined" && openPanelId)) {
      els.menuBtn.focus();
    }
  }
  window.addEventListener("resize", function () {
    /* Crossing to desktop with the drawer open must release the
       mobile main-inert + scrim (previously stuck inert), and
       crossing to mobile must re-inert the closed drawer. */
    if (window.innerWidth >= 900 && els.sidebar.classList.contains("open"))
      closeSidebar({ keepFocus: true });
    syncModalInert();
  });
  /* Mobile edge swipe: drag from the menu edge (right in RTL, left in
     LTR) to pull the drawer open; drag back / tap scrim to close.
     Document-level pointer tracking — NO overlay strip, so edge
     controls (menu, composer +, bottom nav) stay tappable. A drag
     that commits suppresses the synthetic click that follows it. */
  (function edgeSwipe() {
    if (!els.sidebar) return;
    if (els.edgeSwipe) els.edgeSwipe.style.pointerEvents = "none";
    var startX = 0, startY = 0, dx = 0, dragging = false, decided = false;
    var suppressClickUntil = 0;
    function rtl() { return document.documentElement.dir === "rtl"; }
    function width() { return els.sidebar.getBoundingClientRect().width || 292; }
    function setDrag(px) {
      var w = width();
      var openPx = Math.max(0, Math.min(w, px));
      var hidden = w - openPx;
      els.sidebar.style.transition = "none";
      els.sidebar.style.transform = "translateX(" + (rtl() ? hidden : -hidden) + "px)";
      els.scrim.hidden = openPx <= 0;
      els.scrim.style.opacity = String(openPx / w);
    }
    function clearDrag() {
      els.sidebar.style.transition = "";
      els.sidebar.style.transform = "";
      els.scrim.style.opacity = "";
    }
    function endDrag(commit, wasDecided) {
      dragging = false;
      clearDrag();
      if (wasDecided) suppressClickUntil = Date.now() + 400;
      if (commit) openSidebar(); else closeSidebar();
    }
    document.addEventListener("click", function (e) {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault(); e.stopPropagation();
        suppressClickUntil = 0;
      }
    }, true);
    document.addEventListener("pointerdown", function (e) {
      if (window.innerWidth >= 900 || els.sidebar.classList.contains("open")) return;
      if (document.body.classList.contains("ftue-open") || openPanelId) return;
      if (e.pointerType === "mouse") return;
      var edge = rtl() ? window.innerWidth - e.clientX : e.clientX;
      if (edge > 20) return;
      /* Never steal a tap that starts on a control. */
      if (e.target.closest &&
          e.target.closest("button,input,textarea,select,a,[role='button']")) return;
      startX = e.clientX; startY = e.clientY; dx = 0;
      dragging = true; decided = false;
    }, { passive: true });
    document.addEventListener("pointermove", function (e) {
      if (!dragging) return;
      var mx = e.clientX - startX, my = e.clientY - startY;
      if (!decided) {
        if (Math.abs(my) > 14 && Math.abs(my) > Math.abs(mx)) {
          dragging = false; clearDrag(); closeSidebar({ keepNav: true }); return;
        }
        if (Math.abs(mx) < 8) return;
        decided = true;
      }
      dx = rtl() ? -mx : mx;
      setDrag(dx);
    }, { passive: true });
    function finish() {
      if (!dragging) return;
      endDrag(decided && dx > width() * 0.32, decided);
    }
    document.addEventListener("pointerup", finish);
    document.addEventListener("pointercancel", function () {
      if (dragging) endDrag(false, decided);
    });
    /* Swipe back on the open drawer itself closes it; the click that
       follows a decided swipe is suppressed so it cannot also hit
       the nav item under the finger. */
    var sx = 0, sy = 0, sdx = 0, sdrag = false, sdecided = false;
    els.sidebar.addEventListener("pointerdown", function (e) {
      if (window.innerWidth >= 900 || !els.sidebar.classList.contains("open")) return;
      sx = e.clientX; sy = e.clientY; sdx = 0; sdrag = true; sdecided = false;
    }, { passive: true });
    els.sidebar.addEventListener("pointermove", function (e) {
      if (!sdrag) return;
      var mx = e.clientX - sx, my = e.clientY - sy;
      if (Math.abs(my) > 24 && Math.abs(my) > Math.abs(mx)) { sdrag = false; return; }
      sdx = rtl() ? mx : -mx; /* positive = closing direction */
      if (sdx > 8) { sdecided = true; setDrag(width() - sdx); }
    }, { passive: true });
    function sfinish() {
      if (!sdrag) return;
      sdrag = false;
      if (sdx > width() * 0.32) endDrag(false, sdecided);
      else if (sdx > 8) endDrag(true, sdecided);
      else clearDrag();
      sdx = 0;
    }
    els.sidebar.addEventListener("pointerup", sfinish);
    els.sidebar.addEventListener("pointercancel", sfinish);
  })();
  /* Desktop rail pin: persisted; hover/focus expands via CSS. */
  (function sidebarPin() {
    if (!els.sidebarPin) return;
    var KEY = "fateen_sidebar_pinned_v1";
    function apply(pinned) {
      document.body.classList.toggle("sidebar-pinned", pinned);
      els.sidebarPin.setAttribute("aria-pressed", pinned ? "true" : "false");
      els.sidebarPin.setAttribute("aria-label", t(pinned ? "unpinSidebar" : "pinSidebar"));
      els.sidebarPin.title = t(pinned ? "unpinSidebar" : "pinSidebar");
    }
    var pinned = false;
    try { pinned = localStorage.getItem(KEY) === "1"; } catch (e) {}
    apply(pinned);
    els.sidebarPin.addEventListener("click", function () {
      pinned = !pinned;
      try { localStorage.setItem(KEY, pinned ? "1" : "0"); } catch (e) {}
      apply(pinned);
    });
    document.addEventListener("fateen:lang", function () { apply(pinned); });
  })();

  /* Panel state on the unified nav stack (see navStack above):
     settings -> profile pushes a second entry, so Back/X returns to
     Settings instead of ejecting; settings subpages push their own. */
  var openPanelId = null;
  var panelReturnTo = null;
  function displayPanel(id, focusTarget) {
    stopDictation();
    var backdrop = $(id);
    if (!backdrop) return false;
    if (id === "tasksPanel" || id === "settingsPanel") renderTaskHistory();
    if (id === "tasksPanel") startServerTaskPolling();
    else stopServerTaskPolling();
    if (id === "settingsPanel") {
      showSettingsPage("root", false, { noNav: true });
      resetSettingsSearch();
      loadServerMemories(); fetchBilling();
    }
    if (id === "subscriptionPanel") { renderBillingPanel(); fetchBilling(); }
    document.querySelectorAll(".panel-backdrop").forEach(function (p) {
      p.hidden = p !== backdrop;
    });
    backdrop.hidden = false;
    openPanelId = id;
    syncModalInert();
    var focusable = focusTarget && isFocusableTarget(focusTarget) ? focusTarget
      : id === "searchPanel" && els.searchInput ? els.searchInput
      : backdrop.querySelector("[data-close-panel]");
    if (!isFocusableTarget(focusable)) focusable = focusableIn(backdrop)[0];
    if (focusable) focusable.focus();
    if (id === "searchPanel") renderSearchResults();
    return true;
  }
  function openPanel(id, options) {
    options = options || {};
    if (els.settingsReturnBtn) els.settingsReturnBtn.hidden = true;
    if (!$(id)) return;
    var wasOpen = !!openPanelId;
    if (!wasOpen) {
      lastFocused = document.activeElement;
      panelReturnTo = null; panelReturnFocus = null;
      if (topNav() && topNav().kind === "sidebar")
        replaceNav({ kind: "panel", id: id });
      else pushNav({ kind: "panel", id: id });
    } else if (options.returnTo) {
      panelReturnTo = options.returnTo;
      panelReturnFocus = options.returnFocus || document.activeElement;
      pushNav({ kind: "panel", id: id, returnTo: options.returnTo });
    } else {
      /* Panel-to-panel switch without return: replace top entry. */
      if (topNav() && (topNav().kind === "panel" ||
          topNav().kind === "settingsPage"))
        replaceNav({ kind: "panel", id: id });
      else pushNav({ kind: "panel", id: id });
      panelReturnTo = null; panelReturnFocus = null;
    }
    displayPanel(id);
    closeSidebar({ keepNav: true, keepFocus: true });
    syncModalInert();
  }
  function closePanels(keepFocus, viaPopstate) {
    if (panelReturnTo && openPanelId && openPanelId !== panelReturnTo) {
      var backTo = panelReturnTo;
      var returnFocus = panelReturnFocus;
      panelReturnTo = null; panelReturnFocus = null;
      if (!viaPopstate) consumeNav(1);
      displayPanel(backTo, returnFocus);
      return;
    }
    stopServerTaskPolling();
    var closingPanelId = openPanelId;
    var wasOpen = !!openPanelId;
    document.querySelectorAll(".panel-backdrop").forEach(function (p) { p.hidden = true; });
    openPanelId = null;
    panelReturnTo = null; panelReturnFocus = null;
    settingsPage = "root";
    resetSettingsSearch();
    syncModalInert();
    if (wasOpen && !viaPopstate) {
      /* Consume panel + any settings-subpage entries above it. */
      var n = 0;
      for (var i = navStack.length - 1; i >= 0; i--) {
        if (navStack[i].kind === "panel" ||
            navStack[i].kind === "settingsPage") n++;
        else break;
      }
      if (n) consumeNav(n);
    }
    /* Closing the Tasks dialog lands on Chat with a fresh header
       (#80), not back on whatever view was open underneath
       (e.g. connectors) with its stale title. The panelReturnTo
       branch above still returns to Settings when opened from it. */
    if (closingPanelId === "tasksPanel") {
      if (currentView !== "chat") setView("chat");
      else syncViewChrome();
    }
    if (wasOpen && !keepFocus) {
      var target = lastFocused;
      if (target && els.sidebar.contains(target) && window.innerWidth < 900)
        target = els.menuBtn;
      /* Restoring focus to a text field on touch would reopen the
         keyboard the user had dismissed; land on the menu instead. */
      if (target && !finePointer() && !keyboardModality &&
          (target === els.composerInput || target.tagName === "TEXTAREA" ||
           (target.tagName === "INPUT" && target.type === "text" &&
            target !== els.settingsSearchInput))) {
        target = els.menuBtn;
      }
      if (!isFocusableTarget(target))
        target = window.innerWidth < 900 ? els.menuBtn
          : (els.navChatBtn || els.menuBtn);
      if (isFocusableTarget(target)) target.focus();
    }
  }
  window.addEventListener("popstate", function () {
    if (suppressPops > 0) { suppressPops--; return; }
    var entry = navStack.pop();
    if (!entry) return; /* root: browser Back behaves normally */
    if (entry.kind === "panel") closePanels(false, true);
    else if (entry.kind === "settingsPage")
      showSettingsPage("root", undefined, { fromPop: true });
    else if (entry.kind === "view") setView("chat", { fromPop: true });
    else if (entry.kind === "sidebar") closeSidebar({ fromPop: true });
    else if (entry.kind === "ftue") {
      if (ftueScreenName !== "welcome") {
        ftueScreen("welcome");
        pushNav({ kind: "ftue", screen: "welcome" });
      } else if (ftueOverApp) finishFtue({ fromPop: true });
      else pushNav({ kind: "ftue", screen: "welcome" }); /* first run: stay */
    }
  });
  document.querySelectorAll("[data-open-panel]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var fromSettings = !!btn.closest("#settingsPanel");
      openPanel(btn.getAttribute("data-open-panel"),
        fromSettings ? { returnTo: "settingsPanel", returnFocus: btn } : null);
    });
  });
  document.querySelectorAll("[data-settings-page]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      lastSettingsRow = btn;
      showSettingsPage(btn.getAttribute("data-settings-page"));
    });
  });
  if (els.settingsBack) els.settingsBack.addEventListener("click", function () { showSettingsPage("root"); });
  function applySettingsSearch() {
    if (!els.settingsSearchInput) return;
    var raw = els.settingsSearchInput.value;
    var q = CORE ? CORE.normalizeSearchText(raw) : raw.trim().toLowerCase();
    var any = false;
    document.querySelectorAll("[data-settings-group]").forEach(function (group) {
      var groupAny = false;
      group.querySelectorAll(".settings-row,.settings-agent-card").forEach(function (row) {
        var text = CORE ? CORE.normalizeSearchText(row.textContent)
          : row.textContent.toLowerCase();
        var hit = !q || text.indexOf(q) !== -1;
        if (row.id === "settingsOwnerRow" &&
            !(typeof appConfig !== "undefined" && appConfig &&
              appConfig.ownerDashboard === true)) hit = false;
        row.hidden = !hit; if (hit) groupAny = true;
      });
      group.hidden = !groupAny; if (groupAny) any = true;
    });
    var plan = document.querySelector(".settings-plan");
    if (plan) plan.hidden = !!q;
    if (els.settingsSearchEmpty) els.settingsSearchEmpty.hidden = any || !q;
  }
  function resetSettingsSearch() {
    if (els.settingsSearchInput && els.settingsSearchInput.value)
      els.settingsSearchInput.value = "";
    applySettingsSearch();
  }
  if (els.settingsSearchInput) {
    els.settingsSearchInput.addEventListener("input", applySettingsSearch);
    els.settingsSearchInput.addEventListener("search", applySettingsSearch);
    els.settingsSearchInput.addEventListener("keydown", function (e) {
      /* Escape clears the query first; a second Escape closes. */
      if (e.key === "Escape" && els.settingsSearchInput.value) {
        e.preventDefault(); e.stopPropagation();
        resetSettingsSearch();
      }
    });
  }
  if (els.identityResetBtn) els.identityResetBtn.addEventListener("click", function(){
    if(!window.confirm(t("identityResetConfirm")))return;
    prefs.identityDone=false;prefs.chatIntroDone=false;prefs.companionName="";prefs.addressing="";
    savePrefs();closePanels(true);closeSidebar();showFtue("personal");renderIdentitySetup();
  });
  document.querySelectorAll("[data-theme-choice]").forEach(function (btn) {
    btn.addEventListener("click", function () { setTheme(btn.getAttribute("data-theme-choice")); });
  });
  if (els.inAppNotifToggle) els.inAppNotifToggle.addEventListener("click", function () {
    prefs.inAppNotifications = prefs.inAppNotifications === false;
    savePrefs(); /* localStorage + account sync (whole-prefs merge) */
    renderNotificationSettings();
    if (window.FATEEN_SCHEDULES && window.FATEEN_SCHEDULES.updateBadge)
      window.FATEEN_SCHEDULES.updateBadge();
  });
  if (els.notificationEnableBtn) els.notificationEnableBtn.addEventListener("click", function () {
    if (!("Notification" in window)) return;
    Notification.requestPermission().then(renderNotificationSettings).catch(renderNotificationSettings);
  });
  document.querySelectorAll(".panel-backdrop").forEach(function (backdrop) {
    backdrop.addEventListener("click", function (e) { if (e.target === backdrop) closePanels(); });
    backdrop.querySelectorAll("[data-close-panel]").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.preventDefault(); e.stopPropagation(); closePanels();
      });
    });
    /* Focus trap is document-level below (focus may sit outside). */
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Tab" && openPanelId) {
      var backdrop = $(openPanelId);
      var items = focusableIn(backdrop);
      if (!items.length) { e.preventDefault(); return; }
      var first = items[0], last = items[items.length - 1];
      var idx = items.indexOf(document.activeElement);
      if (idx === -1) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && idx === 0) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && idx === items.length - 1) {
        e.preventDefault(); first.focus();
      }
      return;
    }
    if (document.body.classList.contains("ftue-open")) return;
    if (e.key === "Escape") {
      if (openPanelId === "settingsPanel" && settingsPage !== "root") showSettingsPage("root");
      else if (openPanelId) closePanels();
      else closeSidebar();
    }
    /* Ctrl/⌘+K: global search over chat, tasks, files and memories. */
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "k" || e.key === "K")) {
      e.preventDefault(); openPanel("searchPanel");
    }
  });

  /* ---------------- events ---------------- */
  els.menuBtn.addEventListener("click", openSidebar);
  els.sidebarClose.addEventListener("click", closeSidebar);
  els.scrim.addEventListener("click", closeSidebar);
  els.brandHome.addEventListener("click", function (e) { e.preventDefault(); setView("chat"); closeSidebar(); });

  if (els.themeToggle) els.themeToggle.addEventListener("click", function () { setTheme(prefs.theme === "dark" ? "light" : "dark"); });
  if (els.langToggle) els.langToggle.addEventListener("click", function () { setLang(prefs.lang === "ar" ? "en" : "ar"); });
  els.themeSelect.addEventListener("change", function () { setTheme(els.themeSelect.value); });
  els.langSelect.addEventListener("change", function () { setLang(els.langSelect.value); });

  var savedTimer = null;
  function memoryChanged() {
    prefs.memoryName = els.memoryName.value.slice(0, 60);
    prefs.memoryStyle = els.memoryStyle.value;
    savePrefs(); renderProfile();
    els.savedNote.textContent = t("saved");
    clearTimeout(savedTimer);
    savedTimer = setTimeout(function () { els.savedNote.textContent = ""; }, 2000);
  }
  els.memoryName.addEventListener("input", memoryChanged);
  els.memoryStyle.addEventListener("change", memoryChanged);
  if (els.companionSelect) els.companionSelect.addEventListener("change", function () { setCompanionName(els.companionSelect.value); });
  function addMemoryFromInput() {
    if (els.memoryAddInput && addMemory(els.memoryAddInput.value)) els.memoryAddInput.value = "";
  }
  if (els.memoryAddBtn) els.memoryAddBtn.addEventListener("click", addMemoryFromInput);
  if (els.memoryAddInput) els.memoryAddInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); addMemoryFromInput(); }
  });
  els.clearMemoryBtn.addEventListener("click", function () {
    if (!window.confirm(t("confirmClearMemory"))) return;
    var serverIds = prefs.memories.map(function (m) { return m.serverId; }).filter(Boolean);
    prefs.memories = []; prefs.memoryClearedAt = Date.now();
    savePrefs(); renderProfile(); renderMemories(); els.savedNote.textContent = t("memoryCleared");
    serverIds.forEach(function (id) { syncMemoryDelete(id); });
  });
  els.clearChatsBtn.addEventListener("click", function () {
    if (generating) { dataNote(t("busyGenerating")); return; }
    if (!window.confirm(t("confirmClearMainChat"))) return;
    /* Tombstone every known task so the next server sync/poll does
       not resurrect cleared cards into the fresh chat. Tasks created
       after the clear are unaffected. */
    var chat = activeChat();
    rememberClearedTasks(serverTasks.map(function (task) { return task.id; })
      .concat(chat ? chat.messages.map(function (m) {
        return m.backgroundTaskId || ""; }) : []));
    chats = [{ id: MAIN_CHAT_ID, title: "", createdAt: Date.now(), updatedAt: Date.now(), messages: [] }];
    activeChatId = MAIN_CHAT_ID;
    lastRequest = null;
    saveChats(); savePrefs(); renderMessages();
  });

  els.attachBtn.addEventListener("click", function () { stopDictation(); els.fileInput.click(); });
  document.addEventListener("visibilitychange", function () { if (document.hidden) stopDictation(); });
  window.addEventListener("pagehide", stopDictation);
  if (els.micBtn) els.micBtn.addEventListener("click", startDictation);
  els.fileInput.addEventListener("change", function () {
    handleFiles(els.fileInput.files);
    els.fileInput.value = "";
  });
  els.composerInput.maxLength = COMPOSER_MAX_CHARS;
  els.composerInput.addEventListener("input", function () {
    if (listening) stopDictation();
    saveComposerDraftSoon(); autoResize(); updateSendState();
  });
  /* Only a draft edited THIS session may overwrite storage on hide:
     an untouched empty composer must not erase a restored draft. */
  window.addEventListener("pagehide", function () {
    if (composerDraftDirty) saveComposerDraft();
  });
  document.addEventListener("visibilitychange", function () {
    if (document.hidden && composerDraftDirty) saveComposerDraft();
  });
  els.composerInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      els.composerForm.requestSubmit ? els.composerForm.requestSubmit() : submitComposer();
    }
  });
  function submitComposer() {
    if (chatIntroNeeded()) return;
    if (attachmentsLoading > 0) { showNotice(t("attachLoading")); return; }
    var text = els.composerInput.value;
    var attachments = pendingAttachments;
    if (generating) {
      /* Only a background-task command/clarification may go out
         mid-stream; ordinary sends still wait for the reply. */
      var bgTask = !attachments.length && activeBackgroundTask();
      if (!bgTask || !parseBackgroundTaskCommand(text.trim(), bgTask)) return;
    }
    if (!text.trim() && !attachments.length) return;
    if (pointsExhausted()) { showNotice(t("pointsExhausted")); return; }
    if (navigator.onLine === false) { showNotice(t("offline")); return; }
    stopDictation();
    els.composerInput.value = ""; pendingAttachments = [];
    attachmentEpoch++;
    saveComposerDraft(); /* sent: draft cleared */
    autoResize(); renderAttachPreview(); updateSendState();
    sendMessage(text, attachments);
  }
  els.composerForm.addEventListener("submit", function (e) { e.preventDefault(); submitComposer(); });
  els.stopBtn.addEventListener("click", stopGeneration);

  /* drag & drop attachments onto the composer */
  ["dragover", "drop"].forEach(function (evt) {
    els.composerForm.addEventListener(evt, function (e) { e.preventDefault(); });
  });
  els.composerForm.addEventListener("drop", function (e) {
    stopDictation();
    if (e.dataTransfer && e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
  });


  /* ---------------- data portability: export / import / clear ---------------- */
  function dataNote(msg) {
    if (!els.dataNote) return;
    els.dataNote.textContent = msg;
    clearTimeout(dataNote._t);
    dataNote._t = setTimeout(function () { els.dataNote.textContent = ""; }, 2800);
  }
  function exportData() {
    if (!activeChat() || !activeChat().messages.length) { dataNote(t("noChatsToExport")); return; }
    var payload = {
      app: "alwakil", kind: "alwakil-export", version: 1,
      exportedAt: new Date().toISOString(),
      /* guest id deliberately NOT exported: it is the future account-claim
         key and must never leave this device. */
      prefs: { lang: prefs.lang, theme: prefs.theme,
               memoryName: prefs.memoryName, memoryStyle: prefs.memoryStyle, companionName: prefs.companionName, addressing: prefs.addressing, identityDone: prefs.identityDone, timezone: prefs.timezone, memories: prefs.memories },
      chats: chats.map(function (c) {
        return { id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt,
          messages: c.messages.filter(function (m) {
            return m.content || m.task || (m.artifacts && m.artifacts.length);
          }).map(function (m) {
            var out = { role: m.role, content: m.content };
            if (m.id) out.id = m.id;
            if (m.createdAt) out.createdAt = m.createdAt;
            if (m.attachments) out.attachments = m.attachments;
            if (m.backgroundTaskId) out.backgroundTaskId = m.backgroundTaskId;
            if (m.task) out.task = m.task;
            if (m.artifacts) out.artifacts = m.artifacts.map(function (a) { return persistedArtifact(a); }).filter(Boolean);
            return out;
          }) };
      }),
      tasks: taskHistory
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "fateen-export-" + todayKey() + ".json";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    dataNote(t("exportDone"));
  }
  /* Sanitise imported data: never trust the file. Caps + type checks, only
     user/assistant text messages survive; statuses/attachments metadata kept
     minimal; ids regenerated on collision. */
  function clampDate(v) {
    var now = Date.now();
    return (typeof v === "number" && isFinite(v) && v > 946684800000 && v < now + 86400000)
      ? v : now;
  }
  function sanitiseImportedChats(raw) {
    if (!Array.isArray(raw)) return null;
    var out = [];
    raw.slice(0, 200).forEach(function (c) {
      if (!c || !Array.isArray(c.messages)) return;
      var msgs = [];
      c.messages.slice(0, 500).forEach(function (m) {
        if (!m || (m.role !== "user" && m.role !== "assistant")) return;
        if (typeof m.content !== "string") return;
        if (!m.content && !(m.role === "assistant" && (m.task || m.artifacts))) return;
        var msg = { role: m.role, content: m.content.slice(0, 20000) };
        if (typeof m.id === "string" && m.id) msg.id = m.id.slice(0, 80);
        if (typeof m.createdAt === "number" && isFinite(m.createdAt) && m.createdAt > 0)
          msg.createdAt = m.createdAt;
        if (m.role === "assistant") {
          msg.status = "done";
          var bgId = typeof m.backgroundTaskId === "string"
            ? cleanTaskStr(m.backgroundTaskId, 120) : "";
          if (bgId) {
            msg.backgroundTaskId = bgId;
            msg.task = sanitizeServerTask(Object.assign({}, m.task || {}, { id: bgId }));
            if (!msg.task) { delete msg.task; delete msg.backgroundTaskId; }
          } else if (m.task) { msg.task = sanitizeTask(m.task); if (!msg.task) delete msg.task; }
          if (m.artifacts) {
            msg.artifacts = sanitizeArtifacts(m.artifacts, true);
            if (!msg.artifacts.length) delete msg.artifacts;
          }
        }
        if (Array.isArray(m.attachments)) {
          msg.attachments = m.attachments.slice(0, 3).filter(function (a) {
            return a && typeof a.name === "string";
          }).map(function (a) {
            return { name: a.name.slice(0, 200),
                     mimeType: typeof a.mimeType === "string" ? a.mimeType.slice(0, 100) : "" };
          });
          if (!msg.attachments.length) delete msg.attachments;
        }
        msgs.push(msg);
      });
      if (!msgs.length) return;
      out.push({
        id: typeof c.id === "string" && c.id ? c.id.slice(0, 64) : uid(),
        title: typeof c.title === "string" ? c.title.slice(0, 120) : "",
        createdAt: clampDate(c.createdAt),
        updatedAt: clampDate(c.updatedAt),
        messages: msgs
      });
    });
    return out;
  }
  function importData(file) {
    if (!file) return;
    if (generating) { dataNote(t("busyGenerating")); return; }
    if (file.size > 4 * 1024 * 1024) { dataNote(t("importFailed")); return; }
    file.text().then(function (raw) {
      var data;
      try { data = JSON.parse(raw); } catch (e) { dataNote(t("importFailed")); return; }
      if (!data || data.kind !== "alwakil-export" || data.version !== 1) {
        dataNote(t("importFailed")); return;
      }
      var incoming = sanitiseImportedChats(data.chats);
      if (!incoming || !incoming.length) { dataNote(t("importFailed")); return; }
      if (generating) { dataNote(t("busyGenerating")); return; }
      if (!window.confirm(t("confirmImport"))) return;
      if (generating) { dataNote(t("busyGenerating")); return; }
      var before = chats;
      var main = activeChat() || { id: MAIN_CHAT_ID, title: "", createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
      var seen = new Set(main.messages.map(function (m) {
        return m.id ? "id\u0000" + m.id : m.role + "\u0000" + m.content; }));
      var mergedMessages = main.messages.slice();
      incoming.slice().sort(function (a, b) { return a.createdAt - b.createdAt; }).forEach(function (c) {
        c.messages.forEach(function (m) {
          var key = m.id ? "id\u0000" + m.id : m.role + "\u0000" + m.content;
          if (!seen.has(key)) { seen.add(key); mergedMessages.push(m); }
        });
      });
      var merged = [{ id: MAIN_CHAT_ID, title: "", createdAt: main.createdAt, updatedAt: Date.now(), messages: mergedMessages }];
      /* Atomic: only commit if the whole merged set fits in storage. */
      if (!saveJSON(CHATS_KEY, merged)) {
        saveJSON(CHATS_KEY, before);
        dataNote(t("importFailed"));
        return;
      }
      chats = merged;
      /* Restore non-sensitive prefs only if present + valid; never identity. */
      if (data.prefs && typeof data.prefs === "object") {
        if (typeof data.prefs.memoryName === "string" && !prefs.memoryName)
          prefs.memoryName = data.prefs.memoryName.slice(0, 60);
        if (["concise","detailed","friendly","formal"].indexOf(data.prefs.memoryStyle) !== -1
            && !prefs.memoryStyle)
          prefs.memoryStyle = data.prefs.memoryStyle;
        if (typeof data.prefs.companionName === "string" && !prefs.companionName) prefs.companionName = data.prefs.companionName.slice(0, 40);
        if(["female","male","neutral"].indexOf(data.prefs.addressing)!==-1&&!prefs.addressing)prefs.addressing=data.prefs.addressing;
        if(prefs.companionName)prefs.identityDone=true;
        if (Array.isArray(data.prefs.memories)) data.prefs.memories.slice(0, 50).forEach(function (m) {
          if (m && typeof m.text === "string") addMemory(m.text);
        });
        els.memoryName.value = prefs.memoryName;
        els.memoryStyle.value = prefs.memoryStyle;
      }
      if (Array.isArray(data.tasks)) {
        var byId = {};
        taskHistory.forEach(function (e) { byId[e.id] = e; });
        data.tasks.slice(0, MAX_TASK_HISTORY).forEach(function (rawEntry) {
          var entry = sanitizeTaskEntry(rawEntry);
          if (entry && (!byId[entry.id] || entry.updatedAt > byId[entry.id].updatedAt))
            byId[entry.id] = entry;
        });
        taskHistory = Object.keys(byId).map(function (k) { return byId[k]; })
          .sort(function (a, b) { return b.updatedAt - a.updatedAt; })
          .slice(0, MAX_TASK_HISTORY);
        saveTaskHistory();
      }
      saveChats(); savePrefs(); renderCompanion(); renderMemories(); renderTaskHistory(); renderMessages(); renderProfile();
      dataNote(t("importDone"));
    }, function () { dataNote(t("importFailed")); });
  }
  if (els.exportBtn) els.exportBtn.addEventListener("click", exportData);
  if (els.importBtn) els.importBtn.addEventListener("click", function () { els.importInput.click(); });
  if (els.importInput) els.importInput.addEventListener("change", function () {
    importData(els.importInput.files && els.importInput.files[0]);
    els.importInput.value = "";
  });
  if (els.clearAllBtn) els.clearAllBtn.addEventListener("click", function () {
    if (generating) { dataNote(t("busyGenerating")); return; }
    if (!window.confirm(t("confirmClearAll"))) return;
    prefs.memories.forEach(function (m) {
      if (m.serverId) syncMemoryDelete(m.serverId, true);
    });
    [CHATS_KEY, USAGE_KEY, PREFS_KEY, GUEST_KEY, TASKS_KEY, MEMORY_TOMBSTONES_KEY, "alwakil_server_tasks_v1", CLEARED_TASKS_KEY, COMPOSER_DRAFT_KEY].forEach(function (k) {
      try { localStorage.removeItem(k); } catch (e) { /* storage unavailable */ }
    });
    window.location.reload();
  });

  /* Server-data deletion + feedback (/api/account). Both need the
     signed session bound to this guest; apiJson starts one (with
     Turnstile when configured) and retries once on session_required.
     Deletion clears the local mirrors of server state only on a
     confirmed complete response; chats/preferences on this device
     are untouched, as the Settings copy says. */
  function accountNote(el, msg) { if (el) el.textContent = msg; }
  if (els.deleteServerBtn) els.deleteServerBtn.addEventListener("click", function () {
    if (!window.confirm(t("confirmDeleteServer"))) return;
    els.deleteServerBtn.disabled = true;
    accountNote(els.serverDataNote, "");
    apiJson("/api/account", { method: "POST", timeoutMs: 60000,
      body: { action: "delete", confirm: "DELETE", guestId: guest.id } })
      .then(function (data) {
        var total = data && typeof data.total === "number" ? data.total : 0;
        if (data && data.complete) {
          prefs.memories = []; savePrefs(); renderMemories();
          serverTasks = []; cacheServerTasks(); renderServerTasks(true);
          try { localStorage.removeItem("fateen_session_exp_v1"); } catch (e) { /* ignore */ }
          accountNote(els.serverDataNote, t("deleteServerDone") + " (" + total + ")");
        } else {
          accountNote(els.serverDataNote, t("deleteServerPartial") + " (" + total + ")");
        }
      }, function (err) {
        accountNote(els.serverDataNote,
          err && err.status === 207 ? t("deleteServerPartial") : t("deleteServerFailed"));
      })
      .then(function () { els.deleteServerBtn.disabled = false; });
  });
  if (els.feedbackBtn) els.feedbackBtn.addEventListener("click", function () {
    var message = els.feedbackInput ? els.feedbackInput.value.trim() : "";
    if (message.length < 3) { accountNote(els.feedbackNote, t("feedbackTooShort")); return; }
    els.feedbackBtn.disabled = true;
    accountNote(els.feedbackNote, "");
    apiJson("/api/account", { method: "POST",
      body: { action: "feedback", message: message, lang: prefs.lang, guestId: guest.id } })
      .then(function () {
        if (els.feedbackInput) els.feedbackInput.value = "";
        accountNote(els.feedbackNote, t("feedbackDone"));
      }, function (err) {
        accountNote(els.feedbackNote, apiErrorMessage(err, "feedbackFailed"));
      })
      .then(function () { els.feedbackBtn.disabled = false; });
  });

  /* ---------------- offline indicator ---------------- */
  function renderOnline() {
    if (els.offlineBanner) els.offlineBanner.hidden = navigator.onLine !== false;
  }
  window.addEventListener("offline", renderOnline);
  window.addEventListener("online", function () {
    renderOnline();
    els.liveStatus.textContent = t("onlineBack");
    loadServerMemories();
    fetchServerTasks(); /* recover task state on reconnect, panel or not */
  });

  /* ---------------- PWA install prompt ---------------- */
  var deferredInstall = null;
  function isStandalone() {
    return window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true;
  }
  function renderInstall() {
    var standalone = isStandalone();
    renderSmartBanner(standalone);
    if (!els.installBtn) return;
    if (standalone) {
      els.installBtn.hidden = true;
      if (els.installStatus) els.installStatus.textContent = t("installed");
      return;
    }
    if (deferredInstall) {
      els.installBtn.hidden = false;
      if (els.installStatus) els.installStatus.textContent = t("installAvailable");
      return;
    }
    /* iOS Safari has no beforeinstallprompt: show honest manual steps. */
    var ua = navigator.userAgent || "";
    var isIos = /iphone|ipad|ipod/i.test(ua) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (els.installStatus) els.installStatus.textContent =
      isIos ? t("installIos") : t("installManual");
    els.installBtn.hidden = true;
  }
  var installAccepted = false;
  function promptInstall() {
    if (!deferredInstall) return;
    var choice;
    try { deferredInstall.prompt(); choice = deferredInstall.userChoice; }
    catch (e) { deferredInstall = null; renderInstall(); return; }
    Promise.resolve(choice).then(function (res) {
      if (res && res.outcome === "accepted") installAccepted = true;
      deferredInstall = null;
      renderInstall();
    }).catch(function () { deferredInstall = null; renderInstall(); });
  }
  /* Top smart banner (Muse-style): device-aware subtitle, pill
     triggers the real install prompt when offered, honest manual
     steps otherwise. Dismissal remembered; hidden once installed. */
  function installDevice() {
    var ua = navigator.userAgent || "";
    if (/android/i.test(ua)) return "android";
    if (/iphone|ipad|ipod/i.test(ua) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) return "ios";
    return "desktop";
  }
  function renderSmartBanner(standalone) {
    if (!els.smartBanner) return;
    var show = !standalone && !installAccepted && !prefs.installBannerDismissed;
    els.smartBanner.hidden = !show;
    if (!show) { if (els.smartBannerHelp) els.smartBannerHelp.hidden = true; return; }
    var dev = installDevice();
    if (els.smartBannerSub) els.smartBannerSub.textContent =
      t(dev === "android" ? "downloadSubAndroid" : dev === "ios" ? "downloadSubIos" : "downloadSubDesktop");
    if (els.smartBannerHelp && !els.smartBannerHelp.hidden)
      els.smartBannerHelp.textContent =
        t(dev === "android" ? "downloadAndroid" : dev === "ios" ? "downloadIos" : "downloadDesktop");
  }
  if (els.smartBannerClose) els.smartBannerClose.addEventListener("click", function () {
    prefs.installBannerDismissed = true; savePrefs(); renderInstall();
  });
  if (els.smartBannerBtn) els.smartBannerBtn.addEventListener("click", function () {
    if (deferredInstall) { promptInstall(); return; }
    if (els.smartBannerHelp) {
      var dev = installDevice();
      els.smartBannerHelp.textContent =
        t(dev === "android" ? "downloadAndroid" : dev === "ios" ? "downloadIos" : "downloadDesktop");
      els.smartBannerHelp.hidden = !els.smartBannerHelp.hidden;
      els.smartBannerBtn.setAttribute("aria-expanded", els.smartBannerHelp.hidden ? "false" : "true");
    }
  });
  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault();
    deferredInstall = e;
    renderInstall();
  });
  window.addEventListener("appinstalled", function () {
    deferredInstall = null;
    renderInstall();
  });
  if (els.installBtn) els.installBtn.addEventListener("click", promptInstall);

  /* ---------------- service worker + update banner ---------------- */
  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    if (location.protocol !== "https:" && location.hostname !== "localhost") return;
    navigator.serviceWorker.register("/sw.js").then(function (reg) {
      function watch(worker) {
        if (!worker) return;
        worker.addEventListener("statechange", function () {
          if (worker.state === "installed" && navigator.serviceWorker.controller) {
            if (els.updateBanner) els.updateBanner.hidden = false;
          }
        });
      }
      watch(reg.installing);
      reg.addEventListener("updatefound", function () { watch(reg.installing); });
      if (els.updateBtn) els.updateBtn.addEventListener("click", function () {
        var waiting = reg.waiting || reg.installing;
        if (waiting) waiting.postMessage({ type: "SKIP_WAITING" });
        /* controllerchange reloads once the new worker takes over. */
      });
    }).catch(function () { /* SW is progressive enhancement; app works without it */ });
    var hadController = !!navigator.serviceWorker.controller;
    var reloaded = false;
    navigator.serviceWorker.addEventListener("controllerchange", function () {
      if (!hadController || reloaded) return;  /* first install: no reload */
      reloaded = true;
      window.location.reload();
    });
  }
  if (els.updateDismiss) els.updateDismiss.addEventListener("click", function () {
    els.updateBanner.hidden = true;
  });

  /* ---------------- error boundary ---------------- */
  var errorShown = false;
  function showAppError() {
    if (errorShown || !els.errorBanner) return;
    errorShown = true;
    els.errorBanner.hidden = false;
  }
  window.addEventListener("error", function (e) {
    /* Ignore resource load errors (img/script) — only real JS errors. */
    if (e && e.message) showAppError();
  });
  window.addEventListener("unhandledrejection", function () { showAppError(); });
  if (els.errorReload) els.errorReload.addEventListener("click", function () {
    window.location.reload();
  });
  if (els.errorDismiss) els.errorDismiss.addEventListener("click", function () {
    els.errorBanner.hidden = true;
  });

  /* Manifest shortcut /?new=1 opens a fresh chat. */
  var welcomePreview = false;
  try {
    var bootParams = new URLSearchParams(location.search);
    /* ?new=1 legacy shortcut: one main chat only, so it just opens it. */
    welcomePreview = bootParams.get("welcome") === "1";
    if (bootParams.has("new") || bootParams.has("welcome")) {
      bootParams.delete("new"); bootParams.delete("welcome");
      var bootQuery = bootParams.toString();
      history.replaceState(null, "", location.pathname + (bootQuery ? "?" + bootQuery : "") + location.hash);
    }
  } catch (e) { /* URL parsing unavailable */ }


  /* ---------------- Fteen first-time experience ----------------
     Welcome (guest CTA goes straight to chat; Google/email are
     demoted, honestly coming-soon until Supabase Auth exists;
     personalization stays available in Settings) -> workspace. Only a completed onboarding (guest
     completion or a future registered account) goes straight to the
     workspace: existing chats alone never skip the landing, so a new
     visitor — including the owner on a fresh device — always sees the
     introduction first. ?welcome=1 and Settings replay preview it.
     Internal storage keys keep their alwakil_* names to preserve data. */
  function clearAuthFields() {
    document.querySelectorAll(".ftue-auth-form input, .landing-auth-form input").forEach(function (el) { el.value = ""; });
  }
  function showAuthSoon(statusId) {
    clearAuthFields();
    var status = $(statusId);
    if (status) { status.hidden = false; status.textContent = t("ftueAuthStatus"); }
  }
  function ftueScreen(name) {
    ftueScreenName = name || "welcome";
    if (topNav() && topNav().kind === "ftue")
      replaceNav({ kind: "ftue", screen: ftueScreenName });
    clearAuthFields();
    document.querySelectorAll("[data-ftue-screen]").forEach(function (el) {
      el.hidden = el.getAttribute("data-ftue-screen") !== name;
    });
    if (els.ftue) els.ftue.scrollTop = 0;
    var first = document.querySelector('[data-ftue-screen="' + name + '"] button:not(:disabled), [data-ftue-screen="' + name + '"] input');
    if (first && finePointer()) first.focus();
  }
  function scrollLandingTo(id) {
    var target = $(id);
    if (!target || !els.ftue) return;
    var reduce = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
    els.ftue.scrollTo({ top: Math.max(0, target.offsetTop - 76), behavior: reduce ? "auto" : "smooth" });
  }
  function showFtue(screen) {
    if (!els.ftue) return;
    if (!document.body.classList.contains("ftue-open")) {
      ftueOverApp = !!prefs.onboardingDone;
      if (!(topNav() && topNav().kind === "ftue"))
        pushNav({ kind: "ftue", screen: screen || "welcome" });
    }
    els.ftue.hidden = false;
    els.ftue.scrollTop = 0;
    document.body.classList.add("ftue-open");
    syncModalInert();
    [els.ftueLegalText, els.landingLegalText].forEach(function (el) { if (el) el.hidden = true; });
    document.querySelectorAll(".landing-login").forEach(function (el) { el.open = false; });
    document.querySelectorAll(".ftue-auth-status").forEach(function (el) { el.hidden = true; });
    if (els.ftueReturnBtn) els.ftueReturnBtn.hidden = !prefs.onboardingDone;
    if (els.ftueName) els.ftueName.value = prefs.memoryName || "";
    if (els.ftueLang) els.ftueLang.value = prefs.lang;
    if (els.ftueStyle) els.ftueStyle.value = prefs.memoryStyle || "";
    ftueScreen(screen || "welcome");
  }
  function finishFtue(opts) {
    opts = opts || {};
    prefs.onboardingDone = true;
    savePrefs();
    if (els.ftue) els.ftue.hidden = true;
    document.body.classList.remove("ftue-open");
    document.documentElement.classList.remove("ftue-pending");
    if (topNav() && topNav().kind === "ftue") {
      if (ftueOverApp && !opts.fromPop) consumeNav(1);
      else if (!ftueOverApp) {
        /* First run: turn the FTUE entry into the app base so Back
           never returns to onboarding. */
        navStack.pop();
        try { history.replaceState({ fateenNav: { kind: "base" } }, ""); }
        catch (e) {}
      }
    }
    syncModalInert();
    setView("chat", { fromPop: true });
    renderCompanion(); renderMessages({ scroll: "bottom" });
    scrollToBottom();
  }
  var identityDraft={addressing:"",name:""};
  function renderIdentitySetup(){
    identityDraft={addressing:"",name:""};
    var finish=$("ftueFinishBtn"); if(finish)finish.disabled=true;
    var block=$("identityNameBlock"); if(block)block.hidden=true;
    document.querySelectorAll("#addressingChoices [data-addressing]").forEach(function(btn){
      btn.classList.remove("is-selected");btn.setAttribute("aria-checked","false");
      btn.onclick=function(){
        identityDraft.addressing=btn.getAttribute("data-addressing");identityDraft.name="";
        document.querySelectorAll("#addressingChoices [data-addressing]").forEach(function(x){x.classList.toggle("is-selected",x===btn);x.setAttribute("aria-checked",x===btn?"true":"false");});
        var names=$("identityNames");names.textContent="";
        pickAgentNames(identityDraft.addressing).forEach(function(name){
          var nb=document.createElement("button");nb.type="button";nb.setAttribute("role","radio");nb.setAttribute("aria-checked","false");nb.textContent=name;
          nb.addEventListener("click",function(){identityDraft.name=name;names.querySelectorAll("button").forEach(function(x){x.classList.toggle("is-selected",x===nb);x.setAttribute("aria-checked",x===nb?"true":"false");});if(finish)finish.disabled=false;});
          names.appendChild(nb);
        });
        if(block)block.hidden=false;
      };
    });
  }
  function startIdentityOrFinish(){
    if(prefs.identityDone){finishFtue();return;}
    ftueScreen("personal");renderIdentitySetup();
  }
  function bindFtue() {
    if (!els.ftue) return;
    var on = function (id, fn) { var el = $(id); if (el) el.addEventListener("click", fn); };
    on("ftueStartBtn", startIdentityOrFinish);
    on("landingGuestBtn", startIdentityOrFinish);
    on("landingGoogleBtn", function () { showAuthSoon("landingAuthStatus"); });
    on("ftueGoogleBtn", function () { showAuthSoon("ftueAuthStatus"); });
    [["ftueAuthForm", "ftueAuthStatus"], ["landingAuthForm", "landingAuthStatus"]].forEach(function (pair) {
      var form = $(pair[0]);
      if (form) form.addEventListener("submit", function (e) { e.preventDefault(); showAuthSoon(pair[1]); });
    });
    window.addEventListener("pagehide", clearAuthFields);
    window.addEventListener("pageshow", function (e) { if (e.persisted) clearAuthFields(); });
    on("ftueReturnBtn", finishFtue);
    on("ftueDiscoverBtn", function () { scrollLandingTo("landingDiscover"); });
    on("ftueGuestBtn", startIdentityOrFinish);
    on("ftueSkipBtn", function(){
      /* Explicit skip = neutral addressing, no invented agent name. */
      if(!prefs.identityDone){prefs.addressing="neutral";prefs.identityDone=true;prefs.chatIntroDone=true;savePrefs();}
      finishFtue();
    });
    on("ftueFinishBtn", function () {
      if(!identityDraft.addressing||!identityDraft.name)return;
      if (els.ftueName) prefs.memoryName = els.ftueName.value.trim().slice(0, 60);
      prefs.addressing=identityDraft.addressing;
      prefs.companionName=identityDraft.name;
      prefs.identityDone=true;prefs.chatIntroDone=true;
      els.memoryName.value = prefs.memoryName;
      savePrefs(); renderProfile(); renderCompanion();
      finishFtue();
    });
    on("ftueLangToggle", function () { setLang(prefs.lang === "ar" ? "en" : "ar"); });
    /* Privacy/Terms are plain links to /privacy.html and /terms.html. */
    if (els.replayIntroBtn) els.replayIntroBtn.addEventListener("click", function () {
      closePanels(true);
      closeSidebar();
      showFtue("welcome");
    });
    document.querySelectorAll("[data-ftue-back]").forEach(function (btn) {
      btn.addEventListener("click", function () { ftueScreen(btn.getAttribute("data-ftue-back")); });
    });
    if (els.ftueLang) els.ftueLang.addEventListener("change", function () { setLang(els.ftueLang.value); });
    if (els.logoutGuestBtn) els.logoutGuestBtn.addEventListener("click", function () {
      prefs.onboardingDone = false;
      savePrefs();
      closePanels(true);
      closeSidebar();
      showFtue("welcome");
    });
  }

  window.FATEEN_APP = {
    apiJson: apiJson,
    ensureBoundSession: function () {
      if (sessionVerifiedThisLoad && sessionStampValid()) return Promise.resolve();
      return loadAppConfig(false).then(function (cfg) {
        if (cfg && cfg.turnstileSiteKey && sessionStampValid()) return;
        return ensureSession(true);
      });
    },
    guestId: function () { return guest.id; },
    prefs: function () { return prefs; },
    savePrefs: savePrefs,
    setView: setView,
    t: t
  };

  /* ---------------- init ---------------- */
  els.memoryName.value = prefs.memoryName;
  els.memoryStyle.value = prefs.memoryStyle;
  applyTheme();
  syncBackgroundTasksToConversation({ skipRender: true }); /* cache restore */
  applyI18n();
  restoreComposerDraft();
  autoResize(); updateSendState();
  /* Re-entering the app lands on the latest message, not the start of
     the conversation. Re-pin once webfonts arrive (height changes),
     on BFCache restore, and after a longer absence in the background;
     brief interruptions (file picker, permission prompt) keep position. */
  if (activeChat()) scrollToBottom();
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () {
      if (stickToBottom && currentView === "chat") scrollToBottom();
    });
  }
  window.addEventListener("pageshow", function () {
    if (currentView === "chat" && activeChat()) scrollToBottom();
  });
  var hiddenAt = 0;
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt > 30000) {
      fetchServerTasks(); resetServerTaskPollDelay(); /* refresh after absence */
      if (currentView === "chat" && activeChat()) scrollToBottom();
    }
    hiddenAt = 0;
  });
  loadServerMemories();
  startServerTaskPolling(); /* fetch + 5s→30s backoff poll while nonterminal, panel or not */
  bindFtue();
  /* First-time (no completed onboarding) always lands on the intro,
     even if local chats exist. Returning completed users and future
     registered accounts go straight to the workspace. */
  if (welcomePreview || !prefs.onboardingDone) showFtue("welcome");
  renderOnline();
  renderInstall();
  registerServiceWorker();
  loadAppConfig(false); /* bot-protection flags; harmless no-op when off */
  setTimeout(fetchBilling, 600); /* after account-sync restores session */
})();
