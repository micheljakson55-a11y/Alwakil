// Keyed search providers (Tavily, Brave) with DuckDuckGo fallback.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  runWebSearch, parseTavilyResponse, parseBraveResponse, keyedSearchProviders, cleanSnippet,
  parseBingRss, publicSearchConfig,
} from "../functions/_tools/search.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" } });
const DDG = `<a class="result__a" href="https://example.com/ddg">DDG title</a>
<a class="result__snippet">ddg snippet</a>`;

function router(handlers) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    for (const [prefix, fn] of handlers) if (u.startsWith(prefix)) return fn(u, init);
    return new Response("", { status: 404 });
  };
  return { calls, fetchImpl };
}

test("no keys: provider list empty, DuckDuckGo path unchanged", async () => {
  assert.deepEqual(keyedSearchProviders({}), []);
  const { calls, fetchImpl } = router([["https://html.duckduckgo.com", () =>
    new Response(DDG, { headers: { "content-type": "text/html" } })]]);
  const out = await runWebSearch({ query: "x", maxResults: 3 }, { fetchImpl, env: {} });
  assert.equal(out.source, "duckduckgo");
  assert.ok(calls.every((c) => !c.url.includes("tavily") && !c.url.includes("brave")));
});

test("Tavily first when TAVILY_API_KEY is set; clean snippets; bearer auth", async () => {
  const { calls, fetchImpl } = router([["https://api.tavily.com/search", () => json({
    results: [
      { title: "<b>T1</b>", url: "https://a.example/1", content: "line  one\n<i>two</i> &amp; three" },
      { title: "dup", url: "https://a.example/1", content: "dup" },
      { title: "bad", url: "javascript:alert(1)", content: "x" },
      { title: "T2", url: "https://a.example/2", content: "c2" },
    ] })]]);
  const out = await runWebSearch({ query: "الرياض", maxResults: 5 },
    { fetchImpl, env: { TAVILY_API_KEY: "tvly-test" } });
  assert.equal(out.source, "tavily");
  assert.equal(out.untrusted, true);
  assert.deepEqual(out.results, [
    { title: "T1", url: "https://a.example/1", snippet: "line one two & three" },
    { title: "T2", url: "https://a.example/2", snippet: "c2" },
  ]);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, "Bearer tvly-test");
  assert.equal(JSON.parse(calls[0].init.body).max_results, 5);
});

test("Brave parses web.results, sends subscription token, Arabic search_lang", async () => {
  const { calls, fetchImpl } = router([["https://api.search.brave.com/", () => json({
    web: { results: [{ title: "B1", url: "https://b.example/", description: "<strong>hi</strong> there",
      extra_snippets: ["more"] }] } })]]);
  const out = await runWebSearch({ query: "مطاعم جدة", maxResults: 2 },
    { fetchImpl, env: { BRAVE_API_KEY: "brv" } });
  assert.equal(out.source, "brave");
  assert.equal(out.results[0].snippet, "hi there … more");
  assert.equal(calls[0].init.headers["x-subscription-token"], "brv");
  assert.match(calls[0].url, /search_lang=ar/);
  assert.match(calls[0].url, /count=2/);
});

test("Tavily failure falls back to Brave, then DuckDuckGo", async () => {
  const { fetchImpl } = router([
    ["https://api.tavily.com/", () => json({ error: "quota" }, 429)],
    ["https://api.search.brave.com/", () => json({ web: { results: [] } })],
    ["https://html.duckduckgo.com", () => new Response(DDG, { headers: { "content-type": "text/html" } })],
  ]);
  const out = await runWebSearch({ query: "q" }, { fetchImpl,
    env: { TAVILY_API_KEY: "t", BRAVE_API_KEY: "b" } });
  assert.equal(out.source, "duckduckgo");
  assert.equal(out.results[0].url, "https://example.com/ddg");
});

test("keyed provider timeout does not hang and falls through", async () => {
  const { fetchImpl } = router([
    ["https://api.tavily.com/", (u, init) => new Promise((_, reject) =>
      init.signal.addEventListener("abort", () => reject(new Error("aborted"))))],
    ["https://html.duckduckgo.com", () => new Response(DDG, { headers: { "content-type": "text/html" } })],
  ]);
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, Math.min(ms, 5), ...a);
  try {
    const out = await runWebSearch({ query: "q" }, { fetchImpl, env: { TAVILY_API_KEY: "t" } });
    assert.equal(out.source, "duckduckgo");
  } finally { globalThis.setTimeout = realSetTimeout; }
});

test("SEARCH_PROVIDER picks order or forces the free path", () => {
  const env = { TAVILY_API_KEY: "t", BRAVE_API_KEY: "b" };
  assert.deepEqual(keyedSearchProviders(env).map((p) => p.name), ["tavily", "brave"]);
  assert.deepEqual(keyedSearchProviders({ ...env, SEARCH_PROVIDER: "brave" }).map((p) => p.name), ["brave", "tavily"]);
  assert.deepEqual(keyedSearchProviders({ ...env, SEARCH_PROVIDER: "duckduckgo" }), []);
  assert.deepEqual(keyedSearchProviders({ TAVILY_API_KEY: "  " }), []);
});

test("parsers tolerate junk", () => {
  assert.deepEqual(parseTavilyResponse(null), []);
  assert.deepEqual(parseBraveResponse({ web: { results: "x" } }), []);
  assert.equal(cleanSnippet("a".repeat(900)).length, 600);
});

const BING_WEB = `<?xml version="1.0"?><rss version="2.0"><channel>
<item><title>سعر الذهب &amp; اليوم</title><link>https://gold.example/today</link>
<description><![CDATA[تحديث <b>يومي</b> للأسعار]]></description></item>
<item><title>dup</title><link>https://gold.example/today</link><description>x</description></item>
</channel></rss>`;
const BING_NEWS = `<?xml version="1.0"?><rss version="2.0"><channel>
<item><title>خبر موسم الرياض</title>
<link>http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;url=https%3a%2f%2fnews.example%2fseason</link>
<description>تفاصيل الخبر</description></item></channel></rss>`;

test("DuckDuckGo 202 block page falls through to Bing web RSS (Hark #37)", async () => {
  const { calls, fetchImpl } = router([
    ["https://html.duckduckgo.com", () => new Response("<html>captcha</html>", { status: 202 })],
    ["https://lite.duckduckgo.com", () => new Response("<html>captcha</html>", { status: 202 })],
    ["https://www.bing.com/search", () => new Response(BING_WEB,
      { headers: { "content-type": "application/rss+xml" } })],
  ]);
  const out = await runWebSearch({ query: "سعر الذهب اليوم السعودية" }, { fetchImpl, env: {} });
  assert.equal(out.source, "bing");
  assert.deepEqual(out.results, [{ title: "سعر الذهب & اليوم",
    url: "https://gold.example/today", snippet: "تحديث يومي للأسعار" }]);
  assert.match(calls.at(-1).url, /setlang=ar-SA/);
  assert.ok(!calls.some((c) => c.url.includes("lite.duckduckgo")),
    "202 block must skip the identically-blocked lite surface");
});

test("Bing news RSS unwraps apiclick redirect to the article URL", async () => {
  const { fetchImpl } = router([
    ["https://html.duckduckgo.com", () => new Response("", { status: 202 })],
    ["https://lite.duckduckgo.com", () => new Response("", { status: 202 })],
    ["https://www.bing.com/search", () => new Response("<rss><channel></channel></rss>")],
    ["https://www.bing.com/news/search", () => new Response(BING_NEWS)],
  ]);
  const out = await runWebSearch({ query: "موسم الرياض 2026" }, { fetchImpl, env: {} });
  assert.equal(out.source, "bing");
  assert.equal(out.results[0].url, "https://news.example/season");
  assert.deepEqual(parseBingRss("junk"), []);
  assert.deepEqual(parseBingRss(BING_NEWS, 0), []);
});

test("overall deadline bounds the chain: slow providers cannot stack (Hark #29)", async () => {
  let attempts = 0;
  const fetchImpl = async (url, init = {}) => {
    attempts++;
    return new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error("late")), 60_000);
      init.signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); });
    });
  };
  const started = Date.now();
  await assert.rejects(
    runWebSearch({ query: "q" }, { fetchImpl, env: {}, deadlineMs: 1_500 }),
    (err) => err.code === "search_unavailable");
  assert.ok(Date.now() - started < 4_000, "deadline must cut the chain");
  assert.ok(attempts <= 2, `expected <=2 attempts, got ${attempts}`);
});

test("all sources empty (no errors) returns honest empty, not a failure", async () => {
  const { fetchImpl } = router([
    ["https://html.duckduckgo.com", () => new Response("", { status: 202 })],
    ["https://lite.duckduckgo.com", () => new Response("", { status: 202 })],
    ["https://www.bing.com/", () => new Response("<rss><channel></channel></rss>")],
    ["https://ar.wikipedia.org/", () => json({ query: { search: [] } })],
  ]);
  const out = await runWebSearch({ query: "شيء غير موجود إطلاقا" }, { fetchImpl, env: {} });
  assert.deepEqual(out.results, []);
  assert.equal(out.source, "none");
});

test("publicSearchConfig names providers, never keys", () => {
  assert.deepEqual(publicSearchConfig({}).providers,
    ["duckduckgo", "bing", "wikipedia"]);
  const cfg = publicSearchConfig({ TAVILY_API_KEY: "secret-value" });
  assert.equal(cfg.providers[0], "tavily");
  assert.ok(!JSON.stringify(cfg).includes("secret-value"));
  assert.equal(publicSearchConfig({ ALWAKIL_WEB_SEARCH: "false" }).enabled, false);
});
