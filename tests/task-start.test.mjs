// Hark #71: Tasks panel start threw ReferenceError (retryClientRequestId
// is a performRequest parameter, not in scope in createServerTask) and
// stuck on the creating label; explicit Arabic/English background
// phrasing must classify as background and never silently fall through.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classifyRequest } from "../functions/_agent/unified.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const chat = readFileSync(new URL("../functions/api/chat.js", import.meta.url), "utf8");

function slice(src, start, end) {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `missing ${start}`);
  const b = src.indexOf(end, a);
  assert.ok(b > a, `missing ${end}`);
  return src.slice(a, b);
}

test("panel task start mints its own id and restores the button on sync failure", () => {
  const fn = slice(app, "function createServerTask(prompt)", "if (els.bgTaskForm)");
  assert.ok(!fn.includes("retryClientRequestId"), "out-of-scope retry id must not be referenced");
  assert.ok(fn.includes('var clientRequestId = "req-" + uid() + uid();'));
  assert.ok(fn.includes("} catch (err) {"), "sync throw must be caught");
  assert.ok(fn.includes('els.bgTaskBtn.disabled = false'));
  assert.ok(fn.includes('t("taskCreateBtn")'));
});

test("chat retry reuses the original clientRequestId", () => {
  const fn = slice(app, "function performRequest(chat, attachments, retryClientRequestId", "var received");
  assert.ok(fn.includes('var clientRequestId = retryClientRequestId || ("req-" + uid() + uid());'));
});

test("explicit background phrasing classifies as background (ar + en)", () => {
  for (const text of [
    "نفّذ في الخلفية: ابحث عن أفضل مطاعم الرياض",
    "ابدأ مهمة خلفية: قارن أسعار الجوالات",
    "Run a background task: research laptops",
    "Do this in the background: compare prices",
  ]) {
    const c = classifyRequest(text);
    assert.equal(c.background, true, text);
    assert.ok(c.reasons.includes("explicit_background"), text);
  }
});

test("explicit background failure is honest 503, never silent foreground, and uncharged", () => {
  assert.ok(chat.includes('code: "background_unavailable"'));
  assert.ok(chat.includes("explicitBackground"));
  assert.ok(chat.includes("billing.settle(failed ? 0 : billing.estimate.points)"));
});
