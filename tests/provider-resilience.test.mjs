// Regression tests for the recurring «الخادم غير متاح حالياً»
// failure (2026-12-25): broad privacy keywords poisoned routing,
// 413s surfaced as generic 502s, and stale error cards stacked.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { classifyPrivacy } from "../functions/_providers/catalog.js";
import {
  ProviderError, providerErrorFromResponse, resetProviderQueuesForTests,
} from "../functions/_providers/shared.js";
import {
  generateWithFallback, resetCircuitsForTests,
} from "../functions/_providers/router.js";
import { toGeminiParameters } from "../functions/_tools/validate.js";
import { presentDecisionTool } from "../functions/_tools/decision.js";

const msg = (content) => ({ role: "user", content });

test("privacy: «بطاقة قرار» and ordinary words are not sensitive", () => {
  const p = classifyPrivacy({ messages: [msg(
    "جهّز لي بطاقة قرار فيها ملخص قبل، وخيار أخير «خلّها». أبي أبدأ مشروع صغير صحي ومفيد، وش المفتاح لنجاحه؟")] });
  assert.notEqual(p.dataClass, "sensitive");
  assert.equal(p.geminiFreeAllowed, true);
});

test("privacy: real finance/credential content still gates", () => {
  for (const text of [
    "وش راتبي هذا الشهر؟", "my salary and bank account",
    "كلمة المرور هي كذا", "رقم الهوية الوطنية",
    "بطاقة ائتمان جديدة", "send it to my gmail",
  ]) {
    const p = classifyPrivacy({ messages: [msg(text)] });
    assert.equal(p.dataClass, "sensitive", text);
    assert.equal(p.geminiFreeAllowed, false, text);
  }
});

test("privacy: an old keyword beyond the recent window does not poison forever", () => {
  const history = [msg("تكلمنا عن الراتب قبل شهر"),
    ...Array.from({ length: 20 }, (_, i) => msg(`رسالة عادية ${i}`))];
  const p = classifyPrivacy({ messages: history });
  assert.notEqual(p.dataClass, "sensitive");
});

test("413 maps to provider_rejected_request so the router trims/retries", async () => {
  const err = await providerErrorFromResponse(
    new Response("too large", { status: 413 }), {});
  assert.equal(err.code, "provider_rejected_request");
  assert.equal(err.status, 400);
});

function fakeProvider(id, behavior) {
  return {
    id,
    isConfigured: () => true,
    resolveModel: () => `${id}-model`,
    generate: behavior,
    stream: behavior,
  };
}

test("fallback: provider 429 -> next provider answers in same request", async () => {
  resetCircuitsForTests(); resetProviderQueuesForTests();
  const chain = [
    { provider: fakeProvider("gemini", async () => {
        throw new ProviderError(429, "provider_quota_exceeded", "quota"); }),
      model: "g1" },
    { provider: fakeProvider("groq", async () => ({ text: "تمام" })),
      model: "q1" },
  ];
  const out = await generateWithFallback(chain, {
    env: {}, messages: [msg("مرحباً")], backoffSleep: async () => {},
  });
  assert.equal(out.text, "تمام");
  assert.equal(out.providerId, "groq");
});

test("fallback: payload rejection -> next provider gets trimmed history", async () => {
  resetCircuitsForTests(); resetProviderQueuesForTests();
  let seenChars = 0;
  const long = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user", content: "x".repeat(4000),
  }));
  const chain = [
    { provider: fakeProvider("groq", async () => {
        throw new ProviderError(400, "provider_rejected_request", "too big"); }),
      model: "q1" },
    { provider: fakeProvider("openrouter", async (opts) => {
        seenChars = opts.messages.reduce((n, m) => n + m.content.length, 0);
        return { text: "ok" };
      }), model: "o1" },
  ];
  const out = await generateWithFallback(chain, {
    env: {}, messages: long, backoffSleep: async () => {},
  });
  assert.equal(out.text, "ok");
  assert.ok(seenChars <= 24_000, `trimmed to ${seenChars}`);
});

test("fallback: all providers down -> one honest provider error", async () => {
  resetCircuitsForTests(); resetProviderQueuesForTests();
  const down = async () => {
    throw new ProviderError(502, "provider_unavailable", "down");
  };
  const chain = [
    { provider: fakeProvider("gemini", down), model: "g1" },
    { provider: fakeProvider("groq", down), model: "q1" },
  ];
  await assert.rejects(
    generateWithFallback(chain, {
      env: {}, messages: [msg("hi")], backoffSleep: async () => {},
    }),
    (err) => err.code === "provider_unavailable");
});

test("gemini declarations: unsupported schema keywords stripped, incl. present_decision", () => {
  const params = toGeminiParameters(presentDecisionTool.inputSchema);
  const flat = JSON.stringify(params);
  for (const kw of ["additionalProperties", "minLength", "maxLength"]) {
    assert.ok(!flat.includes(kw), kw);
  }
  assert.equal(params.properties.options.items.properties.kind.enum.length, 2);
});

test("frontend: single error card + specific providers-busy message + retry resend", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const i18n = readFileSync(new URL("../i18n.js", import.meta.url), "utf8");
  assert.ok(app.includes('idx === chat.messages.length - 1'));
  assert.ok(app.includes("errorProvidersBusy"));
  assert.ok(i18n.includes("كل مزوّدي النماذج مشغولون حالياً"));
  // Retry pops the failed assistant turn and resends the same user
  // message once (no duplicate user bubble).
  assert.ok(app.includes("chat.messages.pop();"));
  assert.ok(app.includes("performRequest(chat, attachments, retryKey);"));
});
