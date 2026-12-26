// Hark #69/#37: plain/fallback route runs server-side search for
// search/current intents instead of answering «لا أملك أداة بحث».
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  needsLiveSearch, searchResultsBlock, enrichPlainOptsWithSearch,
  SEARCH_UNAVAILABLE_BLOCK,
} from "../functions/_agent/search-fallback.js";

test("intent: Hark's live prompts need search (ar + en)", () => {
  for (const t of [
    "كم سعر الذهب اليوم في السعودية؟ اذكر المصادر",
    "ما هي أبرز فعاليات موسم الرياض هذا الأسبوع؟ مع المصادر",
    "ابحث عن أحدث أخبار الذكاء الاصطناعي في السعودية هذا الشهر ولخصها في 5 نقاط مع روابط المصادر",
    "ابحث في الإنترنت: ما هو سعر الذهب اليوم في السعودية؟ أعطني رابط المصدر",
    "What is the gold price in Saudi Arabia today? cite sources",
    "Search for the latest AI news this month with sources",
  ]) assert.equal(needsLiveSearch(t), true, t);
});

test("intent: actions/memory/code/translation are not hijacked", () => {
  for (const t of [
    "ذكرني غدًا الساعة 9 صباحًا بشرب الماء",
    "Remind me tomorrow at 9 am to drink water",
    "Remember my favorite food is kabsa",
    "تذكر أن لوني المفضل هو الأخضر",
    "اكتب كود بايثون لحساب المتوسط",
    "ترجم هذه الجملة إلى الإنجليزية: مرحبا بالعالم",
    "أرسل بريدًا إلى test@example.com بعنوان تجربة",
    "مرحبا، كيف حالك؟",
    "كمّل",
  ]) assert.equal(needsLiveSearch(t), false, t);
});

test("block: cites only listed URLs, forbids no-tool refusal", () => {
  const block = searchResultsBlock([
    { title: "Gold", url: "https://a.example/gold", snippet: "price" },
    { title: "Bad", url: "javascript:alert(1)", snippet: "x" },
    { title: "Two", url: "https://b.example/2", snippet: "y" },
  ], { source: "tavily" });
  assert.match(block, /https:\/\/a\.example\/gold/);
  assert.match(block, /https:\/\/b\.example\/2/);
  assert.ok(!block.includes("javascript:"));
  assert.match(block, /Never say you have no search tool/);
  assert.match(block, /Never cite a URL that is not listed/);
  assert.equal(searchResultsBlock([]), null);
});

test("enrich: search results land in plain prompt", async () => {
  const plainOpts = { systemPrompt: "base" };
  let query = null;
  const status = await enrichPlainOptsWithSearch({
    env: {}, text: "كم سعر الذهب اليوم في السعودية؟ اذكر المصادر",
    plainOpts,
    searchImpl: async ({ query: q }) => {
      query = q;
      return { source: "tavily", results: [
        { title: "A", url: "https://a.example/", snippet: "s" },
        { title: "B", url: "https://b.example/", snippet: "s" },
      ] };
    },
  });
  assert.equal(status.searched, true);
  assert.equal(status.results, 2);
  assert.match(query, /الذهب/);
  assert.match(plainOpts.systemPrompt, /a\.example/);
  assert.match(plainOpts.systemPrompt, /b\.example/);
});

test("enrich: search failure is honest temporary, never no-tool", async () => {
  const plainOpts = { systemPrompt: "base" };
  const status = await enrichPlainOptsWithSearch({
    env: {}, text: "ابحث عن أحدث الأخبار مع المصادر", plainOpts,
    searchImpl: async () => { throw Object.assign(
      new Error("down"), { code: "search_unavailable" }); },
  });
  assert.equal(status.searched, true);
  assert.equal(status.results, 0);
  assert.ok(plainOpts.systemPrompt.includes(SEARCH_UNAVAILABLE_BLOCK));
  assert.match(SEARCH_UNAVAILABLE_BLOCK, /تعذّر إتمام البحث الآن/);
  assert.match(SEARCH_UNAVAILABLE_BLOCK, /Do NOT say you have no search tool/);
});

test("enrich: sensitive / attachments / disabled / no-intent skip", async () => {
  const boom = async () => { throw new Error("must not search"); };
  for (const args of [
    { text: "ابحث عن سعر الذهب اليوم", privacy: { dataClass: "sensitive" } },
    { text: "ابحث عن سعر الذهب اليوم", hasAttachments: true },
    { text: "ابحث عن سعر الذهب اليوم", env: { ALWAKIL_WEB_SEARCH: "false" } },
    { text: "ذكرني غدًا بشرب الماء" },
  ]) {
    const plainOpts = { systemPrompt: "base" };
    const status = await enrichPlainOptsWithSearch({
      env: {}, plainOpts, searchImpl: boom, ...args });
    assert.equal(status.searched, false, JSON.stringify(args));
    assert.equal(plainOpts.systemPrompt, "base");
  }
});

test("wiring: every plain entry point enriches first (source guard)", () => {
  const chat = readFileSync(
    new URL("../functions/api/chat.js", import.meta.url), "utf8");
  assert.match(chat, /enrichPlainOptsWithSearch/);
  // streaming fallback, non-stream fallback, plain non-stream,
  // file-deliverable buffered, plain streaming
  assert.ok((chat.match(/await ensurePlainSearch\(\)/g) || []).length >= 5);
  assert.match(chat, /agentFallbackGenerate\(chain, plainOpts, ensurePlainSearch\)/);
  assert.match(chat, /searchBlock: plainSearchBlock/);
});

test("integration: agent-unavailable chat searches server-side (#69)", async () => {
  const { onRequest } = await import("../functions/api/chat.js");
  const originalFetch = globalThis.fetch;
  let groqSystem = "";
  let searchCalls = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("duckduckgo.com")) {
      searchCalls++;
      return new Response(
        '<a class="result__a" href="https://gold.example/sa">سعر الذهب اليوم السعودية</a>' +
        '<a class="result__snippet">سعر الذهب اليوم في السعودية محدث</a>' +
        '<a class="result__a" href="https://gold2.example/sa">ذهب السعودية اليوم</a>' +
        '<a class="result__snippet">أسعار الذهب اليوم السعودية</a>',
        { headers: { "content-type": "text/html" } });
    }
    if (u.includes("api.groq.com")) {
      const body = JSON.parse(init.body);
      groqSystem = body.messages?.[0]?.content || "";
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant",
          content: "السعر حسب المصادر https://gold.example/sa و https://gold2.example/sa" } }],
      }), { headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  try {
    // No GEMINI_API_KEY: agent route unavailable, plain Groq answers.
    const res = await onRequest({
      request: new Request("https://alwakil.pages.dev/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: [{ role: "user",
            content: "كم سعر الذهب اليوم في السعودية؟ اذكر المصادر" }],
          stream: false,
        }),
      }),
      env: { GROQ_API_KEY: "test-groq" },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.match(data.text, /gold\.example/);
    assert.ok(searchCalls >= 1, "server-side search ran");
    assert.match(groqSystem, /Live web search already ran/);
    assert.match(groqSystem, /https:\/\/gold\.example\/sa/);
    assert.match(groqSystem, /Never say you have no search tool/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
