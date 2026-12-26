import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");

/* Hark #39 follow-up: «طلبك بالضبط» must show the user's request only,
   never the "Conversation context: … Current request: …" wrapper that
   chat.js stores in task.prompt for the worker. */
function loadHelper() {
  const m = app.match(/function approvalRequestText\(prompt\) \{[\s\S]*?\n    \}/);
  assert.ok(m, "approvalRequestText helper present in app.js");
  return new Function(m[0] + "\nreturn approvalRequestText;")();
}

test("approval card strips server conversation context from the request", () => {
  const fn = loadHelper();
  const prompt = "Conversation context:\nUser: مرحبا\nAssistant: أهلاً\n\nCurrent request:\nأرسل بريدًا إلى test@example.com بعنوان تجربة ونص مرحبا";
  assert.equal(fn(prompt), "أرسل بريدًا إلى test@example.com بعنوان تجربة ونص مرحبا");
});

test("nested/duplicated context keeps only the last request", () => {
  const fn = loadHelper();
  const prompt = "Conversation context:\nUser: x\nAssistant: Conversation context:\nUser: y\n\nCurrent request:\nold\n\nCurrent request:\nSend an email to test@example.com";
  assert.equal(fn(prompt), "Send an email to test@example.com");
});

test("plain prompts and non-strings pass through", () => {
  const fn = loadHelper();
  assert.equal(fn("Send an email to test@example.com"), "Send an email to test@example.com");
  assert.equal(fn(undefined), "");
  assert.equal(fn(null), "");
});

test("approval card uses the helper for «طلبك بالضبط»", () => {
  assert.match(app, /var exact = clean\(approvalRequestText\(task\.prompt\)\) \|\| title;/);
});
