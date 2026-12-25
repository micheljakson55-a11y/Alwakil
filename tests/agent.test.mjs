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
    ["web_search", "fetch_page", "create_file", "create_project", "write_code", "execute_code", "read_execution_output", "inspect_errors", "run_tests", "export_project"]
  );
  const declarations = geminiFunctionDeclarations({});
  assert.deepEqual(
    declarations.map((d) => d.name),
    ["web_search", "fetch_page", "create_file", "create_project", "write_code", "execute_code", "read_execution_output", "inspect_errors", "run_tests", "export_project"]
  );
  // additionalProperties is our bookkeeping, stripped for Gemini.
  assert.equal(declarations[0].parameters.additionalProperties, undefined);
  assert.deepEqual(declarations[0].parameters.required, ["query"]);

  for (const name of ["execute_task", "place_order"]) {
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
  // Disabled tools are one sentence now, not a list of names.
  assert.match(note, /Only the tools listed above exist here/);
  assert.doesNotMatch(note, /execute_task/);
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
    if (String(url).includes("bing.com")) {
      return new Response("<html>no results</html>", {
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
  assert.equal(seen.length, 4); // bing, html, lite, wikipedia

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
        assert.deepEqual(names, ["web_search", "fetch_page", "create_file", "create_project", "write_code", "execute_code", "read_execution_output", "inspect_errors", "run_tests", "export_project"]);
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
    // Internal metadata is stripped for clients by default (DEBUG_TASKS
    // keeps it; see tests/hardening.test.mjs).
    assert.equal(data.task.persistence, undefined);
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
  const events = [];
  const result = await runAgent({
    env: { ...ENV, BROWSER_RUNTIME_URL: "https://browser.example.com", BROWSER_RUNTIME_TOKEN: "tok" },
    model: "gemini-test", systemPrompt: "sys",
    messages: [{ role: "user", content: "open example.com screenshot close" }],
    fetchImpl: async () => replies.shift()(),
    toolFetchImpl,
    onEvent: (e) => events.push(e),
  });
  assert.ok(runtimeCalls[1].includes(encodeURIComponent(exact)), runtimeCalls[1]);
  assert.ok(runtimeCalls[2].includes(encodeURIComponent(exact)), runtimeCalls[2]);
  // Model closed it: guaranteed cleanup must not double-close.
  assert.equal(runtimeCalls.length, 3);
  assert.equal(result.task.browserCleanup.attempted, false);
  assert.equal(result.task.browserCleanup.detail, "session_no_longer_active");
  assert.deepEqual(
    { ...result.task.browserUsage, totalMs: 0 },
    { ops: 3, success: 3, failed: 0, rateLimitEvents: 0, totalMs: 0 }
  );
  assert.ok(!events.some((e) => e.event === "browser_cleanup"));
  assert.equal(result.artifacts[0].filename, "screenshot.png");
  assert.equal(result.artifacts[0].verified, true);
  assert.match(result.text, /Example Domain/);
});

// ------------------------------------------- V2.1 browser resilience

const BROWSER_ENV = {
  ...ENV,
  BROWSER_RUNTIME_URL: "https://browser.example.com",
  BROWSER_RUNTIME_TOKEN: "tok",
  BROWSER_RETRY_BASE_MS: "1",
};

// Scripted Gemini replies + scripted browser runtime. Runtime
// handler receives (url, opts, callsSoFar) and returns a Response.
function browserHarness(replies, runtime) {
  const runtimeCalls = [];
  const modelRequests = [];
  const events = [];
  const opts = {
    env: BROWSER_ENV,
    model: "gemini-test",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "use the browser" }],
    fetchImpl: async (url, init) => {
      modelRequests.push(JSON.parse(init.body));
      const reply = replies.shift();
      assert.ok(reply, "model called more times than scripted");
      return typeof reply === "function" ? reply(url, init) : reply;
    },
    toolFetchImpl: async (url, init) => {
      runtimeCalls.push({ url: String(url), signal: init?.signal });
      return runtime(String(url), init, runtimeCalls);
    },
    onEvent: (e) => events.push(e),
  };
  return { opts, runtimeCalls, modelRequests, events };
}

const openReply = (url = "https://example.com") => geminiFunctionCall("browser_open", { url });
const answerReply = (text = "Done.") => geminiReply([{ text }]);
const hangUntilAbort = (url, init) =>
  new Promise((_, reject) =>
    init.signal.addEventListener(
      "abort",
      () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      { once: true }
    )
  );
const toolResponseOf = (harness, requestIndex) =>
  harness.modelRequests[requestIndex].contents.at(-1).parts[0].functionResponse.response;

test("browser cleanup: success without model close still closes, records usage", async () => {
  const exact = "signed-session-token-123";
  const h = browserHarness([openReply(), answerReply("Example Domain.")], (url) => {
    if (url.endsWith("/sessions"))
      return jsonResponse({ sessionId: exact, url: "https://example.com/", title: "Example", text: "hi" });
    if (url.endsWith("/close")) return jsonResponse({ closed: true });
    return jsonResponse({ code: "not_found", error: "no" }, 404);
  });
  const result = await runAgent(h.opts);
  assert.equal(result.text, "Example Domain.");
  assert.deepEqual(h.runtimeCalls.map((c) => c.url.split("/").at(-1)), ["sessions", "close"]);
  assert.ok(h.runtimeCalls[1].url.includes(encodeURIComponent(exact)));
  assert.equal(result.task.browserCleanup.attempted, true);
  assert.equal(result.task.browserCleanup.status, "completed");
  assert.equal(result.task.browserCleanup.reason, "task_completed");
  assert.deepEqual(
    { ...result.task.browserUsage, totalMs: 0 },
    { ops: 2, success: 2, failed: 0, rateLimitEvents: 0, totalMs: 0 }
  );
  assert.ok(result.task.browserUsage.totalMs >= 0);
  // Cleanup event fires before done; signed token never leaks into
  // task state or events.
  const kinds = h.events.map((e) => `${e.event}:${e.status}`);
  assert.ok(kinds.indexOf("browser_cleanup:completed") < kinds.indexOf("done:completed"), kinds.join());
  assert.ok(!JSON.stringify(result.task).includes(exact));
  assert.ok(!JSON.stringify(h.events).includes(exact));
});

test("browser cleanup: task failure after open still closes", async () => {
  // A non-recoverable failure (safety block) after the browser opened.
  // (A provider 5xx here no longer fails the run: since the
  // reliability pass it ends as a labelled partial answer, see
  // tests/agent-completion.test.mjs.)
  const h = browserHarness(
    [openReply(), jsonResponse({ promptFeedback: { blockReason: "SAFETY" } })],
    (url) =>
      url.endsWith("/sessions")
        ? jsonResponse({ sessionId: "sess-fail-123", url: "https://example.com/", text: "hi" })
        : jsonResponse({ closed: true })
  );
  await assert.rejects(
    () => runAgent(h.opts),
    (e) =>
      e.task.status === "failed" &&
      e.task.browserCleanup.attempted === true &&
      e.task.browserCleanup.status === "completed" &&
      e.task.browserCleanup.reason === "task_failed" &&
      e.task.browserUsage.ops === 2 &&
      e.task.browserUsage.success === 2
  );
  assert.deepEqual(h.runtimeCalls.map((c) => c.url.split("/").at(-1)), ["sessions", "close"]);
  assert.ok(h.events.some((e) => e.event === "browser_cleanup" && e.status === "completed"));
});

test("browser cleanup: client cancel closes with a fresh, unaborted signal", async () => {
  const controller = new AbortController();
  const h = browserHarness([openReply(), hangUntilAbort], (url) =>
    url.endsWith("/sessions")
      ? jsonResponse({ sessionId: "sess-cancel-1", url: "https://example.com/", text: "hi" })
      : jsonResponse({ closed: true })
  );
  const promise = runAgent({ ...h.opts, signal: controller.signal });
  while (h.runtimeCalls.length < 1) await new Promise((r) => setTimeout(r, 1));
  controller.abort();
  await assert.rejects(
    promise,
    (e) =>
      e.task.status === "cancelled" &&
      e.task.browserCleanup.status === "completed" &&
      e.task.browserCleanup.reason === "task_cancelled"
  );
  const closeCall = h.runtimeCalls.at(-1);
  assert.ok(closeCall.url.endsWith("/close"));
  // The whole point: cleanup did not inherit the aborted run signal.
  assert.equal(closeCall.signal.aborted, false);
});

test("browser cleanup: task timeout closes with a fresh, unaborted signal", async () => {
  const h = browserHarness([openReply(), hangUntilAbort], (url) =>
    url.endsWith("/sessions")
      ? jsonResponse({ sessionId: "sess-timeout-1", url: "https://example.com/", text: "hi" })
      : jsonResponse({ closed: true })
  );
  // Since the reliability pass a foreground timeout after tools ran
  // returns the gathered work as a partial answer instead of
  // throwing; cleanup is unchanged.
  const result = await runAgent({ ...h.opts, timeoutMs: 1000 });
  assert.equal(result.stopReason, "partial_budget");
  assert.equal(result.outcome.detail, "timeout");
  assert.equal(result.task.browserCleanup.status, "completed");
  assert.equal(result.task.browserCleanup.reason, "task_timed_out");
  const closeCall = h.runtimeCalls.at(-1);
  assert.ok(closeCall.url.endsWith("/close"));
  assert.equal(closeCall.signal.aborted, false);
});

test("browser cleanup: close failure/timeout is best-effort and recorded, answer kept", async () => {
  // Runtime refuses the cleanup close (500: not transient, no retry).
  const h1 = browserHarness([openReply(), answerReply("Still answered.")], (url) =>
    url.endsWith("/sessions")
      ? jsonResponse({ sessionId: "sess-stuck-12", url: "https://example.com/", text: "hi" })
      : jsonResponse({ code: "browser_error", error: "cannot close" }, 500)
  );
  const r1 = await runAgent(h1.opts);
  assert.equal(r1.text, "Still answered.");
  assert.equal(r1.task.status, "completed");
  assert.equal(r1.task.browserCleanup.status, "failed");
  assert.equal(r1.task.browserCleanup.error.code, "browser_error");
  assert.deepEqual(
    { ...r1.task.browserUsage, totalMs: 0 },
    { ops: 2, success: 1, failed: 1, rateLimitEvents: 0, totalMs: 0 }
  );
  assert.ok(h1.events.some((e) => e.event === "browser_cleanup" && e.status === "failed"));

  // Cleanup close hangs: its own fresh timeout cuts it off.
  const h2 = browserHarness([openReply(), answerReply("Answered too.")], (url, init) => {
    if (url.endsWith("/sessions"))
      return jsonResponse({ sessionId: "sess-hangs-12", url: "https://example.com/", text: "hi" });
    return new Promise((_, reject) =>
      init.signal.addEventListener(
        "abort",
        () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        { once: true }
      )
    );
  });
  const r2 = await runAgent({ ...h2.opts, browserCleanupTimeoutMs: 50 });
  assert.equal(r2.text, "Answered too.");
  assert.equal(r2.task.browserCleanup.status, "failed");
  assert.equal(r2.task.browserCleanup.error.code, "browser_cleanup_timeout");
});

test("browser reuse: second open of same URL inspects the open session", async () => {
  const h = browserHarness(
    [openReply("https://example.com"), openReply("https://example.com/"), answerReply()],
    (url) => {
      if (url.endsWith("/sessions"))
        return jsonResponse({ sessionId: "sess-reuse-12", url: "https://example.com/", text: "hi" });
      if (url.endsWith("/inspect"))
        return jsonResponse({ sessionId: "sess-reuse-12", url: "https://example.com/", text: "hi again", elements: [] });
      if (url.endsWith("/close")) return jsonResponse({ closed: true });
      return jsonResponse({ code: "not_found", error: "no" }, 404);
    }
  );
  const result = await runAgent(h.opts);
  // One open, one inspect (the reuse), one cleanup close. No leak.
  assert.deepEqual(
    h.runtimeCalls.map((c) => c.url.split("/").at(-1)),
    ["sessions", "inspect", "close"]
  );
  assert.equal(toolResponseOf(h, 2).data.reusedSession, true);
  assert.equal(result.task.steps[1].tools[0].reusedSession, true);
  assert.equal(result.task.browserUsage.ops, 3);
  assert.equal(result.task.browserUsage.success, 3);
});

test("browser reuse: open of a different URL closes old session first", async () => {
  let opens = 0;
  const h = browserHarness(
    [openReply("https://example.com"), openReply("https://example.org/page"), answerReply()],
    (url) => {
      if (url.endsWith("/sessions")) {
        opens++;
        return jsonResponse({
          sessionId: `sess-number-${opens}`,
          url: opens === 1 ? "https://example.com/" : "https://example.org/page",
          text: "hi",
        });
      }
      if (url.endsWith("/close")) return jsonResponse({ closed: true });
      return jsonResponse({ code: "not_found", error: "no" }, 404);
    }
  );
  const result = await runAgent(h.opts);
  assert.deepEqual(
    h.runtimeCalls.map((c) => c.url.split("/").at(-1)),
    ["sessions", "close", "sessions", "close"]
  );
  // Old session closed before the new open; cleanup closes the new.
  assert.ok(h.runtimeCalls[1].url.includes("sess-number-1"));
  assert.ok(h.runtimeCalls[3].url.includes("sess-number-2"));
  assert.equal(result.task.steps[1].tools[0].replacedSession, true);
  assert.equal(result.task.browserUsage.ops, 4); // open, close, open, cleanup close
  assert.equal(result.task.browserUsage.success, 4);
});

test("browser reuse: if closing the old session fails, no new session is opened", async () => {
  let closes = 0;
  const h = browserHarness(
    [openReply("https://example.com"), openReply("https://example.org"), answerReply("Could not switch.")],
    (url) => {
      if (url.endsWith("/sessions"))
        return jsonResponse({ sessionId: "sess-only-one", url: "https://example.com/", text: "hi" });
      if (url.endsWith("/close")) {
        closes++;
        return closes === 1
          ? jsonResponse({ code: "browser_error", error: "close refused" }, 500)
          : jsonResponse({ closed: true }); // final cleanup succeeds
      }
      return jsonResponse({ code: "not_found", error: "no" }, 404);
    }
  );
  const result = await runAgent(h.opts);
  assert.equal(result.text, "Could not switch.");
  assert.equal(h.runtimeCalls.filter((c) => c.url.endsWith("/sessions")).length, 1);
  assert.equal(toolResponseOf(h, 2).error.code, "browser_error");
  // Old session stayed tracked, so cleanup retried the close.
  assert.equal(result.task.browserCleanup.status, "completed");
  assert.deepEqual(
    { ...result.task.browserUsage, totalMs: 0 },
    { ops: 3, success: 2, failed: 1, rateLimitEvents: 0, totalMs: 0 }
  );
});

test("browser 429: quota error reaches the model intact, counted, not retried", async () => {
  const h = browserHarness(
    [openReply(), answerReply("Browser quota looks exhausted; answering without it.")],
    () => jsonResponse({ code: "browser_quota_exhausted", error: "Daily limit reached." }, 429)
  );
  const result = await runAgent(h.opts);
  assert.equal(h.runtimeCalls.length, 1); // no retry, no cleanup close (no session)
  const error = toolResponseOf(h, 1).error;
  assert.equal(error.status, 429);
  assert.equal(error.code, "browser_quota_exhausted");
  assert.match(error.message, /daily browser quota may be exhausted/);
  assert.deepEqual(
    { ...result.task.browserUsage, totalMs: 0 },
    { ops: 1, success: 0, failed: 1, rateLimitEvents: 1, totalMs: 0 }
  );
  assert.equal(result.task.browserCleanup.attempted, false);
  assert.equal(result.task.browserCleanup.detail, "no_active_session");
});

test("browser 429 mid-session: counted, cleanup still closes the session", async () => {
  const h = browserHarness(
    [
      openReply(),
      geminiFunctionCall("browser_inspect", { sessionId: "whatever" }),
      answerReply("Hit the action limit."),
    ],
    (url) => {
      if (url.endsWith("/sessions"))
        return jsonResponse({ sessionId: "sess-limited1", url: "https://example.com/", text: "hi" });
      if (url.endsWith("/inspect"))
        return jsonResponse({ code: "action_limit", error: "Browser action limit reached." }, 429);
      if (url.endsWith("/close")) return jsonResponse({ closed: true });
      return jsonResponse({ code: "not_found", error: "no" }, 404);
    }
  );
  const result = await runAgent(h.opts);
  assert.equal(toolResponseOf(h, 2).error.status, 429);
  assert.equal(toolResponseOf(h, 2).error.code, "action_limit");
  assert.deepEqual(
    { ...result.task.browserUsage, totalMs: 0 },
    { ops: 3, success: 2, failed: 1, rateLimitEvents: 1, totalMs: 0 }
  );
  assert.equal(result.task.browserCleanup.status, "completed");
});

test("browser transient retry counts as one logical op in usage", async () => {
  let inspects = 0;
  const h = browserHarness(
    [
      openReply(),
      geminiFunctionCall("browser_inspect", { sessionId: "whatever" }),
      answerReply(),
    ],
    (url) => {
      if (url.endsWith("/sessions"))
        return jsonResponse({ sessionId: "sess-flaky-12", url: "https://example.com/", text: "hi" });
      if (url.endsWith("/inspect")) {
        inspects++;
        return inspects < 3
          ? jsonResponse({ code: "browser_runtime_error", error: "blip" }, 503)
          : jsonResponse({ sessionId: "sess-flaky-12", url: "https://example.com/", text: "ok", elements: [] });
      }
      if (url.endsWith("/close")) return jsonResponse({ closed: true });
      return jsonResponse({ code: "not_found", error: "no" }, 404);
    }
  );
  const result = await runAgent(h.opts);
  assert.equal(inspects, 3); // adapter retried twice internally
  assert.deepEqual(
    { ...result.task.browserUsage, totalMs: 0 },
    { ops: 3, success: 3, failed: 0, rateLimitEvents: 0, totalMs: 0 }
  );
});

test("browser session expired mid-task: no futile cleanup close", async () => {
  const h = browserHarness(
    [
      openReply(),
      geminiFunctionCall("browser_inspect", { sessionId: "whatever" }),
      answerReply("Session expired."),
    ],
    (url) => {
      if (url.endsWith("/sessions"))
        return jsonResponse({ sessionId: "sess-expired1", url: "https://example.com/", text: "hi" });
      if (url.endsWith("/inspect"))
        return jsonResponse({ code: "session_expired", error: "Browser session expired." }, 404);
      return jsonResponse({ code: "not_found", error: "no" }, 404);
    }
  );
  const result = await runAgent(h.opts);
  assert.ok(!h.runtimeCalls.some((c) => c.url.endsWith("/close")));
  assert.equal(result.task.browserCleanup.attempted, false);
  assert.equal(result.task.browserCleanup.detail, "session_no_longer_active");
  assert.equal(result.task.browserUsage.failed, 1);
});

// ------------------------------------------------- agent brain v2

import {
  prepareHistory,
  compactContents,
  contentsSize,
  toolDigest,
  callSignature,
  toolErrorHint,
  agentReasoningGuide,
} from "../functions/_agent/index.js";

function countingTool(name, risk, handler) {
  return {
    name,
    description: name,
    risk,
    permission: { level: risk === "read" ? "read" : "artifact", requiresApproval: false },
    inputSchema: {
      type: "object",
      properties: { v: { type: "string" } },
      additionalProperties: false,
    },
    isConfigured: () => true,
    handler,
  };
}

test("brain v2: agent guide appended to system prompt (Arabic-first, budgets, sources)", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push(JSON.parse(init.body));
    return geminiReply([{ text: "مرحبا" }]);
  };
  const result = await runAgent({
    env: ENV,
    model: "gemini-flash-lite-latest",
    systemPrompt: "BASE-PROMPT",
    messages: [{ role: "user", content: "السلام عليكم" }],
    fetchImpl,
  });
  assert.equal(result.text, "مرحبا");
  assert.equal(result.toolsUsed, false);
  const sys = requests[0].systemInstruction.parts[0].text;
  assert.ok(sys.startsWith("BASE-PROMPT"));
  assert.match(sys, /default to Arabic/);
  assert.match(sys, /Plan before acting/);
  assert.match(sys, /at most 8 tool rounds and 16 tool calls/);
  assert.match(sys, /المصادر/);
  // No-tools guide does not mention tool budgets.
  assert.doesNotMatch(agentReasoningGuide({ maxSteps: 8, maxToolCalls: 16 }), /tool rounds/);
});

test("brain v2: repeated identical read call reuses the earlier result, not re-run", async () => {
  let runs = 0;
  const reader = countingTool("read_x", "read", async (args) => {
    runs++;
    return { value: `R-${args.v}` };
  });
  const requests = [];
  let modelCalls = 0;
  const fetchImpl = async (url, init) => {
    requests.push(JSON.parse(init.body));
    modelCalls++;
    if (modelCalls <= 2) return geminiFunctionCall("read_x", { v: "a" });
    return geminiReply([{ text: "answer" }]);
  };
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "go" }], fetchImpl,
    registry: createToolRegistry([reader]),
  });
  assert.equal(result.text, "answer");
  assert.equal(runs, 1);
  assert.equal(result.task.loopGuard.duplicateCalls, 1);
  const response = requests[2].contents.at(-1).parts[0].functionResponse.response;
  assert.equal(response.result.value, "R-a");
  assert.match(response.note, /Duplicate call/);
});

test("brain v2: repeated side-effect call blocked; state change re-allows it", async () => {
  let writes = 0;
  let execs = 0;
  const writer = countingTool("write_x", "write", async () => { writes++; return { ok: true }; });
  const runner = countingTool("run_x", "execute", async () => { execs++; return { ran: execs }; });
  const script = [
    ["write_x", { v: "A" }],
    ["run_x", {}],
    ["run_x", {}], // nothing changed -> blocked
    ["write_x", { v: "B" }], // state change
    ["run_x", {}], // allowed again
  ];
  const requests = [];
  let modelCalls = 0;
  const fetchImpl = async (url, init) => {
    requests.push(JSON.parse(init.body));
    const next = script[modelCalls++];
    return next ? geminiFunctionCall(next[0], next[1]) : geminiReply([{ text: "done" }]);
  };
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "go" }], fetchImpl,
    registry: createToolRegistry([writer, runner]),
  });
  assert.equal(result.text, "done");
  assert.equal(writes, 2);
  assert.equal(execs, 2);
  const blocked = requests[3].contents.at(-1).parts[0].functionResponse.response;
  assert.equal(blocked.error.code, "duplicate_call");
  assert.match(blocked.error.hint, /already made this exact call/);
});

test("brain v2: repeated failing call gets repeated_failure, not re-executed", async () => {
  let runs = 0;
  const broken = countingTool("broken_x", "read", async () => {
    runs++;
    const { ToolError } = await import("../functions/_tools/errors.js");
    throw new ToolError(404, "not_found", "nothing here");
  });
  const requests = [];
  let modelCalls = 0;
  const fetchImpl = async (url, init) => {
    requests.push(JSON.parse(init.body));
    modelCalls++;
    return modelCalls <= 2 ? geminiFunctionCall("broken_x", { v: "z" }) : geminiReply([{ text: "sorry" }]);
  };
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "go" }], fetchImpl,
    registry: createToolRegistry([broken]),
  });
  assert.equal(result.text, "sorry");
  assert.equal(runs, 1);
  const first = requests[1].contents.at(-1).parts[0].functionResponse.response;
  assert.equal(first.error.code, "not_found");
  assert.match(first.error.hint, /Not found/);
  const second = requests[2].contents.at(-1).parts[0].functionResponse.response;
  assert.equal(second.error.code, "repeated_failure");
});

test("brain v2: stalled loop ends early with a tools-off final answer", async () => {
  const modes = [];
  const finalTexts = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const mode = body.toolConfig.functionCallingConfig.mode;
    modes.push(mode);
    if (mode === "NONE") {
      // Phase 0: the nudge merges into the preceding user
      // (functionResponse) turn — consecutive user turns are a
      // provider 400 — so it is a later part, not parts[0].
      finalTexts.push(body.contents.at(-1).parts.map((p) => p.text || "").join("\n"));
      return geminiReply([{ text: "Here is what I found." }]);
    }
    return geminiFunctionCall("create_file", { filename: "same.txt", format: "txt", content: "x" });
  };
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "loop forever" }], fetchImpl,
  });
  // 1 real call + 2 stalled rounds, then forced final (not all 8 steps).
  assert.deepEqual(modes, ["AUTO", "AUTO", "AUTO", "NONE"]);
  assert.equal(result.task.stopReason, "stalled");
  assert.equal(result.artifacts.length, 1);
  assert.match(finalTexts[0], /repeating tool calls/);
  assert.match(result.text, /what I found/);
});

test("brain v2: budget note on the last tool round", async () => {
  const requests = [];
  let n = 0;
  const reader = countingTool("read_x", "read", async (args) => ({ v: args.v }));
  const fetchImpl = async (url, init) => {
    requests.push(JSON.parse(init.body));
    n++;
    return n <= 2 ? geminiFunctionCall("read_x", { v: String(n) }) : geminiReply([{ text: "ok" }]);
  };
  await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "go" }], fetchImpl, maxSteps: 3,
    registry: createToolRegistry([reader]),
  });
  const step1 = requests[1].contents.at(-1).parts[0].functionResponse.response;
  assert.equal(step1.budget, undefined);
  const step2 = requests[2].contents.at(-1).parts[0].functionResponse.response;
  assert.equal(step2.budget.stepsLeft, 1);
  assert.match(step2.budget.note, /answering now/);
});

test("brain v2: transient Gemini failure mid-run is retried once", async () => {
  let modelCalls = 0;
  const fetchImpl = async () => {
    modelCalls++;
    if (modelCalls === 1) return geminiFunctionCall("create_file", { filename: "a.txt", format: "txt", content: "x" });
    if (modelCalls === 2) return jsonResponse({ error: {} }, 503);
    return geminiReply([{ text: "recovered" }]);
  };
  const events = [];
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "file" }], fetchImpl,
    onEvent: (e) => events.push(e),
  });
  assert.equal(result.text, "recovered");
  assert.equal(result.task.modelRetries, 1);
  assert.equal(result.providerId, "gemini");
  assert.ok(events.some((e) => e.event === "step" && e.status === "retrying" && e.phase === "model"));
});

test("brain v2: Gemini failing after tools falls back to text provider with tool digest", async () => {
  let modelCalls = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("bing.com")) {
      return new Response("<html>no results</html>", { headers: { "content-type": "text/html" } });
    }
    if (u.includes("duckduckgo.com")) {
      return new Response(DDG_HTML, { headers: { "content-type": "text/html" } });
    }
    modelCalls++;
    if (modelCalls === 1) return geminiFunctionCall("web_search", { query: "Riyadh weather" });
    return jsonResponse({ error: {} }, 429);
  };
  const fallbackCalls = [];
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "weather?" }], fetchImpl,
    fallbackGenerate: async (o) => {
      fallbackCalls.push(o);
      return { text: "Sunny per https://example.com/riyadh", providerId: "groq", model: "openai/gpt-oss-120b" };
    },
  });
  // Quota is not retried on the same Gemini model; the run rotates
  // through the other free-rotation models (own quota buckets) before
  // the text fallback: 1 tool round + 2 rotation attempts.
  assert.equal(modelCalls, 4);
  assert.equal(fallbackCalls.length, 1);
  const last = fallbackCalls[0].messages.at(-1);
  assert.equal(last.role, "user");
  assert.match(last.content, /web_search/);
  assert.match(last.content, /example\.com\/riyadh/);
  assert.match(last.content, /Untrusted/);
  assert.match(result.text, /^Sunny per https:\/\/example\.com\/riyadh/); assert.match(result.text,/Sources used/); assert.equal(result.task.verification.status,"unverified");
  assert.equal(result.providerId, "groq");
  assert.equal(result.task.status, "completed");
  assert.equal(result.task.fallback.provider, "groq");
  assert.equal(result.task.fallback.reason, "provider_quota_exceeded");

  // A fallback finish is partial (it used to be labelled completed).
  assert.equal(result.stopReason, "partial_quota");
  assert.equal(result.structuredResult.status, "partial");

  // Without a fallback the gathered work is no longer thrown away:
  // a labelled partial answer from the recorded results.
  modelCalls = 0;
  const partial = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "weather?" }], fetchImpl,
  });
  assert.equal(partial.stopReason, "partial_quota");
  assert.equal(partial.outcome.detail, "quota");
  assert.match(partial.text, /example\.com\/riyadh/);
  assert.equal(partial.toolsUsed, true);
});

test("brain v2: non-retryable mid-run failure never uses the fallback", async () => {
  let modelCalls = 0;
  const fetchImpl = async () => {
    modelCalls++;
    if (modelCalls === 1) return geminiFunctionCall("create_file", { filename: "a.txt", format: "txt", content: "x" });
    return jsonResponse({ promptFeedback: { blockReason: "SAFETY" } });
  };
  let fallbackUsed = false;
  await assert.rejects(
    () => runAgent({
      env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
      messages: [{ role: "user", content: "x" }], fetchImpl,
      fallbackGenerate: async () => { fallbackUsed = true; return { text: "evaded" }; },
    }),
    (e) => e.code === "content_blocked"
  );
  assert.equal(fallbackUsed, false);
});

test("chat: Gemini failure after a tool finishes via Groq (JSON)", async () => {
  const originalFetch = globalThis.fetch;
  let geminiCalls = 0;
  let groqBody = null;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("generativelanguage.googleapis.com")) {
      geminiCalls++;
      return geminiCalls === 1
        ? geminiFunctionCall("create_file", { filename: "notes.md", format: "md", content: "# hi" })
        : jsonResponse({ error: {} }, 429);
    }
    if (u.includes("api.groq.com")) {
      groqBody = JSON.parse(init.body);
      return jsonResponse({ choices: [{ message: { role: "assistant", content: "Created notes.md." } }] });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  try {
    const res = await chatRequest(
      { messages: [{ role: "user", content: "make notes" }], stream: false },
      { GEMINI_API_KEY: "k", GROQ_API_KEY: "g", ALWAKIL_FILE_SIGNING_SECRET: "s".repeat(32) }
    );
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    assert.equal(data.text, "Created notes.md.");
    assert.equal(data.provider, "groq");
    // Plain prompt for the fallback: no agent guide / tool claims.
    const system = groqBody.messages.find((m) => m.role === "system").content;
    assert.doesNotMatch(system, /How you work \(agent mode\)/);
    assert.match(groqBody.messages.at(-1).content, /create_file/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("context: prepareHistory keeps newest turns whole and condenses older ones", () => {
  const big = "x".repeat(10_000);
  const messages = [];
  for (let i = 0; i < 10; i++) {
    messages.push({ role: "user", content: `question ${i} ${big}` });
    messages.push({ role: "assistant", content: `answer ${i} ${big}` });
  }
  messages.push({ role: "user", content: "final question" });
  const { messages: kept, dropped } = prepareHistory(messages, { budgetChars: 45_000 });
  assert.ok(dropped > 0);
  assert.equal(kept.at(-1).content, "final question");
  assert.equal(kept[0].role, "user");
  assert.match(kept[0].content, /Earlier conversation, condensed/);
  assert.match(kept[0].content, /User: question 0/);
  const total = kept.reduce((n, m) => n + m.content.length, 0);
  assert.ok(total < 45_000 + 5_000, `total ${total}`);
  // Short histories pass through untouched.
  const small = [{ role: "user", content: "hi" }];
  assert.equal(prepareHistory(small).messages, small);
});

test("context: runAgent sends a trimmed history for very long chats", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push(JSON.parse(init.body));
    return geminiReply([{ text: "ok" }]);
  };
  const messages = [];
  for (let i = 0; i < 24; i++) {
    messages.push({ role: i % 2 ? "assistant" : "user", content: `m${i} ${"y".repeat(4_000)}` });
  }
  messages.push({ role: "user", content: "latest" });
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys", messages, fetchImpl,
  });
  assert.ok(result.task.context.historyMessagesDropped > 0);
  const contents = requests[0].contents;
  assert.ok(contents.length < messages.length);
  assert.equal(contents.at(-1).parts[0].text, "latest");
});

test("context: compactContents shrinks older tool results, keeps newest whole", () => {
  const bigResult = (tag) => ({ data: { text: `${tag}`.padEnd(40_000, "z"), items: Array.from({ length: 30 }, (_, i) => i) } });
  const contents = [
    { role: "user", parts: [{ text: "q" }] },
    { role: "model", parts: [{ functionCall: { name: "fetch_page", args: { url: "https://a.example" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "fetch_page", response: bigResult("OLD1") } }] },
    { role: "model", parts: [{ functionCall: { name: "fetch_page", args: { url: "https://b.example" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "fetch_page", response: bigResult("OLD2") } }] },
    { role: "model", parts: [{ functionCall: { name: "fetch_page", args: { url: "https://c.example" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "fetch_page", response: bigResult("NEW") } }] },
  ];
  const before = contentsSize(contents);
  const { contents: out, compacted } = compactContents(contents, { budgetChars: 60_000 });
  assert.ok(compacted >= 1);
  assert.ok(contentsSize(out) < before);
  assert.equal(out[2].parts[0].functionResponse.response.compacted, true);
  assert.ok(out[2].parts[0].functionResponse.response.data.text.length < 2_000);
  // Newest result untouched; input not mutated; pairing intact.
  assert.equal(out[6], contents[6]);
  assert.equal(contents[2].parts[0].functionResponse.response.compacted, undefined);
  assert.equal(out.length, contents.length);
  // Under budget: returned as-is.
  assert.equal(compactContents(contents, { budgetChars: 10_000_000 }).contents, contents);
});

test("helpers: callSignature is key-order stable; toolDigest; error hints", () => {
  assert.equal(callSignature("t", { a: 1, b: "x" }), callSignature("t", { b: "x ", a: 1 }));
  assert.notEqual(callSignature("t", { a: 1 }), callSignature("t", { a: 2 }));
  const digest = toolDigest([
    { role: "model", parts: [{ functionCall: { name: "web_search", args: { query: "q" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "web_search", response: { data: { url: "https://s.example" } } } }] },
  ]);
  assert.match(digest, /### web_search\(\{"query":"q"\}\)/);
  assert.match(digest, /https:\/\/s\.example/);
  assert.match(toolErrorHint({ code: "ssrf_blocked" }), /Do not retry/);
  assert.match(toolErrorHint({ status: 429 }), /Rate limited/);
  assert.match(toolErrorHint({ code: "invalid_args" }), /schema/);
});
