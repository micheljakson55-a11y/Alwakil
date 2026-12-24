/* Fateen accounts + sync (Supabase Auth email OTP). Dormant and honest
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
  var cfg = null, session = load(ACCT_KEY, null), revision = Number(localStorage.getItem(REV_KEY) || 0) || 0;
  var lastHash = "", pushing = false, pendingEmail = "";

  function load(k, f) { try { var v = JSON.parse(localStorage.getItem(k) || "null"); return v == null ? f : v; } catch (e) { return f; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function lang() { var p = load(KEYS.prefs, {}); return p.lang === "en" ? "en" : "ar"; }
  var S = {
    ar: { title: "حسابك ومزامنتك", desc: "سجّل بالبريد ليصلك رمز دخول، وتتزامن محادثتك وأفكارك وأهدافك وذاكرتك ومهامك بين أجهزتك. الضيف يبقى متاحًا دائمًا.",
      email: "البريد الإلكتروني", send: "أرسل رمز الدخول", code: "رمز الدخول من بريدك", verify: "دخول",
      sent: "أرسلنا رمزًا إلى بريدك. أدخله هنا.", signed: "مسجل الدخول", synced: "متزامن", syncing: "جارٍ المزامنة…",
      offline: "غير متزامن الآن — بياناتك محفوظة على هذا الجهاز وستتزامن عند عودة الاتصال.",
      out: "تسجيل الخروج", exp: "تصدير بياناتي", del: "حذف الحساب وبياناته",
      delConfirm: "سيُحذف حسابك وبياناتك المتزامنة وبيانات الضيف على الخادم نهائيًا. متابعة؟",
      err: "تعذّر إتمام ذلك الآن. حاول مرة أخرى.", badEmail: "أدخل بريدًا صحيحًا.",
      soon: "الحسابات غير مفعّلة على الخادم بعد؛ تابع كضيف وبياناتك محفوظة على هذا الجهاز." },
    en: { title: "Your account & sync", desc: "Sign in with email to get a login code; your chat, ideas, goals, memory and tasks sync across devices. Guest stays available.",
      email: "Email", send: "Send login code", code: "Login code from your email", verify: "Sign in",
      sent: "We sent a code to your email. Enter it here.", signed: "Signed in", synced: "Synced", syncing: "Syncing…",
      offline: "Not synced right now — your data is saved on this device and will sync when back online.",
      out: "Sign out", exp: "Export my data", del: "Delete account & data",
      delConfirm: "Your account, synced data and server guest data will be permanently deleted. Continue?",
      err: "That could not be completed now. Please retry.", badEmail: "Enter a valid email.",
      soon: "Accounts are not enabled on the server yet; continue as guest, your data stays on this device." }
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
        var msgs = unionById(mine.messages, other.messages)
          .sort(function (x, y) { return (x.createdAt || 0) - (y.createdAt || 0); });
        return Object.assign({}, c, { messages: msgs,
          updatedAt: Math.max(mine.updatedAt || 0, other.updatedAt || 0) });
      }
      return c;
    });
    if (JSON.stringify(chats) !== JSON.stringify(local.chats)) { save(KEYS.chats, chats); changed = true; }
    var prefs = Object.assign({}, remote.prefs || {}, local.prefs || {});
    prefs.memories = unionById((local.prefs || {}).memories, (remote.prefs || {}).memories).slice(0, 50);
    if (!prefs.memoryName && remote.prefs) prefs.memoryName = remote.prefs.memoryName || "";
    if (JSON.stringify(prefs) !== JSON.stringify(local.prefs)) { save(KEYS.prefs, prefs); changed = true; }
    return changed;
  }

  function authHeaders() { return { apikey: cfg.supabaseAnonKey, "Content-Type": "application/json" }; }
  function refreshIfNeeded() {
    if (!session) return Promise.resolve(false);
    if (session.expiresAt && session.expiresAt > Date.now() + 60000) return Promise.resolve(true);
    return fetch(cfg.supabaseUrl + "/auth/v1/token?grant_type=refresh_token", {
      method: "POST", headers: authHeaders(),
      body: JSON.stringify({ refresh_token: session.refreshToken })
    }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (!d || !d.access_token) { session = null; save(ACCT_KEY, null); render(); return false; }
      setSession(d); return true;
    }).catch(function () { return false; });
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
      return fetch(path, init);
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
          lastHash = hash; setStatus(t("synced"));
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
        localStorage.setItem(REV_KEY, String(revision)); lastHash = JSON.stringify(collect()); setStatus(t("synced")); } });
  }
  function afterSignIn() {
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
    return fetch(cfg.supabaseUrl + "/auth/v1/otp", { method: "POST", headers: authHeaders(),
      body: JSON.stringify({ email: email, create_user: true,
        options: { email_redirect_to: location.origin + "/" } }) })
      .then(function (r) { if (!r.ok) throw new Error("otp"); pendingEmail = email; });
  }
  function verifyCode(email, code) {
    return fetch(cfg.supabaseUrl + "/auth/v1/verify", { method: "POST", headers: authHeaders(),
      body: JSON.stringify({ type: "email", email: email, token: code }) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (!d || !d.access_token) throw new Error("verify");
        setSession(d); return afterSignIn(); });
  }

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
      form.append(email, code, btn, statusEl);
      form.addEventListener("submit", function (e) {
        e.preventDefault(); btn.disabled = true;
        var done = function () { btn.disabled = false; };
        if (code.hidden) {
          var value = email.value.trim();
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) { setStatus(t("badEmail")); done(); return; }
          sendCode(value).then(function () { code.hidden = false; btn.textContent = t("verify");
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
        fetch(cfg.supabaseUrl + "/auth/v1/logout", { method: "POST",
          headers: Object.assign(authHeaders(), { Authorization: "Bearer " + session.accessToken }) })
          .catch(function () {}).then(function () {
            session = null; save(ACCT_KEY, null); revision = 0;
            localStorage.setItem(REV_KEY, "0"); render();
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
        fetch("/api/account", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "delete", confirm: "DELETE" }) }).catch(function () {})
        .then(function () { return api("/api/sync", { method: "POST",
          body: JSON.stringify({ action: "delete-account", confirm: "DELETE" }) }); })
        .then(function (r) { if (!r.ok) throw new Error("del");
          session = null; save(ACCT_KEY, null); render(); })
        .catch(function () { setStatus(t("err")); });
      });
      row.append(out, exp, del); box.appendChild(row);
    }
    var anchor = panel.querySelector(".honest-box");
    if (anchor) { anchor.replaceWith(box); } else panel.appendChild(box);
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
    if (!location.hash || location.hash.indexOf("access_token=") === -1) return false;
    var p = new URLSearchParams(location.hash.slice(1));
    if (!p.get("access_token")) return false;
    setSession({ access_token: p.get("access_token"),
      refresh_token: p.get("refresh_token"), expires_in: Number(p.get("expires_in") || 3600) });
    history.replaceState(null, "", location.pathname + location.search);
    return true;
  }

  fetch("/api/config").then(function (r) { return r.json(); }).then(function (d) {
    if (d && d.accounts && d.accounts.enabled) cfg = d.accounts;
    render(); wireLandingForms();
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
  }).catch(function () { render(); });
})();
