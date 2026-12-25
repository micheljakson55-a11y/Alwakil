// Write-ahead manifest: invocation identity, prepare/execute split,
// blob externalization, recovery, unknown outcomes, final seal.
// Background context + KV only; foreground has no stable scope.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  createToolRegistry, prepareToolCall, executePreparedTool, executeTool,
} from "../functions/_tools/index.js";
import { ToolError } from "../functions/_tools/errors.js";
import {
  canonicalJson, sha256Hex, argsHashOf, deriveInvocationId,
  unknownOutcomePolicy, createManifestStore, manifestKey, manifestBlobKey,
  MANIFEST_BLOB_THRESHOLD_BYTES,
} from "../functions/_agent/manifest.js";
import { runAgent } from "../functions/_agent/index.js";

const G = "guest-12345678-abcd";
const TASK = "task-1";
const STEP = "step-1";
const SCOPE = `fateen-task:${TASK}:step:${STEP}`;
const BG = { ownerId: G, taskId: TASK, stepId: STEP, scopeKey: SCOPE, mode: "background" };
const FG = { ownerId: G, mode: "foreground" };
const MKEY = manifestKey(BG);

function kvMock() {
  const store = new Map();
  return {
    store,
    failPut: null, // (key, value) => boolean
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) {
      if (this.failPut?.(k, String(v))) throw new Error("kv put down");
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
  functionCall: { name: c.name, args: c.args, ...(c.id ? { id: c.id } : {}) },
  thoughtSignature: c.sig || "sig-keep-me",
})));

function tool(name, handler, over = {}) {
  return {
    name, description: name, risk: "read",
    permission: { level: "read", requiresApproval: false },
    untrustedOutput: false,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    isConfigured: () => true,
    handler,
    ...over,
  };
}
// The strict-write-ahead suite below pins writeMode "strict" (one
// verified put per commit). Coalesced writes (the production default)
// are covered in tests/manifest-coalesce.test.mjs.
function agentOpts({ kv, registry, fetchImpl, projectContext = BG, ...rest }) {
  return {
    env: { GEMINI_API_KEY: "test-key", ...(kv ? { FATEEN_KV: kv } : {}) },
    model: "gemini-test", systemPrompt: "sys",
    messages: [{ role: "user", content: "go" }],
    manifestWriteMode: "strict",
    fetchImpl, registry, projectContext, ...rest,
  };
}
const storedManifest = (kv) => JSON.parse(kv.store.get(MKEY));

// ---------------------------------------------------- prepare/execute
test("prepareToolCall: unknown/config/schema/custom/approval, handler never runs", async () => {
  let ran = 0;
  const handler = async () => { ran++; return { ok: true }; };
  const read = tool("probe_read", handler, {
    inputSchema: { type: "object", additionalProperties: false,
      properties: { q: { type: "string" } }, required: ["q"] },
    validate: (a) => {
      if (a.q === "bad") throw new ToolError(400, "invalid_args", "q is bad");
      return { q: a.q.trim() };
    },
  });
  const off = tool("probe_off", handler, { isConfigured: () => false });
  const write = tool("probe_write", handler, {
    risk: "write", permission: { level: "write", requiresApproval: true },
  });
  const registry = createToolRegistry([read, off, write]);
  const cases = [
    ["nope", {}, "unknown_tool"],
    ["probe_off", {}, "tool_not_configured"],
    ["probe_read", {}, "invalid_args"],
    ["probe_read", { q: "x", ownerId: G }, "invalid_args"],
    ["probe_read", { q: "bad" }, "invalid_args"],
    ["probe_write", {}, "approval_unavailable"],
  ];
  for (const [name, args, code] of cases) {
    const prepared = prepareToolCall(registry, { name, args, env: {} });
    assert.equal(prepared.ok, false, name);
    assert.equal(prepared.error.code, code, name);
    await assert.rejects(
      () => executePreparedTool(registry, prepared, { env: {} }),
      (e) => e.code === code, name);
    await assert.rejects(
      () => executeTool(registry, { name, args, env: {} }),
      (e) => e.code === code, `wrapper ${name}`);
  }
  assert.equal(ran, 0, "handler must never run during prepare or failed execute");

  const prepared = prepareToolCall(registry, { name: "probe_read", args: { q: " hi " }, env: {} });
  assert.equal(prepared.ok, true);
  assert.deepEqual(prepared.args, { q: "hi" }, "custom validate clean args");
  assert.equal(ran, 0);
  assert.deepEqual(await executePreparedTool(registry, prepared, { env: {} }), { ok: true });
  assert.equal(ran, 1);
  // Recovered prepared call: exact args execute without re-validation.
  assert.deepEqual(
    await executePreparedTool(registry, { ok: true, name: "probe_read", args: { q: "bad" } }, { env: {} }),
    { ok: true });
  assert.equal(ran, 2);
});

// ------------------------------------------------------- identity
test("invocation id: sha256(scope|round|ordinal|name|argsHash), exact canonical args", async () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [2, " x "], c: null } }),
    '{"a":{"c":null,"d":[2," x "]},"b":1}');
  assert.throws(() => canonicalJson({ a: undefined }), /undefined/);
  assert.throws(() => canonicalJson({ a: Number.NaN }), /non-finite/);
  const args = { q: "hi", n: 2 };
  const hash = createHash("sha256").update('{"n":2,"q":"hi"}').digest("hex");
  assert.equal(await argsHashOf(args), hash);
  assert.equal(await argsHashOf({ n: 2, q: "hi" }), hash, "key order irrelevant");
  assert.notEqual(await argsHashOf({ q: "hi ", n: 2 }), hash, "strings exact, no trim");
  const expected = createHash("sha256")
    .update(`${SCOPE}|1|0|probe_read|${hash}`).digest("hex");
  assert.equal(await deriveInvocationId(
    { scope: SCOPE, round: 1, ordinal: 0, name: "probe_read", args }), expected);
  for (const over of [{ round: 2 }, { ordinal: 1 }, { name: "other" }, { scope: "x" }]) {
    assert.notEqual(await deriveInvocationId(
      { scope: SCOPE, round: 1, ordinal: 0, name: "probe_read", args, ...over }), expected);
  }
  assert.equal(await sha256Hex("abc"),
    createHash("sha256").update("abc").digest("hex"));
});

test("unknown outcome policy per op", () => {
  for (const name of ["browser_click", "browser_type", "browser_open", "execute_code", "run_tests", "place_order"]) {
    assert.equal(unknownOutcomePolicy(name), "recoverable_unknown", name);
  }
  for (const name of ["web_search", "fetch_page", "browser_inspect", "browser_close", "create_file", "write_code"]) {
    assert.equal(unknownOutcomePolicy(name), "repeat", name);
  }
  assert.equal(unknownOutcomePolicy("custom_read", { risk: "read" }), "repeat");
  assert.equal(unknownOutcomePolicy("custom_write", { risk: "write" }), "recoverable_unknown");
  assert.equal(unknownOutcomePolicy("custom_spend", { risk: "spend" }), "recoverable_unknown");
});

// ------------------------------------------------------- store unit
test("manifest store: >32KiB blob first, SHA verified, checksum, cap, stale re-read", async () => {
  const kv = kvMock();
  const store = createManifestStore({ kv, ...BG, writeMode: "strict" });
  const big = "x".repeat(MANIFEST_BLOB_THRESHOLD_BYTES + 5000);
  const manifest = await store.newManifest({
    initialContents: [{ role: "user", parts: [{ text: big }] }],
    model: "m", maxSteps: 8, maxToolCalls: 16,
  });
  const committed = await store.commit(manifest);
  assert.equal(committed.revision, 1);
  assert.equal(committed.genesis.initialContents[0].parts[0].text, big);
  const raw = kv.store.get(MKEY);
  assert.ok(!raw.includes(big), "large payload externalized, not inline");
  const blobKeys = [...kv.store.keys()].filter((k) => k.startsWith(`manifest-blob:${G}:`));
  assert.equal(blobKeys.length, 1);
  const sha = blobKeys[0].split(":").at(-1);
  assert.equal(sha, await sha256Hex(JSON.stringify([{ role: "user", parts: [{ text: big }] }])));
  assert.equal(blobKeys[0], manifestBlobKey(G, sha));
  assert.deepEqual((await store.load()).genesis.initialContents,
    [{ role: "user", parts: [{ text: big }] }]);
  assert.ok(!raw.includes(SCOPE), "raw scopeKey never stored");

  // Blob tamper -> corrupt refusal.
  kv.store.set(blobKeys[0], "tampered");
  await assert.rejects(() => store.load(), (e) => e.code === "manifest_corrupt" && e.retryable);
  kv.store.set(blobKeys[0], JSON.stringify([{ role: "user", parts: [{ text: big }] }]));
  // Manifest tamper -> checksum refusal.
  const parsed = JSON.parse(raw);
  parsed.rounds = [{ round: 1 }];
  kv.store.set(MKEY, JSON.stringify(parsed));
  await assert.rejects(() => store.load(), (e) => e.code === "manifest_corrupt");
  kv.store.set(MKEY, raw);

  // Size cap: refuse before any put, no truncation.
  const kv2 = kvMock();
  const capped = createManifestStore({ kv: kv2, ...BG, writeMode: "strict", maxBytes: 2048 });
  const m2 = await capped.newManifest({
    initialContents: [{ role: "user", parts: [{ text: "y".repeat(5000) }] }],
  });
  await assert.rejects(() => capped.commit(m2),
    (e) => e.code === "manifest_too_large" && e.retryable === false);
  assert.equal(kv2.store.size, 0, "nothing written when over cap");

  // Stale re-read after commit -> retryable, unverified revision.
  const kv3 = kvMock();
  const store3 = createManifestStore({ kv: kv3, ...BG, writeMode: "strict" });
  const m3 = await store3.newManifest({ initialContents: [{ role: "user", parts: [{ text: "hi" }] }] });
  const origGet = kv3.get.bind(kv3);
  let staleOnce = true;
  kv3.get = async (k) => {
    if (k === MKEY && staleOnce && kv3.store.has(k)) { staleOnce = false; return null; }
    return origGet(k);
  };
  await assert.rejects(() => store3.commit(m3),
    (e) => e.code === "manifest_unavailable" && e.retryable);
});

// ------------------------------------------------- write-ahead + seal
test("background: round write-ahead, exact modelContent/response, seal, sealed recovery", async () => {
  const kv = kvMock();
  let handlerRuns = 0;
  const fetchPage = tool("fetch_page", async (args) => {
    handlerRuns++;
    // Write-ahead proof: the round is already durable, invocation
    // running, before the handler executes.
    const stored = storedManifest(kv);
    assert.equal(stored.rounds.length, 1);
    assert.equal(stored.rounds[0].invocations[0].state, "running");
    assert.equal(stored.rounds[0].modelContent.parts[0].thoughtSignature, "sig-exact");
    return {
      url: args.url, title: "Example", text: "hello world",
      artifact: { id: "art-1", kind: "file", filename: "f.txt", format: "txt",
        mimeType: "text/plain", encoding: "utf-8", content: "hello",
        sizeBytes: 5, verified: true, downloadUrl: "https://example.com/f.txt" },
    };
  }, {
    untrustedOutput: true,
    inputSchema: { type: "object", additionalProperties: false,
      properties: { url: { type: "string" } }, required: ["url"] },
  });
  const registry = createToolRegistry([fetchPage]);
  const bodies = [];
  let calls = 0;
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return ++calls === 1
      ? geminiCalls([{ name: "fetch_page", args: { url: "https://example.com/" }, id: "provider-1", sig: "sig-exact" }])
      : geminiText("Answer from https://example.com/");
  };
  const result = await runAgent(agentOpts({ kv, registry, fetchImpl }));
  assert.equal(handlerRuns, 1);
  assert.match(result.text, /Answer from/);
  assert.equal(result.artifacts[0].filename, "f.txt");
  assert.equal(result.sources[0].url, "https://example.com/");
  assert.ok(result.verification);
  const stored = storedManifest(kv);
  const inv = stored.rounds[0].invocations[0];
  assert.equal(inv.providerCallId, "provider-1", "provider id is mapping data");
  assert.equal(inv.invocationId, await deriveInvocationId({
    scope: SCOPE, round: 1, ordinal: 0, name: "fetch_page",
    args: { url: "https://example.com/" },
  }));
  assert.notEqual(inv.invocationId, "provider-1");
  assert.equal(stored.rounds[0].status, "completed");
  assert.equal(stored.rounds[0].responseParts[0].functionResponse.id, "provider-1");
  assert.deepEqual(stored.rounds[0].responseParts[0], inv.responsePart);
  assert.equal(stored.final.text, result.text, "sealed actual final text incl. footer");
  assert.equal(stored.final.artifacts[0].content, "hello");
  assert.equal(stored.final.sources[0].url, "https://example.com/");
  assert.ok(stored.final.verification.checks.length >= 3);
  assert.ok(!JSON.stringify(bodies).includes(inv.invocationId),
    "invocation id never sent to the model");
  assert.ok(!kv.store.get(MKEY).includes(SCOPE));

  // Sealed recovery: no model, no tool, exact sealed outcome.
  const sealed = await runAgent(agentOpts({
    kv, registry,
    fetchImpl: async () => { throw new Error("model must not be called"); },
  }));
  assert.equal(handlerRuns, 1);
  assert.equal(sealed.text, result.text);
  assert.deepEqual(sealed.artifacts, result.artifacts);
  assert.deepEqual(sealed.sources, result.sources);
  assert.equal(sealed.task.manifest.recovered, "sealed");
  assert.equal(sealed.toolsUsed, true);
});

test("write-ahead commit failure: zero invocations, retryable, then recovery runs once", async () => {
  const kv = kvMock();
  let handlerRuns = 0;
  const registry = createToolRegistry([tool("probe_read", async () => { handlerRuns++; return { ok: true }; })]);
  let puts = 0;
  kv.failPut = (k) => k === MKEY && ++puts === 2; // genesis ok, round commit fails
  let calls = 0;
  const fetchImpl = async () => (++calls === 1
    ? geminiCalls([{ name: "probe_read", args: {} }]) : geminiText("done"));
  await assert.rejects(
    () => runAgent(agentOpts({ kv, registry, fetchImpl })),
    (e) => e.code === "manifest_unavailable" && e.retryable === true && e.preToolFailure === false);
  assert.equal(handlerRuns, 0, "zero invocations when write-ahead fails");
  assert.equal(storedManifest(kv).rounds.length, 0);
  kv.failPut = null;
  calls = 0;
  const result = await runAgent(agentOpts({ kv, registry, fetchImpl }));
  assert.equal(result.text, "done");
  assert.equal(handlerRuns, 1);
});

test("completed round recovery: no Gemini regen of round, handler not repeated", async () => {
  const kv = kvMock();
  let handlerRuns = 0;
  const registry = createToolRegistry([tool("probe_read", async () => { handlerRuns++; return { ok: true, n: handlerRuns }; })]);
  let calls = 0;
  const failingFetch = async () => {
    if (++calls === 1) return geminiCalls([{ name: "probe_read", args: {}, id: "p1", sig: "sig-round-1" }]);
    return jsonRes({ error: { status: "UNAVAILABLE" } }, 503);
  };
  await assert.rejects(() => runAgent(agentOpts({ kv, registry, fetchImpl: failingFetch })));
  assert.equal(handlerRuns, 1);
  assert.equal(storedManifest(kv).rounds[0].status, "completed");

  const bodies = [];
  const result = await runAgent(agentOpts({
    kv, registry,
    fetchImpl: async (url, init) => { bodies.push(JSON.parse(init.body)); return geminiText("recovered answer"); },
  }));
  assert.equal(result.text, "recovered answer");
  assert.equal(handlerRuns, 1, "completed invocation never re-executed");
  assert.equal(bodies.length, 1, "only the next model turn is generated");
  const contents = bodies[0].contents;
  const modelTurn = contents.find((c) => c.role === "model");
  assert.equal(modelTurn.parts[0].thoughtSignature, "sig-round-1", "exact modelContent rebuilt");
  const toolTurn = contents.at(-1);
  assert.equal(toolTurn.parts[0].functionResponse.id, "p1");
  assert.equal(toolTurn.parts[0].functionResponse.response.result.n, 1);
});

// ------------------------------------------------------- seeding
async function seedManifest(kv, invocations, { modelContent } = {}) {
  const store = createManifestStore({ kv, ...BG, writeMode: "strict" });
  const manifest = await store.newManifest({
    initialContents: [{ role: "user", parts: [{ text: "go" }] }],
    model: "gemini-test", maxSteps: 8, maxToolCalls: 16,
  });
  const records = [];
  for (let ordinal = 0; ordinal < invocations.length; ordinal++) {
    const inv = invocations[ordinal];
    const argsHash = await argsHashOf(inv.args);
    records.push({
      invocationId: await deriveInvocationId({
        scope: SCOPE, round: 1, ordinal, name: inv.name, argsHash,
      }),
      ordinal, name: inv.name,
      ...(inv.providerCallId ? { providerCallId: inv.providerCallId } : {}),
      args: inv.args, argsHash,
      state: inv.state || "prepared",
      attempts: inv.attempts || 0,
      ...(inv.disposition ? { disposition: inv.disposition } : {}),
      ...(inv.responsePart ? { responsePart: inv.responsePart } : {}),
      ...(inv.summary ? { summary: inv.summary } : {}),
    });
  }
  manifest.rounds.push({
    round: 1, status: "prepared",
    modelContent: modelContent || {
      role: "model",
      parts: invocations.map((inv) => ({
        functionCall: { name: inv.name, args: inv.args },
        thoughtSignature: "sig-seeded",
      })),
    },
    invocations: records, responseParts: null, progress: null,
  });
  await store.commit(manifest);
  return records;
}

test("incomplete round recovery: prepared executes, terminal exact part reused", async () => {
  const kv = kvMock();
  let runs = 0;
  const registry = createToolRegistry([
    tool("probe_done", async () => { runs += 100; return {}; }),
    tool("probe_read", async () => { runs++; return { ok: true }; }),
  ]);
  await seedManifest(kv, [
    { name: "probe_done", args: {}, state: "completed", attempts: 1,
      disposition: "executed", summary: "done",
      responsePart: { functionResponse: { name: "probe_done", response: { result: { earlier: true } } } } },
    { name: "probe_read", args: {}, state: "prepared" },
  ]);
  const bodies = [];
  const result = await runAgent(agentOpts({
    kv, registry,
    fetchImpl: async (url, init) => { bodies.push(JSON.parse(init.body)); return geminiText("finished"); },
  }));
  assert.equal(result.text, "finished");
  assert.equal(runs, 1, "only the nonterminal invocation executed");
  const toolTurn = bodies[0].contents.at(-1);
  assert.equal(toolTurn.parts[0].functionResponse.response.result.earlier, true);
  assert.equal(toolTurn.parts[1].functionResponse.response.result.ok, true);
  assert.equal(storedManifest(kv).rounds[0].status, "completed");
});

test("browser_click running unknown: never repeated, honest recoverable_unknown", async () => {
  const kv = kvMock();
  let clicks = 0, closes = 0;
  const browserTool = (name, handler, props, required) => tool(name, handler, {
    risk: "external", permission: { level: "browser", requiresApproval: false },
    untrustedOutput: true,
    inputSchema: { type: "object", additionalProperties: false, properties: props, required },
  });
  const registry = createToolRegistry([
    browserTool("browser_open", async () => ({ sessionId: "sess-12345678", url: "https://example.com/" }),
      { url: { type: "string" } }, ["url"]),
    browserTool("browser_click", async () => { clicks++; return { ok: true }; },
      { sessionId: { type: "string" }, selector: { type: "string" } }, ["sessionId", "selector"]),
    browserTool("browser_close", async () => { closes++; return { ok: true }; },
      { sessionId: { type: "string" } }, ["sessionId"]),
  ]);
  await seedManifest(kv, [
    { name: "browser_open", args: { url: "https://example.com/" }, state: "completed",
      attempts: 1, disposition: "executed", summary: "opened",
      responsePart: { functionResponse: { name: "browser_open", response: {
        untrusted_tool_output: true, warning: "data",
        data: { sessionId: "sess-12345678", url: "https://example.com/" } } } } },
    { name: "browser_click", args: { sessionId: "sess-12345678", selector: "#pay" },
      state: "running", attempts: 1 },
  ]);
  const bodies = [];
  const result = await runAgent(agentOpts({
    kv, registry,
    fetchImpl: async (url, init) => { bodies.push(JSON.parse(init.body)); return geminiText("The click outcome is unknown."); },
  }));
  assert.equal(clicks, 0, "click never auto-repeated");
  assert.equal(closes, 1, "reconstructed session still cleaned up");
  const clickPart = bodies[0].contents.at(-1).parts[1].functionResponse;
  assert.equal(clickPart.response.error.code, "recoverable_unknown");
  assert.match(clickPart.response.error.hint, /not repeated/);
  const stored = storedManifest(kv);
  assert.equal(stored.rounds[0].invocations[1].state, "unknown");
  assert.equal(result.text, "The click outcome is unknown.");
});

test("repeatable unknown (read) executes again on recovery", async () => {
  const kv = kvMock();
  let runs = 0;
  const registry = createToolRegistry([tool("probe_read", async () => { runs++; return { ok: true }; })]);
  await seedManifest(kv, [{ name: "probe_read", args: {}, state: "running", attempts: 1 }]);
  const result = await runAgent(agentOpts({
    kv, registry, fetchImpl: async () => geminiText("done"),
  }));
  assert.equal(result.text, "done");
  assert.equal(runs, 1);
  assert.equal(storedManifest(kv).rounds[0].invocations[0].attempts, 2);
  assert.equal(storedManifest(kv).rounds[0].invocations[0].state, "completed");
});

// ------------------------------------------------- caps/blobs/errors
test("size cap refuses round before execution, no truncation", async () => {
  const kv = kvMock();
  let runs = 0;
  const big = tool("probe_big", async () => { runs++; return { ok: true }; }, {
    inputSchema: { type: "object", additionalProperties: false,
      properties: { content: { type: "string" } }, required: ["content"] },
  });
  const registry = createToolRegistry([big]);
  await assert.rejects(
    () => runAgent(agentOpts({
      kv, registry, manifestMaxBytes: 4096,
      fetchImpl: async () => geminiCalls([{ name: "probe_big", args: { content: "z".repeat(6000) } }]),
    })),
    (e) => e.code === "manifest_too_large");
  assert.equal(runs, 0);
  assert.equal(storedManifest(kv).rounds.length, 0, "over-cap round never committed");
});

test("large args blobbed in integration; sealed recovery exact", async () => {
  const kv = kvMock();
  let runs = 0;
  const big = tool("probe_big", async (args) => { runs++; return { len: args.content.length }; }, {
    inputSchema: { type: "object", additionalProperties: false,
      properties: { content: { type: "string" } }, required: ["content"] },
  });
  const registry = createToolRegistry([big]);
  const content = "q".repeat(40_000);
  let calls = 0;
  const result = await runAgent(agentOpts({
    kv, registry,
    fetchImpl: async () => (++calls === 1
      ? geminiCalls([{ name: "probe_big", args: { content } }])
      : geminiText("stored")),
  }));
  assert.equal(result.text, "stored");
  assert.ok(!kv.store.get(MKEY).includes(content), "args/modelContent externalized");
  assert.ok([...kv.store.keys()].some((k) => k.startsWith(`manifest-blob:${G}:`)));
  const sealed = await runAgent(agentOpts({
    kv, registry,
    fetchImpl: async () => { throw new Error("no model"); },
  }));
  assert.equal(sealed.text, "stored");
  assert.equal(runs, 1);
});

test("prepare errors are manifest terminal responses; duplicate + limit dispositions", async () => {
  const kv = kvMock();
  let runs = 0;
  const registry = createToolRegistry([tool("probe_read", async () => { runs++; return { ok: true }; })]);
  let calls = 0;
  const bodies = [];
  const result = await runAgent(agentOpts({
    kv, registry,
    fetchImpl: async (url, init) => {
      bodies.push(JSON.parse(init.body));
      return ++calls === 1
        ? geminiCalls([
            { name: "probe_read", args: {}, id: "a" },
            { name: "probe_read", args: {}, id: "b" },
            { name: "nope_tool", args: {}, id: "c" },
            { name: "probe_read", args: { bogus: 1 }, id: "d" },
          ])
        : geminiText("handled");
    },
  }));
  assert.equal(result.text, "handled");
  assert.equal(runs, 1, "duplicate read not re-executed");
  const parts = bodies[1].contents.at(-1).parts.map((p) => p.functionResponse);
  assert.equal(parts[0].id, "a");
  assert.match(parts[1].response.note, /Duplicate call/);
  assert.equal(parts[2].response.error.code, "unknown_tool");
  assert.equal(parts[3].response.error.code, "invalid_args");
  const invs = storedManifest(kv).rounds[0].invocations;
  assert.deepEqual(invs.map((i) => [i.state, i.disposition]), [
    ["completed", "executed"], ["skipped", "duplicate"],
    ["failed", "prepare_error"], ["failed", "prepare_error"],
  ]);
});

test("final seal failure is retryable; recovery regenerates only final", async () => {
  const kv = kvMock();
  let runs = 0;
  const registry = createToolRegistry([tool("probe_read", async () => { runs++; return { ok: true }; })]);
  kv.failPut = (k, v) => {
    if (k !== MKEY) return false;
    try { return JSON.parse(v).final !== null; } catch { return false; }
  };
  let calls = 0;
  const fetchImpl = async () => (++calls === 1
    ? geminiCalls([{ name: "probe_read", args: {} }]) : geminiText("final answer"));
  await assert.rejects(
    () => runAgent(agentOpts({ kv, registry, fetchImpl })),
    (e) => e.code === "manifest_unavailable" && e.retryable);
  assert.equal(runs, 1);
  assert.equal(storedManifest(kv).final, null);
  kv.failPut = null;
  calls = 0;
  const result = await runAgent(agentOpts({
    kv, registry,
    fetchImpl: async () => { calls++; return geminiText("final answer"); },
  }));
  assert.equal(result.text, "final answer");
  assert.equal(runs, 1, "tool not repeated for unsealed final");
  assert.equal(calls, 1);
  assert.equal(storedManifest(kv).final.text, "final answer");
});

test("corrupt manifest load refuses with zero model/tool execution", async () => {
  const kv = kvMock();
  let runs = 0, modelCalls = 0;
  const registry = createToolRegistry([tool("probe_read", async () => { runs++; return {}; })]);
  const store = createManifestStore({ kv, ...BG, writeMode: "strict" });
  await store.commit(await store.newManifest({
    initialContents: [{ role: "user", parts: [{ text: "go" }] }],
  }));
  const parsed = storedManifest(kv);
  parsed.genesis.initialContents = [{ role: "user", parts: [{ text: "tampered" }] }];
  kv.store.set(MKEY, JSON.stringify(parsed));
  await assert.rejects(
    () => runAgent(agentOpts({
      kv, registry,
      fetchImpl: async () => { modelCalls++; return geminiText("x"); },
    })),
    (e) => e.code === "manifest_corrupt" && e.retryable);
  assert.equal(runs, 0);
  assert.equal(modelCalls, 0);
});

test("foreground (owner-only scope) and background without KV write no manifest", async () => {
  const registry = createToolRegistry([tool("probe_read", async () => ({ ok: true }))]);
  const script = () => {
    let calls = 0;
    return async () => (++calls === 1
      ? geminiCalls([{ name: "probe_read", args: {} }]) : geminiText("done"));
  };
  const kv = kvMock();
  const fg = await runAgent(agentOpts({ kv, registry, fetchImpl: script(), projectContext: FG }));
  assert.equal(fg.text, "done");
  assert.equal(kv.store.size, 0, "foreground has no stable task/step scope");
  assert.equal(fg.task.manifest, undefined);
  const bgNoKv = await runAgent(agentOpts({ kv: null, registry, fetchImpl: script() }));
  assert.equal(bgNoKv.text, "done");
  assert.equal(bgNoKv.task.manifest, undefined);
});

test("blob-ref-shaped data is data, not a ref; non-canonical prepared args refused", async () => {
  const kv = kvMock();
  const store = createManifestStore({ kv, ...BG, writeMode: "strict" });
  const refShaped = { $manifestBlob: "a".repeat(64), encoding: "json", bytes: 3 };
  await seedManifest(kv, [{ name: "probe_read", args: refShaped }]);
  assert.deepEqual(
    (await store.load()).rounds[0].invocations[0].args, refShaped);

  const kv2 = kvMock();
  let runs = 0;
  const weird = tool("probe_weird", async () => { runs++; return {}; }, {
    validate: () => ({ x: undefined }),
  });
  let calls = 0;
  const bodies = [];
  const result = await runAgent(agentOpts({
    kv: kv2, registry: createToolRegistry([weird]),
    fetchImpl: async (url, init) => {
      bodies.push(JSON.parse(init.body));
      return ++calls === 1
        ? geminiCalls([{ name: "probe_weird", args: {} }])
        : geminiText("handled");
    },
  }));
  assert.equal(result.text, "handled");
  assert.equal(runs, 0);
  assert.equal(
    bodies[1].contents.at(-1).parts[0].functionResponse.response.error.code,
    "invalid_args");
});

test("budget note exact in stored responseParts on last round", async () => {
  const kv = kvMock();
  const registry = createToolRegistry([tool("probe_read", async () => ({ ok: true }))]);
  let calls = 0;
  const bodies = [];
  const result = await runAgent(agentOpts({
    kv, registry, maxSteps: 1,
    fetchImpl: async (url, init) => {
      bodies.push(JSON.parse(init.body));
      return ++calls === 1
        ? geminiCalls([{ name: "probe_read", args: {} }])
        : geminiText("final");
    },
  }));
  assert.equal(result.text, "final");
  const stored = storedManifest(kv);
  const part = stored.rounds[0].responseParts[0].functionResponse;
  assert.equal(part.response.budget.stepsLeft, 0);
  assert.deepEqual(stored.rounds[0].invocations[0].responsePart,
    stored.rounds[0].responseParts[0]);
  const sent = bodies[1].contents.find((c) =>
    c.parts?.some((p) => p.functionResponse))?.parts[0].functionResponse;
  assert.equal(sent.response.budget.stepsLeft, 0, "model saw exact stored part");
});
