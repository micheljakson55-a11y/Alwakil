// Hark #76: reply language follows the user's latest message
// (including background task results), one assistant name, and no
// reply opens with a self-introduction unless asked who it is.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  detectReplyLanguage, extractCompanionName, languageIdentityBlock,
  stripSelfIntroduction,
} from "../functions/_agent/language.js";
import { sanitizeFinalText } from "../functions/_agent/quality.js";
import {
  buildStepMessages, buildFinalResult, taskReplyLanguage,
} from "../tasks-worker/src/index.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("latest-message language detection (Hark acceptance prompts)", () => {
  assert.equal(detectReplyLanguage(
    "Run a background task: find the top 5 restaurants in Riyadh and compare them in a table"), "en");
  assert.equal(detectReplyLanguage(
    "Research the latest news about electric cars in Saudi Arabia"), "en");
  assert.equal(detectReplyLanguage("ابحث عن أفضل مطاعم الرياض وقارن بينها"), "ar");
  assert.equal(detectReplyLanguage("شغّل مهمة في الخلفية: قارن أسعار ChatGPT وClaude"), "ar");
  // Explicit language request wins over the message's own script.
  assert.equal(detectReplyLanguage("اشرح لي هذا بالإنجليزية من فضلك"), "en");
  assert.equal(detectReplyLanguage("Explain this in Arabic please"), "ar");
  // Worker wrapper marker wins over mixed objective context.
  assert.equal(detectReplyLanguage(
    "Reply language: en — entirely in English\nObjective:\nConversation context:\nUser: مرحبا بالعالم هذا سياق عربي طويل\n\nCurrent request:\nCompare them"), "en");
  // No letters -> fallback.
  assert.equal(detectReplyLanguage("123 ?", "en"), "en");
  assert.equal(detectReplyLanguage("", "ar"), "ar");
});

test("language/identity block: explicit this-turn language, one name, no intro", () => {
  const en = languageIdentityBlock({
    text: "What is my favorite food?",
    memory: "Your companion name chosen by the user is Teu; that is your one name.",
  });
  assert.ok(en.includes("Reply language for THIS turn: English"));
  assert.ok(en.includes("even if earlier messages, memory, or the interface are in Arabic"));
  assert.ok(en.includes("your one name in this conversation is Teu"));
  assert.ok(en.includes("not Fteen, not فطين"));
  assert.ok(en.includes("Do not introduce yourself"));
  const ar = languageIdentityBlock({ text: "ما هو طعامي المفضل؟", memory: "" });
  assert.ok(ar.includes("Reply language for THIS turn: Arabic"));
  assert.ok(ar.includes("your one name in this conversation is فطين"));
  assert.equal(extractCompanionName("companion name chosen by the user is أليكس; x"), "أليكس");
  assert.equal(extractCompanionName(""), "");
});

test("stripSelfIntroduction drops leading intros, keeps apologies and bare answers", () => {
  assert.equal(stripSelfIntroduction("أنا فطين. إليك النتيجة النهائية للمهمة"),
    "إليك النتيجة النهائية للمهمة");
  assert.equal(stripSelfIntroduction("أنا أليكس. هذه هي النتيجة"), "هذه هي النتيجة");
  assert.equal(stripSelfIntroduction("أنا تيو، مساعدك الذكي فطين. إليك الجواب"),
    "إليك الجواب");
  assert.equal(stripSelfIntroduction(
    "أهلاً بك يا لوسايبون، أنا إيلان. تذّكرتُ أن طعامك المفضّل هو الكبسة."),
    "أهلاً بك يا لوسايبون. تذّكرتُ أن طعامك المفضّل هو الكبسة.");
  assert.equal(stripSelfIntroduction(
    "I am Teu, your AI companion and assistant Fteen. Here is the result."),
    "Here is the result.");
  assert.equal(stripSelfIntroduction("I am Fteen. Here are the top 5."),
    "Here are the top 5.");
  // Not introductions / the whole answer: untouched.
  assert.equal(stripSelfIntroduction("أنا آسف، لم أجد نتائج. جرّب مرة أخرى."),
    "أنا آسف، لم أجد نتائج. جرّب مرة أخرى.");
  assert.equal(stripSelfIntroduction("I am sorry, no results. Try again."),
    "I am sorry, no results. Try again.");
  assert.equal(stripSelfIntroduction("أنا فطين."), "أنا فطين.");
  // Wired into final-text sanitising.
  assert.equal(sanitizeFinalText("أنا فطين. إليك الجواب"), "إليك الجواب");
});

test("worker: stored request language + name ride every step incl. summary", () => {
  const plan = [
    { id: "step-1", label: "Plan the task steps", status: "completed", kind: "plan", result: "1. Search" },
    { id: "step-2", label: "Gather evidence", status: "pending", kind: "work" },
    { id: "step-3", label: "Write the final result", status: "pending", kind: "summary" },
  ];
  const task = {
    id: "task-1",
    prompt: "Conversation context:\nUser: مرحبا، أنا أليكس وأحب الكبسة كثيراً جداً\n\nCurrent request:\nRun a background task: find the top 5 restaurants in Riyadh",
    requestText: "Run a background task: find the top 5 restaurants in Riyadh",
    metadata: { language: "en", companionName: "Teu" },
  };
  assert.equal(taskReplyLanguage(task), "en");
  for (const idx of [1, 2]) {
    const [msg] = buildStepMessages(task, plan, idx);
    assert.ok(msg.content.includes("Reply language: en"), `step ${idx}`);
    assert.ok(msg.content.includes("entirely in English"), `step ${idx}`);
    assert.ok(msg.content.includes("Assistant name: Teu"), `step ${idx}`);
    assert.ok(msg.content.includes("never call yourself Fteen"), `step ${idx}`);
    assert.ok(msg.content.includes("Do not introduce yourself"), `step ${idx}`);
  }
  const [summary] = buildStepMessages(task, plan, 2);
  assert.ok(summary.content.includes("Write the final result entirely in English"));
  // Older task without metadata: language from the current request,
  // not the Arabic conversation context.
  const legacy = { ...task, metadata: {} };
  assert.equal(taskReplyLanguage(legacy), "en");
  const arabicTask = {
    id: "t2", requestText: "ابحث عن أخبار السيارات الكهربائية",
    metadata: { language: "ar" },
  };
  assert.equal(taskReplyLanguage(arabicTask), "ar");
  // Final result never opens with the intro.
  const done = [
    { id: "s1", label: "Write the final result", status: "completed", kind: "summary",
      result: "أنا فطين. إليك النتيجة النهائية" },
  ];
  assert.equal(buildFinalResult(done, {}, "قارن المطاعم"), "إليك النتيجة النهائية");
});

test("wiring: every route carries the block; no prompt asks for an introduction", () => {
  const chat = read("functions/api/chat.js");
  assert.ok(chat.includes("languageIdentityBlock({ text: query"));
  assert.ok(chat.includes("languageIdentityBlock({ text: last"));
  assert.ok(chat.includes("language: detectReplyLanguage(lastUserMessage(parsed.messages))"));
  assert.ok(chat.includes("companionName: extractCompanionName(parsed.memory)"));
  assert.ok(!chat.includes("Introduce yourself with ONE name"));
  assert.ok(!chat.includes("Introduce yourself with one name"));
  const app = read("app.js");
  assert.ok(!app.includes("use it naturally when introducing yourself"));
  assert.ok(app.includes("Reply in the language of the user's latest message"));
  const prompt = read("functions/_agent/prompt.js");
  assert.ok(prompt.includes("Never open with a self-introduction"));
});
