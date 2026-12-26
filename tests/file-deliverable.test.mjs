// File-deliverable detector + create_file forcing + rescue.
// Covers: Arabic/English detection (make/save game/site/app/file/
// report + "ليه ما تحفظه؟" follow-up), Gemini ANY +
// allowedFunctionNames forcing, HTML/code-fence rescue from the
// model reply or the previous turn (no model on follow-up), chat
// plain-fallback packaging (HTML never returns as text), queueing
// under provider pressure instead of rejection, and billing settled
// exactly once. Mock fetch/KV only — no network.
import test from "node:test";
import assert from "node:assert/strict";

import {
  detectFileDeliverable, extractDeliverableCode,
  buildRescueArgsFromText, findPreviousDeliverable,
} from "../functions/_agent/file-deliverable.js";
import { buildAgentPayload } from "../functions/_agent/gemini.js";
import { agentReasoningGuide } from "../functions/_agent/prompt.js";
import { runAgent } from "../functions/_agent/index.js";
import { onRequest } from "../functions/api/chat.js";
import { SESSION_COOKIE, signSessionToken, newSessionPayload } from "../functions/_security/session.js";

const ENV = { GEMINI_API_KEY: "test-key" };
const GAME_HTML =
  "<!doctype html><html lang=\"ar\" dir=\"rtl\"><head><meta charset=\"utf-8\">" +
  "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
  "<title>لعبة الثعبان</title><style>body{margin:0}canvas{max-width:100%}</style></head>" +
  "<body><canvas id=\"c\"></canvas><script>let x=1;function tick(){x++}</script></body></html>";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
}
function geminiReply(parts) {
  return jsonResponse({
    candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
  });
}
function geminiFunctionCall(name, args) {
  return geminiReply([{ functionCall: { name, args }, thoughtSignature: "sig" }]);
}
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
function sseEvents(body) {
  return body.split("\n\n")
    .map((b) => b.replace(/^data: /, "").trim())
    .filter(Boolean)
    .map((d) => (d === "[DONE]" ? d : JSON.parse(d)));
}
async function withFetch(impl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try { return await fn(); } finally { globalThis.fetch = original; }
}

// ------------------------------------------------------------ detector
test("detector: Arabic/English make/save deliverables", () => {
  const cases = [
    ["اصنع لي لعبة ثعبان", "game", "html"],
    ["سوّي موقع لمتجري", "website", "html"],
    ["اعمل تطبيق مهام", "app", "html"],
    ["جهز تقرير مبيعات PDF", "report", "pdf"],
    ["أنشئ ملف اكسل للمصروفات", "spreadsheet", "xlsx"],
    ["اكتب لي تقرير عن السوق كملف", "report", "md"],
    ["اكتب تقريرًا واحفظه كملف PDF", "report", "pdf"],
    ["make me a snake game", "game", "html"],
    ["build a landing page for my shop", "website", "html"],
    ["create a report about sales as a pdf file", "report", "pdf"],
    ["save it as a file", "file", "md"],
    ["export this as csv", "file", "csv"],
  ];
  for (const [text, deliverable, format] of cases) {
    const d = detectFileDeliverable(text);
    assert.ok(d, text);
    assert.equal(d.deliverable, deliverable, text);
    assert.equal(d.formatHint, format, text);
  }
  assert.equal(detectFileDeliverable("اصنع لعبة").language, "ar");
  assert.equal(detectFileDeliverable("make a game").language, "en");
  assert.equal(
    detectFileDeliverable("اصنع ملف notes.md").filenameHint, "notes.md");
});

test("detector: save follow-up / complaint with previous code", () => {
  for (const text of [
    "ليه ما تحفظه؟", "ليش ما حفظته ملف", "وين الملف؟", "احفظه كملف",
    "حوله لملف", "ما حفظت الكود", "why didn't you save it?",
    "where is the file?", "save that as a file", "download it",
    "you forgot to save the code",
  ]) {
    const d = detectFileDeliverable(text);
    assert.ok(d?.followup, text);
    assert.equal(d.kind, "followup-save", text);
  }
});

test("detector: explanations, browsing and refusals are not files", () => {
  for (const text of [
    "كيف اصنع لعبة؟", "how do I make a game?", "اشرح لي التقرير",
    "افتح الموقع وتفحصه", "الموقع بطيء اليوم", "the report is late",
    "لا تحفظه", "don't save it", "اكتب مقال عن البحر", "make notes",
    "weather in Riyadh?", "مرحبا كيف حالك",
    // Hark #74: prose reports + summarize-a-file answer inline.
    "اكتب تقريرًا من 10 أقسام مرقمة عن الطاقة الشمسية في السعودية، كل قسم بعنوان وفقرة",
    "اكتب لي تقرير عن السوق", "جهز تقرير مبيعات",
    "create a report about sales", "write a document about cats",
    "Summarize this file and what is the secret code?",
    "write a summary of this file", "لخص هذا الملف وما الرمز؟",
  ]) {
    assert.equal(detectFileDeliverable(text), null, text);
  }
});

// ----------------------------------------------------------- extraction
test("extraction: fenced HTML, raw HTML, companions, stripping", () => {
  const detection = detectFileDeliverable("اصنع لعبة ثعبان");
  const fenced = `تمام، هذا الكود:\n\`\`\`html\n${GAME_HTML}\n\`\`\`\nاستمتع باللعب!`;
  const out = extractDeliverableCode(fenced, detection);
  assert.equal(out.format, "html");
  assert.match(out.filename, /\.html$/);
  assert.match(out.content, /<canvas/);
  assert.doesNotMatch(out.strippedText, /<html|```|الكود/);
  assert.match(out.strippedText, /استمتع/);

  const raw = `إليك اللعبة:\n${GAME_HTML}\nانتهى`;
  const rawOut = extractDeliverableCode(raw, detection);
  assert.equal(rawOut.source, "html");
  assert.doesNotMatch(rawOut.strippedText, /<html/);

  const split = "```html\n<html><head><title>G</title></head><body></body></html>\n```\n" +
    "```css\nbody{color:red}\n```\n```js\nconsole.log(1)\n```";
  const merged = extractDeliverableCode(split, detection);
  assert.match(merged.content, /<style>\nbody\{color:red\}/);
  assert.match(merged.content, /<script>\nconsole\.log\(1\)/);
  assert.doesNotMatch(merged.strippedText, /```/);
});

test("extraction: previous turn + whole-report packaging", () => {
  const detection = detectFileDeliverable("ليه ما تحفظه؟");
  const previous = findPreviousDeliverable([
    { role: "user", content: "اصنع لعبة" },
    { role: "assistant", content: "```html\n" + GAME_HTML + "\n```" },
    { role: "user", content: "ليه ما تحفظه؟" },
  ], detection);
  assert.equal(previous.args.format, "html");
  assert.match(previous.args.content, /<canvas/);

  const report = "# تقرير المبيعات\n\n" + "نمت المبيعات هذا الربع بشكل واضح. ".repeat(12);
  const whole = buildRescueArgsFromText(
    report, detectFileDeliverable("جهز تقرير مبيعات كملف"));
  assert.equal(whole.args.format, "md");
  assert.equal(whole.args.filename, "report.md");
  // Prose is never packaged as a game.
  assert.equal(buildRescueArgsFromText(
    "شرح طويل عن اللعبة وكيف تعمل. ".repeat(20),
    detectFileDeliverable("اصنع لعبة")), null);
});

// ------------------------------------------------- Gemini ANY + prompt
test("gemini payload: ANY + allowedFunctionNames, omitted for NONE", () => {
  const declarations = [{ name: "web_search" }, { name: "create_file" }];
  const forced = buildAgentPayload({
    messages: [{ role: "user", content: "اصنع لعبة" }],
    functionDeclarations: declarations,
    toolMode: "ANY", allowedFunctionNames: ["create_file"],
  });
  assert.deepEqual(forced.toolConfig.functionCallingConfig, {
    mode: "ANY", allowedFunctionNames: ["create_file"],
  });
  const none = buildAgentPayload({
    messages: [{ role: "user", content: "x" }],
    functionDeclarations: declarations,
    toolMode: "NONE", allowedFunctionNames: ["create_file"],
  });
  assert.deepEqual(none.toolConfig.functionCallingConfig, { mode: "NONE" });
  const guide = agentReasoningGuide({
    maxSteps: 8, maxToolCalls: 16,
    toolNames: ["web_search", "create_file"],
    fileDeliverable: detectFileDeliverable("اصنع لعبة"),
  });
  assert.match(guide, /MUST call create_file/);
  assert.match(guide, /first tool call must be create_file/);
});

// --------------------------------------------------------- orchestrator
test("orchestrator: file request forces create_file on first call", async () => {
  const requests = [];
  let calls = 0;
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "اصنع لي لعبة ثعبان" }],
    fetchImpl: async (url, init) => {
      requests.push(JSON.parse(init.body));
      calls++;
      return calls === 1
        ? geminiFunctionCall("create_file", {
            filename: "snake.html", format: "html", content: GAME_HTML })
        : geminiReply([{ text: "جاهزة في ملف snake.html" }]);
    },
  });
  assert.deepEqual(requests[0].toolConfig.functionCallingConfig, {
    mode: "ANY", allowedFunctionNames: ["create_file"],
  });
  assert.match(
    requests[0].systemInstruction.parts[0].text, /first tool call must be create_file/);
  // After the attempt the loop is back to AUTO with no restriction.
  assert.deepEqual(requests[1].toolConfig.functionCallingConfig, { mode: "AUTO" });
  assert.equal(result.artifacts.length, 1);
  assert.equal(result.artifacts[0].filename, "snake.html");
});

test("orchestrator: HTML text reply is rescued, never returned as text", async () => {
  const events = [];
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "اصنع لي لعبة ثعبان" }],
    // Model ignores the forced tool and pastes the game as text.
    fetchImpl: async () => geminiReply([{
      text: "تمام، هذا الكود:\n```html\n" + GAME_HTML + "\n```\nاستمتع!",
    }]),
    onEvent: (e) => events.push(e),
  });
  assert.equal(result.artifacts.length, 1);
  assert.match(result.artifacts[0].filename, /\.html$/);
  assert.match(result.artifacts[0].content, /<canvas/);
  assert.doesNotMatch(result.text, /<html|```|<canvas/);
  assert.match(result.text, /حفظته في ملف/);
  assert.ok(events.some((e) => e.event === "artifact"));
  assert.equal(result.task.toolCalls, 1);
});

test("orchestrator: follow-up saves previous code with no model call", async () => {
  let modelCalls = 0;
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [
      { role: "user", content: "اصنع لعبة ثعبان" },
      { role: "assistant", content: "```html\n" + GAME_HTML + "\n```" },
      { role: "user", content: "ليه ما تحفظه؟" },
    ],
    fetchImpl: async () => {
      modelCalls++;
      throw new Error("model must not be called for a save follow-up");
    },
  });
  assert.equal(modelCalls, 0);
  assert.equal(result.artifacts.length, 1);
  assert.match(result.artifacts[0].content, /<canvas/);
  assert.match(result.text, /حفظته في ملف/);
  assert.doesNotMatch(result.text, /<html/);
});

test("orchestrator: no duplicate artifact when final text pastes code", async () => {
  let calls = 0;
  const result = await runAgent({
    env: ENV, model: "gemini-flash-lite-latest", systemPrompt: "sys",
    messages: [{ role: "user", content: "make a snake game" }],
    fetchImpl: async () => {
      calls++;
      return calls === 1
        ? geminiFunctionCall("create_file", {
            filename: "snake.html", format: "html", content: GAME_HTML })
        : geminiReply([{ text: "Done:\n```html\n" + GAME_HTML + "\n```" }]);
    },
  });
  assert.equal(result.artifacts.length, 1);
  assert.doesNotMatch(result.text, /<html|```/);
  assert.match(result.text, /snake\.html/);
});

// ------------------------------------------------------------ chat plain
test("chat: Gemini quota -> plain fallback HTML becomes artifact", async () => {
  await withFetch(async (url) => {
    const u = String(url);
    if (u.includes("generativelanguage.googleapis.com")) {
      return jsonResponse({ error: {} }, 429);
    }
    if (u.includes("api.groq.com")) {
      return jsonResponse({ choices: [{ message: {
        role: "assistant",
        content: "```html\n" + GAME_HTML + "\n```",
      } }] });
    }
    throw new Error(`unexpected fetch ${u}`);
  }, async () => {
    const res = await chatRequest(
      { messages: [{ role: "user", content: "اصنع لي لعبة ثعبان" }] },
      { GEMINI_API_KEY: "k", GROQ_API_KEY: "g" }
    );
    assert.equal(res.status, 200);
    const events = sseEvents(await res.text());
    const artifact = events.find((e) => e.event === "artifact");
    assert.ok(artifact, "artifact event emitted");
    assert.match(artifact.artifact.name, /\.html$/);
    assert.match(artifact.artifact.content, /<canvas/);
    const text = events.filter((e) => typeof e.text === "string")
      .map((e) => e.text).join("");
    assert.doesNotMatch(text, /<html|```|<canvas/);
    assert.match(text, /حفظته في ملف/);
  });
});

test("chat: plain-only route packages HTML inline, no text leak", async () => {
  await withFetch(async (url) => {
    assert.match(String(url), /api\.groq\.com/);
    return jsonResponse({ choices: [{ message: {
      role: "assistant", content: "```html\n" + GAME_HTML + "\n```",
    } }] });
  }, async () => {
    // No GEMINI_API_KEY: agent route unavailable, plain Groq only,
    // and no file-signing secret — inline artifact, not a rejection.
    const res = await chatRequest(
      { messages: [{ role: "user", content: "make a snake game" }] },
      { GROQ_API_KEY: "g" }
    );
    assert.equal(res.status, 200);
    const events = sseEvents(await res.text());
    const artifact = events.find((e) => e.event === "artifact");
    assert.ok(artifact);
    assert.equal(artifact.artifact.storage, "inline");
    assert.equal(artifact.artifact.verified, true);
    const text = events.filter((e) => typeof e.text === "string")
      .map((e) => e.text).join("");
    assert.doesNotMatch(text, /<html|```/);
  });
});

test("chat: follow-up without agent saves previous code, no provider", async () => {
  await withFetch(async () => {
    throw new Error("no provider call expected");
  }, async () => {
    const res = await chatRequest({
      stream: false,
      messages: [
        { role: "user", content: "اصنع لعبة" },
        { role: "assistant", content: "```html\n" + GAME_HTML + "\n```" },
        { role: "user", content: "ليه ما تحفظه؟" },
      ],
    }, { GROQ_API_KEY: "g" });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.provider, "fateen-file-rescue");
    assert.equal(data.artifacts.length, 1);
    assert.match(data.artifacts[0].content, /<canvas/);
    assert.doesNotMatch(data.text, /<html/);
  });
});

test("chat: explicit report file carries a summary in the bubble (#74)", async () => {
  const report = "# تقرير المبيعات\n\n" + "نمت المبيعات هذا الربع. ".repeat(14);
  await withFetch(async () => jsonResponse({ choices: [{ message: {
    role: "assistant", content: report,
  } }] }), async () => {
    const res = await chatRequest(
      { stream: false, messages: [{ role: "user", content: "جهز تقرير مبيعات كملف" }] },
      { GROQ_API_KEY: "g" }
    );
    const data = await res.json();
    assert.equal(data.artifacts.length, 1);
    assert.equal(data.artifacts[0].name, "report.md");
    assert.match(data.artifacts[0].content, /تقرير المبيعات/);
    // Bubble: heading + first line summary + saved-file line, not
    // the whole report and not only «حفظته في ملف».
    assert.match(data.text, /تقرير المبيعات/);
    assert.match(data.text, /نمت المبيعات هذا الربع/);
    assert.match(data.text, /حفظته في ملف report\.md/);
    assert.ok(data.text.length < report.length, data.text);
  });
});


test("chat: prose report answers inline, no file card (#74)", async () => {
  const report = "1. الطاقة الشمسية\n\nفقرة أولى.\n\n2. التخزين\n\nفقرة ثانية.";
  await withFetch(async () => jsonResponse({ choices: [{ message: {
    role: "assistant", content: report,
  } }] }), async () => {
    const res = await chatRequest(
      { stream: false, messages: [{ role: "user", content: "اكتب تقريرًا من قسمين مرقمين عن الطاقة الشمسية" }] },
{ GROQ_API_KEY: "g" }
    );
    const data = await res.json();
    assert.equal((data.artifacts || []).length, 0, JSON.stringify(data));
    assert.match(data.text, /2\. التخزين/);
    assert.doesNotMatch(data.text, /حفظته في ملف/);
  });
});

// ------------------------------------------------- queue + billing once
function mockKv() {
  const store = new Map();
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
    async list({ prefix = "", cursor } = {}) {
      const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = names.slice(start, start + 50);
      const next = start + page.length;
      return {
        keys: page.map((name) => ({ name })),
        list_complete: next >= names.length,
        cursor: next < names.length ? String(next) : undefined,
      };
    },
  };
}

test("chat: provider pressure queues the game, points charged once", async () => {
  const kv = mockKv();
  const queue = { sent: [], async send(body) { this.sent.push(body); } };
  await withFetch(async (url) => {
    const u = String(url);
    if (u.includes("generativelanguage.googleapis.com") ||
        u.includes("api.groq.com")) {
      return jsonResponse({ error: {} }, 429);
    }
    throw new Error(`unexpected fetch ${u}`);
  }, async () => {
    const cookie = `${SESSION_COOKIE}=${await signSessionToken("test-session-secret", newSessionPayload(Date.now(), { gid: "guest-12345678-abcd" }))}`;
    const res = await onRequest({
      request: new Request("https://alwakil.pages.dev/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          stream: false,
          guestId: "guest-12345678-abcd",
          clientRequestId: "req-queue-game-1",
          messages: [{ role: "user", content: "اصنع لي لعبة ثعبان" }],
        }),
      }),
      env: { SESSION_SECRET: "test-session-secret",
      GEMINI_API_KEY: "k", GROQ_API_KEY: "g",
      FATEEN_KV: kv, TASK_QUEUE: queue,
      },
    });
    // Queued ack, not a provider-quota rejection.
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.backgroundTask?.id, JSON.stringify(data));
    assert.equal(queue.sent.length, 1);
    assert.equal(queue.sent[0].taskId, data.backgroundTask.id);
    // Exactly one settle ledger entry, at the file cost (3 points).
    const settles = [...kv.store.entries()]
      .filter(([k]) => k.startsWith("billing:ledger:"))
      .map(([, v]) => JSON.parse(v))
      .filter((e) => e.type === "settle");
    assert.equal(settles.length, 1);
    assert.equal(settles[0].points, -3);
  });
});
