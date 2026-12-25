// KV same-key write coalescing for the write-ahead manifest.
// Cloudflare KV allows ~1 write/sec to one key; the strict store
// (one put per commit) failed a background tool run on its 2nd put.
import test from "node:test";
import assert from "node:assert/strict";
import { createToolRegistry } from "../functions/_tools/index.js";
import {
  createManifestStore, manifestKey, needsDurableWrite, normalizeWriteMode,
} from "../functions/_agent/manifest.js";
import { runAgent } from "../functions/_agent/index.js";

const G = "guest-12345678-abcd";
const BG = { ownerId: G, taskId: "task-c", stepId: "step-c",
  scopeKey: "fateen-task:task-c:step:step-c", mode: "background" };
const MKEY = manifestKey(BG);

// Virtual clock shared by the KV mock and the store's spacing guard.
function clock() {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms) => { t += Math.max(0, ms); },
    advance: (ms) => { t += ms; },
  };
}
// KV mock enforcing Cloudflare's 1 write/sec/key limit.
function rateLimitedKv(c, { limitMs = 1000 } = {}) {
  const store = new Map();
  const lastWrite = new Map();
  return {
    store, puts: [], rejected: 0, failNext: 0,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) {
      if (this.failNext > 0) { this.failNext--; this.rejected++; throw new Error("KV PUT failed: 500"); }
      const prev = lastWrite.get(k);
      if (prev !== undefined && c.now() - prev < limitMs) {
        this.rejected++;
        throw new Error("KV PUT failed: 429 Too Many Requests");
      }
      lastWrite.set(k, c.now());
      this.puts.push(k);
      store.set(k, String(v));
    },
    async delete(k) { store.delete(k); },
  };
}
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body),
  { status, headers: { "content-type": "application/json" } });
const geminiParts = (parts) => jsonRes({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] });
const geminiText = (text) => geminiParts([{ text }]);
const geminiCalls = (calls) => geminiParts(calls.map((c) => ({
  functionCall: { name: c.name, args: c.args ?? {} }, thoughtSignature: "sig",
})));
function tool(name, handler, over = {}) {
  return {
    name, description: name, risk: "read",
    permission: { level: "read", requiresApproval: false },
    untrustedOutput: false,
    inputSchema: { type: "object", properties: { n: { type: "number" } }, additionalProperties: false },
    isConfigured: () => true, handler, ...over,
  };
}
function opts({ kv, registry, fetchImpl, c, ...rest }) {
  return {
    env: { GEMINI_API_KEY: "test-key", FATEEN_KV: kv },
    model: "gemini-test", systemPrompt: "sys",
    messages: [{ role: "user", content: "go" }],
    projectContext: BG, fetchImpl, registry,
    manifestSleep: c.sleep, manifestNow: c.now, ...rest,
  };
}
// 3 tool rounds x 2 parallel read calls, then a final answer. Each
// model call takes 50ms of virtual time (well under 1s).
function threeRoundModel(c) {
  let calls = 0;
  return async () => {
    c.advance(50);
    calls++;
    if (calls <= 3) return geminiCalls([{ name: "probe_read", args: { n: calls * 2 } }, { name: "probe_read", args: { n: calls * 2 + 1 } }]);
    return geminiText("all done");
  };
}
const manifestPuts = (kv) => kv.puts.filter((k) => k === MKEY).length;

test("coalesce: 3-round 6-tool background run survives 1 write/s/key; puts = rounds + seal", async () => {
  const c = clock();
  const kv = rateLimitedKv(c);
  let runs = 0;
  const registry = createToolRegistry([tool("probe_read", async () => { runs++; return { ok: true }; })]);
  const result = await runAgent(opts({ kv, registry, c, fetchImpl: threeRoundModel(c) }));
  assert.equal(result.text, "all done");
  assert.equal(runs, 6);
  assert.equal(kv.rejected, 0, "spacing guard keeps every put under the limit");
  assert.ok(manifestPuts(kv) <= 4, `expected <= 4 manifest puts, got ${manifestPuts(kv)}`);
  const stored = JSON.parse(kv.store.get(MKEY));
  assert.equal(stored.rounds.length, 3);
  assert.ok(stored.rounds.every((r) => r.status === "completed"));
  assert.equal(typeof stored.final.text, "string");
  assert.ok(stored.revision >= 20, "every commit still advances the revision");
});

test("strict mode on the same rate-limited KV reproduces manifest_unavailable", async () => {
  const c = clock();
  const kv = rateLimitedKv(c);
  const registry = createToolRegistry([tool("probe_read", async () => ({ ok: true }))]);
  await assert.rejects(
    () => runAgent(opts({ kv, registry, c, fetchImpl: threeRoundModel(c), manifestWriteMode: "strict" })),
    (e) => e.code === "manifest_unavailable" && e.retryable === true);
});

test("FATEEN_MANIFEST_WRITE_MODE=strict env selects strict writes", async () => {
  const c = clock();
  const kv = rateLimitedKv(c);
  const registry = createToolRegistry([tool("probe_read", async () => ({ ok: true }))]);
  const o = opts({ kv, registry, c, fetchImpl: threeRoundModel(c) });
  o.env.FATEEN_MANIFEST_WRITE_MODE = "strict";
  await assert.rejects(() => runAgent(o), (e) => e.code === "manifest_unavailable");
  assert.equal(normalizeWriteMode("STRICT"), "strict");
  assert.equal(normalizeWriteMode(undefined), "coalesce");
  assert.equal(normalizeWriteMode("bogus"), "coalesce");
});

test("never-repeat op: running state is durable in KV before its handler runs", async () => {
  const c = clock();
  const kv = rateLimitedKv(c);
  let sawRunning = null;
  const click = tool("browser_click", async () => {
    const stored = JSON.parse(kv.store.get(MKEY));
    sawRunning = stored.rounds[0]?.invocations[0]?.state;
    return { ok: true };
  }, {
    risk: "external", permission: { level: "browser", requiresApproval: false },
    inputSchema: { type: "object", additionalProperties: false,
      properties: { sessionId: { type: "string" }, selector: { type: "string" } } },
  });
  const registry = createToolRegistry([click]);
  let calls = 0;
  const fetchImpl = async () => {
    c.advance(50);
    return ++calls === 1
      ? geminiCalls([{ name: "browser_click", args: { sessionId: "sess-12345678", selector: "#a" } }])
      : geminiText("clicked");
  };
  const result = await runAgent(opts({ kv, registry, c, fetchImpl }));
  assert.equal(result.text, "clicked");
  assert.equal(sawRunning, "running", "write-ahead for side effects is intact");
  assert.equal(kv.rejected, 0);
});

test("external-risk custom tool also gets a durable running record (policy from registry)", async () => {
  const c = clock();
  const kv = rateLimitedKv(c);
  let sawRunning = null;
  const writeTool = tool("custom_external", async () => {
    sawRunning = JSON.parse(kv.store.get(MKEY) || "null")?.rounds?.[0]?.invocations?.[0]?.state;
    return { ok: true };
  }, { risk: "external", permission: { level: "browser", requiresApproval: false } });
  const registry = createToolRegistry([writeTool]);
  let calls = 0;
  const fetchImpl = async () => { c.advance(50); return ++calls === 1 ? geminiCalls([{ name: "custom_external", args: {} }]) : geminiText("ok"); };
  await runAgent(opts({ kv, registry, c, fetchImpl }));
  assert.equal(sawRunning, "running");
});

test("crash before any durability point loses nothing that matters; rerun is clean", async () => {
  const c = clock();
  const kv = rateLimitedKv(c);
  let runs = 0;
  const registry = createToolRegistry([tool("probe_read", async () => { runs++; return { ok: true }; })]);
  let calls = 0;
  const failing = async () => {
    c.advance(50);
    if (++calls === 1) return geminiCalls([{ name: "probe_read", args: { n: 1 } }]);
    return jsonRes({ error: { status: "UNAVAILABLE" } }, 503);
  };
  await assert.rejects(() => runAgent(opts({ kv, registry, c, fetchImpl: failing })));
  assert.equal(runs, 1);
  // Round 1 completed is a durability point: it was checkpointed.
  const stored = JSON.parse(kv.store.get(MKEY));
  assert.equal(stored.rounds[0].status, "completed");
  c.advance(5000);
  const result = await runAgent(opts({ kv, registry, c, fetchImpl: async () => geminiText("recovered") }));
  assert.equal(result.text, "recovered");
  assert.equal(runs, 1, "completed read is not repeated");
});

test("store unit: deferred commits, spacing, retry with backoff, flush", async () => {
  const c = clock();
  const kv = rateLimitedKv(c);
  const slept = [];
  const store = createManifestStore({
    kv, ...BG, now: c.now,
    sleep: async (ms) => { slept.push(ms); await c.sleep(ms); },
  });
  assert.equal(store.writeMode, "coalesce");
  let m = await store.newManifest({ initialContents: [{ role: "user", parts: [{ text: "hi" }] }] });
  m = await store.commit(m); // genesis: deferred
  assert.equal(m.revision, 1);
  assert.equal(kv.store.size, 0, "genesis is not a durability point");
  assert.equal(store.dirty, true);
  m.final = { text: "answer" };
  m = await store.commit(m); // seal: durable
  assert.equal(m.revision, 2);
  assert.equal(JSON.parse(kv.store.get(MKEY)).final.text, "answer");
  assert.equal(store.dirty, false);
  // Transient put failure on the next durability point (a completed
  // round): retried with backoff, then verified.
  kv.failNext = 1;
  const putsBefore = kv.puts.length;
  m = await store.commit({ ...m, rounds: [{ round: 1, status: "completed",
    modelContent: { role: "model", parts: [] }, invocations: [], responseParts: [] }] });
  assert.equal(m.revision, 3);
  assert.equal(store.stats.retries, 1);
  assert.ok(slept.length >= 1, "backoff slept (virtual)");
  assert.equal(kv.puts.length, putsBefore + 1);
  assert.equal(JSON.parse(kv.store.get(MKEY)).rounds[0].status, "completed");
  // A deferred change after that is held until flush().
  m = await store.commit({ ...m, usage: { tokens: 1 } });
  assert.equal(store.dirty, true);
  const flushed = await store.flush();
  assert.equal(flushed.revision, 4);
  assert.equal(store.dirty, false);
  assert.equal(await store.flush(), null, "nothing pending");
  assert.equal(kv.rejected, 1, "only the injected failure was rejected (spacing worked)");
  // Over-cap revision refused even when it would have been deferred.
  const small = createManifestStore({ kv: rateLimitedKv(c), ...BG, maxBytes: 2048, now: c.now, sleep: c.sleep });
  const big = await small.newManifest({ initialContents: [{ role: "user", parts: [{ text: "y".repeat(5000) }] }] });
  await assert.rejects(() => small.commit(big), (e) => e.code === "manifest_too_large" && !e.retryable);
});

test("needsDurableWrite: only round completion, seal, and non-repeatable transitions", () => {
  const base = { final: null, rounds: [{ status: "prepared", invocations: [
    { name: "web_search", state: "prepared" }, { name: "browser_click", state: "prepared" }] }] };
  const clone = () => JSON.parse(JSON.stringify(base));
  assert.equal(needsDurableWrite(null, clone()), false, "genesis");
  let n = clone(); n.rounds[0].invocations[0].state = "running";
  assert.equal(needsDurableWrite(base, n), false, "repeatable running");
  n = clone(); n.rounds[0].invocations[0].state = "completed";
  assert.equal(needsDurableWrite(base, n), false, "repeatable terminal");
  n = clone(); n.rounds[0].invocations[1].state = "running";
  assert.equal(needsDurableWrite(base, n), true, "never-repeat running");
  n = clone(); n.rounds[0].status = "completed";
  assert.equal(needsDurableWrite(base, n), true, "round completed");
  n = clone(); n.rounds.push({ status: "prepared", invocations: [] });
  assert.equal(needsDurableWrite(base, n), false, "round prepared");
  n = clone(); n.final = { text: "x" };
  assert.equal(needsDurableWrite(base, n), true, "seal");
  n = clone(); n.rounds[0].invocations[0].state = "running";
  assert.equal(needsDurableWrite(base, n, () => "recoverable_unknown"), true, "policyOf override");
});
