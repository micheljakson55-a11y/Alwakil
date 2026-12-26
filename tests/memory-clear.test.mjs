import test from "node:test";import assert from "node:assert/strict";import{readFileSync}from"node:fs";
const app=readFileSync("app.js","utf8"),i18n=readFileSync("i18n.js","utf8");
test("clear keeps name/style, sets flag, toast",()=>{assert.match(app,/memoryClearedAt = Date\.now/);assert.doesNotMatch(app,/prefs\.memoryName = ""; prefs\.memoryStyle/);assert.match(app,/ignore personal facts from earlier/);assert.match(i18n,/تم مسح الذاكرة/);assert.match(i18n,/Memory cleared/);});
