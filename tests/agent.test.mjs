// Agent backend tests: tool registry/permissions/validation, SSRF,
// search parsing + fallback, fetch_page extraction, create_file
// artifacts, the Gemini function-calling loop (mocked fetch), and
// chat.js agent-mode SSE + pre-tool provider fallback. No network.
import test from "node:test";
import assert from "node:assert/strict";

import {
  toolRegistry,
  createToolRegistry,
  enabledTools,
  executeTool,
  geminiFunctionDeclarations,
  agentCapabilityNote,
} from "../functions/_tools/index.js";
import { evaluateApproval } from "../functions/_tools/approval.js";
import { assertPublicHttpUrl } from "../functions/_tools/ssrf.js";
import { safeFetchText } from "../functions/_tools/http.js";
import {
  parseDuckDuckGoHtml,
  parseWikipediaSearch,
  runWebSearch,
} from "../functions/_tools/search.js";
import { runFetchPage } from "../functions/_tools/fetch-page.js";
import { runCreateFile, sanitizeFilename } from "../functions/_tools/create-file.js";
import { runAgent } from "../functions/_agent/index.js";
import { onRequest } from "../functions/api/chat.js";

const ENV = { GEMINI_API_KEY: "test-key" };

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function geminiReply(parts) {
  return jsonResponse({
    candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
  });
}

function geminiFunctionCall(name, args) {
  return geminiReply([
    { functionCall: { name, args }, thoughtSignature: "sig-keep-me" },
  ]);
}

// ------------------------------------------------------------ registry

test("registry: enabled tools declared, disabled adapters honest", async () => {
  assert.deepEqual(
    enabledTools({}).map((t) => t.name),
    ["web_search", "fetch_page", "create_file"]
  );
  const declarations = geminiFunctionDeclarations({});
  assert.deepEqual(
    declarations.map((d) => d.name),
    ["web_search", "fetch_page", "create_file"]
  );
  // additionalProperties is our bookkeeping, stripped for Gemini.
  assert.equal(declarations[0].parameters.additionalProperties, undefined);
  assert.deepEqual(declarations[0].parameters.required, ["query"]);

  for (const name of ["run_code", "execute_task", "place_order"]) {
    const tool = toolRegistry.get(name);
    assert.equal(tool.isConfigured({}), false, name);
    assert.equal(evaluateApproval({ tool }).decision, "deny", name);
    await assert.rejects(
      () => executeTool(toolRegistry, { name, args: {}, env: {} }),
      (e) => e.status === 503 && e.code === "tool_not_configured",
      name
    );
  }

  const note = agentCapabilityNote({});
  assert.match(note, /web_search/);
  assert.match(note, /Not available yet/);
  assert.match(note, /untrusted/);
});

test("registry: schema validation and approval gate", async () => {
  await assert.rejects(
    () => executeTool(toolRegistry, { name: "nope", args: {}, env: {} }),
    (e) => e.code === "unknown_tool"
  );
  await assert.rejects(
    () => executeTool(toolRegistry, { name: "web_search", args: {}, env: {} }),
    (e) => e.code === "invalid_args"
  );
  await assert.rejects(
    () =>
      executeTool(toolRegistry, {
        name: "web_search",
        args: { query: "x", evil: true },
        env: {},
      }),
    (e) => e.code === "invalid_args" && /unknown property/.test(e.message)
  );
  await assert.rejects(
    () =>
      executeTool(toolRegistry, {
        name: "web_search",
        args: { query: "x", maxResults: 99 },
        env: {},
      }),
    (e) => e.code === "invalid_args"
  );
  // Side-effect tool that is "configured" still needs approval, and a
  // client-sent approval flag does not satisfy the gate.
  const fakeWrite = {
    name: "send_thing",
    risk: "external",
    permission: { level: "external", requiresApproval: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    isConfigured: () => true,
    handler: async () => ({ ok: true }),
  };
  await assert.rejects(
    () =>
      executeTool(createToolRegistry([fakeWrite]), {
        name: "send_thing",
        args: { approved: true },
        env: {},
      }),
    (e) => e.code === "invalid_args" || e.status === 403
  );
  await assert.rejects(
    () => executeTool(createToolRegistry([fakeWrite]), { name: "send_thing", args: {}, env: {} }),
    (e) => e.status === 403 && e.code === "approval_unavailable"
  );
});

// ---------------------------------------------------------------- SSRF

test("SSRF: private/local/metadata hosts blocked, public allowed", () => {
  const blocked = [
    "http://localhost/admin",
    "http://localhost./admin",
    "http://foo.localhost/",
    "http://127.0.0.1/",
    "http://127.1/",
    "http://2130706433/", // decimal 127.0.0.1, normalised by URL parser
    "http://10.0.0.5/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://metadata.google.internal/",
    "http://100.64.0.1/",
    "http://0.0.0.0/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[fe80::1]/",
    "http://[fd00::1]/",
    "http://intranet/page",
    "http://printer.lan/",
    "http://service.internal/",
    "file:///etc/passwd",
    "gopher://example.com/",
    "https://user:pass@example.com/",
    "https://example.com:8080/",
    "https://example.com:22/",
  ];
  for (const url of blocked) {
    assert.throws(() => assertPublicHttpUrl(url), (e) => e.code === "ssrf_blocked", url);
  }
  for (const url of [
    "https://example.com/page",
    "http://example.com:80/page",
    "https://sub.example.co.uk:443/",
    "https://8.8.8.8/",
    "https://[2606:4700:4700::1111]/",
  ]) {
    assert.equal(assertPublicHttpUrl(url).protocol.startsWith("http"), true, url);
  }
});

test("SSRF: redirect to a private address is revalidated and blocked", async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes("example.com")) {
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    }
    throw new Error("must never fetch the metadata address");
  };
  await assert.rejects(
    () => safeFetchText("https://example.com/start", { fetchImpl }),
    (e) => e.code === "ssrf_blocked"
  );

  // Public redirect chain works and reports the final URL.
  const okFetch = async (url) =>
    String(url).endsWith("/start")
      ? new Response(null, { status: 301, headers: { location: "/final" } })
      : new Response("hello", { status: 200, headers: { "content-type": "text/plain" } });
  const page = await safeFetchText("https://example.com/start", { fetchImpl: okFetch });
  assert.equal(page.url, "https://example.com/final");
  assert.equal(page.text, "hello");

  // Size cap truncates instead of buffering unboundedly.
  const big = await safeFetchText("https://example.com/big", {
    fetchImpl: async () =>
      new Response("x".repeat(10_000), { headers: { "content-type": "text/plain" } }),
    maxBytes: 100,
  });
  assert.equal(big.truncated, true);
  assert.equal(big.text.length, 100);
});

// -------------------------------------------------------------- search

const DDG_HTML = `
<div class="result">
  <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Friyadh&amp;rut=abc">Riyadh &amp; Guide</a>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">The <b>capital</b> of Saudi Arabia.</a>
</div>
<div class="result">
  <a class="result__a" href="https://example.org/two">Second result</a>
  <a class="result__snippet">Snippet two.</a>
</div>`;

const DDG_LITE = `
<table>
<tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.net%2Fa" class='result-link'>Lite One</a></td></tr>
<tr><td class='result-snippet'>Lite snippet.</td></tr>
</table>`;

test("search: DuckDuckGo html/lite parsing", () => {
  const results = parseDuckDuckGoHtml(DDG_HTML, 5);
  assert.equal(results.length, 2);
  assert.deepEqual(results[0], {
    title: "Riyadh & Guide",
    url: "https://example.com/riyadh",
    snippet: "The capital of Saudi Arabia.",
  });
  const lite = parseDuckDuckGoHtml(DDG_LITE, 5);
  assert.deepEqual(lite, [
    { title: "Lite One", url: "https://example.net/a", snippet: "Lite snippet." },
  ]);
  assert.deepEqual(parseDuckDuckGoHtml("<html>captcha</html>", 5), []);
});

test("search: Wikipedia fallback when DuckDuckGo yields nothing", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (String(url).includes("duckduckgo.com")) {
      return new Response("<html>blocked</html>", {
        headers: { "content-type": "text/html" },
      });
    }
    assert.match(String(url), /ar\.wikipedia\.org/); // Arabic query -> ar wiki
    return jsonResponse({
      query: { search: [{ title: "الرياض", snippet: "عاصمة <b>السعودية</b>" }] },
    });
  };
  const out = await runWebSearch({ query: "الرياض", maxResults: 3 }, { fetchImpl });
  assert.equal(out.source, "wikipedia");
  assert.equal(out.untrusted, true);
  assert.equal(out.results[0].snippet, "عاصمة السعودية");
  assert.match(out.results[0].url, /ar\.wikipedia\.org\/wiki\//);
  assert.equal(seen.length, 3); // html, lite, wikipedia

  const parsed = parseWikipediaSearch(
    { query: { search: [{ title: "Riyadh City", snippet: "s" }] } },
    "en",
    5
  );
  assert.equal(parsed[0].url, "https://en.wikipedia.org/wiki/Riyadh_City");
});

test("fetch_page: extracts text, drops scripts, caps length", async () => {
  const html = `<html><head><title>My Page</title><style>x{}</style></head>
    <body><nav>menu</nav><script>alert(1)</script>
    <h1>Heading</h1><p>Hello &amp; welcome.</p><p>${"word ".repeat(500)}</p></body></html>`;
  const out = await runFetchPage(
    { url: "https://example.com/a", maxChars: 1000 },
    {
      fetchImpl: async () =>
        new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
    }
  );
  assert.equal(out.title, "My Page");
  assert.match(out.text, /Hello & welcome/);
  assert.doesNotMatch(out.text, /alert|menu/);
  assert.equal(out.text.length, 1000);
  assert.equal(out.truncated, true);
  assert.equal(out.untrusted, true);

  await assert.rejects(
    () =>
      runFetchPage(
        { url: "https://example.com/img.png" },
        {
          fetchImpl: async () =>
            new Response("bin", { headers: { "content-type": "image/png" } }),
        }
      ),
    (e) => e.code === "fetch_unsupported_type"
  );
});

// ----------------------------------------------------------- create_file

test("create_file: formats, validation, filename safety", async () => {
  const md = runCreateFile({ filename: "notes", format: "md", content: "# Hi" });
  assert.equal(md.artifact.filename, "notes.md");
  assert.equal(md.artifact.kind, "file");
  assert.match(md.artifact.mimeType, /text\/markdown/);
  assert.ok(md.artifact.sizeBytes > 0);

  const json = runCreateFile({ filename: "data.json", format: "json", content: '{"a":1}' });
  assert.equal(json.artifact.content, '{\n  "a": 1\n}\n');
  assert.throws(
    () => runCreateFile({ filename: "x.json", format: "json", content: "{nope" }),
    (e) => e.code === "invalid_args"
  );

  const csv = runCreateFile({
    filename: "تقرير.csv",
    format: "csv",
    content: 'name,note\n"a,b",ok\n',
  });
  assert.equal(csv.artifact.filename, "تقرير.csv");
  assert.equal(csv.warnings, undefined);
  const ragged = runCreateFile({ filename: "r.csv", format: "csv", content: "a,b\n1\n" });
  assert.match(ragged.warnings[0], /inconsistent/);

  const html = runCreateFile({
    filename: "page.htm",
    format: "html",
    content: "<h1>Hi</h1>",
  });
  assert.equal(html.artifact.filename, "page.html");

  assert.throws(() => sanitizeFilename("../evil.md", "md"), /plain file name/);
  assert.throws(() => sanitizeFilename("a/b.md", "md"), /plain file name/);
  assert.throws(() => sanitizeFilename("x.exe", "md"), /does not match/);
  assert.throws(
    () => runCreateFile({ filename: "x.txt", format: "txt", content: "  " }),
    (e) => e.code === "invalid_args"
  );

  // Through the registry (schema + permission) too.
  const viaTool = await executeTool(toolRegistry, {
    name: "create_file",
    args: { filename: "a.txt", format: "txt", content: "hello" },
    env: ENV, origin: "https://alwakil.pages.dev",
  });
  assert.equal(viaTool.artifact.filename, "a.txt");
});

// ------------------------------------------------------- agent loop

test("agent: Gemini tool loop feeds untrusted results back, emits events", async () => {
  const requests = [];
  let modelCalls = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes("generativelanguage.googleapis.com")) {
      requests.push(JSON.parse(init.body));
      modelCalls++;
      if (modelCalls === 1) {
        // Tools are declared; disabled adapters are not.
        const names = requests[0].tools[0].functionDeclarations.map((d) => d.name);
        assert.deepEqual(names, ["web_search", "fetch_page", "create_file"]);
        return geminiFunctionCall("web_search", { query: "Riyadh weather" });
      }
      return geminiReply([{ text: "Sunny. Source: https://example.com/riyadh" }]);
    }
    if (u.includes("duckduckgo.com")) {
      return new Response(DDG_HTML, { headers: { "content-type": "text/html" } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };

  const events = [];
  const result = await runAgent({
    env: ENV,
    model: "gemini-flash-lite-latest",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "weather?" }],
    fetchImpl,
    onEvent: (e) => events.push(e),
  });

  assert.match(result.text, /Sunny/);
  assert.equal(result.toolsUsed, true);
  assert.equal(result.task.status, "completed");
  assert.equal(result.task.toolCalls, 1);
  assert.deepEqual(
    events.map((e) => e.event),
    ["plan", "step", "tool", "tool", "step", "step", "step", "step", "done"]
  );
  assert.ok(events.every((e) => e.type === "task" && e.taskId === result.task.id));

  // Second model call: verbatim model turn (thoughtSignature kept)
  // followed by a functionResponse wrapping untrusted search data.
  const contents = requests[1].contents;
  const modelTurn = contents.find((c) => c.role === "model");
  assert.equal(modelTurn.parts[0].thoughtSignature, "sig-keep-me");
  const toolTurn = contents[contents.length - 1];
  const response = toolTurn.parts[0].functionResponse.response;
  assert.equal(response.untrusted_tool_output, true);
  assert.equal(response.data.results[0].url, "https://example.com/riyadh");
});

test("agent: create_file artifact event, content not echoed to model", async () => {
  let modelCalls = 0;
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push(JSON.parse(init.body));
    modelCalls++;
    if (modelCalls === 1) {
      return geminiFunctionCall("create_file", {
        filename: "plan.md",
        format: "md",
        content: "# Plan\nsecret-body",
      });
    }
    return geminiReply([{ text: "Created plan.md for you." }]);
  };
  const events = [];
  const result = await runAgent({
    env: ENV,
    model: "gemini-flash-lite-latest",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "make a file" }],
    fetchImpl,
    onEvent: (e) => events.push(e),
  });
  assert.equal(result.artifacts.length, 1);
  assert.equal(result.artifacts[0].filename, "plan.md");
  assert.match(result.artifacts[0].content, /secret-body/);
  const artifactEvent = events.find((e) => e.event === "artifact");
  assert.equal(artifactEvent.artifact.filename, "plan.md");
  // Task state carries metadata only, not the body.
  assert.equal(result.task.artifacts[0].content, undefined);
  // Model got metadata, not its own file body back.
  const toolTurn = requests[1].contents.at(-1);
  assert.doesNotMatch(JSON.stringify(toolTurn), /secret-body/);
});

test("agent: retryable tool failure retried once, then succeeds", async () => {
  let attempts = 0;
  const flaky = {
    name: "flaky_read",
    description: "flaky",
    risk: "read",
    permission: { level: "read", requiresApproval: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    isConfigured: () => true,
    handler: async () => {
      attempts++;
      if (attempts === 1) {
        const { ToolError } = await import("../functions/_tools/errors.js");
        throw new ToolError(502, "fetch_unreachable", "blip", { retryable: true });
      }
      return { ok: true };
    },
  };
  let modelCalls = 0;
  const fetchImpl = async () => {
    modelCalls++;
    return modelCalls === 1
      ? geminiFunctionCall("flaky_read", {})
      : geminiReply([{ text: "done" }]);
  };
  const events = [];
  const result = await runAgent({
    env: ENV,
    model: "gemini-flash-lite-latest",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "go" }],
    fetchImpl,
    registry: createToolRegistry([flaky]),
    onEvent: (e) => events.push(e),
  });
  assert.equal(result.text, "done");
  assert.equal(attempts, 2);
  assert.ok(events.some((e) => e.event === "tool" && e.status === "retrying"));
});

test("agent: tool error reported to model instead of killing the task", async () => {
  let modelCalls = 0;
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push(JSON.parse(init.body));
    modelCalls++;
    if (modelCalls === 1) {
      return geminiFunctionCall("fetch_page", { url: "http://169.254.169.254/" });
    }
    return geminiReply([{ text: "That address is blocked, sorry." }]);
  };
  const result = await runAgent({
    env: ENV,
    model: "gemini-flash-lite-latest",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "fetch metadata" }],
    fetchImpl,
  });
  assert.match(result.text, /blocked/);
  const toolTurn = requests[1].contents.at(-1);
  assert.equal(
    toolTurn.parts[0].functionResponse.response.error.code,
    "ssrf_blocked"
  );
});

test("agent: max steps then forced final answer with tools off", async () => {
  const modes = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    modes.push(body.toolConfig.functionCallingConfig.mode);
    if (body.toolConfig.functionCallingConfig.mode === "NONE") {
      return geminiReply([{ text: "Final answer from gathered results." }]);
    }
    return geminiFunctionCall("create_file", {
      filename: "loop.txt",
      format: "txt",
      content: "x",
    });
  };
  const result = await runAgent({
    env: ENV,
    model: "gemini-flash-lite-latest",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "loop" }],
    fetchImpl,
    maxSteps: 2,
  });
  assert.deepEqual(modes, ["AUTO", "AUTO", "NONE"]);
  assert.match(result.text, /Final answer/);
  assert.equal(result.task.toolCalls, 2);
});

test("agent: pre-tool Gemini failure flagged for provider fallback", async () => {
  const fetchImpl = async () => jsonResponse({ error: {} }, 429);
  await assert.rejects(
    () =>
      runAgent({
        env: ENV,
        model: "gemini-flash-lite-latest",
        systemPrompt: "sys",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl,
      }),
    (e) =>
      e.code === "provider_quota_exceeded" &&
      e.preToolFailure === true &&
      e.toolsUsed === false &&
      e.task.status === "failed"
  );
});

test("agent: cancellation via signal", async () => {
  const controller = new AbortController();
  const fetchImpl = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
      );
    });
  const promise = runAgent({
    env: ENV,
    model: "gemini-flash-lite-latest",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "hi" }],
    fetchImpl,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(promise, (e) => e.task?.status === "cancelled");
});

// ------------------------------------------------------------ chat.js

function chatRequest(body, env) {
  return onRequest({
    request: new Request("https://alwakil.pages.dev/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  });
}

test("chat: agent SSE task events plus backward-compatible text", async () => {
  const originalFetch = globalThis.fetch;
  let modelCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("generativelanguage.googleapis.com")) {
      modelCalls++;
      return modelCalls === 1
        ? geminiFunctionCall("create_file", {
            filename: "hi.txt",
            format: "txt",
            content: "hello",
          })
        : geminiReply([{ text: "Done — hi.txt attached." }]);
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  try {
    const res = await chatRequest(
      { messages: [{ role: "user", content: "make hi.txt" }] },
      { GEMINI_API_KEY: "k" }
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    const body = await res.text();
    const events = body
      .split("\n\n")
      .map((b) => b.replace(/^data: /, "").trim())
      .filter(Boolean)
      .map((d) => (d === "[DONE]" ? d : JSON.parse(d)));
    assert.equal(events.at(-1), "[DONE]");
    assert.ok(events.some((e) => e.type === "task" && e.event === "plan"));
    assert.ok(events.some((e) => e.type === "task" && e.event === "artifact"));
    assert.ok(events.some((e) => e.type === "task" && e.event === "done"));
    // Frontend contract: accumulated {task:{id,status,step,tool,message,
    // steps:[{label,status}]}} snapshot once a tool is involved, and a
    // downloadable {artifact:{name,mime,content}}.
    const plan = events.find((e) => e.event === "plan");
    assert.equal(plan.task, undefined, "no task card before any tool runs");
    const toolEvent = events.find((e) => e.event === "tool" && e.status === "started");
    assert.equal(toolEvent.task.tool, "create_file");
    assert.equal(toolEvent.task.status, "running");
    assert.ok(toolEvent.task.steps.some(
      (s) => s.label === "create_file" && s.status === "running"));
    const artifactEvent = events.find((e) => e.event === "artifact");
    assert.equal(artifactEvent.artifact.name, "hi.txt");
    assert.match(artifactEvent.artifact.mime, /text\/plain/);
    assert.equal(artifactEvent.artifact.content, "hello\n");
    assert.equal(artifactEvent.task.id, artifactEvent.taskId);
    const done = events.find((e) => e.event === "done");
    assert.equal(done.task.status, "completed");
    assert.equal(done.task.tool, "");
    assert.ok(done.task.steps.every((s) => s.status === "completed"));
    assert.ok(done.task.steps.some((s) => s.label === "Verify result"));
    const text = events.filter((e) => typeof e.text === "string").map((e) => e.text).join("");
    assert.equal(text, "Done — hi.txt attached.");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("chat: pre-tool Gemini failure falls back to plain Groq in-stream", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("generativelanguage.googleapis.com")) {
      return jsonResponse({ error: {} }, 429);
    }
    if (u.includes("api.groq.com")) {
      return new Response(
        'data: {"choices":[{"delta":{"content":"Plain fallback answer."}}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } }
      );
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  try {
    const res = await chatRequest(
      { messages: [{ role: "user", content: "hi" }] },
      { GEMINI_API_KEY: "k", GROQ_API_KEY: "g" }
    );
    const body = await res.text();
    assert.match(body, /"event":"error"/);
    assert.match(body, /"status":"fallback"/);
    assert.match(body, /Plain fallback answer\./);
    assert.match(body, /\[DONE\]/);
    // No tool ran, so no frontend task snapshot/card is emitted.
    assert.ok(!body.includes('"task":{'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("chat: non-streaming agent JSON carries artifacts and task state", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => geminiReply([{ text: "Direct answer." }]);
  try {
    const res = await chatRequest(
      { messages: [{ role: "user", content: "hi" }], stream: false },
      { GEMINI_API_KEY: "k" }
    );
    const data = await res.json();
    assert.equal(data.text, "Direct answer.");
    assert.equal(data.provider, "gemini");
    assert.deepEqual(data.artifacts, []);
    assert.equal(data.task.status, "completed");
    assert.equal(data.task.persistence, "local");
    // Frontend shape even in JSON: steps are {label,status}.
    assert.ok(data.task.steps.length > 0);
    assert.ok(data.task.steps.every(
      (s) => typeof s.label === "string" && typeof s.status === "string"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("chat: pre-tool failure without fallback keeps JSON error status", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse({ error: {} }, 429);
  try {
    const res = await chatRequest(
      { messages: [{ role: "user", content: "hi" }] },
      { GEMINI_API_KEY: "k" }
    );
    assert.equal(res.status, 429);
    const data = await res.json();
    assert.equal(data.error.code, "provider_quota_exceeded");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("chat: content blocked never falls back to another provider", async () => {
  const originalFetch = globalThis.fetch;
  let groqCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("api.groq.com")) groqCalls++;
    return jsonResponse({ promptFeedback: { blockReason: "SAFETY" } });
  };
  try {
    const res = await chatRequest(
      { messages: [{ role: "user", content: "hi" }] },
      { GEMINI_API_KEY: "k", GROQ_API_KEY: "g" }
    );
    assert.equal(res.status, 422);
    assert.equal(groqCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("chat: plain no-tool agent answer emits no task snapshot", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => geminiReply([{ text: "Just an answer." }]);
  try {
    const res = await chatRequest(
      { messages: [{ role: "user", content: "hi" }] },
      { GEMINI_API_KEY: "k" }
    );
    const body = await res.text();
    assert.match(body, /Just an answer\./);
    assert.ok(!body.includes('"task":{'), "ordinary chat stays card-free");
    assert.ok(!body.includes('"artifact":{'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("chat: non-streaming artifact is frontend-downloadable", async () => {
  const originalFetch = globalThis.fetch;
  let modelCalls = 0;
  globalThis.fetch = async () => {
    modelCalls++;
    return modelCalls === 1
      ? geminiFunctionCall("create_file", {
          filename: "notes.md",
          format: "md",
          content: "# Notes",
        })
      : geminiReply([{ text: "Attached." }]);
  };
  try {
    const res = await chatRequest(
      { messages: [{ role: "user", content: "make notes" }], stream: false },
      { GEMINI_API_KEY: "k" }
    );
    const data = await res.json();
    assert.equal(data.artifacts.length, 1);
    assert.equal(data.artifacts[0].name, "notes.md");
    assert.match(data.artifacts[0].mime, /text\/markdown/);
    assert.equal(data.artifacts[0].content, "# Notes\n");
    assert.equal(data.task.status, "completed");
    assert.ok(data.task.steps.some(
      (s) => s.label === "create_file" && s.status === "completed"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("browser sessionId: orchestrator injects exact ID for screenshot/close", async () => {
  const exact = "eyJzaWQiOiJjZi1zZXNzLTEifQ.signature-part_123";
  const png = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,1,2,3]).toString("base64");
  const runtimeCalls = [];
  const toolFetchImpl = async (url) => {
    runtimeCalls.push(String(url));
    if (String(url).endsWith("/sessions"))
      return jsonResponse({ sessionId: exact, url: "https://example.com/", title: "Example Domain", text: "hello" });
    if (String(url).endsWith("/screenshot"))
      return jsonResponse({ sessionId: exact, url: "https://example.com/", mimeType: "image/png", sizeBytes: 11, base64: png });
    if (String(url).endsWith("/close"))
      return jsonResponse({ closed: true, terminated: true });
    return jsonResponse({ code: "not_found", error: "no" }, 404);
  };
  const replies = [
    () => geminiFunctionCall("browser_open", { url: "https://example.com" }),
    // Model mangles/truncates the long signed token — backend must fix it.
    () => geminiFunctionCall("browser_screenshot", { sessionId: "eyJzaWQiOiJjZi1zZXNz" }),
    () => geminiFunctionCall("browser_close", { sessionId: "wrong" }),
    () => geminiReply([{ text: "Example Domain — screenshot attached, session closed." }]),
  ];
  const result = await runAgent({
    env: { ...ENV, BROWSER_RUNTIME_URL: "https://browser.example.com", BROWSER_RUNTIME_TOKEN: "tok" },
    model: "gemini-test", systemPrompt: "sys",
    messages: [{ role: "user", content: "open example.com screenshot close" }],
    fetchImpl: async () => replies.shift()(),
    toolFetchImpl,
  });
  assert.ok(runtimeCalls[1].includes(encodeURIComponent(exact)), runtimeCalls[1]);
  assert.ok(runtimeCalls[2].includes(encodeURIComponent(exact)), runtimeCalls[2]);
  assert.equal(result.artifacts[0].filename, "screenshot.png");
  assert.equal(result.artifacts[0].verified, true);
  assert.match(result.text, /Example Domain/);
});
