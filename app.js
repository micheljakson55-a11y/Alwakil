/* FATEEN frontend — vanilla JS, no build step, no API keys in the browser.
   Backend contract: POST /api/chat {messages, model, attachments, memory}
   Response: SSE (data: {"text":"<delta>"} … data: [DONE], or {"error":…})
             or JSON fallback {text} / {error}. */
(function () {
  "use strict";

  var DAILY_LIMIT = 50;                 // local daily message limit (configurable)
  var MAX_ATTACHMENTS = 3;
  var MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024; // 4MB each
  var CHATS_KEY = "alwakil_chats_v1";
  var USAGE_KEY = "alwakil_usage_v1";
  var PREFS_KEY = "alwakil_prefs_v1";
  var GUEST_KEY = "alwakil_guest_v1";
  var ALLOWED_MODELS = ["gemini-flash-lite-latest", "gemini-2.5-flash"];
  var I18N = window.ALWAKIL_I18N || { ar: {}, en: {} };

  var $ = function (id) { return document.getElementById(id); };
  var els = {};
  ["sidebar","scrim","menuBtn","sidebarClose","brandHome","companionSelect","chatIntro","memoryList","memoryAddInput","memoryAddBtn",
   "usageMini","chatTitle","settingsModelSelect","themeToggle","langToggle",
   "chatScroll","emptyState","suggestions","messages","liveStatus","notice","attachPreview",
   "composerForm","composerInput","attachBtn","fileInput","sendBtn","stopBtn","micBtn","toolGrid",
   "themeSelect","langSelect","memoryName","memoryStyle","savedNote","usageBox","planLimit",
   "clearMemoryBtn","clearChatsBtn","exportBtn","importBtn","importInput","clearAllBtn",
   "dataNote","installBtn","installDesc","smartBanner","smartBannerClose","smartBannerSub","smartBannerBtn","smartBannerHelp","offlineBanner","updateBanner","updateBtn",
   "updateDismiss","errorBanner","errorReload","errorDismiss","profileName","profileAvatar",
   "sidebarProfileName","sidebarAvatar","guestId","guestSince","composerWrap","bottomNav","ideasView","goalsView","skipLink","viewAnnouncer","navChatBtn","ftue","ftueName","ftueLang","ftueStyle","ftueLegalText","logoutGuestBtn","replayIntroBtn","landingLegalText","ftueReturnBtn"].forEach(function (id) { els[id] = $(id); });

  /* ---------------- app shell height (keyboard-safe) ----------------
     The page never scrolls; only the messages area does. Track the visual
     viewport so the fixed shell (and composer) shrink above the on-screen
     keyboard on iOS/Android instead of being pushed off or leaving a long
     empty scroll region behind. */
  (function trackViewport() {
    var root = document.documentElement;
    function apply() {
      var vv = window.visualViewport;
      var h = vv ? vv.height : window.innerHeight;
      var top = vv ? vv.offsetTop : 0;
      if (h > 0) root.style.setProperty("--app-h", Math.round(h) + "px");
      root.style.setProperty("--app-top", Math.round(top) + "px");
      /* Keyboard/rotation/resize changes the visible height: a user who
         was pinned to the latest message stays pinned above the keyboard.
         (stickToBottom/currentView are declared below; both are falsy on
         the very first apply() call, so this is a no-op then.) */
      if (typeof stickToBottom !== "undefined" && stickToBottom &&
          typeof currentView !== "undefined" && currentView === "chat") {
        scrollToBottom();
      }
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
  function saveJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (e) { return false; }
  }

  var prefs = loadJSON(PREFS_KEY, {});
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) prefs = {};
  if (prefs.lang !== "en" && prefs.lang !== "ar") prefs.lang = "ar";
  if (prefs.theme !== "light" && prefs.theme !== "dark") {
    prefs.theme = window.matchMedia && matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  if (ALLOWED_MODELS.indexOf(prefs.model) === -1) prefs.model = ALLOWED_MODELS[0];
  prefs.memoryName = typeof prefs.memoryName === "string" ? prefs.memoryName : "";
  prefs.onboardingDone = prefs.onboardingDone === true;
  prefs.installBannerDismissed = prefs.installBannerDismissed === true;
  prefs.memoryStyle = typeof prefs.memoryStyle === "string" ? prefs.memoryStyle : "";
  /* Companion names offered to a new user inside the one main chat.
     OWNER: replace these three names here only — everything else
     (onboarding choices, Settings, stored value) follows this list. */
  var COMPANION_NAME_OPTIONS = [
    { id: "mars", ar: "مارس", en: "Mars" },
    { id: "larry", ar: "لاري", en: "Larry" },
    { id: "jali", ar: "جالي", en: "Jali" }
  ];
  delete prefs.persona; /* legacy selectable personalities removed: only فطين */
  prefs.companionName = typeof prefs.companionName === "string" ? prefs.companionName.slice(0, 40) : "";
  prefs.chatIntroDone = prefs.chatIntroDone === true;
  prefs.chatIntroStep = prefs.chatIntroStep === "choose" ? "choose" : "name";
  prefs.memories = Array.isArray(prefs.memories) ? prefs.memories.filter(function (m) {
    return m && typeof m.text === "string" && m.text.trim();
  }).slice(0, 50).map(function (m) {
    return { id: typeof m.id === "string" && m.id ? m.id : "mem-" + Math.random().toString(36).slice(2, 9),
      text: m.text.trim().slice(0, 160), createdAt: typeof m.createdAt === "number" ? m.createdAt : Date.now() };
  }) : [];

  /* Guest identity: stable anonymous id on this device only. It is NOT an
     account and never leaves the device; when Supabase Auth lands, this id
     is the migration key for claiming local chats into the account. */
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
      if (m.status === "streaming") m.status = m.content ? "stopped" : "error";
      if (m.attachments && !Array.isArray(m.attachments)) delete m.attachments;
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
  function saveChats() { saveJSON(CHATS_KEY, chats); }
  function activeChat() {
    for (var i = 0; i < chats.length; i++) if (chats[i].id === activeChatId) return chats[i];
    return null;
  }
  saveJSON(CHATS_KEY, chats); /* persist one-main-chat migration */
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 9); }

  /* ---------------- usage (local daily counter) ---------------- */
  function todayKey() {
    var d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function getUsage() {
    var u = loadJSON(USAGE_KEY, null);
    if (!u || u.date !== todayKey() || typeof u.count !== "number") {
      u = { date: todayKey(), count: 0 };
      saveJSON(USAGE_KEY, u);
    }
    return u;
  }
  function incrementUsage() {
    var u = getUsage(); u.count += 1; saveJSON(USAGE_KEY, u); renderUsage(); return u;
  }
  function renderUsage() {
    var u = getUsage();
    var pct = Math.min(100, Math.round((u.count / DAILY_LIMIT) * 100));
    var label = t("usage") + ": " + u.count + " " + t("usageOf") + " " + DAILY_LIMIT + " " + t("usageMessages");
    els.usageMini.textContent = "";
    var span = document.createElement("span"); span.textContent = label;
    var bar = document.createElement("div"); bar.className = "usage-bar"; bar.setAttribute("aria-hidden", "true");
    var fill = document.createElement("i"); fill.style.width = pct + "%"; bar.appendChild(fill);
    els.usageMini.append(span, bar);
    els.usageBox.textContent = "";
    var strong = document.createElement("strong"); strong.textContent = label;
    var bar2 = bar.cloneNode(true);
    var limit = document.createElement("div");
    limit.style.marginTop = "8px"; limit.style.color = "var(--muted)"; limit.style.fontSize = "13.5px";
    limit.textContent = t("dailyLimit") + ": " + DAILY_LIMIT + " " + t("usageMessages");
    els.usageBox.append(strong, bar2, limit);
    els.planLimit.textContent = t("dailyLimit") + ": " + DAILY_LIMIT + " " + t("usageMessages");
  }

  /* ---------------- i18n / theme ---------------- */
  function applyI18n() {
    document.documentElement.lang = prefs.lang;
    document.documentElement.dir = prefs.lang === "ar" ? "rtl" : "ltr";
    document.title = prefs.lang === "ar" ? "فطين | FATEEN" : "FATEEN | فطين";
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
    renderTools();
    renderCompanion(); renderMemories();
    renderMessages();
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
    if (els.guestId) els.guestId.textContent = guest.id;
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
    els.themeSelect.value = prefs.theme;
    document.querySelectorAll('meta[name="theme-color"]').forEach(function (m) {
      m.removeAttribute("media");
      m.setAttribute("content", prefs.theme === "dark" ? "#000000" : "#fafafa");
    });
  }
  function setLang(lang) { stopDictation(); prefs.lang = lang === "en" ? "en" : "ar"; savePrefs(); applyI18n(); }
  function setTheme(theme) { prefs.theme = theme === "light" ? "light" : "dark"; savePrefs(); applyTheme(); }
  function setModel(model) {
    if (ALLOWED_MODELS.indexOf(model) === -1) model = ALLOWED_MODELS[0];
    prefs.model = model; savePrefs();
    els.settingsModelSelect.value = model;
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
        var label = escapeHtml((lang || "").trim().slice(0, 30)) || "code";
        blocks.push('<div class="code-block"><div class="code-head"><span>' + label + "</span>" +
          '<button type="button" class="code-copy" data-copy-code="' + id + '" aria-label="' +
          escapeHtml(t("copyCode")) + '">' + ICON_COPY + "<span>" + escapeHtml(t("copy")) + "</span></button></div>" +
          "<pre><code>" + escapeHtml(codeStore[id]) + "</code></pre></div>");
        return "\n\u0000" + (blocks.length - 1) + "\u0000\n";
      });
    var lines = text.split("\n"), html = [], para = [], list = null, quoteLines = [];
    function flushPara(){ if(para.length){ html.push("<p>"+para.map(function(l){return renderInline(escapeHtml(l));}).join("<br>")+"</p>"); para=[]; } }
    function flushList(){ if(list){ html.push("<"+list.type+">"+list.items.map(function(i){return "<li>"+renderInline(escapeHtml(i))+"</li>";}).join("")+"</"+list.type+">"); list=null; } }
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
      var ul = line.match(/^\s*[-*•]\s+(.*)$/), ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
      if (ul || ol) { flushPara(); var type=ul?"ul":"ol";
        if (!list || list.type!==type){ flushList(); list={type:type,items:[]}; }
        list.items.push((ul||ol)[1]); continue; }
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
  function renderCompanion() {
    if (els.companionSelect) {
      els.companionSelect.textContent = "";
      var def = document.createElement("option"); def.value = ""; def.textContent = t("appName");
      els.companionSelect.appendChild(def);
      COMPANION_NAME_OPTIONS.forEach(function (opt) {
        var o = document.createElement("option"); o.value = companionOptionName(opt);
        o.textContent = companionOptionName(opt); els.companionSelect.appendChild(o);
      });
      if (prefs.companionName && ![].some.call(els.companionSelect.options, function(o){return o.value===prefs.companionName;})) {
        var cur = document.createElement("option"); cur.value = prefs.companionName; cur.textContent = prefs.companionName;
        els.companionSelect.appendChild(cur);
      }
      els.companionSelect.value = prefs.companionName;
    }
    /* Brand stays فطين always; companion name lives in chat/topbar/thinking. */
    document.querySelectorAll(".brand-text strong").forEach(function (el) { el.textContent = t("appName"); });
    renderChatIntro();
  }
  function chatIntroNeeded() {
    var chat = activeChat();
    return !prefs.chatIntroDone && !(chat && chat.messages.length);
  }
  function finishChatIntro(greet) {
    prefs.chatIntroDone = true; savePrefs(); renderChatIntro(); updateSendState();
    if (greet) {
      var chat = activeChat();
      var hello = (prefs.memoryName ? prefs.memoryName + "، " : "") + t("introGreeting");
      if (prefs.lang === "en" && prefs.memoryName) hello = prefs.memoryName + ", " + t("introGreeting");
      chat.messages.push({ role: "assistant", content: hello, status: "done" });
      chat.updatedAt = Date.now(); saveChats(); renderMessages({ scroll: "bottom" });
    }
  }
  function renderChatIntro() {
    if (!els.chatIntro) return;
    var needed = chatIntroNeeded();
    els.chatIntro.hidden = !needed;
    if (els.suggestions) els.suggestions.hidden = needed;
    if (!needed) { els.chatIntro.textContent = ""; return; }
    els.chatIntro.textContent = "";
    var img = document.createElement("img"); img.src = "/character.png"; img.alt = ""; img.width = 54; img.height = 57;
    var h = document.createElement("h3");
    var desc = document.createElement("p");
    els.chatIntro.append(img, h, desc);
    if (prefs.chatIntroStep !== "choose") {
      h.textContent = t("introAskNameTitle"); desc.textContent = t("introAskName");
      var row = document.createElement("div"); row.className = "chat-intro-row";
      var input = document.createElement("input"); input.className = "input"; input.type = "text";
      input.maxLength = 60; input.autocomplete = "name"; input.placeholder = t("introNamePlaceholder");
      input.value = prefs.memoryName || ""; input.setAttribute("aria-label", t("introAskName"));
      var btn = document.createElement("button"); btn.type = "button"; btn.className = "btn btn-primary";
      btn.textContent = t("introContinue");
      var go = function () {
        prefs.memoryName = input.value.trim().slice(0, 60);
        prefs.chatIntroStep = "choose"; savePrefs();
        if (els.memoryName) els.memoryName.value = prefs.memoryName;
        renderProfile(); renderChatIntro();
      };
      btn.addEventListener("click", go);
      input.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); go(); } });
      row.append(input, btn); els.chatIntro.appendChild(row);
    } else {
      h.textContent = t("introChooseTitle"); desc.textContent = t("introChooseDesc");
      var names = document.createElement("div"); names.className = "chat-intro-names";
      COMPANION_NAME_OPTIONS.forEach(function (opt) {
        var b = document.createElement("button"); b.type = "button";
        b.textContent = companionOptionName(opt);
        b.addEventListener("click", function () {
          prefs.companionName = companionOptionName(opt); savePrefs(); renderCompanion();
          finishChatIntro(true);
        });
        names.appendChild(b);
      });
      els.chatIntro.appendChild(names);
    }
    var skip = document.createElement("button"); skip.type = "button"; skip.className = "chat-intro-skip";
    skip.textContent = t("introSkip");
    skip.addEventListener("click", function () { finishChatIntro(false); });
    els.chatIntro.appendChild(skip);
  }
  function normMemory(v) { return String(v || "").toLowerCase().replace(/[\u064B-\u065F\u0640]/g, "").replace(/[إأآ]/g, "ا").replace(/\s+/g, " ").trim(); }
  function addMemory(text) {
    text = String(text || "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
    if (text.length < 3) return false;
    if (prefs.memories.some(function (m) { return normMemory(m.text) === normMemory(text); })) return false;
    prefs.memories.unshift({ id: uid(), text: text, createdAt: Date.now() });
    prefs.memories = prefs.memories.slice(0, 50);
    savePrefs(); renderMemories();
    return true;
  }
  function renderMemories() {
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
        mem.text = v; savePrefs();
        if (els.savedNote) els.savedNote.textContent = t("saved");
      });
      var del = document.createElement("button"); del.type = "button"; del.className = "icon-btn memory-del";
      del.setAttribute("aria-label", t("memoryDelete") + ": " + mem.text);
      del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      del.addEventListener("click", function () {
        prefs.memories = prefs.memories.filter(function (m) { return m.id !== mem.id; });
        savePrefs(); renderMemories();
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

  function buildMessage(chat, msg, idx) {
    var wrap = document.createElement("article");
    wrap.className = "msg msg-" + (msg.role === "user" ? "user" : "assistant");
    wrap.dataset.msgIndex = String(idx);

    var srRole = document.createElement("span"); srRole.className = "visually-hidden";
    srRole.textContent = t(msg.role === "assistant" ? "assistant" : "you");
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

    if (msg.role === "assistant" && msg.status === "streaming") {
      var head = document.createElement("div"); head.className = "thinking-head";
      var cimg = document.createElement("img"); cimg.src = "/character.png"; cimg.alt = ""; cimg.width = 30; cimg.height = 32;
      var cname = document.createElement("strong"); cname.textContent = companionName();
      var cstatus = document.createElement("span"); cstatus.className = "thinking-status";
      cstatus.textContent = t(msg.content ? "statusWriting" : "statusThinking");
      head.append(cimg, cname, cstatus); wrap.appendChild(head);
    }
    var body = document.createElement("div");
    body.className = "msg-body";
    body.dir = "auto";
    if (msg.role === "user") {
      body.textContent = msg.content;
    } else if (msg.status === "streaming" && !msg.content) {
      body.innerHTML = '<span class="typing" role="status" aria-label="' + escapeHtml(t("thinking")) + '">' +
        '<span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span></span>';
    } else if (msg.content) {
      body.classList.add("md");
      body.innerHTML = renderMarkdown(msg.content);
    }
    wrap.appendChild(body);

    if (msg.status === "stopped") {
      var note = document.createElement("div"); note.className = "msg-note"; note.textContent = t("stopped");
      wrap.appendChild(note);
    }
    if (msg.status === "error") {
      var err = document.createElement("div"); err.className = "msg-error"; err.setAttribute("role", "alert");
      var strong = document.createElement("strong"); strong.textContent = t("errorTitle");
      var p = document.createElement("span"); p.textContent = msg.errorMessage || t("errorGeneric");
      err.append(strong, p); wrap.appendChild(err);
    }

    if (msg.role === "assistant" && msg.status !== "streaming") {
      var actions = document.createElement("div"); actions.className = "msg-actions";
      if (msg.content) actions.appendChild(actionBtn(t("copy"), ICON_COPY, function (btn) {
        copyText(msg.content, btn);
      }));
      var isLast = idx === chat.messages.length - 1;
      if (isLast) {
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

  var SUGGESTION_ICONS = [
    "M9 18h6M10 21h4M12 3a6 6 0 0 1 3.5 10.9c-.7.5-1 1.2-1.2 2.1h-4.6c-.2-.9-.5-1.6-1.2-2.1A6 6 0 0 1 12 3z",
    "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z",
    "M8 6l-6 6 6 6M16 6l6 6-6 6",
    "M4 6h16M4 12h10M4 18h13"
  ];
  function renderSuggestions() {
    els.suggestions.textContent = "";
    ["suggestion1", "suggestion2", "suggestion3", "suggestion4"].forEach(function (key, i) {
      var b = document.createElement("button");
      b.type = "button"; b.className = "suggestion";
      var icon = document.createElement("span"); icon.className = "suggestion-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="' + SUGGESTION_ICONS[i] + '"/></svg>';
      var label = document.createElement("span"); label.className = "suggestion-label";
      label.textContent = t(key);
      var arrow = document.createElement("span"); arrow.className = "suggestion-arrow";
      arrow.setAttribute("aria-hidden", "true");
      arrow.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
      b.append(icon, label, arrow);
      b.addEventListener("click", function () { sendMessage(t(key), []); });
      els.suggestions.appendChild(b);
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
    { icon: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z", title: "toolSearch", desc: "toolSearchDesc", status: "soon" },
    { icon: "M12 3v3M5 21v-3a7 7 0 0 1 14 0v3M12 10a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", title: "toolAgents", desc: "toolAgentsDesc", status: "soon" }
  ];
  function renderTools() {
    els.toolGrid.textContent = "";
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
      els.toolGrid.appendChild(card);
    });
  }
  function useTool(action) {
    closePanels(); setView("chat");
    if (action === "image" || action === "file") {
      if (!els.composerInput.value.trim()) {
        els.composerInput.value = t(action === "image" ? "promptImage" : "promptFile");
        autoResize();
      }
      els.fileInput.click();
    } else if (action === "voice") {
      /* Dictation writes into the composer without focusing it, so the
         on-screen keyboard does not pop up over the mic flow. */
      startDictation();
    } else if (action === "writing" || action === "code") {
      els.composerInput.value = t(action === "writing" ? "promptWriting" : "promptCode");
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
  function handleFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    var errors = [];
    var queue = Promise.resolve();
    files.forEach(function (file) {
      queue = queue.then(function () {
        if (pendingAttachments.length >= MAX_ATTACHMENTS) { errors.push(t("attachTooMany")); return; }
        var mime = fileMime(file);
        if (!isSupported(mime)) { errors.push(t("attachBadType") + " " + file.name); return; }
        if (file.size > MAX_ATTACHMENT_BYTES) { errors.push(t("attachTooLarge") + " " + file.name); return; }
        return readFileAsBase64(file).then(function (data) {
          pendingAttachments.push({ name: file.name, mimeType: mime, data: data, size: file.size });
        }, function () { errors.push(t("attachReadError") + " " + file.name); });
      });
    });
    queue.then(function () {
      showNotice(errors.length ? Array.from(new Set(errors)).join(" ") : "");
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
    var parts = ["You are Fateen (فطين), the user's AI agent and companion. Focus on helping them think, plan, and get things done."];
    if (prefs.companionName) parts.push("Your companion name chosen by the user is " + prefs.companionName.replace(/[\u0000-\u001f]/g, " ") + "; use it naturally when introducing yourself, while Fateen remains the product/agent.");
    if (prefs.memories.length) parts.push("What you remember about the user (use naturally, never recite as a list unless asked): " +
      prefs.memories.slice(0, 20).map(function (m) { return m.text.replace(/[\u0000-\u001f]/g, " "); }).join("; ") + ".");
    if (prefs.memoryName.trim()) parts.push("The user's name is " + prefs.memoryName.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 60) + ".");
    var styles = {
      concise: "Reply concisely and directly.",
      detailed: "Reply in detail with examples.",
      friendly: "Reply in a friendly, simple tone.",
      formal: "Reply in a formal, professional tone."
    };
    if (styles[prefs.memoryStyle]) parts.push(styles[prefs.memoryStyle]);
    parts.push(prefs.lang === "ar" ? "Prefer replying in Arabic unless the user writes in another language."
                                  : "Prefer replying in English unless the user writes in another language.");
    return parts.join(" ");
  }

  var thinkingTimer = null, thinkingPhase = 0;
  function setGenerating(on) {
    generating = on;
    if (on) {
      stopDictation(); thinkingPhase = 0;
      clearInterval(thinkingTimer);
      thinkingTimer = setInterval(function () {
        thinkingPhase++;
        var chat = activeChat(), last = chat && chat.messages[chat.messages.length - 1];
        var key = last && last.content ? "statusWriting" : (thinkingPhase % 2 ? "statusAnalyzing" : "statusThinking");
        document.querySelectorAll(".thinking-status").forEach(function (el) { el.textContent = t(key); });
        if (els.liveStatus) els.liveStatus.textContent = companionName() + " " + t(key) + "…";
      }, 1600);
    } else { clearInterval(thinkingTimer); thinkingTimer = null; }
    updateSendState();
  }
  /* Composer has exactly three actions: + on one side, mic beside send
     on the other. Send stays visible (quiet/disabled when empty) so the
     layout never jumps; while generating it becomes the stop square. */
  function updateSendState() {
    var has = els.composerInput.value.trim().length > 0 || pendingAttachments.length > 0;
    els.stopBtn.hidden = !generating;
    els.sendBtn.hidden = generating;
    els.sendBtn.disabled = generating || !has || chatIntroNeeded();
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
        els.composerInput.value = dictateBase + sep + spoken;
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

  function sendMessage(text, attachments) {
    if (generating) return;
    text = String(text || "").trim();
    attachments = attachments || [];
    if (!text && attachments.length) {
      text = t(attachments.some(function (a) { return a.mimeType.indexOf("image/") === 0; }) ? "promptImage" : "promptFile");
    }
    if (!text) return;
    if (getUsage().count >= DAILY_LIMIT) { showNotice(t("limitReached")); return; }
    if (navigator.onLine === false) { showNotice(t("offline")); return; }
    showNotice("");
    extractMemories(text);
    var chat = ensureChat();
    chat.messages.push({
      role: "user", content: text,
      attachments: attachments.map(function (a) { return { name: a.name, mimeType: a.mimeType }; })
    });
    chat.updatedAt = Date.now();
    lastRequest = { chatId: chat.id, userContent: text, attachments: attachments.slice() };
    saveChats(); savePrefs(); renderHistory(); renderMessages({ scroll: "bottom" });
    performRequest(chat, attachments);
  }

  function regenerate() {
    if (generating) return;
    var chat = activeChat(); if (!chat) return;
    var last = chat.messages[chat.messages.length - 1];
    if (!last || last.role !== "assistant") return;
    var userMsg = chat.messages[chat.messages.length - 2];
    if (!userMsg || userMsg.role !== "user") return;
    if (getUsage().count >= DAILY_LIMIT) { showNotice(t("limitReached")); return; }
    if (navigator.onLine === false) { showNotice(t("offline")); return; }
    showNotice("");
    chat.messages.pop();
    var attachments = [];
    if (lastRequest && lastRequest.chatId === chat.id && lastRequest.userContent === userMsg.content) {
      attachments = lastRequest.attachments;
    } else if (userMsg.attachments && userMsg.attachments.length) {
      showNotice(t("attachmentsNotStored"));
    }
    saveChats(); renderMessages();
    performRequest(chat, attachments);
  }

  function performRequest(chat, attachments) {
    incrementUsage();
    var assistant = { role: "assistant", content: "", status: "streaming" };
    chat.messages.push(assistant);
    chat.updatedAt = Date.now();
    saveChats(); renderMessages({ scroll: "bottom" });
    setGenerating(true);
    els.liveStatus.textContent = companionName() + " " + t("statusThinking") + "…";
    abortController = typeof AbortController !== "undefined" ? new AbortController() : null;

    var history = chat.messages
      .filter(function (m) { return m !== assistant && m.content && m.status !== "error"; })
      .map(function (m) { return { role: m.role, content: m.content }; })
      .slice(-50); // backend accepts at most 50 messages
    while (history.length && history[0].role !== "user") history.shift();
    var payload = {
      messages: history,
      model: prefs.model,
      attachments: (attachments || []).map(function (a) {
        return { mimeType: sendMime(a.mimeType), data: a.data, name: String(a.name).slice(0, 200) };
      }),
      memory: memoryHint()
    };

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
    function renderShown() {
      assistant.content = received.slice(0, shown);
      if (!streamNode || !streamNode.isConnected) {
        streamNode = els.messages.querySelector(
          '[data-msg-index="' + (chat.messages.length - 1) + '"] .msg-body');
      }
      if (streamNode && assistant.content) {
        streamNode.className = "msg-body md"; streamNode.dir = "auto";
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
      if (reducedMotion() || stopRequested || shown >= received.length) {
        if (!stopRequested) { shown = received.length; renderShown(); }
        return Promise.resolve();
      }
      return new Promise(function (resolve) { drainResolve = resolve; startTicker(); });
    }
    activeStreamStop = function () {
      stopRequested = true;
      if (abortController) abortController.abort();
      assistant.content = received.slice(0, shown); /* freeze what's visible */
      finishDrain();
    };

    fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "text/event-stream, application/json" },
      body: JSON.stringify(payload),
      signal: abortController ? abortController.signal : undefined
    }).then(function (res) {
      return readResponse(res, pushDelta);
    }).then(function (fullText) {
      if (fullText != null && fullText) pushDelta(fullText); /* JSON reply types out too */
      return waitDrain();
    }).then(function () {
      if (stopRequested) {
        assistant.content = received.slice(0, shown);
        assistant.status = assistant.content ? "stopped" : "error";
        if (!assistant.content) assistant.errorMessage = t("stopped");
      } else if (!received.trim()) {
        assistant.content = ""; assistant.status = "error";
        assistant.errorMessage = t("emptyResponse");
      } else {
        assistant.content = received; /* exact final text for copy/history */
        assistant.status = "done";
      }
    }).catch(function (err) {
      if (rafId) cancelAnimationFrame(rafId); rafId = null;
      if ((err && err.name === "AbortError") || stopRequested) {
        assistant.content = received.slice(0, shown);
        assistant.status = assistant.content ? "stopped" : "error";
        if (!assistant.content) assistant.errorMessage = t("stopped");
      } else {
        assistant.content = received; /* keep whatever partial answer arrived */
        assistant.status = "error";
        assistant.errorMessage = (err && err.userMessage) || t("errorGeneric");
      }
    }).then(function () {
      abortController = null;
      activeStreamStop = null;
      setGenerating(false);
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

  function serverError(status, data) {
    var msg = data && (data.error || data.message);
    if (typeof msg === "object" && msg) msg = msg.message;
    var err = new Error("request failed");
    err.userMessage = (typeof msg === "string" && msg.trim())
      ? msg.trim().slice(0, 300)
      : (status >= 500 ? t("errorServer") : t("errorGeneric"));
    return err;
  }

  function readResponse(res, onDelta) {
    var type = (res.headers.get("content-type") || "").toLowerCase();
    if (type.indexOf("text/event-stream") !== -1 && res.body && res.body.getReader) {
      if (!res.ok) return res.text().then(function () { throw serverError(res.status, null); });
      return readStream(res.body.getReader(), onDelta).then(function () { return null; });
    }
    return res.text().then(function (raw) {
      var data = null;
      try { data = JSON.parse(raw); } catch (e) { /* non-JSON body */ }
      if (!res.ok || (data && data.error)) throw serverError(res.status, data);
      if (data && typeof data.text === "string") return data.text;
      if (data && typeof data.content === "string") return data.content;
      if (raw && raw.trim() && !data) return raw;
      return "";
    });
  }

  function readStream(reader, onDelta) {
    var decoder = new TextDecoder();
    var buffer = "";
    function handleEvent(block) {
      var dataLines = [];
      block.split(/\r?\n/).forEach(function (line) {
        if (line.indexOf("data:") === 0) dataLines.push(line.slice(5).replace(/^ /, ""));
      });
      if (!dataLines.length) return;
      var data = dataLines.join("\n").trim();
      if (!data || data === "[DONE]") return;
      var parsed;
      try { parsed = JSON.parse(data); } catch (e) { onDelta(data); return; }
      if (parsed && parsed.error) throw serverError(500, parsed);
      var delta = parsed && (typeof parsed.text === "string" ? parsed.text
        : typeof parsed.delta === "string" ? parsed.delta
        : typeof parsed.content === "string" ? parsed.content : "");
      if (delta) onDelta(delta);
    }
    function pump() {
      return reader.read().then(function (result) {
        if (result.done) { if (buffer.trim()) handleEvent(buffer); return; }
        buffer += decoder.decode(result.value, { stream: true });
        var parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop();
        parts.forEach(handleEvent);
        return pump();
      });
    }
    return pump();
  }


  /* ---------------- primary views: Chat / Ideas / Goals ----------------
     Switching only flips `hidden` on existing nodes: draft, attachments,
     message DOM, history and streaming all survive untouched. */
  function syncViewChrome() {
    document.querySelectorAll("[data-view-target]").forEach(function (btn) {
      var active = btn.getAttribute("data-view-target") === currentView;
      btn.classList.toggle("is-active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
    if (!els.chatTitle) return;
    if (currentView === "ideas") els.chatTitle.textContent = t("navIdeas");
    else if (currentView === "goals") els.chatTitle.textContent = t("navGoals");
    else {
      var chat = activeChat();
      els.chatTitle.textContent = companionName(); els.chatTitle.title = companionName();
    els.chatScroll.classList.toggle("has-messages", !!(chat && chat.messages.length));
    }
    if (els.skipLink) {
      els.skipLink.href = currentView === "chat" ? "#composerInput"
        : currentView === "ideas" ? "#ideasTitle" : "#goalsTitle";
      els.skipLink.textContent = t(currentView === "chat" ? "skipToChat" : "skipToContent");
    }
  }
  function setView(view) {
    if (["chat", "ideas", "goals"].indexOf(view) === -1 || view === currentView) return;
    if (currentView === "chat") {
      savedChatScrollTop = els.chatScroll.scrollTop;
    }
    if (view !== "chat") stopDictation();
    currentView = view;
    document.body.dataset.view = view;
    document.querySelectorAll("[data-view-panel]").forEach(function (panel) {
      panel.hidden = panel.getAttribute("data-view-panel") !== view;
    });
    document.querySelectorAll("[data-view-target]").forEach(function (btn) {
      var active = btn.getAttribute("data-view-target") === view;
      btn.classList.toggle("is-active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
    closeSidebar();
    syncViewChrome();
    if (els.viewAnnouncer) els.viewAnnouncer.textContent =
      t(view === "chat" ? "navChat" : view === "ideas" ? "navIdeas" : "navGoals");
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

  /* ---------------- sidebar & panels ---------------- */
  function syncSidebarInert() {
    /* Closed off-canvas sidebar must not be tabbable/announced on mobile;
       on desktop it is always visible, so never inert there. */
    var mobile = window.innerWidth < 900;
    var closed = !els.sidebar.classList.contains("open");
    if ("inert" in els.sidebar) els.sidebar.inert = mobile && closed;
    if (mobile && closed) els.sidebar.setAttribute("aria-hidden", "true");
    else els.sidebar.removeAttribute("aria-hidden");
  }
  function openSidebar() {
    stopDictation();
    els.sidebar.classList.add("open"); els.scrim.hidden = false;
    els.menuBtn.setAttribute("aria-expanded", "true");
    syncSidebarInert();
  }
  function closeSidebar() {
    els.sidebar.classList.remove("open"); els.scrim.hidden = true;
    els.menuBtn.setAttribute("aria-expanded", "false");
    syncSidebarInert();
  }
  window.addEventListener("resize", syncSidebarInert);
  /* Panel state + Android/browser Back integration: opening a panel pushes
     one history entry so Back closes the panel instead of leaving the app.
     Closing via ✕/backdrop/Escape consumes that entry with history.back()
     (its popstate is suppressed so it can't double-close/reopen). */
  var openPanelId = null;
  var panelHistoryPushed = false;
  var suppressNextPop = false;
  function openPanel(id) {
    stopDictation();
    var backdrop = $(id);
    if (!backdrop) return;
    var wasOpen = !!openPanelId;
    if (!wasOpen) lastFocused = document.activeElement;
    document.querySelectorAll(".panel-backdrop").forEach(function (p) { p.hidden = p !== backdrop; });
    backdrop.hidden = false;
    openPanelId = id;
    try {
      if (!wasOpen) { history.pushState({ alwakilPanel: id }, ""); panelHistoryPushed = true; }
      else if (panelHistoryPushed) history.replaceState({ alwakilPanel: id }, "");
    } catch (e) { /* history unavailable (e.g. sandboxed iframe): panel still works */ }
    var focusable = backdrop.querySelector("[data-close-panel]") || backdrop.querySelector("button,select,input");
    if (focusable) focusable.focus();
    closeSidebar();
  }
  function closePanels(keepFocus, viaPopstate) {
    var wasOpen = !!openPanelId;
    document.querySelectorAll(".panel-backdrop").forEach(function (p) { p.hidden = true; });
    openPanelId = null;
    if (wasOpen && panelHistoryPushed) {
      panelHistoryPushed = false;
      if (!viaPopstate) {
        suppressNextPop = true;
        try { history.back(); } catch (e) { suppressNextPop = false; }
      }
    }
    if (wasOpen && !keepFocus) {
      /* On mobile the opener lives in the now-closed sidebar; focusing it
         would jump the page, so return focus to the menu button instead. */
      var target = lastFocused;
      if (target && els.sidebar.contains(target) && window.innerWidth < 900) target = els.menuBtn;
      /* Restoring focus to a text field on touch would reopen the
         keyboard the user had dismissed; land on the menu instead. */
      if (target && !finePointer() && !keyboardModality &&
          (target === els.composerInput || target.tagName === "TEXTAREA" ||
           (target.tagName === "INPUT" && target.type === "text"))) {
        target = els.menuBtn;
      }
      if (target && target.focus && document.contains(target)) target.focus();
    }
  }
  window.addEventListener("popstate", function () {
    if (suppressNextPop) { suppressNextPop = false; return; }
    if (openPanelId) closePanels(false, true);
  });
  document.querySelectorAll("[data-open-panel]").forEach(function (btn) {
    btn.addEventListener("click", function () { openPanel(btn.getAttribute("data-open-panel")); });
  });
  document.querySelectorAll(".panel-backdrop").forEach(function (backdrop) {
    backdrop.addEventListener("click", function (e) { if (e.target === backdrop) closePanels(); });
    backdrop.querySelectorAll("[data-close-panel]").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.preventDefault(); e.stopPropagation(); closePanels();
      });
    });
    backdrop.addEventListener("keydown", function (e) {
      if (e.key !== "Tab") return;
      var items = Array.prototype.filter.call(
        backdrop.querySelectorAll("button:not(:disabled),select,input,textarea,a[href],summary"),
        function (el) { return el.offsetParent !== null; });
      if (!items.length) return;
      var first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
  });
  document.addEventListener("keydown", function (e) {
    if (document.body.classList.contains("ftue-open")) return;
    if (e.key === "Escape") { if (openPanelId) closePanels(); else closeSidebar(); }
    /* Ctrl/⌘+K: jump to the one main chat composer. */
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "k" || e.key === "K")) {
      e.preventDefault(); setView("chat"); els.composerInput.focus();
    }
  });

  /* ---------------- events ---------------- */
  els.menuBtn.addEventListener("click", openSidebar);
  els.sidebarClose.addEventListener("click", closeSidebar);
  els.scrim.addEventListener("click", closeSidebar);
  els.brandHome.addEventListener("click", function (e) { e.preventDefault(); setView("chat"); closeSidebar(); });

  els.themeToggle.addEventListener("click", function () { setTheme(prefs.theme === "dark" ? "light" : "dark"); });
  els.langToggle.addEventListener("click", function () { setLang(prefs.lang === "ar" ? "en" : "ar"); });
  els.themeSelect.addEventListener("change", function () { setTheme(els.themeSelect.value); });
  els.langSelect.addEventListener("change", function () { setLang(els.langSelect.value); });
  els.settingsModelSelect.addEventListener("change", function () { setModel(els.settingsModelSelect.value); });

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
    prefs.memoryName = ""; prefs.memoryStyle = ""; prefs.memories = [];
    els.memoryName.value = ""; els.memoryStyle.value = "";
    savePrefs(); renderProfile(); renderMemories(); els.savedNote.textContent = t("saved");
  });
  els.clearChatsBtn.addEventListener("click", function () {
    if (!window.confirm(t("confirmClearMainChat"))) return;
    chats = [{ id: MAIN_CHAT_ID, title: "", createdAt: Date.now(), updatedAt: Date.now(), messages: [] }];
    activeChatId = MAIN_CHAT_ID;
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
  els.composerInput.addEventListener("input", function () { if (listening) stopDictation(); autoResize(); updateSendState(); });
  els.composerInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      els.composerForm.requestSubmit ? els.composerForm.requestSubmit() : submitComposer();
    }
  });
  function submitComposer() {
    if (generating || chatIntroNeeded()) return;
    var text = els.composerInput.value;
    var attachments = pendingAttachments;
    if (!text.trim() && !attachments.length) return;
    if (getUsage().count >= DAILY_LIMIT) { showNotice(t("limitReached")); return; }
    if (navigator.onLine === false) { showNotice(t("offline")); return; }
    stopDictation();
    els.composerInput.value = ""; pendingAttachments = [];
    autoResize(); renderAttachPreview(); updateSendState();
    sendMessage(text, attachments);
  }
  els.composerForm.addEventListener("submit", function (e) { e.preventDefault(); submitComposer(); });
  els.stopBtn.addEventListener("click", function () {
    if (activeStreamStop) activeStreamStop();
    else if (abortController) abortController.abort();
  });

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
      prefs: { lang: prefs.lang, theme: prefs.theme, model: prefs.model,
               memoryName: prefs.memoryName, memoryStyle: prefs.memoryStyle, companionName: prefs.companionName, memories: prefs.memories },
      chats: chats.map(function (c) {
        return { id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt,
          messages: c.messages.filter(function (m) { return m.content; }).map(function (m) {
            var out = { role: m.role, content: m.content };
            if (m.attachments) out.attachments = m.attachments;
            return out;
          }) };
      })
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
        if (typeof m.content !== "string" || !m.content) return;
        var msg = { role: m.role, content: m.content.slice(0, 20000) };
        if (m.role === "assistant") msg.status = "done";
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
    if (file.size > 4 * 1024 * 1024) { dataNote(t("importFailed")); return; }
    file.text().then(function (raw) {
      var data;
      try { data = JSON.parse(raw); } catch (e) { dataNote(t("importFailed")); return; }
      if (!data || data.kind !== "alwakil-export" || data.version !== 1) {
        dataNote(t("importFailed")); return;
      }
      var incoming = sanitiseImportedChats(data.chats);
      if (!incoming || !incoming.length) { dataNote(t("importFailed")); return; }
      if (!window.confirm(t("confirmImport"))) return;
      var before = chats;
      var main = activeChat() || { id: MAIN_CHAT_ID, title: "", createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
      var seen = new Set(main.messages.map(function (m) { return m.role + "\u0000" + m.content; }));
      var mergedMessages = main.messages.slice();
      incoming.slice().sort(function (a, b) { return a.createdAt - b.createdAt; }).forEach(function (c) {
        c.messages.forEach(function (m) {
          var key = m.role + "\u0000" + m.content;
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
        if (Array.isArray(data.prefs.memories)) data.prefs.memories.slice(0, 50).forEach(function (m) {
          if (m && typeof m.text === "string") addMemory(m.text);
        });
        els.memoryName.value = prefs.memoryName;
        els.memoryStyle.value = prefs.memoryStyle;
      }
      saveChats(); savePrefs(); renderCompanion(); renderMemories(); renderMessages(); renderProfile();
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
    if (!window.confirm(t("confirmClearAll"))) return;
    [CHATS_KEY, USAGE_KEY, PREFS_KEY, GUEST_KEY].forEach(function (k) {
      try { localStorage.removeItem(k); } catch (e) { /* storage unavailable */ }
    });
    window.location.reload();
  });

  /* ---------------- offline indicator ---------------- */
  function renderOnline() {
    if (els.offlineBanner) els.offlineBanner.hidden = navigator.onLine !== false;
  }
  window.addEventListener("offline", renderOnline);
  window.addEventListener("online", function () {
    renderOnline();
    els.liveStatus.textContent = t("onlineBack");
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
      if (els.installDesc) els.installDesc.textContent = t("installed");
      return;
    }
    if (deferredInstall) { els.installBtn.hidden = false; return; }
    /* iOS Safari has no beforeinstallprompt: show honest manual steps. */
    var ua = navigator.userAgent || "";
    var isIos = /iphone|ipad|ipod/i.test(ua) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (isIos && els.installDesc) els.installDesc.textContent = t("installIos");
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


  /* ---------------- FATEEN first-time experience ----------------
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
    els.ftue.hidden = false;
    els.ftue.scrollTop = 0;
    document.body.classList.add("ftue-open");
    var appEl = $("app"); if (appEl) appEl.inert = true;
    [els.ftueLegalText, els.landingLegalText].forEach(function (el) { if (el) el.hidden = true; });
    document.querySelectorAll(".landing-login").forEach(function (el) { el.open = false; });
    document.querySelectorAll(".ftue-auth-status").forEach(function (el) { el.hidden = true; });
    if (els.ftueReturnBtn) els.ftueReturnBtn.hidden = !prefs.onboardingDone;
    if (els.ftueName) els.ftueName.value = prefs.memoryName || "";
    if (els.ftueLang) els.ftueLang.value = prefs.lang;
    if (els.ftueStyle) els.ftueStyle.value = prefs.memoryStyle || "";
    ftueScreen(screen || "welcome");
  }
  function finishFtue() {
    prefs.onboardingDone = true;
    savePrefs();
    if (els.ftue) els.ftue.hidden = true;
    document.body.classList.remove("ftue-open");
    document.documentElement.classList.remove("ftue-pending");
    var appEl = $("app"); if (appEl) appEl.inert = false;
    setView("chat");
    renderCompanion(); renderMessages({ scroll: "bottom" });
    scrollToBottom();
  }
  function bindFtue() {
    if (!els.ftue) return;
    var on = function (id, fn) { var el = $(id); if (el) el.addEventListener("click", fn); };
    on("ftueStartBtn", finishFtue);
    on("landingGuestBtn", finishFtue); /* guest is the primary path: straight to chat, no extra steps */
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
    on("ftueGuestBtn", function () { ftueScreen("personal"); });
    on("ftueSkipBtn", finishFtue);
    on("ftueFinishBtn", function () {
      if (els.ftueName) prefs.memoryName = els.ftueName.value.trim().slice(0, 60);
      if (els.ftueStyle) prefs.memoryStyle = els.ftueStyle.value;
      els.memoryName.value = prefs.memoryName;
      els.memoryStyle.value = prefs.memoryStyle;
      savePrefs(); renderProfile();
      finishFtue();
    });
    on("ftueLangToggle", function () { setLang(prefs.lang === "ar" ? "en" : "ar"); });
    on("ftuePrivacyBtn", function () {
      els.ftueLegalText.hidden = false; els.ftueLegalText.dataset.legalKey = "ftuePrivacyText"; els.ftueLegalText.textContent = t("ftuePrivacyText");
    });
    on("ftueTermsBtn", function () {
      els.ftueLegalText.hidden = false; els.ftueLegalText.dataset.legalKey = "ftueTermsText"; els.ftueLegalText.textContent = t("ftueTermsText");
    });
    on("landingPrivacyBtn", function () {
      if (els.landingLegalText) { els.landingLegalText.hidden = false; els.landingLegalText.dataset.legalKey = "ftuePrivacyText"; els.landingLegalText.textContent = t("ftuePrivacyText"); }
    });
    on("landingTermsBtn", function () {
      if (els.landingLegalText) { els.landingLegalText.hidden = false; els.landingLegalText.dataset.legalKey = "ftueTermsText"; els.landingLegalText.textContent = t("ftueTermsText"); }
    });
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

  /* ---------------- init ---------------- */
  els.memoryName.value = prefs.memoryName;
  els.memoryStyle.value = prefs.memoryStyle;
  applyTheme();
  setModel(prefs.model);
  applyI18n();
  autoResize();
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
    if (hiddenAt && Date.now() - hiddenAt > 30000 &&
        currentView === "chat" && activeChat()) scrollToBottom();
    hiddenAt = 0;
  });
  bindFtue();
  /* First-time (no completed onboarding) always lands on the intro,
     even if local chats exist. Returning completed users and future
     registered accounts go straight to the workspace. */
  if (welcomePreview || !prefs.onboardingDone) showFtue("welcome");
  renderOnline();
  renderInstall();
  registerServiceWorker();
})();
