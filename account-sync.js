/* Fteen accounts + sync (Supabase Auth email OTP). Dormant and honest
   until /api/config reports accounts.enabled; guest use never depends
   on this file. Sync state = chats/prefs/ideas/goals/tasks/memories
   from localStorage; server tasks/memories/projects migrate by
   adopting the account-linked guestId. */
(function () {
  "use strict";
  var ACCT_KEY = "fateen_account_v1", REV_KEY = "fateen_sync_rev_v1";
  var KEYS = { chats: "alwakil_chats_v1", prefs: "alwakil_prefs_v1",
    ideas: "fateen_ideas_v1", goals: "fateen_goals_v1",
    tasks: "alwakil_tasks_v1" };
  var cfg = null, connectorCfg = null, connectorStatus = null, connectorBusy = {}, connectorChecking = false, connectorStatusError = false, connectorCheckedAt = 0, connectorNotice = "", lastSyncedAt = 0,
    session = load(ACCT_KEY, null), revision = Number(localStorage.getItem(REV_KEY) || 0) || 0;
  var lastHash = "", pushing = false, pendingEmail = "";
  /* Magic-link tokens must leave the URL synchronously — before any
     async config fetch — so they never linger in history, screenshots
     or referrers, even when accounts are disabled. Stash in memory
     only; applied once config confirms accounts are enabled. */
  var pendingMagicSession = null;
  (function captureMagicLinkHash() {
    try {
      if (!location.hash || location.hash.indexOf("access_token=") === -1) return;
      var p = new URLSearchParams(location.hash.slice(1));
      if (p.get("access_token")) {
        pendingMagicSession = {
          access_token: p.get("access_token"),
          refresh_token: p.get("refresh_token") || "",
          expires_in: Number(p.get("expires_in")) || 3600
        };
      }
      history.replaceState(null, "", location.pathname + location.search);
    } catch (e) { /* URL parsing unavailable */ }
  })();

  function timedFetch(url, init, ms) {
    init = init || {};
    if (typeof AbortController !== "undefined" && !init.signal) {
      var ctl = new AbortController();
      init.signal = ctl.signal;
      setTimeout(function () { ctl.abort(); }, ms || 20000);
    }
    return fetch(url, init);
  }
  function load(k, f) { try { var v = JSON.parse(localStorage.getItem(k) || "null"); return v == null ? f : v; } catch (e) { return f; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function lang() { var p = load(KEYS.prefs, {}); return p.lang === "en" ? "en" : "ar"; }
  var S = {
    ar: { title: "حسابك ومزامنتك", desc: "سجّل بالبريد ليصلك رمز دخول، وتتزامن محادثتك وأفكارك وأهدافك وذاكرتك ومهامك بين أجهزتك. الضيف يبقى متاحًا دائمًا.",
      email: "البريد الإلكتروني", send: "أرسل رمز الدخول", code: "رمز الدخول من بريدك", verify: "دخول",
      sent: "أرسلنا إلى بريدك رمزًا أو رابط دخول. أدخل الرمز هنا أو افتح الرابط.", resend: "إعادة الإرسال", retrySync: "إعادة المزامنة", lastSync: "آخر مزامنة", signed: "مسجل الدخول", synced: "متزامن", syncing: "جارٍ المزامنة…",
      offline: "غير متزامن الآن — بياناتك محفوظة على هذا الجهاز وستتزامن عند عودة الاتصال.",
      out: "تسجيل الخروج", exp: "تصدير بياناتي", del: "حذف الحساب وبياناته",
      delConfirm: "سيُحذف حسابك وبياناتك المتزامنة وبيانات الضيف على الخادم نهائيًا. متابعة؟",
      err: "تعذّر إتمام ذلك الآن. حاول مرة أخرى.", badEmail: "أدخل بريدًا صحيحًا.",
      soon: "الحسابات غير مفعّلة على الخادم بعد؛ تابع كضيف وبياناتك محفوظة على هذا الجهاز.",
      connectors: "التطبيقات المتصلة", connectorsDesc: "Gmail والتقويم وDrive: قراءة وإدارة بطلبك الصريح، كل خدمة بموافقة منفصلة، والإرسال والحذف والتعديل الحساس بموافقتك قبل التنفيذ." },
    en: { title: "Your account & sync", desc: "Sign in with email to get a login code; your chat, ideas, goals, memory and tasks sync across devices. Guest stays available.",
      email: "Email", send: "Send login code", code: "Login code from your email", verify: "Sign in",
      sent: "We sent a login code or link to your email. Enter the code here or open the link.", resend: "Resend", retrySync: "Retry sync", lastSync: "Last synced", signed: "Signed in", synced: "Synced", syncing: "Syncing…",
      offline: "Not synced right now — your data is saved on this device and will sync when back online.",
      out: "Sign out", exp: "Export my data", del: "Delete account & data",
      delConfirm: "Your account, synced data and server guest data will be permanently deleted. Continue?",
      err: "That could not be completed now. Please retry.", badEmail: "Enter a valid email.",
      soon: "Accounts are not enabled on the server yet; continue as guest, your data stays on this device.",
      connectors: "Connected apps", connectorsDesc: "Gmail, Calendar and Drive: read and manage on your explicit request, each with separate consent; sending, deleting, and sensitive edits need your approval first." }
  };
  function t(k) { return S[lang()][k]; }

  function collect() {
    var state = {};
    Object.keys(KEYS).forEach(function (k) { state[k] = load(KEYS[k], k === "prefs" ? {} : []); });
    if (state.prefs) { delete state.prefs.installBannerDismissed; }
    return state;
  }
  function unionById(a, b) {
    var map = {}, out = [];
    (a || []).concat(b || []).forEach(function (x) {
      if (!x || typeof x !== "object") return;
      var id = String(x.id || JSON.stringify(x).slice(0, 80));
      if (!map[id]) { map[id] = x; out.push(x); }
      else if ((x.updatedAt || x.createdAt || 0) > (map[id].updatedAt || map[id].createdAt || 0)) {
        out[out.indexOf(map[id])] = x; map[id] = x;
      }
    });
    return out;
  }
  function merge(remote) {
    if (!remote || typeof remote !== "object") return false;
    var local = collect(), changed = false;
    ["ideas", "goals", "tasks"].forEach(function (k) {
      var merged = unionById(local[k], remote[k]).slice(0, 200);
      if (JSON.stringify(merged) !== JSON.stringify(local[k])) { save(KEYS[k], merged); changed = true; }
    });
    var chats = unionById(local.chats, remote.chats).map(function (c) {
      var other = (remote.chats || []).find(function (r) { return r && r.id === c.id; });
      var mine = (local.chats || []).find(function (r) { return r && r.id === c.id; });
      if (other && mine) {
        var msgs = window.FATEEN_CORE_UI
          ? window.FATEEN_CORE_UI.mergeMessageLists(mine.messages, other.messages)
          : unionById(mine.messages, other.messages)
            .sort(function (x, y) { return (x.createdAt || 0) - (y.createdAt || 0); });
        return Object.assign({}, c, { messages: msgs,
          updatedAt: Math.max(mine.updatedAt || 0, other.updatedAt || 0) });
      }
      return c;
    });
    if (JSON.stringify(chats) !== JSON.stringify(local.chats)) { save(KEYS.chats, chats); changed = true; }
    var prefs = Object.assign({}, remote.prefs || {}, local.prefs || {});
    prefs.memories = unionById((local.prefs || {}).memories, (remote.prefs || {}).memories)
      .filter(function (m) { return m && m.kind !== "task_summary" && !/^task summary\s*:/i.test(String(m.text || "").trim()); })
      .slice(0, 50);
    delete prefs.model; /* model routing is internal */
    if (!prefs.memoryName && remote.prefs) prefs.memoryName = remote.prefs.memoryName || "";
    if(!prefs.companionName&&remote.prefs)prefs.companionName=remote.prefs.companionName||"";
    if(!prefs.addressing&&remote.prefs)prefs.addressing=remote.prefs.addressing||"";
    if(prefs.companionName)prefs.identityDone=true;
    if (JSON.stringify(prefs) !== JSON.stringify(local.prefs)) { save(KEYS.prefs, prefs); changed = true; }
    return changed;
  }

  function authHeaders() { return { apikey: cfg.supabaseAnonKey, "Content-Type": "application/json" }; }
  var refreshInFlight = null;
  function refreshIfNeeded() {
    if (!session) return Promise.resolve(false);
    if (session.expiresAt && session.expiresAt > Date.now() + 60000) return Promise.resolve(true);
    // Single-flight: parallel refreshes with token rotation can
    // invalidate each other and spuriously sign the user out.
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = timedFetch(cfg.supabaseUrl + "/auth/v1/token?grant_type=refresh_token", {
      method: "POST", headers: authHeaders(),
      body: JSON.stringify({ refresh_token: session.refreshToken })
    }).then(function (r) {
      // Only a definitive auth rejection clears the session; a
      // transient 5xx/network failure keeps it for the next retry.
      if (r.status === 400 || r.status === 401) return null;
      return r.ok ? r.json() : false;
    }).then(function (d) {
      if (d === false) return false;
      if (!d || !d.access_token) { session = null; save(ACCT_KEY, null); render(); return false; }
      setSession(d); return true;
    }).catch(function () { return false; })
      .then(function (ok) { refreshInFlight = null; return ok; });
    return refreshInFlight;
  }
  function setSession(d) {
    session = { accessToken: d.access_token, refreshToken: d.refresh_token,
      expiresAt: Date.now() + (d.expires_in || 3600) * 1000,
      user: d.user ? { id: d.user.id, email: d.user.email || "" } : (session && session.user) };
    save(ACCT_KEY, session);
  }
  function api(path, init) {
    return refreshIfNeeded().then(function (ok) {
      if (!ok) throw new Error("auth");
      init = init || {}; init.headers = Object.assign(
        { "Content-Type": "application/json", Authorization: "Bearer " + session.accessToken }, init.headers || {});
      return timedFetch(path, init, 20000);
    });
  }
  function adoptGuest(gid) {
    if (!gid) return false;
    var guest = load("alwakil_guest_v1", null);
    if (guest && guest.id === gid) return false;
    save("alwakil_guest_v1", { id: gid, createdAt: (guest && guest.createdAt) || Date.now() });
    try { localStorage.removeItem("fateen_session_exp_v1"); } catch (e) {}
    return true;
  }
  function pullAndMerge() {
    return api("/api/sync").then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d) return false;
        revision = d.revision || 0; localStorage.setItem(REV_KEY, String(revision));
        var changed = merge(d.state);
        var guestChanged = adoptGuest(d.linkedGuestId);
        return changed || guestChanged;
      });
  }
  function push() {
    if (!session || pushing || !cfg) return Promise.resolve();
    var state = collect(), hash = JSON.stringify(state);
    if (hash === lastHash) return Promise.resolve();
    pushing = true; setStatus(t("syncing"));
    return api("/api/sync", { method: "POST",
      body: JSON.stringify({ action: "push", state: state, baseRevision: revision }) })
      .then(function (r) {
        if (r.status === 409) return r.json().then(function (d) {
          revision = d.revision || 0; merge(d.state); lastHash = "";
          return pushRetry();
        });
        if (!r.ok) throw new Error("push");
        return r.json().then(function (d) {
          revision = d.revision; localStorage.setItem(REV_KEY, String(revision));
          lastHash = hash; lastSyncedAt = Date.now(); setStatus(t("synced"));
        });
      }).catch(function () { setStatus(t("offline")); })
      .then(function () { pushing = false; });
  }
  function pushRetry() {
    pushing = false;
    return api("/api/sync", { method: "POST", body: JSON.stringify(
      { action: "push", state: collect(), baseRevision: revision }) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d) { revision = d.revision;
        localStorage.setItem(REV_KEY, String(revision)); lastHash = JSON.stringify(collect()); lastSyncedAt = Date.now(); setStatus(t("synced")); } });
  }
  function afterSignIn() { refreshConnectors();
    return api("/api/sync", { method: "POST", body: JSON.stringify({ action: "link" }) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { var g = d && adoptGuest(d.linkedGuestId);
        return pullAndMerge().then(function (changed) {
          lastHash = ""; return push().then(function () {
            render();
            if ((changed || g) && !sessionStorage.getItem("fateen_sync_reloaded")) {
              sessionStorage.setItem("fateen_sync_reloaded", "1"); location.reload();
            }
          });
        });
      });
  }
  function sendCode(email) {
    return timedFetch(cfg.supabaseUrl + "/auth/v1/otp", { method: "POST", headers: authHeaders(),
      body: JSON.stringify({ email: email, create_user: true,
        options: { email_redirect_to: location.origin + "/" } }) })
      .then(function (r) { if (!r.ok) throw new Error("otp"); pendingEmail = email; });
  }
  function verifyCode(email, code) {
    return timedFetch(cfg.supabaseUrl + "/auth/v1/verify", { method: "POST", headers: authHeaders(),
      body: JSON.stringify({ type: "email", email: email, token: code }) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (!d || !d.access_token) throw new Error("verify");
        setSession(d); return afterSignIn(); });
  }


  /* ---------- Google connectors (Muse-style connected apps) ----------
     Dormant/honest until /api/config enables them AND the user is
     signed in. Tokens never reach this file: start/disconnect/status
     are server calls with the Fteen account JWT only. */
  var CONNECTOR_SERVICES = [
    ["gmail", "ideaGmailTitle", "ideaGmailDesc"],
    ["calendar", "ideaCalendarTitle", "ideaCalendarDesc"],
    ["drive", "ideaDriveTitle", "ideaDriveDesc"]
  ];
  function it(k) {
    var dict = (window.ALWAKIL_I18N || {})[lang()] || {};
    return dict[k] || k;
  }
  function connectorState(service) {
    var rows = connectorStatus && connectorStatus.connections || [];
    return rows.find(function (r) { return r.service === service; }) ||
      { service: service, connected: false };
  }
  function refreshConnectors() {
    if (!connectorCfg || !connectorCfg.enabled || !cfg || !session) {
      connectorStatus = null; connectorChecking = false;
      connectorStatusError = false; renderConnectorSurfaces();
      return Promise.resolve();
    }
    connectorChecking = true; renderConnectorSurfaces();
    return api("/api/connectors/google").then(function (r) {
      return r.ok ? r.json() : null;
    }).then(function (d) {
      connectorChecking = false;
      if (d) { connectorStatus = d; connectorStatusError = false; connectorCheckedAt = Date.now(); }
      else connectorStatusError = true;
      renderConnectorSurfaces();
    }).catch(function () {
      connectorChecking = false; connectorStatusError = true;
      renderConnectorSurfaces();
    });
  }
  function setConnectorNotice(text) {
    connectorNotice = text || "";
    document.querySelectorAll(".connector-note").forEach(function (note) {
      note.textContent = connectorNotice || it(connectorCfg && connectorCfg.enabled && cfg
        ? "connectorReadyNote" : "connectorSoonNote");
    });
  }
  function connectorAction(service, action, btn) {
    if (connectorBusy[service]) return;
    if (action === "disconnect" && !confirm(it("connectorDisconnectConfirm"))) return;
    connectorBusy[service] = true;
    if (btn) { btn.disabled = true; btn.textContent = it("connectorWorking"); }
    api("/api/connectors/google", { method: "POST",
      body: JSON.stringify({ action: action, service: service }) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d) throw new Error("connector");
        if (action === "start" && d.authorizationUrl) {
          var ok = window.FATEEN_CORE_UI &&
            window.FATEEN_CORE_UI.isAllowedRedirect(d.authorizationUrl, "google");
          if (!ok) throw new Error("connector redirect blocked");
          location.assign(d.authorizationUrl); return;
        }
        if (action === "disconnect") setConnectorNotice(it(
          d.revokedAtGoogle === false ? "connectorDisconnectLocal" : "connectorDisconnected"));
        return refreshConnectors();
      }).catch(function () {
        setConnectorNotice(it("connectorError"));
      }).then(function () {
        connectorBusy[service] = false; renderConnectorSurfaces();
      });
  }
  function paintConnectorRow(row) {
    var service = row.dataset.connector;
    var state = connectorState(service);
    var badge = row.querySelector(".connector-state");
    var actions = row.querySelector(".connector-actions");
    var email = row.querySelector(".connector-email");
    if (!badge || !actions) return;
    actions.querySelectorAll("button").forEach(function (b) { b.remove(); });
    var enabled = !!(connectorCfg && connectorCfg.enabled && cfg);
    badge.textContent = connectorChecking && !connectorStatus
      ? it("connectorChecking") : state.upgradeNeeded
      ? it("connectorUpgrade") : state.needsReconnect
      ? it("connectorNeedsReconnect") : state.connected
      ? it("connectorConnected") : it("connectorNotConnected");
    badge.classList.toggle("is-connected", !!state.connected && !state.needsReconnect);
    badge.classList.toggle("needs-reconnect", !!state.needsReconnect);
    if (email) {
      email.hidden = !(state.connected && state.email);
      email.textContent = state.email || "";
    }
    if (!enabled) return;
    var btn = el("button", "btn btn-ghost btn-small");
    btn.type = "button";
    if (!session) {
      btn.textContent = it("connectorNeedSignIn");
      btn.addEventListener("click", function () {
        var open = document.querySelector("[data-open-panel='profilePanel']");
        if (open) open.click();
      });
      actions.appendChild(btn);
    } else if (state.connected && !state.needsReconnect) {
      btn.textContent = it("connectorDisconnect");
      btn.addEventListener("click", function () {
        connectorAction(service, "disconnect", btn);
      });
      actions.appendChild(btn);
    } else {
      btn.textContent = it(state.needsReconnect
        ? "connectorReconnect" : "connectorConnect");
      btn.addEventListener("click", function () {
        connectorAction(service, "start", btn);
      });
      actions.appendChild(btn);
      if (state.connected) {
        var disc = el("button", "btn btn-ghost btn-small", it("connectorDisconnect"));
        disc.type = "button";
        disc.addEventListener("click", function () { connectorAction(service, "disconnect", disc); });
        actions.appendChild(disc);
      }
    }
    if (connectorStatusError && session) {
      var retry = el("button", "btn btn-ghost btn-small", it("connectorRetryStatus"));
      retry.type = "button";
      retry.addEventListener("click", function () { refreshConnectors(); });
      actions.appendChild(retry);
    }
  }
  function hydrateConnectors(list, note) {
    if (!list) return;
    list.querySelectorAll("[data-connector]").forEach(paintConnectorRow);
    if (note) note.textContent = connectorNotice || (connectorStatusError
      ? it("connectorStatusError") : it(connectorCfg && connectorCfg.enabled && cfg
      ? "connectorReadyNote" : "connectorSoonNote")) +
      (connectorCheckedAt && !connectorNotice ? " · " + it("connectorLastChecked") + " " +
        new Date(connectorCheckedAt).toLocaleTimeString(lang() === "ar" ? "ar" : "en",
          { hour: "numeric", minute: "2-digit" }) : "");
  }
  function renderConnectorSurfaces() {
    document.querySelectorAll(".connector-list").forEach(function (list) {
      var note = list.parentElement &&
        list.parentElement.querySelector(".connector-note");
      hydrateConnectors(list, note);
    });
    renderConnectorsBox();
  }
  function renderConnectorsBox() {
    /* Connectors live in their own view now; remove any legacy
       duplicate box injected into the profile panel. */
    var old = document.getElementById("googleConnectorsBox");
    if (old) old.remove();
  }
  window.FATEEN_ACCOUNT = {
    api: api,
    signedIn: function () { return !!(session && session.accessToken); },
  };
  window.FATEEN_CONNECTORS = { hydrate: hydrateConnectors,
    refresh: refreshConnectors };
  document.addEventListener("fateen:lang", function () {
    render(); renderConnectorSurfaces();
  });
  function handleConnectorCallback() {
    var params = new URLSearchParams(location.search);
    var status = params.get("connectorStatus"); var callbackService = params.get("connector");
    if (!status) return;
    params.delete("connector"); params.delete("connectorStatus");
    history.replaceState(null, "", location.pathname +
      (params.toString() ? "?" + params.toString() : "") + location.hash);
    var connectorsNav = document.querySelector(
      ".nav-item[data-view-target='connectors']");
    if (connectorsNav) connectorsNav.click();
    var service = callbackService;
    setTimeout(function () {
      var label = service === "gmail" ? "Gmail" : service === "calendar"
        ? it("ideaCalendarTitle") : service === "drive" ? "Drive" : "";
      setConnectorNotice((label ? label + ": " : "") + it(status === "connected"
        ? "connectorDone" : status === "cancelled"
          ? "connectorCancelled" : status === "scope_not_granted"
            ? "connectorScope" : "connectorError"));
      refreshConnectors();
    }, 300);
  }

  /* Inline connect suggestion (Muse-style): when the user's own
     message names a service that is not usable yet, offer the real
     connect/sign-in action above the composer. Dismissible, never
     persisted, and never claims data was read. */
  var SUGGEST_SIGNALS = {
    gmail: /\b(gmail|inbox|e-?mail|mail)\b|بريد|إيميل|ايميل|جيميل/i,
    calendar: /\b(calendar|appointments?|meetings?)\b|تقويم|مواعيدي|اجتماعاتي/i,
    drive: /\b(google\s+drive|drive|my\s+(?:files?|documents?|docs?))\b|درايف|ملفاتي|مستنداتي/i
  };
  function serviceLabel(service) {
    return service === "gmail" ? "Gmail" : service === "calendar"
      ? it("ideaCalendarTitle") : "Drive";
  }
  function suggestConnector(text) {
    var host = document.getElementById("connectorSuggest");
    if (!host || !connectorCfg || !connectorCfg.enabled || !cfg) return;
    if (/لا\s*(?:تقرأ|تفحص|تفتح)|don'?t\s+(?:read|check|open)/i.test(text || "")) return;
    var service = CONNECTOR_SERVICES.map(function (x) { return x[0]; })
      .find(function (id) { return SUGGEST_SIGNALS[id].test(text || ""); });
    if (!service) return;
    var state = connectorState(service);
    if (session && state.connected && !state.needsReconnect) return;
    host.textContent = "";
    var card = el("div", "connector-suggest");
    var meta = el("div", "connector-suggest-meta");
    meta.appendChild(el("strong", "", it("connectorSuggestTitle")
      .replace("{service}", serviceLabel(service))));
    meta.appendChild(document.createTextNode(" ")); /* no joined node (Hark #45.6) */
    meta.appendChild(el("span", "", session
      ? it("connectorSuggestDesc")
      : it("connectorSuggestSignIn").replace("{service}", serviceLabel(service))));
    var actions = el("div", "connector-suggest-actions");
    var go = el("button", "btn btn-primary btn-small", it(session
      ? (state.needsReconnect ? "connectorReconnect" : "connectorConnect")
      : "connectorNeedSignIn"));
    go.type = "button";
    go.addEventListener("click", function () {
      if (!session) {
        var open = document.querySelector("[data-open-panel='profilePanel']");
        if (open) open.click();
      } else connectorAction(service, "start", go);
    });
    var dismiss = el("button", "btn btn-ghost btn-small", it("connectorDismiss"));
    dismiss.type = "button";
    dismiss.addEventListener("click", function () { host.textContent = ""; });
    actions.append(go, dismiss);
    card.append(meta, actions);
    host.appendChild(card);
  }
  document.addEventListener("fateen:user-message", function (e) {
    suggestConnector(e.detail && e.detail.text);
  });
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) refreshConnectors();
  });
  window.addEventListener("focus", function () { refreshConnectors(); });

  /* ---------- profile UI ---------- */
  var statusEl = null;
  function setStatus(text) { if (statusEl) statusEl.textContent = text; }
  function el(tag, cls, text) { var e = document.createElement(tag);
    if (cls) e.className = cls; if (text) e.textContent = text; return e; }
  function render() {
    var panel = document.querySelector("#profilePanel .panel");
    if (!panel) return;
    var old = document.getElementById("accountBox");
    if (old) old.remove();
    var box = el("div", "honest-box"); box.id = "accountBox";
    box.appendChild(el("strong", "", t("title")));
    if (!cfg) { box.appendChild(el("p", "", t("soon"))); }
    else if (!session) {
      box.appendChild(el("p", "", t("desc")));
      var form = el("form", "ftue-auth-form");
      var email = el("input", "input"); email.type = "email"; email.dir = "ltr";
      email.placeholder = "name@example.com"; email.autocomplete = "email";
      email.setAttribute("aria-label", t("email"));
      var code = el("input", "input"); code.type = "text"; code.dir = "ltr";
      code.inputMode = "numeric"; code.autocomplete = "one-time-code";
      code.placeholder = t("code"); code.hidden = true;
      var btn = el("button", "btn btn-primary", t("send")); btn.type = "submit";
      statusEl = el("p", "ftue-auth-status"); statusEl.setAttribute("role", "status");
      var resend = el("button", "btn btn-ghost btn-small", t("resend"));
      resend.type = "button"; resend.hidden = true;
      resend.addEventListener("click", function () {
        resend.disabled = true;
        sendCode(pendingEmail || email.value.trim())
          .then(function () { setStatus(t("sent")); })
          .catch(function () { setStatus(t("err")); })
          .then(function () { resend.disabled = false; });
      });
      form.append(email, code, btn, resend, statusEl);
      form.addEventListener("submit", function (e) {
        e.preventDefault(); btn.disabled = true;
        var done = function () { btn.disabled = false; };
        if (code.hidden) {
          var value = email.value.trim();
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) { setStatus(t("badEmail")); done(); return; }
          sendCode(value).then(function () { code.hidden = false; resend.hidden = false; btn.textContent = t("verify");
            setStatus(t("sent")); code.focus(); }).catch(function () { setStatus(t("err")); }).then(done);
        } else {
          verifyCode(pendingEmail || email.value.trim(), code.value.trim())
            .catch(function () { setStatus(t("err")); }).then(done);
        }
      });
      box.appendChild(form);
    } else {
      box.appendChild(el("p", "", t("signed") + ": " + ((session.user && session.user.email) || "")));
      statusEl = el("p", "ftue-auth-status", t("synced")); statusEl.setAttribute("role", "status");
      box.appendChild(statusEl);
      var row = el("div", "account-actions");
      var out = el("button", "btn btn-ghost", t("out")); out.type = "button";
      out.addEventListener("click", function () {
        timedFetch(cfg.supabaseUrl + "/auth/v1/logout", { method: "POST",
          headers: Object.assign(authHeaders(), { Authorization: "Bearer " + session.accessToken }) })
          .catch(function () {}).then(function () {
            session = null; save(ACCT_KEY, null); revision = 0;
            localStorage.setItem(REV_KEY, "0"); connectorStatus = null; render(); renderConnectorSurfaces();
          });
      });
      var exp = el("button", "btn btn-ghost", t("exp")); exp.type = "button";
      exp.addEventListener("click", function () {
        api("/api/sync", { method: "POST", body: JSON.stringify({ action: "export" }) })
          .then(function (r) { return r.json(); }).then(function (d) {
            d.local = collect();
            var blob = new Blob([JSON.stringify(d, null, 2)], { type: "application/json" });
            var a = document.createElement("a"); a.href = URL.createObjectURL(blob);
            a.download = "fateen-export.json"; a.click(); URL.revokeObjectURL(a.href);
          }).catch(function () { setStatus(t("err")); });
      });
      var del = el("button", "btn btn-ghost", t("del")); del.type = "button";
      del.addEventListener("click", function () {
        if (!confirm(t("delConfirm"))) return;
        /* Guest KV payload first (needs guest session), then account. */
        timedFetch("/api/account", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "delete", confirm: "DELETE" }) }).catch(function () {})
        .then(function () { return api("/api/sync", { method: "POST",
          body: JSON.stringify({ action: "delete-account", confirm: "DELETE" }) }); })
        .then(function (r) { if (!r.ok) throw new Error("del");
          session = null; save(ACCT_KEY, null); connectorStatus = null; render(); renderConnectorSurfaces(); })
        .catch(function () { setStatus(t("err")); });
      });
      var retry = el("button", "btn btn-ghost", t("retrySync")); retry.type = "button";
      retry.addEventListener("click", function () {
        retry.disabled = true; lastHash = "";
        pullAndMerge().then(function () { return push(); })
          .then(function () {
            if (lastSyncedAt) setStatus(t("synced") + " · " + t("lastSync") + " " +
              new Date(lastSyncedAt).toLocaleTimeString(lang() === "ar" ? "ar" : "en",
                { hour: "numeric", minute: "2-digit" }));
          }).catch(function () { setStatus(t("offline")); })
          .then(function () { retry.disabled = false; });
      });
      row.append(out, retry, exp, del); box.appendChild(row);
    }
    var anchor = document.getElementById("accountAnchor");
    var connectorsBox = document.getElementById("googleConnectorsBox");
    if (anchor) anchor.replaceWith(box);
    else if (connectorsBox) panel.insertBefore(box, connectorsBox);
    else {
      var first = panel.querySelector(".honest-box");
      if (first) panel.insertBefore(box, first); else panel.appendChild(box);
    }
    renderConnectorsBox();
    var sub = document.querySelector("[data-i18n='accountSoon']");
    if (sub && cfg) sub.textContent = session ? t("signed") : t("title");
  }

  /* Landing/FTUE email forms: real OTP when enabled. */
  function wireLandingForms() {
    document.querySelectorAll(".ftue-auth-form").forEach(function (form) {
      if (form.closest("#accountBox")) return;
      form.addEventListener("submit", function (e) {
        if (!cfg) return; /* app.js honest soon-message handles it */
        e.preventDefault(); e.stopImmediatePropagation();
        var email = form.querySelector("input[type='email']");
        var pass = form.querySelector("input[type='password']");
        var status = form.parentElement.querySelector(".ftue-auth-status");
        var show = function (msg) { if (status) { status.hidden = false; status.textContent = msg; } };
        if (!pass || pass.dataset.mode !== "code") {
          var value = email ? email.value.trim() : "";
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) { show(t("badEmail")); return; }
          sendCode(value).then(function () {
            if (pass) { pass.dataset.mode = "code"; pass.type = "text";
              pass.inputMode = "numeric"; pass.placeholder = t("code"); pass.value = ""; pass.focus(); }
            show(t("sent"));
          }).catch(function () { show(t("err")); });
        } else {
          verifyCode(pendingEmail || email.value.trim(), pass.value.trim())
            .then(function () { location.reload(); })
            .catch(function () { show(t("err")); });
        }
      }, true);
    });
  }

  function handleMagicLink() {
    if (!pendingMagicSession) return false;
    var magic = pendingMagicSession;
    pendingMagicSession = null;
    setSession(magic);
    return true;
  }

  timedFetch("/api/config", null, 10000).then(function (r) { return r.json(); }).then(function (d) {
    if (d && d.accounts && d.accounts.enabled) cfg = d.accounts;
    if (d && d.connectors && d.connectors.google) {
      connectorCfg = d.connectors.google;
      window.FATEEN_MESSAGING = { whatsapp: d.connectors.whatsapp,
        telegram: d.connectors.telegram };
    }
    render(); wireLandingForms(); handleConnectorCallback();
    refreshConnectors();
    if (!cfg) return;
    var magic = handleMagicLink();
    if (session) {
      refreshIfNeeded().then(function (ok) {
        if (!ok) { render(); return; }
        var boot = magic ? afterSignIn() : pullAndMerge().then(function (changed) {
          if (changed && !sessionStorage.getItem("fateen_sync_reloaded")) {
            sessionStorage.setItem("fateen_sync_reloaded", "1"); location.reload(); return;
          }
          lastHash = JSON.stringify(collect()); render();
        });
        boot.catch(function () { setStatus(t("offline")); });
      });
      setInterval(push, 5000);
      document.addEventListener("visibilitychange", function () {
        if (document.visibilityState === "hidden") push();
      });
      window.addEventListener("online", push);
    }
  }).catch(function () { render(); renderConnectorSurfaces(); });
})();
