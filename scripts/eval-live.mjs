#!/usr/bin/env node
// Optional LIVE run of the Saudi-dialect eval set against a deployment.
// Not run in CI (it spends real provider quota). Usage:
//   EVAL_BASE_URL=https://alwakil.pages.dev EVAL_LIMIT=10 node scripts/eval-live.mjs
// Gets a guest session (POST /api/session; fails if Turnstile is on),
// sends each prompt as a fresh one-message chat (stream:false), and
// checks the reply is non-empty, Arabic, and free of banned patterns.
// Also prints offline routing results. Exit 1 if the live pass rate is
// below EVAL_MIN_PASS (default 0.8).
import { loadEvalSet, checkCase, checkLiveReply } from "../evals/lib.mjs";

const base = (process.env.EVAL_BASE_URL || "https://alwakil.pages.dev").replace(/\/$/, "");
const limit = Math.max(1, Number(process.env.EVAL_LIMIT) || 10);
const minPass = Number(process.env.EVAL_MIN_PASS) || 0.8;
const delayMs = Math.max(0, Number(process.env.EVAL_DELAY_MS) || 2000);
const set = loadEvalSet();

const offline = set.cases.map(checkCase);
console.log(`offline routing: ${offline.filter((r) => r.ok).length}/${offline.length} pass`);

const session = await fetch(`${base}/api/session`, {
  method: "POST", headers: { "content-type": "application/json", origin: base }, body: "{}",
});
const cookie = (session.headers.get("set-cookie") || "").split(";")[0];
if (!session.ok || !cookie) {
  console.error(`session failed: HTTP ${session.status}`);
  process.exit(1);
}

const cases = set.cases.filter((c) => c.live && !c.expect.requiresApproval).slice(0, limit);
const results = [];
for (const c of cases) {
  const started = Date.now();
  let text = "", status = 0;
  try {
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base, cookie },
      body: JSON.stringify({ messages: [{ role: "user", content: c.prompt }], stream: false, timezone: "Asia/Riyadh" }),
    });
    status = res.status;
    const data = await res.json().catch(() => ({}));
    text = typeof data.text === "string" ? data.text : "";
  } catch (err) {
    text = "";
  }
  const verdict = status === 200 ? checkLiveReply(c, text) : { id: c.id, ok: false, problems: [`http_${status}`] };
  results.push({ ...verdict, ms: Date.now() - started });
  console.log(`${verdict.ok ? "PASS" : "FAIL"} ${c.id} ${Date.now() - started}ms ${verdict.problems?.join(",") || ""}`);
  await new Promise((r) => setTimeout(r, delayMs));
}
const rate = results.filter((r) => r.ok).length / Math.max(1, results.length);
console.log(`live: ${results.filter((r) => r.ok).length}/${results.length} pass (${(rate * 100).toFixed(0)}%)`);
process.exit(rate >= minPass ? 0 : 1);
