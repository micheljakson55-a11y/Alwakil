// Hark #77: Settings — in-app notifications toggle persists, no
// duplicate destinations, way back from view rows, owner row hidden
// from guests, agent initial not read as text.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const html = read("index.html"), app = read("app.js"),
  i18n = read("i18n.js"), sched = read("schedule-ui.js"),
  css = read("styles.css");

test("in-app notifications is a real persisted switch", () => {
  assert.match(html, /id="inAppNotifToggle" role="switch" aria-checked=/);
  assert.match(html, /id="inAppNotifValue"/);
  assert.match(app, /prefs\.inAppNotifications = prefs\.inAppNotifications !== false/);
  assert.match(app, /inAppNotifToggle\.addEventListener\("click"[\s\S]{0,300}savePrefs\(\)/);
  assert.match(app, /setAttribute\("aria-checked"/);
  assert.match(i18n, /notificationsOff: "مقفلة"/);
  assert.match(i18n, /notificationsOff: "Off"/);
  // Real effect: reminder surfacing + badge respect the pref.
  assert.match(sched, /inAppNotificationsEnabled\(\)/);
  assert.match(sched, /browserNotify\(notification\) \{\s*\n\s*if \(!inAppNotificationsEnabled\(\)\) return;/);
});

test("no two Settings root rows open the same destination", () => {
  const root = html.slice(html.indexOf('id="settingsRoot"'),
    html.indexOf('id="settingsPage-'));
  for (const attr of ["data-settings-page", "data-view-target", "data-open-panel"]) {
    const vals = [...root.matchAll(new RegExp(attr + '="([^"]+)"', "g"))]
      .map((m) => m[1]);
    assert.equal(new Set(vals).size, vals.length, `${attr}: ${vals}`);
  }
  for (const gone of ["switchAccount", "messagingChannels", "codeTools",
    "helpSupport", "historyData"])
    assert.ok(!root.includes(`data-i18n="${gone}"`), gone);
});

test("view rows leaving Settings offer a way back", () => {
  assert.match(html, /id="settingsReturnBtn"[^>]*data-i18n="backToSettings"/);
  assert.match(app, /settingsReturnPage = settingsPage/);
  assert.match(app, /settingsReturnBtn\.hidden = false/);
  assert.match(app, /openPanel\("settingsPanel"\)/);
  assert.match(i18n, /backToSettings: "رجوع إلى الإعدادات"/);
  assert.match(i18n, /backToSettings: "Back to Settings"/);
});

test("owner row hidden unless server reports ownerDashboard", () => {
  assert.match(html, /id="settingsOwnerRow" data-settings-page="owner" hidden/);
  assert.match(app, /ownerDashboard: cfg\.ownerDashboard === true/);
  assert.match(app, /settingsOwnerRow\.hidden =\s*\n?\s*!\(typeof appConfig/);
  // Settings search must not unhide it for guests.
  assert.match(app, /row\.id === "settingsOwnerRow"/);
});

test("agent initial is not text; identity label/value separated", () => {
  assert.match(html, /id="settingsAgentInitial" data-initial="ف" aria-hidden="true"><\/span>/);
  assert.match(css, /\.settings-agent-mark::before\{content:attr\(data-initial\)\}/);
  assert.match(app, /settingsAgentInitial\.dataset\.initial=/);
  assert.ok(!app.includes("settingsAgentInitial.textContent"));
  assert.match(html, /data-i18n="agentNameLabel">[^<]*<\/span> <strong id="identityAgentName">/);
  assert.match(html, /data-i18n="addressingLabel">[^<]*<\/span> <strong id="identityAddressingValue">/);
});
