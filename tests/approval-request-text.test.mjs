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

/* Stored prompts are whitespace-collapsed by cleanShortText (_db.js),
   so the live wrapper is single-line; PR #81's newline-only marker
   would never have matched real task records. */
test("collapsed stored wrapper (live form) strips to the request", () => {
  const fn = loadHelper();
  const prompt = "Conversation context: User: مرحبا Assistant: أهلاً Current request: أرسل بريدًا إلى test@example.com بعنوان تجربة ونص مرحبا";
  assert.equal(fn(prompt), "أرسل بريدًا إلى test@example.com بعنوان تجربة ونص مرحبا");
});

test("truncated wrapper without marker yields empty (title fallback, no leak)", () => {
  const fn = loadHelper();
  assert.equal(fn("Conversation context: User: secret chat that got cut off"), "");
});

test("plain request mentioning the marker is untouched", () => {
  const fn = loadHelper();
  assert.equal(fn("Explain the phrase Current request: in this log"), "Explain the phrase Current request: in this log");
});

test("server public task never exposes wrapper context (Hark #73)", async () => {
  const { toPublicStoredTask, publicTaskPrompt } = await import("../functions/_security/gate.js");
  const collapsed = "Conversation context: User: hi Assistant: hello Current request: Send an email to test@example.com";
  assert.equal(publicTaskPrompt({ prompt: collapsed }), "Send an email to test@example.com");
  assert.equal(publicTaskPrompt({ prompt: collapsed, requestText: "Exact request" }), "Exact request");
  assert.equal(publicTaskPrompt({ prompt: "Conversation context: User: cut off" }), "");
  assert.equal(publicTaskPrompt({ prompt: "Plain request" }), "Plain request");
  const pub = toPublicStoredTask({ id: "t1", prompt: collapsed, requestText: "Exact request" }, {});
  assert.equal(pub.prompt, "Exact request");
  assert.equal("requestText" in pub, false);
});

test("chat records requestText and never truncates the request away", () => {
  const chat = readFileSync(new URL("../functions/api/chat.js", import.meta.url), "utf8");
  assert.match(chat, /const requestText = request\.slice\(0, 4000\);/);
  assert.match(chat, /contextBudget/);
  assert.match(chat, /prompt,\n\s+requestText,/);
  const db = readFileSync(new URL("../functions/_db.js", import.meta.url), "utf8");
  assert.match(db, /input\.requestText/);
});
