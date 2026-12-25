// Saudi-dialect Arabic eval set (evals/saudi-arabic.json), offline:
// deterministic routing properties + mocked-provider /api/chat runs.
// Cases marked knownGap document current misroutes; they are reported,
// not failed, and the test fails if a gap is fixed without updating the
// set (so the list stays honest). Live mode: scripts/eval-live.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadEvalSet, checkCase, arabicRatio, checkLiveReply, observe } from "../evals/lib.mjs";
import { onRequest as chat } from "../functions/api/chat.js";

const set = loadEvalSet();

test("eval set: 30-50 Saudi-dialect Arabic cases with expectations", () => {
  assert.ok(set.cases.length >= 30 && set.cases.length <= 50, `${set.cases.length} cases`);
  const ids = new Set();
  for (const c of set.cases) {
    assert.ok(!ids.has(c.id), `duplicate id ${c.id}`); ids.add(c.id);
    assert.ok(arabicRatio(c.prompt) > 0.5 || c.id.startsWith("mixed"), `${c.id} is not Arabic`);
    assert.equal(c.expect.language, "ar");
    assert.ok(Object.keys(c.expect).length >= 1);
  }
});

test("eval set: routing properties hold for every case not marked knownGap", () => {
  const results = set.cases.map(checkCase);
  const regressions = results.filter((r) => !r.ok && !r.knownGap);
  assert.deepEqual(regressions, [], "routing regressions on Saudi-dialect prompts");
  const fixedGaps = results.filter((r) => r.ok && r.knownGap).map((r) => r.id);
  assert.deepEqual(fixedGaps, [], "these knownGap cases now pass: remove their knownGap");
  const passRate = results.filter((r) => r.ok).length / results.length;
  assert.ok(passRate >= 0.7, `pass rate ${passRate.toFixed(2)}`);
  console.log(`# saudi-eval offline: ${results.filter((r) => r.ok).length}/${results.length} pass, ` +
    `${results.filter((r) => r.knownGap).length} known gaps`);
});

test("eval set: mocked-provider /api/chat replies stay Arabic and sanitized", async () => {
  const sample = set.cases.filter((c) => !c.expect.requiresApproval && !c.expect.fileDeliverable &&
    !c.expect.schedule && c.live?.arabicReply &&
    // sensitive prompts never go to Gemini Free (privacy gate) -> no mock route
    !observe(c.prompt).privacySensitive).slice(0, 12);
  assert.ok(sample.length >= 10);
  const original = globalThis.fetch;
  const origLog = console.log; console.log = () => {};
  globalThis.fetch = async (url) => {
    if (!String(url).includes("generativelanguage.googleapis.com")) throw new Error(`unexpected ${url}`);
    return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{
      text: "أكيد! هذي الإجابة بالعربي [الملف](sandbox:/mnt/data/x.txt) وتم الاسترجاع بتاريخ 2026-12-25" }] },
      finishReason: "STOP" }] }), { headers: { "content-type": "application/json" } });
  };
  try {
    for (const c of sample) {
      const res = await chat({ env: { GEMINI_API_KEY: "k" }, request: new Request("https://alwakil.pages.dev/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://alwakil.pages.dev", "cf-connecting-ip": "198.51.100.9" },
        body: JSON.stringify({ messages: [{ role: "user", content: c.prompt }], stream: false }) }) });
      assert.equal(res.status, 200, c.id);
      const data = await res.json();
      const verdict = checkLiveReply(c, data.text);
      assert.ok(verdict.ok, `${c.id}: ${verdict.problems.join(",")} -> ${data.text}`);
    }
  } finally { globalThis.fetch = original; console.log = origLog; }
});
