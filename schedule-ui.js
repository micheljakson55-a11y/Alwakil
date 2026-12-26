/* Fteen schedules, reminders, in-app notifications, owner health.
   Honest limits: no Web Push subscription exists. Due work runs via
   the tasks worker cron when deployed, and via run_due when the app
   opens/polls. Browser notifications only appear when permission was
   granted and the app can run (open or reopened). */
(function () {
  "use strict";
  var S = {
    ar: {
      title: "الجدولة والتذكيرات",
      desc: "ذكّر نفسك، أو اجعل فطين ينفذ مهمة في وقتها وتتكرر كما تريد.",
      honest: "الإشعارات داخل فطين، وتظهر عند فتح التطبيق أو عودتك إليه. لا يوجد دفع Push مضمون عند إغلاق التطبيق بعد.",
      inbox: "الإشعارات", markAll: "تعليم الكل كمقروء", noNotifications: "لا إشعارات بعد.",
      create: "جدولة جديدة", kind: "النوع", reminder: "تذكير", task: "مهمة ينفذها فطين",
      titleLabel: "العنوان", titlePlaceholder: "مثال: مراجعة خطة اليوم",
      prompt: "التفاصيل / تعليمات المهمة", promptPlaceholder: "ماذا تريد أن يذكّرك به أو ينفذه؟",
      when: "الوقت", recurrence: "التكرار", once: "مرة واحدة", daily: "يومياً",
      weekly: "أسبوعياً", monthly: "شهرياً", interval: "كل",
      add: "إضافة الجدولة", adding: "جارٍ الإضافة…",
      active: "القادمة", paused: "المتوقفة", done: "المنتهية", cancelled: "أُلغيت",
      cancelConfirm: "إلغاء هذا التذكير؟", cancelledAt: "أُلغي",
      empty: "لا جداول بعد. أنشئ أول تذكير أو مهمة متكررة.",
      pause: "إيقاف مؤقت", resume: "استئناف", cancel: "إلغاء",
      next: "التالي", last: "آخر تشغيل", runs: "مرات التشغيل",
      loading: "جارٍ التحميل…", error: "تعذّر تحميل الجدولة الآن. حاول مجدداً.",
      created: "تمت إضافة الجدولة.", actionError: "تعذّر تنفيذ الإجراء. حاول مجدداً.",
      notifyBtn: "تفعيل إشعارات المتصفح", notifyOn: "إشعارات المتصفح مفعّلة عند فتح فطين أو عودتك إليه.",
      notifyDenied: "إشعارات المتصفح محظورة من إعدادات المتصفح؛ إشعارات فطين الداخلية تعمل.",
      notifyUnsupported: "هذا المتصفح لا يدعم إشعارات الويب؛ إشعارات فطين الداخلية تعمل.",
      weekdays: ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"],
      every: "كل", days: "يوم", weeks: "أسبوع", months: "شهر",
      days2: "يومين", daysPlural: "أيام", daysMany: "يوماً",
      weeks2: "أسبوعين", weeksPlural: "أسابيع", weeksMany: "أسبوعاً",
      months2: "شهرين", monthsPlural: "أشهر", monthsMany: "شهراً",
      ownerDormant: "لوحة المالك غير مفعّلة على الخادم بعد: أضف OWNER_DASHBOARD_TOKEN في Cloudflare Pages ثم أعد النشر.",
      ownerError: "تعذّر فتح صحة فطين. تحقق من سر المالك وحاول مجدداً.",
      providers: "المزودون اليوم", tasks: "المهام", schedules: "الجداول",
      feedback: "أحدث الملاحظات", config: "الإعدادات", lastChat: "آخر محادثة",
      configured: "مهيأ", notConfigured: "غير مهيأ", ok: "ناجح", failed: "فاشل",
      dueNow: "مستحقة الآن", stuck: "عالقة", awaiting: "تنتظر موافقة", warnings: "تنبيهات المالك", warnSecretTypes: "تحقق في Cloudflare أن SUPABASE_SERVICE_ROLE_KEY وGOOGLE_OAUTH_CLIENT_SECRET وGOOGLE_CONNECTOR_ENCRYPTION_KEY محفوظة كنوع Secret لا Text؛ الخادم لا يستطيع رؤية نوع المتغير.", warnGoogleTesting: "Google في وضع Testing: قد تنتهي رموز الربط بعد نحو ٧ أيام، فيحتاج المستخدم إعادة الربط. الفتح للعامة يحتاج تحقق Google وتقييم CASA.", warnOwnerToken: "أضف OWNER_DASHBOARD_TOKEN (٣٢ حرفًا فأكثر) كنوع Secret في Cloudflare ثم أعد النشر."
    },
    en: {
      title: "Schedules & reminders",
      desc: "Remind yourself, or have Fteen run a task at its time and repeat it your way.",
      honest: "Notifications live inside Fteen and appear when you open or return to the app. Guaranteed push while the app is closed does not exist yet.",
      inbox: "Notifications", markAll: "Mark all read", noNotifications: "No notifications yet.",
      create: "New schedule", kind: "Type", reminder: "Reminder", task: "Task Fteen runs",
      titleLabel: "Title", titlePlaceholder: "e.g. Review today's plan",
      prompt: "Details / task instructions", promptPlaceholder: "What should it remind you of or do?",
      when: "Time", recurrence: "Repeat", once: "Once", daily: "Daily",
      weekly: "Weekly", monthly: "Monthly", interval: "Every",
      add: "Add schedule", adding: "Adding…",
      active: "Upcoming", paused: "Paused", done: "Finished", cancelled: "Cancelled",
      cancelConfirm: "Cancel this reminder?", cancelledAt: "Cancelled",
      empty: "No schedules yet. Create your first reminder or recurring task.",
      pause: "Pause", resume: "Resume", cancel: "Cancel",
      next: "Next", last: "Last run", runs: "Runs",
      loading: "Loading…", error: "Schedules could not load right now. Please retry.",
      created: "Schedule added.", actionError: "That action could not be applied. Please retry.",
      notifyBtn: "Enable browser notifications", notifyOn: "Browser notifications are on when Fteen is open or reopened.",
      notifyDenied: "Browser notifications are blocked in browser settings; in-app notifications still work.",
      notifyUnsupported: "This browser does not support web notifications; in-app notifications still work.",
      weekdays: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
      every: "Every", days: "day", weeks: "week", months: "month",
      daysPlural: "days", weeksPlural: "weeks", monthsPlural: "months",
      ownerDormant: "Owner dashboard is not enabled on the server yet: add OWNER_DASHBOARD_TOKEN in Cloudflare Pages and redeploy.",
      ownerError: "Fteen health could not open. Check the owner secret and retry.",
      providers: "Providers today", tasks: "Tasks", schedules: "Schedules",
      feedback: "Latest feedback", config: "Configuration", lastChat: "Last chat",
      configured: "configured", notConfigured: "not configured", ok: "ok", failed: "failed",
      dueNow: "due now", stuck: "stuck", awaiting: "awaiting approval", warnings: "Owner warnings", warnSecretTypes: "In Cloudflare, verify SUPABASE_SERVICE_ROLE_KEY, GOOGLE_OAUTH_CLIENT_SECRET and GOOGLE_CONNECTOR_ENCRYPTION_KEY are Secret type, not Text; the server cannot see variable type.", warnGoogleTesting: "Google is in Testing mode: connector refresh tokens may expire after about 7 days, requiring reconnect. Public launch needs Google verification and CASA.", warnOwnerToken: "Add OWNER_DASHBOARD_TOKEN (32+ chars) as a Secret in Cloudflare and redeploy."
    }
  };
  function app() { return window.FATEEN_APP || null; }
  function lang() {
    var p = app() && app().prefs();
    return p && p.lang === "en" ? "en" : "ar";
  }
  function t(k) { return S[lang()][k] || k; }
  function timezone() {
    var p = app() && app().prefs();
    return (p && p.timezone) || "Asia/Riyadh";
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  var state = { schedules: [], notifications: [], unread: 0,
    loading: false, loaded: false, error: false, config: null,
    actionError: "" };
  var busyKeys = {};
  /* Run an action with its button disabled (double-tap safe) and an
     inline error note instead of a blocking alert(). */
  function runAction(key, btn, body, after) {
    if (busyKeys[key]) return Promise.resolve(false);
    busyKeys[key] = true;
    if (btn) btn.disabled = true;
    state.actionError = "";
    return action(body).then(function () {
      delete busyKeys[key];
      if (after) after();
      return load(false);
    }).catch(function () {
      delete busyKeys[key];
      if (btn) btn.disabled = false;
      state.actionError = t("actionError");
      render();
      return false;
    });
  }
  var seenKey = "fateen_seen_notifications_v1";
  function seenIds() {
    try { return JSON.parse(localStorage.getItem(seenKey) || "[]"); }
    catch (e) { return []; }
  }
  function rememberSeen(ids) {
    try {
      localStorage.setItem(seenKey, JSON.stringify(ids.slice(-100)));
    } catch (e) { /* ignore */ }
  }

  function formatWhen(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return "";
    try {
      return new Intl.DateTimeFormat(lang() === "ar" ? "ar" : "en", {
        timeZone: timezone(), weekday: "short", day: "numeric",
        month: "short", hour: "numeric", minute: "2-digit"
      }).format(d);
    } catch (e) { return d.toLocaleString(); }
  }
  function recurrenceLabel(s) {
    if (!s || s.recurrence === "once") return t("once");
    var n = Math.max(1, Math.floor(Number(s.interval) || 1));
    var base = s.recurrence === "daily" ? "days"
      : s.recurrence === "weekly" ? "weeks" : "months";
    var label;
    if (lang() === "ar") {
      /* كل يوم / كل يومين / كل ٣ أيام / كل ١١ يوماً (Hark #78) */
      label = n === 1 ? t("every") + " " + t(base)
        : n === 2 ? t("every") + " " + t(base + "2")
        : t("every") + " " + n + " " +
          t(base + (n <= 10 ? "Plural" : "Many"));
    } else {
      label = n === 1 ? t("every") + " " + t(base)
        : t("every") + " " + n + " " + t(base + "Plural");
    }
    if (s.recurrence === "weekly" && Array.isArray(s.weekdays)) {
      label += " · " + s.weekdays.map(function (d) {
        return t("weekdays")[d];
      }).join("، ");
    }
    return label;
  }

  function inAppNotificationsEnabled() {
    try {
      var p = JSON.parse(localStorage.getItem("alwakil_prefs_v1") || "{}");
      return !p || p.inAppNotifications !== false;
    } catch (e) { return true; }
  }
  function updateBadge() {
    var badge = document.getElementById("scheduleUnreadBadge");
    if (!badge) return;
    badge.hidden = !state.unread || !inAppNotificationsEnabled();
    badge.textContent = state.unread ? String(state.unread) : "";
  }

  function browserNotify(notification) {
    if (!inAppNotificationsEnabled()) return; /* Hark #77 toggle */
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    var show = function () {
      try {
        new Notification(notification.title || "Fteen", {
          body: notification.body || "", tag: notification.id,
          icon: "/icons/icon-192.png?v=92"
        });
      } catch (e) { /* in-app inbox remains */ }
    };
    if (navigator.serviceWorker && navigator.serviceWorker.ready) {
      navigator.serviceWorker.ready.then(function (reg) {
        if (reg && reg.showNotification) {
          reg.showNotification(notification.title || "Fteen", {
            body: notification.body || "", tag: notification.id,
            icon: "/icons/icon-192.png?v=92"
          }).catch(show);
        } else show();
      }).catch(show);
    } else show();
  }

  function surfaceNewNotifications() {
    var seen = seenIds();
    var fresh = state.notifications.filter(function (n) {
      return !n.readAt && seen.indexOf(n.id) === -1;
    });
    if (state.loaded && fresh.length) {
      fresh.slice(0, 3).forEach(browserNotify);
    }
    rememberSeen(seen.concat(state.notifications.map(function (n) {
      return n.id;
    })));
  }

  function load(runDue) {
    if (!app() || state.loading) return Promise.resolve(false);
    state.loading = true;
    var ensure = typeof app().ensureBoundSession === "function"
      ? app().ensureBoundSession()
      : Promise.resolve();
    return ensure.then(function () {
      var step = runDue
        ? app().apiJson("/api/schedules", { method: "POST",
            body: { action: "run_due", guestId: app().guestId() } })
            .catch(function () { return null; })
        : Promise.resolve(null);
      return step.then(function () {
        return app().apiJson("/api/schedules", {});
      });
    }).then(function (data) {
      state.schedules = Array.isArray(data.schedules) ? data.schedules : [];
      state.notifications = Array.isArray(data.notifications)
        ? data.notifications : [];
      /* Badge counts unread items in the inbox itself, never a
         server total that could diverge from what the user sees
         (phantom «1» with no reminders, Hark #78). */
      state.unread = state.notifications.filter(function (n) {
        return !n.readAt;
      }).length;
      state.error = false;
      state.loading = false;
      surfaceNewNotifications();
      state.loaded = true;
      updateBadge();
      render();
      return true;
    }).catch(function () {
      state.loading = false;
      state.error = true;
      render();
      return false;
    });
  }

  function action(body) {
    if (!app()) return Promise.reject(new Error("app unavailable"));
    var ensure = typeof app().ensureBoundSession === "function"
      ? app().ensureBoundSession()
      : Promise.resolve();
    return ensure.then(function () {
      return app().apiJson("/api/schedules", {
        method: "POST",
        body: Object.assign({ guestId: app().guestId() }, body)
      });
    });
  }

  function defaultLocalDateTime() {
    try {
      var parts = {};
      new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone(), year: "numeric", month: "2-digit",
        day: "2-digit"
      }).formatToParts(new Date(Date.now() + 86400000))
        .forEach(function (p) { parts[p.type] = p.value; });
      return parts.year + "-" + parts.month + "-" + parts.day + "T09:00";
    } catch (e) {
      var d = new Date(Date.now() + 86400000);
      return d.toISOString().slice(0, 11) + "09:00";
    }
  }

  function field(labelText, control) {
    var wrap = el("label", "schedule-field");
    wrap.appendChild(el("span", "", labelText));
    wrap.appendChild(control);
    return wrap;
  }
  function select(options, value) {
    var s = el("select", "input");
    options.forEach(function (pair) {
      var o = el("option", "", pair[1]);
      o.value = pair[0];
      s.appendChild(o);
    });
    s.value = value;
    return s;
  }

  var scheduleDraft = null;
  function captureScheduleDraft() {
    var form = document.querySelector("#schedulesContent .schedule-form");
    if (!form) return;
    var fields = form.querySelectorAll("input, textarea, select");
    scheduleDraft = Array.prototype.map.call(fields, function (f) {
      return f.type === "checkbox" ? f.checked : f.value;
    });
    scheduleDraft.focusIndex = Array.prototype.indexOf.call(fields, document.activeElement);
  }
  function restoreScheduleDraft() {
    if (!scheduleDraft) return;
    var form = document.querySelector("#schedulesContent .schedule-form");
    if (!form) return;
    var fields = form.querySelectorAll("input, textarea, select");
    fields.forEach(function (f, i) {
      if (scheduleDraft[i] == null) return;
      if (f.type === "checkbox") f.checked = !!scheduleDraft[i];
      else if (scheduleDraft[i] !== "") f.value = scheduleDraft[i];
      f.dispatchEvent(new Event("change", { bubbles: true }));
    });
    if (scheduleDraft.focusIndex >= 0 && fields[scheduleDraft.focusIndex]) {
      fields[scheduleDraft.focusIndex].focus({ preventScroll: true });
    }
  }
  function render() {
    var box = document.getElementById("schedulesContent");
    if (!box) return;
    captureScheduleDraft();
    var wasOpen = !document.getElementById("schedulesView").hidden;
    if (!wasOpen && state.loaded) { updateBadge(); return; }
    box.textContent = "";
    var head = el("header", "product-head");
    var h = el("h2", "", t("title")); h.id = "schedulesTitle"; h.tabIndex = -1;
    head.append(h, el("p", "", t("desc")));
    box.appendChild(head);
    box.appendChild(el("p", "product-note schedule-honest", t("honest")));

    /* Browser notification permission (explicit gesture only). */
    var notifyRow = el("div", "schedule-notify-row");
    if (!("Notification" in window)) {
      notifyRow.appendChild(el("span", "product-note", t("notifyUnsupported")));
    } else if (Notification.permission === "granted") {
      notifyRow.appendChild(el("span", "product-note", t("notifyOn")));
    } else if (Notification.permission === "denied") {
      notifyRow.appendChild(el("span", "product-note", t("notifyDenied")));
    } else {
      var nb = el("button", "btn btn-ghost btn-small", t("notifyBtn"));
      nb.type = "button";
      nb.addEventListener("click", function () {
        nb.disabled = true;
        Notification.requestPermission().then(render, render);
      });
      notifyRow.appendChild(nb);
    }
    box.appendChild(notifyRow);

    if (state.error) box.appendChild(el("p", "product-empty", t("error")));
    else if (!state.loaded) box.appendChild(el("p", "product-empty", t("loading")));
    if (state.actionError) {
      var ae = el("p", "product-empty schedule-action-error", state.actionError);
      ae.setAttribute("role", "alert");
      box.appendChild(ae);
    }

    /* Inbox */
    var inbox = el("section", "product-section");
    var inboxHead = el("div", "schedule-section-head");
    inboxHead.appendChild(el("h3", "", t("inbox") +
      (state.unread ? " · " + state.unread : "")));
    if (state.unread) {
      var markAll = el("button", "btn btn-ghost btn-small", t("markAll"));
      markAll.type = "button";
      markAll.addEventListener("click", function () {
        runAction("read-all", markAll, { action: "read_all_notifications" });
      });
      inboxHead.appendChild(markAll);
    }
    inbox.appendChild(inboxHead);
    if (!state.notifications.length) {
      inbox.appendChild(el("p", "product-empty", t("noNotifications")));
    }
    state.notifications.slice(0, 20).forEach(function (n) {
      var row = el("button", "notification-row" + (n.readAt ? "" : " is-unread"));
      row.type = "button";
      var meta = el("span", "notification-meta");
      var title = el("strong", "", n.title || "Fteen"); title.dir = "auto";
      var body = el("small", "", n.body || ""); body.dir = "auto";
      meta.append(title, body);
      row.append(meta, el("time", "notification-time", formatWhen(n.createdAt)));
      row.addEventListener("click", function () {
        if (busyKeys["read-" + n.id]) return;
        busyKeys["read-" + n.id] = true;
        row.disabled = true;
        action({ action: "read_notification", id: n.id })
          .then(function () { load(false); })
          .catch(function () { /* keep unread honestly */ })
          .then(function () { delete busyKeys["read-" + n.id]; });
        if (app()) app().setView("chat");
      });
      inbox.appendChild(row);
    });
    box.appendChild(inbox);

    /* Create */
    var create = el("section", "product-section");
    create.appendChild(el("h3", "", t("create")));
    var form = el("form", "schedule-form");
    var kind = select([["reminder", t("reminder")], ["task", t("task")]], "reminder");
    var title = el("input", "input");
    title.maxLength = 160; title.required = true; title.dir = "auto";
    title.placeholder = t("titlePlaceholder");
    var prompt = el("textarea", "input");
    prompt.rows = 3; prompt.maxLength = 2000; prompt.dir = "auto";
    prompt.placeholder = t("promptPlaceholder");
    var when = el("input", "input");
    when.type = "datetime-local"; when.required = true;
    /* Native segment order is LTR; forcing it keeps typed digits in
       the right segment inside the RTL form (Hark #78). */
    when.dir = "ltr"; when.lang = lang() === "ar" ? "ar" : "en";
    when.value = defaultLocalDateTime();
    var recurrence = select([["once", t("once")], ["daily", t("daily")],
      ["weekly", t("weekly")], ["monthly", t("monthly")]], "once");
    var interval = el("input", "input");
    interval.type = "number"; interval.min = "1"; interval.max = "30";
    interval.dir = "ltr";
    interval.value = "1";
    var weekdayWrap = el("div", "schedule-weekdays");
    weekdayWrap.hidden = true;
    var weekdayBoxes = t("weekdays").map(function (label, day) {
      var lab = el("label", "schedule-weekday");
      var cb = el("input"); cb.type = "checkbox"; cb.value = String(day);
      lab.append(cb, el("span", "", label));
      weekdayWrap.appendChild(lab);
      return cb;
    });
    recurrence.addEventListener("change", function () {
      weekdayWrap.hidden = recurrence.value !== "weekly";
      interval.disabled = recurrence.value === "once";
    });
    interval.disabled = true;
    var grid = el("div", "schedule-form-grid");
    grid.append(field(t("kind"), kind), field(t("when"), when),
      field(t("recurrence"), recurrence), field(t("interval"), interval));
    form.append(field(t("titleLabel"), title), field(t("prompt"), prompt),
      grid, weekdayWrap);
    var note = el("p", "product-note", timezone());
    note.dir = "ltr";
    var submit = el("button", "btn btn-primary", t("add"));
    submit.type = "submit";
    form.append(note, submit);
    var pendingCreateId = null;
    form.addEventListener("input", function () { pendingCreateId = null; });
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (busyKeys.create) return;
      busyKeys.create = true;
      submit.disabled = true;
      submit.textContent = t("adding");
      var weekdays = weekdayBoxes.filter(function (cb) { return cb.checked; })
        .map(function (cb) { return Number(cb.value); });
      action({
        action: "create", kind: kind.value, title: title.value.trim(),
        prompt: prompt.value.trim(), message: prompt.value.trim(),
        localDateTime: when.value, timezone: timezone(),
        recurrence: recurrence.value,
        interval: Number(interval.value) || 1,
        ...(recurrence.value === "weekly" && weekdays.length
          ? { weekdays: weekdays } : {}),
        /* Stable across retries of the same draft: a lost response
           must not create a duplicate schedule. */
        clientRequestId: pendingCreateId || (pendingCreateId =
          "sched-" + Date.now().toString(36) + "-" +
          Math.random().toString(36).slice(2, 10))
      }).then(function () {
        delete busyKeys.create;
        pendingCreateId = null;
        scheduleDraft = null;
        note.textContent = t("created");
        return load(false);
      }).catch(function (err) {
        delete busyKeys.create;
        submit.disabled = false;
        submit.textContent = t("add");
        note.textContent = (err && err.data && err.data.error &&
          err.data.error.message) || t("actionError");
      });
    });
    create.appendChild(form);
    box.appendChild(create);

    /* Lists */
    [["active", t("active")], ["paused", t("paused")],
     ["done", t("done")], ["cancelled", t("cancelled")]]
      .forEach(function (group) {
      var items = state.schedules.filter(function (s) {
        return group[0] === "done" ? s.status === "completed"
          : s.status === group[0];
      });
      if (!items.length && group[0] !== "active") return;
      var sec = el("section", "product-section");
      sec.appendChild(el("h3", "", group[1]));
      if (!items.length) sec.appendChild(el("p", "product-empty", t("empty")));
      items.forEach(function (s) {
        var row = el("div", "schedule-row");
        var meta = el("div", "schedule-meta");
        var titleEl = el("strong", "", s.title); titleEl.dir = "auto";
        /* Cancelled/completed never show a future «التالي», even
           for legacy rows stored before nextRunAt was cleared. */
        var whenPart = (s.status === "active" || s.status === "paused") &&
            s.nextRunAt
          ? " · " + t("next") + " " + formatWhen(s.nextRunAt)
          : s.status === "cancelled" && s.cancelledAt
            ? " · " + t("cancelledAt") + " " + formatWhen(s.cancelledAt)
            : "";
        var sub = el("span", "",
          (s.kind === "task" ? t("task") : t("reminder")) + " · " +
          recurrenceLabel(s) + whenPart +
          " · " + (s.timezone || timezone()));
        var detail = el("small", "",
          (s.lastRunAt ? t("last") + " " + formatWhen(s.lastRunAt) + " · " : "") +
          t("runs") + " " + (s.runCount || 0));
        meta.append(titleEl, " ", sub, " ", detail); /* separators: no joined nodes (Hark #45.6) */
        row.appendChild(meta);
        var actions = el("div", "schedule-actions");
        if (s.status === "active" || s.status === "paused") {
          var toggle = el("button", "btn btn-ghost btn-small",
            s.status === "active" ? t("pause") : t("resume"));
          toggle.type = "button";
          toggle.disabled = !!busyKeys["sched-" + s.id];
          toggle.addEventListener("click", function () {
            runAction("sched-" + s.id, toggle,
              { action: s.status === "active" ? "pause" : "resume", id: s.id });
          });
          var cancel = el("button", "btn btn-ghost btn-small", t("cancel"));
          cancel.type = "button";
          cancel.disabled = !!busyKeys["sched-" + s.id];
          cancel.addEventListener("click", function () {
            if (!window.confirm(t("cancelConfirm") +
                (s.title ? "\n" + s.title : ""))) return;
            runAction("sched-" + s.id, cancel,
              { action: "cancel", id: s.id });
          });
          actions.append(toggle, cancel);
        }
        row.appendChild(actions);
        sec.appendChild(row);
      });
      box.appendChild(sec);
    });
  }

  /* restore draft after render rebuild */
  var _renderSchedule = render;
  render = function () { _renderSchedule(); restoreScheduleDraft(); };

  /* ---------------- timezone setting ---------------- */
  function initTimezone() {
    var selectEl = document.getElementById("timezoneSelect");
    if (!selectEl || selectEl.options.length) return;
    var zones = [];
    try {
      zones = Intl.supportedValuesOf("timeZone") || [];
    } catch (e) { zones = []; }
    if (!zones.length) {
      zones = ["Asia/Riyadh", "Asia/Dubai", "Asia/Kuwait", "Asia/Qatar",
        "Africa/Cairo", "Europe/London", "Europe/Paris", "America/New_York",
        "America/Chicago", "America/Denver", "America/Los_Angeles",
        "Asia/Tokyo", "Australia/Sydney", "UTC"];
    }
    if (zones.indexOf("Asia/Riyadh") === -1) zones.unshift("Asia/Riyadh");
    zones.forEach(function (zone) {
      var o = el("option", "", zone);
      o.value = zone;
      selectEl.appendChild(o);
    });
    selectEl.value = timezone();
    selectEl.addEventListener("change", function () {
      var p = app() && app().prefs();
      if (!p) return;
      p.timezone = selectEl.value || "Asia/Riyadh";
      app().savePrefs();
      render();
    });
  }

  /* ---------------- owner health ---------------- */
  function healthLine(label, value) {
    var row = el("div", "owner-health-row");
    row.append(el("span", "", label), el("strong", "", String(value)));
    return row;
  }
  function renderHealth(data) {
    var box = document.getElementById("ownerHealthBox");
    if (!box) return;
    box.textContent = "";
    var providers = el("section", "owner-health-section");
    providers.appendChild(el("h4", "", t("providers")));
    (data.providers || []).forEach(function (p) {
      var today = p.today || {};
      providers.appendChild(healthLine(p.provider + " · " +
        (p.configured ? t("configured") : t("notConfigured")),
        (today.ok || 0) + " " + t("ok") + " · " +
        (today.error || 0) + " " + t("failed") +
        (today.lastErrorCode ? " · " + today.lastErrorCode : "") +
        (today.avgLatencyMs ? " · " + today.avgLatencyMs + "ms" : "")));
    });
    box.appendChild(providers);
    var tasks = el("section", "owner-health-section");
    tasks.appendChild(el("h4", "", t("tasks")));
    tasks.appendChild(healthLine(t("tasks"),
      JSON.stringify((data.tasks || {}).byStatus || {})));
    tasks.appendChild(healthLine(t("stuck") + " / " + t("awaiting"),
      ((data.tasks || {}).stuckRunning || 0) + " / " +
      ((data.tasks || {}).awaitingApproval || 0)));
    box.appendChild(tasks);
    var schedules = el("section", "owner-health-section");
    schedules.appendChild(el("h4", "", t("schedules")));
    schedules.appendChild(healthLine(t("schedules"),
      JSON.stringify((data.schedules || {}).byStatus || {})));
    schedules.appendChild(healthLine(t("dueNow"),
      (data.schedules || {}).dueNow || 0));
    box.appendChild(schedules);
    var config = el("section", "owner-health-section");
    config.appendChild(el("h4", "", t("config")));
    Object.keys(data.config || {}).forEach(function (key) {
      config.appendChild(healthLine(key, data.config[key] ? "✓" : "—"));
    });
    if (data.lastChat) {
      config.appendChild(healthLine(t("lastChat"),
        data.lastChat.provider + " · " + (data.lastChat.lastErrorCode || t("ok")) + " · " +
        data.lastChat.at));
    }
    box.appendChild(config);
    if ((data.warnings || []).length) {
      var warn = el("section", "owner-health-section");
      warn.appendChild(el("h4", "", t("warnings")));
      var warnText = { verify_cloudflare_secret_types: t("warnSecretTypes"),
        verify_supabase_service_role_secret_type: t("warnSecretTypes"),
        google_testing_refresh_expiry: t("warnGoogleTesting"),
        owner_dashboard_token_missing: t("warnOwnerToken") };
      [...new Set(data.warnings)].forEach(function (code) {
        warn.appendChild(el("p", "owner-warning", warnText[code] || code));
      });
      box.appendChild(warn);
    }
    var feedback = el("section", "owner-health-section");
    feedback.appendChild(el("h4", "", t("feedback")));
    var recent = (data.feedback || {}).recent || [];
    if (!recent.length) feedback.appendChild(el("p", "product-empty", "—"));
    recent.forEach(function (item) {
      var row = el("div", "owner-feedback-row");
      var meta = el("small", "", (item.category || "general") + " · " +
        (item.createdAt || ""));
      var msg = el("p", "", item.message || ""); msg.dir = "auto";
      row.append(meta, msg);
      feedback.appendChild(row);
    });
    box.appendChild(feedback);
  }
  function initOwnerHealth() {
    var btn = document.getElementById("ownerHealthBtn");
    var input = document.getElementById("ownerTokenInput");
    var box = document.getElementById("ownerHealthBox");
    if (!btn || !input || !box || btn.dataset.bound) return;
    btn.dataset.bound = "1";
    try { input.value = sessionStorage.getItem("fateen_owner_token") || ""; }
    catch (e) { /* ignore */ }
    fetch("/api/config", { headers: { Accept: "application/json" },
      cache: "no-store" }).then(function (r) { return r.json(); })
      .then(function (cfg) {
        state.config = cfg;
        if (!cfg.ownerDashboard) {
          box.textContent = "";
          box.appendChild(el("p", "product-note", t("ownerDormant")));
        }
      }).catch(function () { /* health button reports errors */ });
    btn.addEventListener("click", function () {
      var token = input.value.trim();
      if (!token) { box.textContent = t("ownerError"); return; }
      try { sessionStorage.setItem("fateen_owner_token", token); }
      catch (e) { /* ignore */ }
      btn.disabled = true;
      fetch("/api/health", {
        headers: { Accept: "application/json",
          "x-fateen-owner-token": token },
        cache: "no-store", credentials: "same-origin"
      }).then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok) throw data;
          return data;
        });
      }).then(renderHealth).catch(function (err) {
        box.textContent = "";
        box.appendChild(el("p", "product-note",
          err && err.error && err.error.code ===
            "owner_dashboard_not_configured"
            ? t("ownerDormant") : t("ownerError")));
      }).then(function () { btn.disabled = false; });
    });
  }

  window.FATEEN_SCHEDULES = {
    render: render,
    open: function () { render(); load(true); },
    refresh: function () { return load(true); },
    updateBadge: updateBadge
  };
  document.addEventListener("fateen:lang", function () {
    initTimezone(); render();
  });
  initTimezone();
  initOwnerHealth();
  /* Due check on open, every minute while open, and on return. */
  setTimeout(function () { load(true); }, 1200);
  setInterval(function () {
    if (!document.hidden) load(true);
  }, 60_000);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) load(true);
  });
})();
