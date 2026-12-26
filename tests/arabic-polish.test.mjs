import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL("../" + f, import.meta.url), "utf8");

/* Hark #45 remainder: .4 bidi alignment, .6 joined text nodes,
   .2 Arabic past-negation grammar. (.1/.3 fixed earlier; .5 en chip
   keys and .7 foreground-mirror filter verified present below.) */

test("bidi: assistant body aligns to page side, code stays LTR-left", () => {
  const css = read("styles.css");
  assert.match(css, /html\[dir="rtl"\] \.msg-assistant \.msg-body\{text-align:right\}/);
  assert.match(css, /html\[dir="ltr"\] \.msg-assistant \.msg-body\{text-align:left\}/);
  assert.match(css, /\.msg-assistant \.msg-body pre[^{]*\{direction:ltr;text-align:left\}/);
  assert.match(read("app.js"), /body\.dir = "auto"/);
});

test("joined nodes: separators between adjacent text-bearing elements", () => {
  const app = read("app.js");
  assert.match(app, /srRole\.textContent = t\(msg\.role === "assistant" \? "assistant" : "you"\) \+ ": "/);
  assert.match(app, /err\.append\(strong, " ", p\)/);
  assert.match(read("schedule-ui.js"), /meta\.append\(titleEl, " ", sub, " ", detail\)/);
  assert.match(read("account-sync.js"), /createTextNode\(" "\)/);
  const html = read("index.html");
  assert.ok(!html.includes('data-i18n="appName">فطين</strong><small id="smartBannerSub">'));
  assert.ok(!html.includes('id="settingsPlanName">المجانية</strong><small'));
});

test("grammar: both prompt paths forbid «لا تم» past negation", () => {
  for (const f of ["functions/api/chat.js", "functions/_agent/prompt.js"]) {
    const src = read(f);
    assert.match(src, /لم \+ jussive/, f);
    assert.match(src, /never «لا تم/, f);
  }
});

test("already-fixed #45 items stay fixed (.5 en chip, .7 task log)", () => {
  const i18n = read("i18n.js");
  assert.match(i18n, /connectorSuggestTitle: "Connect \{service\}/);
  assert.match(i18n, /connectorDismiss: "Not now"/);
  assert.match(read("app.js"), /task\.background !== false/);
});
