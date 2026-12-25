// Focused unit tests for the SWARM agent upgrades:
// - dynamic tool-declaration selection (fail-open, AR/EN intent)
// - bounded subagent timeouts, abort forwarding, branching, merging
// - search URL canonicalization, bot filtering, Arabic relevance ranking
// - orchestrator toolSelection tracking & secret-free step-timing logs
// - iframe-safe partitioned session cookies (HTTPS vs HTTP) and clear cookie
import test from "node:test";
import assert from "node:assert/strict";

import { selectToolDeclarations } from "../functions/_agent/tool-selection.js";
import {
  SUBAGENT_LIMITS,
  detectParallelBranches,
  planSubagents,
  runBoundedSubagents,
  mergeSubagentResults,
} from "../functions/_agent/subagents.js";
import {
  canonicalResultUrl,
  rankAndFilterSearchResults,
  runWebSearch,
} from "../functions/_tools/search.js";
import { runAgent } from "../functions/_agent/index.js";
import {
  SESSION_COOKIE,
  sessionCookieHeader,
  signSessionToken,
  newSessionPayload,
} from "../functions/_security/session.js";
import { onRequest as accountEndpoint } from "../functions/api/account.js";

function makeDecl(name) {
  return { name, description: name, parameters: { type: "object", properties: {} } };
}

const FULL_DECLS = [
  "web_search",
  "fetch_page",
  "create_file",
  "present_decision",
  "browser_open",
  "browser_click",
  "browser_inspect",
  "create_project",
  "write_code",
  "execute_code",
  "run_tests",
  "schedule_create",
  "schedule_list",
  "gmail_search",
  "gmail_send",
  "calendar_list_events",
  "drive_search",
  "docs_read",
  "sheets_read",
  "slides_read",
  "maps_search",
  "custom_mcp_lookup",
].map(makeDecl);

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeMemoryKv() {
  const store = new Map();
  return {
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, val) { store.set(key, String(val)); },
    async delete(key) { store.delete(key); },
    async list({ prefix = "" } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

// ------------------------------------------------ tool-selection.js

test("tool-selection: bypasses filtering when <= 6 tools or allTools is true", () => {
  const small = FULL_DECLS.slice(0, 6);
  const rSmall = selectToolDeclarations(small, { text: "hello" });
  assert.equal(rSmall.filtered, false);
  assert.equal(rSmall.declared, 6);

  const rAll = selectToolDeclarations(FULL_DECLS, { text: "hello", allTools: true });
  assert.equal(rAll.filtered, false);
  assert.equal(rAll.declared, FULL_DECLS.length);
});

test("tool-selection: plain question keeps core + unknown MCP tools, drops specialized suites", () => {
  const out = selectToolDeclarations(FULL_DECLS, {
    messages: [{ role: "user", content: "ما عاصمة المملكة العربية السعودية؟" }],
  });
  assert.equal(out.filtered, true);
  for (const keep of ["web_search", "fetch_page", "create_file", "present_decision", "custom_mcp_lookup"]) {
    assert.ok(out.selectedNames.includes(keep), `expected ${keep} to be kept`);
  }
  for (const drop of ["browser_open", "write_code", "schedule_create", "gmail_send", "calendar_list_events", "sheets_read", "maps_search"]) {
    assert.ok(!out.selectedNames.includes(drop), `expected ${drop} to be dropped`);
  }
});

test("tool-selection: enables browser, code, schedule, and connector tools on AR/EN intent", () => {
  const browser = selectToolDeclarations(FULL_DECLS, { text: "افتح الموقع https://example.com وتصفح الصفحة" });
  assert.ok(browser.selectedNames.includes("browser_open"));
  assert.ok(browser.selectedNames.includes("browser_click"));
  assert.ok(!browser.selectedNames.includes("gmail_send"));

  const code = selectToolDeclarations(FULL_DECLS, { text: "Fix the bug in my JavaScript code and run tests" });
  assert.ok(code.selectedNames.includes("write_code"));
  assert.ok(code.selectedNames.includes("run_tests"));
  assert.ok(!code.selectedNames.includes("schedule_create"));

  const schedule = selectToolDeclarations(FULL_DECLS, { text: "ذكرني كل يوم الساعة 8 صباحاً" });
  assert.ok(schedule.selectedNames.includes("schedule_create"));
  assert.ok(schedule.selectedNames.includes("schedule_list"));

  const sheets = selectToolDeclarations(FULL_DECLS, { text: "Read my Google Sheets spreadsheet" });
  assert.ok(sheets.selectedNames.includes("sheets_read"));
  assert.ok(sheets.selectedNames.includes("drive_search"), "drive kept alongside sheets");
  assert.ok(!sheets.selectedNames.includes("gmail_send"));
});

test("tool-selection: respects connectorContext, selectedSkills, and priorTools", () => {
  const out = selectToolDeclarations(FULL_DECLS, {
    text: "yes go ahead",
    connectorContext: { approvedServices: ["calendar"] },
    selectedSkills: [{ id: "coding-fix", tools: ["execute_code"] }],
    priorTools: ["gmail_search"],
  });
  assert.ok(out.selectedNames.includes("calendar_list_events"));
  assert.ok(out.selectedNames.includes("execute_code"));
  assert.ok(out.selectedNames.includes("write_code"));
  assert.ok(out.selectedNames.includes("gmail_search"));
});

// ------------------------------------------------ subagents.js

test("subagents: detectParallelBranches splits EN and AR comparisons", () => {
  const en = detectParallelBranches("Compare Cloudflare Workers vs AWS Lambda vs Deno Deploy");
  assert.equal(en.length, SUBAGENT_LIMITS.maxParallel);
  assert.match(en[0], /Cloudflare Workers/i);
  assert.match(en[1], /AWS Lambda/i);

  const ar = detectParallelBranches("قارن بين أيفون 16 و جالكسي S25");
  assert.equal(ar.length, 2);
  assert.match(ar[0], /أيفون 16/);
  assert.match(ar[1], /جالكسي S25/);

  assert.deepEqual(detectParallelBranches("hi"), []);
});

test("subagents: runBoundedSubagents enforces timeout, abort forwarding, sync throw safety, and parentTools", async () => {
  const specs = planSubagents("Compare", { branches: ["fast branch", "slow branch", "throw branch"] });

  // parentTools missing fetch_page filters out specs requiring all ALLOWED tools
  const filtered = await runBoundedSubagents(specs, async () => ({ text: "ok" }), {
    parentTools: ["web_search"],
  });
  assert.equal(filtered.length, 0);

  let slowAborted = false;
  const outcomes = await runBoundedSubagents(
    specs,
    async (spec, { signal }) => {
      if (spec.objective === "fast branch") {
        return { text: "Fast result", sources: [{ url: "https://a.example/1" }] };
      }
      if (spec.objective === "throw branch") {
        throw new Error("sync boom");
      }
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          slowAborted = true;
          reject(signal.reason || new Error("aborted"));
        }, { once: true });
      });
    },
    { timeoutMs: 80 }
  );

  assert.equal(outcomes[0].ok, true);
  assert.equal(outcomes[1].ok, false);
  assert.equal(outcomes[1].code, "subagent_timeout");
  assert.equal(slowAborted, true);
  assert.equal(outcomes[2].ok, false);
  assert.match(outcomes[2].error, /sync boom/);

  // Parent abort propagation
  const parent = new AbortController();
  let childSawAbort = false;
  const p = runBoundedSubagents(
    planSubagents("wait", { branches: ["a"] }),
    (_spec, { signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => {
        childSawAbort = true;
        reject(new Error("parent cancelled"));
      }, { once: true });
    }),
    { signal: parent.signal, timeoutMs: 5_000 }
  );
  setTimeout(() => parent.abort(new Error("stop")), 20);
  const cancelled = await p;
  assert.equal(cancelled[0].ok, false);
  assert.equal(childSawAbort, true);
});

test("subagents: mergeSubagentResults dedupes URLs and marks partial success", () => {
  const merged = mergeSubagentResults([
    {
      id: "sub-1",
      objective: "one",
      ok: true,
      result: {
        text: "Finding 1",
        sources: [{ url: "https://example.com/a" }, { url: "https://example.com/b" }],
        artifacts: [{ name: "a.md" }],
      },
    },
    {
      id: "sub-2",
      objective: "two",
      ok: true,
      result: {
        text: "Finding 2",
        sources: [{ url: "https://example.com/a" }, { url: "https://example.com/c" }],
      },
    },
    { id: "sub-3", objective: "three", ok: false, error: "timed out" },
  ]);
  assert.equal(merged.okCount, 2);
  assert.equal(merged.failedCount, 1);
  assert.equal(merged.partial, true);
  assert.equal(merged.findings.length, 2);
  assert.deepEqual(
    merged.sources.map((s) => s.url),
    ["https://example.com/a", "https://example.com/b", "https://example.com/c"]
  );
  assert.equal(merged.artifacts.length, 1);
});

// ------------------------------------------------ search.js

test("search: canonicalResultUrl strips tracking params, hash, and trailing slash", () => {
  const a = canonicalResultUrl("https://Example.com/post/?utm_source=x&fbclid=1&id=42#top");
  const b = canonicalResultUrl("https://example.com/post?id=42&gclid=99&mc_cid=7&ref=abc");
  assert.equal(a, "https://example.com/post?id=42");
  assert.equal(a, b);
  assert.equal(canonicalResultUrl("javascript:alert(1)"), null);
});

test("search: rankAndFilterSearchResults drops bot titles, dedupes URLs, and ranks Arabic relevance", () => {
  const ranked = rankAndFilterSearchResults(
    [
      { title: "Just a moment...", url: "https://bot.example/", snippet: "Cloudflare" },
      { title: "General news", url: "https://news.example/other", snippet: "Unrelated topic" },
      {
        title: "تقرير الطقس في الرياض",
        url: "https://weather.example/riyadh/?utm_source=ddg",
        snippet: "أحوال الطقس ودرجات الحرارة اليوم في مدينة الرياض",
      },
      {
        title: "Duplicate Riyadh weather",
        url: "https://weather.example/riyadh?fbclid=xyz",
        snippet: "Should be deduped",
      },
    ],
    "الطقس الرياض",
    5
  );
  assert.equal(ranked.length, 2);
  assert.match(ranked[0].url, /weather\.example\/riyadh/);
  assert.ok(!ranked.some((r) => /Just a moment/i.test(r.title)));
});

test("search: runWebSearch falls through when first provider returns only bot-check titles", async () => {
  const fakeFetch = async (url) => {
    const s = String(url);
    if (s.includes("duckduckgo.com")) {
      return new Response(
        `<a class="result__a" href="https://blocked.example/">Just a moment...</a>`,
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (s.includes("wikipedia.org")) {
      return jsonResponse({
        query: { search: [{ title: "Riyadh", snippet: "Capital of Saudi Arabia" }] },
      });
    }
    return new Response("", { status: 404 });
  };
  const out = await runWebSearch(
    { query: "Riyadh capital", maxResults: 3 },
    { env: {}, fetchImpl: fakeFetch }
  );
  assert.equal(out.source, "wikipedia");
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].title, "Riyadh");
});

// ------------------------------------------------ orchestrator.js

test("orchestrator: filters tool declarations and emits secret-free step logs", async () => {
  const stepLogs = [];
  const sentBodies = [];
  const fakeFetch = async (_url, init) => {
    sentBodies.push(JSON.parse(init.body));
    return jsonResponse({
      candidates: [
        {
          content: { role: "model", parts: [{ text: "الرياض هي عاصمة المملكة العربية السعودية." }] },
          finishReason: "STOP",
        },
      ],
    });
  };
  const result = await runAgent({
    env: { GEMINI_API_KEY: "test-key" },
    model: "gemini-2.5-flash",
    systemPrompt: "You are Fteen.",
    messages: [{ role: "user", content: "SECRET_USER_TEXT ما عاصمة السعودية؟" }],
    fetchImpl: fakeFetch,
    onStepLog: (entry) => stepLogs.push(entry),
  });

  assert.equal(result.task.status, "completed");
  assert.ok(result.task.toolsSelection);
  assert.equal(result.task.toolsSelection.filtered, true);
  assert.ok(result.task.toolsSelection.declared < result.task.toolsSelection.total);
  // Confirm Gemini request received the filtered declarations (no code tools for a capital question).
  const declared = sentBodies[0]?.tools?.[0]?.functionDeclarations?.map((d) => d.name) || [];
  assert.ok(declared.includes("web_search"));
  assert.ok(!declared.includes("execute_code"));
  // Public task view omits internal toolsSelection by default.
  assert.equal(result.task.toolsSelection.total > 0, true);
  assert.ok(stepLogs.length >= 1);
  const log = stepLogs[0];
  assert.equal(log.evt, "agent_step");
  assert.equal(log.status, "completed");
  assert.equal(typeof log.elapsedMs, "number");
  assert.equal(log.toolsDeclared, result.task.toolsSelection.declared);
  assert.equal(log.toolsTotal, result.task.toolsSelection.total);
  assert.ok(!JSON.stringify(log).includes("SECRET_USER_TEXT"));
  assert.ok(!JSON.stringify(log).includes("test-key"));
});

// ------------------------------------------------ session.js & account.js

test("session cookie stays SameSite=Strict (standalone app, no iframe embedding)", async () => {
  const httpsCookie = sessionCookieHeader("tok", new Request("https://app.example/api/session"));
  assert.match(httpsCookie, /HttpOnly/);
  assert.match(httpsCookie, /SameSite=Strict/);
  assert.match(httpsCookie, /Secure/);
  assert.doesNotMatch(httpsCookie, /Partitioned/);

  const httpCookie = sessionCookieHeader("tok", new Request("http://127.0.0.1:3000/api/session"));
  assert.match(httpCookie, /HttpOnly/);
  assert.match(httpCookie, /SameSite=Strict/);
  assert.doesNotMatch(httpCookie, /SameSite=None/);
  assert.doesNotMatch(httpCookie, /;\s*Secure/);

  // Account deletion clear-cookie matches protocol attributes.
  const secret = "unit-test-session-secret";
  const gid = "guest_1234567890abcdef";
  const token = await signSessionToken(secret, newSessionPayload(Date.now(), { gid }));
  const env = { SESSION_SECRET: secret, FATEEN_KV: makeMemoryKv() };

  const httpsDel = await accountEndpoint({
    request: new Request("https://app.example/api/account", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://app.example",
        cookie: `${SESSION_COOKIE}=${token}`,
      },
      body: JSON.stringify({ action: "delete", confirm: "DELETE", guestId: gid }),
    }),
    env,
  });
  assert.equal(httpsDel.status, 200);
  const delCookieHttps = httpsDel.headers.get("set-cookie");
  assert.match(delCookieHttps, /Max-Age=0/);
  assert.match(delCookieHttps, /SameSite=Strict/);

  const httpDel = await accountEndpoint({
    request: new Request("http://127.0.0.1:3000/api/account", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:3000",
        cookie: `${SESSION_COOKIE}=${token}`,
      },
      body: JSON.stringify({ action: "delete", confirm: "DELETE", guestId: gid }),
    }),
    env,
  });
  assert.equal(httpDel.status, 200);
  const delCookieHttp = httpDel.headers.get("set-cookie");
  assert.match(delCookieHttp, /Max-Age=0/);
  assert.match(delCookieHttp, /SameSite=Strict/);
  assert.doesNotMatch(delCookieHttp, /SameSite=None/);
});
