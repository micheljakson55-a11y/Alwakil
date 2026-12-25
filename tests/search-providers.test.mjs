// Keyed search providers (Tavily, Brave) with DuckDuckGo fallback.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  runWebSearch, parseTavilyResponse, parseBraveResponse, keyedSearchProviders, cleanSnippet,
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

// --- Bing fallback (Hark #37: DDG bot-blocks datacenter IPs) ---
import { parseBingHtml } from "../functions/_tools/search.js";

const bingUrl = (target) =>
  "https://www.bing.com/ck/a?!&amp;&amp;p=abc&amp;u=a1" +
  Buffer.from(target).toString("base64url") + "&amp;ntb=1";
const BING = `<ol><li class="b_algo"><h2><a href="${bingUrl("https://gold.example/sa")}">أسعار <strong>الذهب</strong> في السعودية</a></h2><div><p>سعر الذهب اليوم <strong>بالريال</strong></p></div></li>` +
  `<li class="b_algo"><h2><a href="https://www.bing.com/search?q=x">Bing self</a></h2><p>junk</p></li>` +
  `<li class="b_algo"><h2><a href="${bingUrl("https://gold.example/sa")}">dup</a></h2><p>dup</p></li></ol>`;

test("parseBingHtml decodes ck/a targets, skips bing.com self links and dups", () => {
  assert.deepEqual(parseBingHtml(BING, 5), [
    { title: "أسعار الذهب في السعودية", url: "https://gold.example/sa",
      snippet: "سعر الذهب اليوم بالريال" },
  ]);
  assert.deepEqual(parseBingHtml("<html>no results</html>"), []);
  assert.deepEqual(parseBingHtml(null), []);
});

test("DDG blocked (202 anomaly) falls through to Bing with cc=SA for Arabic", async () => {
  const { calls, fetchImpl } = router([
    ["https://html.duckduckgo.com", () => new Response("anomaly", { status: 202 })],
    ["https://lite.duckduckgo.com", () => new Response("anomaly", { status: 202 })],
    ["https://www.bing.com/search", () =>
      new Response(BING, { headers: { "content-type": "text/html" } })],
  ]);
  const out = await runWebSearch({ query: "سعر الذهب اليوم في السعودية" },
    { fetchImpl, env: {} });
  assert.equal(out.source, "bing");
  assert.equal(out.results[0].url, "https://gold.example/sa");
  const bing = calls.find((c) => c.url.includes("bing.com"));
  assert.match(bing.url, /cc=SA/);
  assert.match(bing.init.headers["User-Agent"], /Mozilla\/5\.0 \(compatible; FteenBot/);
});

test("every provider empty/failed is search_unavailable, never an empty result", async () => {
  const { fetchImpl } = router([
    ["https://html.duckduckgo.com", () => new Response("anomaly", { status: 202 })],
    ["https://lite.duckduckgo.com", () => new Response("anomaly", { status: 202 })],
    ["https://www.bing.com/search", () => new Response("<html></html>")],
    ["https://ar.wikipedia.org", () => json({ query: { search: [] } })],
  ]);
  await assert.rejects(
    runWebSearch({ query: "سعر الذهب" }, { fetchImpl, env: {} }),
    (err) => err.code === "search_unavailable" && /Never mention tool names/.test(err.message));
});

test("overall deadline skips providers instead of stacking timeouts", async () => {
  const { calls, fetchImpl } = router([
    ["https://html.duckduckgo.com", () => new Response(DDG)],
  ]);
  await assert.rejects(
    runWebSearch({ query: "q" }, { fetchImpl, env: {}, deadlineMs: 1 }),
    (err) => err.code === "search_unavailable");
  assert.equal(calls.length, 0);
});

import { filterRelevantResults } from "../functions/_tools/search.js";
test("filterRelevantResults drops unrelated Bing junk for Arabic queries", () => {
  const junk = [{ title: "برينتفورد : مواعيد ونتائج المباريات", url: "https://x.example", snippet: "نتائج مباشرة" }];
  const good = [{ title: "أسعار الذهب في السعودية", url: "https://y.example", snippet: "سعر الذهب اليوم بالريال" }];
  assert.deepEqual(filterRelevantResults("سعر الذهب اليوم في السعودية", junk), []);
  assert.deepEqual(filterRelevantResults("سعر الذهب اليوم في السعودية", good), good);
});
