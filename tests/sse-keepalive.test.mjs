// SSE keep-alive + client header-only timeout (review §8: a slow but
// healthy agent round could look dead to the client's 60 s idle guard,
// and the 180 s fetch timer aborted the body of long live runs).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  onRequest, startSseKeepAlive, sseKeepAliveConfig, SSE_KEEPALIVE_MS, SSE_KEEPALIVE_FRAME,
} from "../functions/api/chat.js";

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const geminiReply = (parts) => json({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] });

test("startSseKeepAlive: writes on the interval, stop clears it", () => {
  let tick = null; let cleared = null; let writes = 0;
  const stop = startSseKeepAlive(() => { writes++; }, {
    intervalMs: 15_000,
    setIntervalImpl: (fn, ms) => { tick = fn; assert.equal(ms, 15_000); return 7; },
    clearIntervalImpl: (id) => { cleared = id; },
  });
  tick(); tick();
  assert.equal(writes, 2);
  stop();
  assert.equal(cleared, 7);
  assert.equal(SSE_KEEPALIVE_MS, 15_000);
  assert.equal(SSE_KEEPALIVE_FRAME, ": ping\n\n", "an SSE comment: no data, ignored by readers");
  // A throwing writer (client gone) never escapes the timer.
  const stop2 = startSseKeepAlive(() => { throw new Error("closed"); }, {
    setIntervalImpl: (fn) => { fn(); return 1; }, clearIntervalImpl: () => {} });
  stop2();
});

test("live agent stream sends : ping while a slow model round runs, then a normal [DONE]", async () => {
  const originalFetch = globalThis.fetch;
  const originalInterval = sseKeepAliveConfig.intervalMs;
  sseKeepAliveConfig.intervalMs = 20;
  let modelCalls = 0;
  globalThis.fetch = async (url) => {
    if (!String(url).includes("generativelanguage.googleapis.com")) throw new Error(`unexpected ${url}`);
    modelCalls++;
    if (modelCalls === 1) {
      return geminiReply([{ functionCall: { name: "create_file", args: { filename: "a.txt", format: "txt", content: "x" } }, thoughtSignature: "s" }]);
    }
    await new Promise((r) => setTimeout(r, 150)); // slow second round
    return geminiReply([{ text: "Done." }]);
  };
  try {
    const res = await onRequest({
      request: new Request("https://alwakil.pages.dev/api/chat", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "make a.txt" }] }),
      }),
      env: { GEMINI_API_KEY: "k" },
    });
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    const body = await res.text();
    const pings = body.split("\n\n").filter((b) => b === ": ping").length;
    assert.ok(pings >= 2, `expected keep-alive pings during the slow round, got ${pings}`);
    assert.ok(body.trimEnd().endsWith("data: [DONE]"));
    const text = body.split("\n\n").filter((b) => b.startsWith("data: {"))
      .map((b) => JSON.parse(b.slice(6))).filter((e) => typeof e.text === "string").map((e) => e.text).join("");
    assert.equal(text, "Done.");
    // No ping after [DONE]: the interval was stopped.
    const afterDone = body.slice(body.indexOf("data: [DONE]"));
    assert.ok(!afterDone.includes(": ping"));
  } finally {
    globalThis.fetch = originalFetch;
    sseKeepAliveConfig.intervalMs = originalInterval;
  }
});

test("client: 180s timer bounds only the wait for headers; body idle relies on keep-alive", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const post = app.slice(app.indexOf("function postChat("), app.indexOf("function postChat(") + 2500);
  assert.match(post, /var headerTimeout = withTimeoutControl\(signal, 180000\)/);
  assert.match(post, /signal: headerTimeout\.signal/);
  assert.match(post, /\.then\(function \(res\) \{\s*headerTimeout\.clear\(\);\s*return res;/);
  assert.ok(!/withTimeoutSignal\(signal, 180000\)/.test(post), "no body-wide 180s abort");
  assert.match(app, /function withTimeoutControl\(signal, ms\)/);
  // The 60s idle guard is reset by any chunk, including ": ping".
  assert.match(app, /lastChunkAt = Date\.now\(\);/);
});
