// Hark #39: approval before-summaries must be plain language with
// the exact recipient/subject/body — never raw tool id + JSON.
import test from "node:test";
import assert from "node:assert/strict";
import { describeApproval, approvalTitle } from "../functions/_tools/approval-summary.js";

test("gmail_send Arabic summary shows recipient, subject, body", () => {
  const text = describeApproval("gmail_send", {
    to: "test@example.com", subject: "تجربة", body: "مرحبا",
  }, "ar");
  assert.match(text, /إرسال بريد إلكتروني/);
  assert.match(text, /إلى: test@example\.com/);
  assert.match(text, /الموضوع: تجربة/);
  assert.match(text, /النص: مرحبا/);
  assert.doesNotMatch(text, /gmail_send|\{|\}/);
});

test("gmail_send English summary, array recipients", () => {
  const text = describeApproval("gmail_send", {
    to: ["a@example.com", "b@example.com"], subject: "Hi", body: "Hello",
  }, "en");
  assert.match(text, /Send an email/);
  assert.match(text, /To: a@example\.com/);
  assert.match(text, /b@example\.com/);
  assert.doesNotMatch(text, /\{|\}/);
});

test("calendar event shows title and start/end objects", () => {
  const text = describeApproval("calendar_create_event", {
    summary: "اجتماع", start: { dateTime: "2026-12-26T20:00:00+03:00" },
    end: { dateTime: "2026-12-26T21:00:00+03:00" },
  }, "ar");
  assert.match(text, /إنشاء موعد/);
  assert.match(text, /العنوان: اجتماع/);
  assert.match(text, /2026-12-26T20:00/);
});

test("unknown tool lists every scalar arg, nothing hidden", () => {
  const text = describeApproval("some_tool", { target: "x", count: 3 }, "en");
  assert.match(text, /some tool/);
  assert.match(text, /target: x/);
  assert.match(text, /count: 3/);
});

test("long body is capped, summary bounded", () => {
  const text = describeApproval("gmail_send", {
    to: "a@example.com", subject: "s", body: "x".repeat(5000),
  }, "en");
  assert.ok(text.length <= 900);
  assert.match(text, /…/);
});

test("missing/empty args still produce a title", () => {
  assert.equal(approvalTitle("gmail_send", "ar"), "إرسال بريد إلكتروني");
  assert.equal(describeApproval("gmail_send", null, "en"), "Send an email");
  assert.equal(describeApproval("", {}, "ar"), "إجراء");
});
