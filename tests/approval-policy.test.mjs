// Precise per-action approval + layered deny-wins tool policies +
// before/after hooks, above the existing registry. No network, no
// real side effects: fake tools record whether their handler ran.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createToolRegistry, executeTool, prepareToolCall, executePreparedTool,
  evaluateToolPolicy, policiesFromEnv,
  issueApprovalGrant, consumeApprovalGrant,
  createMemoryApprovalStore, createKvApprovalStore,
} from "../functions/_tools/index.js";
import { evaluateApproval } from "../functions/_tools/approval.js";

function fakeTool(name, level, calls, handler) {
  return {
    name,
    risk: level,
    permission: { level, requiresApproval: level === "external" },
    inputSchema: {
      type: "object",
      properties: { to: { type: "string" }, n: { type: "number" } },
      additionalProperties: false,
    },
    isConfigured: () => true,
    handler: handler || (async (args) => { calls.push(args); return { ok: true, args }; }),
  };
}

async function grantFor(store, { userId = "user-1", tool = "send_thing", args = { to: "a" }, ...rest } = {}) {
  const issued = await issueApprovalGrant(store, {
    userId, tool, args, source: "approval_ui", ...rest,
  });
  return { userId, grantId: issued.grantId, nonce: issued.nonce, store };
}

// ---------------------------------------------------------- policies

test("policy: deny in any layer wins over allow/require_approval, any order", () => {
  const allow = { name: "user", rules: [{ effect: "allow", tools: ["send_thing"] }] };
  const require = { name: "session", rules: [{ effect: "require_approval", tools: ["send_thing"] }] };
  const deny = { name: "system", rules: [{ id: "kill", effect: "deny", tools: ["send_thing"] }] };
  for (const policies of [[allow, require, deny], [deny, allow], [allow, deny, require]]) {
    const verdict = evaluateToolPolicy({
      toolName: "send_thing", level: "external", userId: "user-1", policies,
    });
    assert.equal(verdict.decision, "deny");
    assert.equal(verdict.reason, "policy_denied");
    assert.equal(verdict.layer, "system");
  }
  // require_approval beats allow; no match -> built-in gate decides.
  assert.equal(evaluateToolPolicy({
    toolName: "send_thing", level: "external", policies: [allow, require],
  }).decision, "needs_approval");
  assert.equal(evaluateToolPolicy({
    toolName: "other", level: "read", policies: [allow],
  }).decision, null);
  assert.equal(evaluateToolPolicy({ toolName: "x", level: "read" }).decision, null);
});

test("policy: level/user matchers, wildcard, malformed fails closed", () => {
  const policies = [
    { name: "system", rules: [{ effect: "deny", levels: ["spend"] }] },
    { name: "user", rules: [{ effect: "deny", tools: ["*"], userId: "blocked" }] },
  ];
  assert.equal(evaluateToolPolicy({
    toolName: "place_order", level: "spend", userId: "user-1", policies,
  }).decision, "deny");
  assert.equal(evaluateToolPolicy({
    toolName: "web_search", level: "read", userId: "blocked", policies,
  }).decision, "deny");
  assert.equal(evaluateToolPolicy({
    toolName: "web_search", level: "read", userId: "user-1", policies,
  }).decision, null);
  for (const bad of [
    "deny-everything",
    [{ name: "x", rules: [{ effect: "maybe" }] }],
    [{ rules: [] }],
    [{ name: "x", rules: [{ effect: "deny", tools: "send_thing" }] }],
  ]) {
    const verdict = evaluateToolPolicy({
      toolName: "web_search", level: "read", policies: bad,
    });
    assert.equal(verdict.decision, "deny", JSON.stringify(bad));
    assert.equal(verdict.reason, "policy_invalid");
  }
});

test("policy: allow never lowers built-in gate; require_approval escalates read", async () => {
  const calls = [];
  const registry = createToolRegistry([
    fakeTool("send_thing", "external", calls),
    fakeTool("look", "read", calls),
  ]);
  const allowAll = [{ name: "user", rules: [{ effect: "allow" }] }];
  await assert.rejects(
    () => executeTool(registry, {
      name: "send_thing", args: { to: "a" }, env: {}, policies: allowAll,
    }),
    (e) => e.status === 403 && e.code === "approval_unavailable" &&
      e.approvalRequest.tool === "send_thing" &&
      e.approvalRequest.args.to === "a"
  );
  const escalate = [{
    name: "session",
    rules: [{ effect: "require_approval", tools: ["look"] }],
  }];
  await assert.rejects(
    () => executeTool(registry, {
      name: "look", args: {}, env: {}, policies: escalate,
    }),
    (e) => e.code === "policy_requires_approval"
  );
  assert.deepEqual(calls, []);
  // evaluateApproval carries the same composition.
  const tool = registry.get("look");
  assert.equal(evaluateApproval({ tool, args: {}, policies: escalate }).decision,
    "needs_approval");
  assert.equal(evaluateApproval({ tool, args: {}, policies: allowAll }).decision,
    "allow");
});

test("policy: env operator lists become a system deny/require layer", async () => {
  assert.deepEqual(policiesFromEnv({}), []);
  const policies = policiesFromEnv({
    FTEEN_TOOL_DENY: "send_thing, level:spend",
    FTEEN_TOOL_REQUIRE_APPROVAL: "look",
  });
  assert.equal(policies[0].name, "system");
  assert.equal(evaluateToolPolicy({
    toolName: "send_thing", level: "external", policies,
  }).decision, "deny");
  assert.equal(evaluateToolPolicy({
    toolName: "anything", level: "spend", policies,
  }).decision, "deny");
  assert.equal(evaluateToolPolicy({
    toolName: "look", level: "read", policies,
  }).decision, "needs_approval");
});

// ------------------------------------------------------------ grants

test("grant: exact user+tool+args executes once; reuse is refused", async () => {
  const calls = [];
  const registry = createToolRegistry([fakeTool("send_thing", "external", calls)]);
  const store = createMemoryApprovalStore();
  const approval = await grantFor(store);
  const prepared = prepareToolCall(registry, {
    name: "send_thing", args: { to: "a" }, env: {}, approval,
  });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.requiresApproval, true);
  assert.deepEqual(
    await executePreparedTool(registry, prepared, { env: {}, approval }),
    { ok: true, args: { to: "a" } });
  // Same prepared call + same grant again: single-use.
  await assert.rejects(
    () => executePreparedTool(registry, prepared, { env: {}, approval }),
    (e) => e.status === 403 && e.code === "approval_reused");
  assert.equal(calls.length, 1);
});

test("grant: wrong user/tool/args/nonce mismatch and do not burn the grant", async () => {
  const store = createMemoryApprovalStore();
  const issued = await issueApprovalGrant(store, {
    userId: "user-1", tool: "send_thing", args: { to: "a", n: 1 },
    source: "task_approval",
  });
  const base = {
    grantId: issued.grantId, nonce: issued.nonce,
    userId: "user-1", tool: "send_thing", args: { n: 1, to: "a" },
  };
  for (const wrong of [
    { ...base, userId: "user-2" },
    { ...base, tool: "other_tool" },
    { ...base, args: { to: "b", n: 1 } },
    { ...base, args: { to: "a", n: 2 } },
    { ...base, nonce: "0".repeat(32) },
  ]) {
    assert.deepEqual(await consumeApprovalGrant(store, wrong),
      { ok: false, reason: "mismatch" });
  }
  // Key order is canonicalised: the exact set still consumes.
  assert.equal((await consumeApprovalGrant(store, base)).ok, true);
  assert.deepEqual(await consumeApprovalGrant(store, base),
    { ok: false, reason: "reused" });
  assert.deepEqual(await consumeApprovalGrant(store, {
    ...base, grantId: "no-such-grant",
  }), { ok: false, reason: "not_found" });
});

test("grant: expiry is enforced; chat text/model/client can never issue", async () => {
  const store = createMemoryApprovalStore();
  const issued = await issueApprovalGrant(store, {
    userId: "user-1", tool: "send_thing", args: { to: "a" },
    source: "operator_api", ttlMs: 60_000, now: 1_000_000,
  });
  assert.deepEqual(await consumeApprovalGrant(store, {
    grantId: issued.grantId, nonce: issued.nonce, userId: "user-1",
    tool: "send_thing", args: { to: "a" }, now: 1_000_000 + 60_001,
  }), { ok: false, reason: "expired" });
  for (const source of ["chat_text", "model", "client", "approved", undefined]) {
    await assert.rejects(
      () => issueApprovalGrant(store, {
        userId: "user-1", tool: "send_thing", args: {}, source,
      }),
      /source must be one of/);
  }
});

test("grant: KV store round-trip, consumed tombstone, TTL written", async () => {
  const data = new Map();
  const puts = [];
  const kv = {
    get: async (k) => data.get(k) ?? null,
    put: async (k, v, opts) => { puts.push([k, opts]); data.set(k, v); },
  };
  const store = createKvApprovalStore(kv);
  const issued = await issueApprovalGrant(store, {
    userId: "user-1", tool: "send_thing", args: { to: "a" },
    source: "approval_ui",
  });
  assert.ok(puts[0][1].expirationTtl >= 60);
  const attempt = {
    grantId: issued.grantId, nonce: issued.nonce, userId: "user-1",
    tool: "send_thing", args: { to: "a" },
  };
  assert.equal((await consumeApprovalGrant(store, attempt)).ok, true);
  assert.deepEqual(await consumeApprovalGrant(store, attempt),
    { ok: false, reason: "reused" });
  // Stored record never contains the nonce itself.
  assert.ok(![...data.values()].join("").includes(issued.nonce));
});

test("approval: chat text and client flags never satisfy the gate", async () => {
  const calls = [];
  const registry = createToolRegistry([fakeTool("send_thing", "external", calls)]);
  for (const approval of [
    "yes, send it", { approved: true }, { userId: "user-1", approved: true },
    { userId: "user-1", grantId: "x", nonce: "y" }, // no store
  ]) {
    await assert.rejects(
      () => executeTool(registry, {
        name: "send_thing", args: { to: "a" }, env: {}, approval,
      }),
      (e) => e.status === 403 && e.code === "approval_unavailable");
  }
  assert.deepEqual(calls, []);
});

test("approval: policy deny beats a valid grant and does not consume it", async () => {
  const calls = [];
  const registry = createToolRegistry([fakeTool("send_thing", "external", calls)]);
  const store = createMemoryApprovalStore();
  const approval = await grantFor(store);
  const deny = [{ name: "system", rules: [{ effect: "deny", tools: ["send_thing"] }] }];
  await assert.rejects(
    () => executeTool(registry, {
      name: "send_thing", args: { to: "a" }, env: {},
      policies: deny, approval,
    }),
    (e) => e.code === "policy_denied");
  assert.deepEqual(calls, []);
  // Grant survived the deny: lifting the policy lets it execute once.
  assert.equal((await executeTool(registry, {
    name: "send_thing", args: { to: "a" }, env: {}, approval,
  })).ok, true);
  assert.equal(calls.length, 1);
});

test("approval: reconstructed prepared call still needs a live grant", async () => {
  const calls = [];
  const registry = createToolRegistry([fakeTool("send_thing", "external", calls)]);
  // Manifest-style reconstruction: ok + name + args, no approval state.
  await assert.rejects(
    () => executePreparedTool(registry,
      { ok: true, name: "send_thing", args: { to: "a" } }, { env: {} }),
    (e) => e.code === "approval_unavailable");
  assert.deepEqual(calls, []);
});

// ------------------------------------------------------------- hooks

test("hooks: before can deny/escalate, throw fails closed, order kept", async () => {
  const calls = [];
  const registry = createToolRegistry([fakeTool("look", "read", calls)]);
  const seen = [];
  const hooks = {
    before: [
      (ctx) => { seen.push(`b1:${ctx.tool}:${ctx.decision}`); },
      () => ({ decision: "deny", reason: "maintenance_window" }),
      () => { seen.push("b3"); },
    ],
  };
  await assert.rejects(
    () => executeTool(registry, { name: "look", args: {}, env: {}, hooks }),
    (e) => e.code === "maintenance_window");
  assert.deepEqual(seen, ["b1:look:allow"]);
  assert.deepEqual(calls, []);

  await assert.rejects(
    () => executeTool(registry, {
      name: "look", args: {}, env: {},
      hooks: { before: [() => { throw new Error("guard down"); }] },
    }),
    (e) => e.code === "hook_failed");
  await assert.rejects(
    () => executeTool(registry, {
      name: "look", args: {}, env: {},
      hooks: { before: [() => ({ decision: "shrug" })] },
    }),
    (e) => e.code === "hook_invalid_verdict");
  // Escalation: read tool + hook require_approval + exact grant runs.
  const store = createMemoryApprovalStore();
  const approval = await grantFor(store, { tool: "look", args: {} });
  const result = await executeTool(registry, {
    name: "look", args: {}, env: {}, approval,
    hooks: { before: [() => ({ decision: "require_approval" })] },
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
});

test("hooks: after observes success, handler error and deny; throw never masks", async () => {
  const calls = [];
  const boom = new Error("handler boom");
  const registry = createToolRegistry([
    fakeTool("look", "read", calls),
    fakeTool("breaks", "read", calls, async () => { throw boom; }),
  ]);
  const events = [];
  const hookErrors = [];
  const hooks = {
    after: [
      (ctx) => events.push(
        `${ctx.tool}:${ctx.decision}:${ctx.error ? ctx.error.code || ctx.error.message : "ok"}`),
      () => { throw new Error("observer down"); },
    ],
    onHookError: (err) => hookErrors.push(err.message),
  };
  assert.equal((await executeTool(registry, {
    name: "look", args: {}, env: {}, hooks,
  })).ok, true);
  await assert.rejects(
    () => executeTool(registry, { name: "breaks", args: {}, env: {}, hooks }),
    (e) => e === boom);
  await assert.rejects(
    () => executeTool(registry, {
      name: "look", args: {}, env: {}, hooks,
      policies: [{ name: "system", rules: [{ effect: "deny" }] }],
    }),
    (e) => e.code === "policy_denied");
  // The deny fires at prepare time in executeTool and after-hooks
  // still observe it; executePreparedTool re-checks and observes too.
  const prepared = prepareToolCall(registry, { name: "look", args: {}, env: {} });
  await assert.rejects(
    () => executePreparedTool(registry, prepared, {
      env: {}, hooks,
      policies: [{ name: "system", rules: [{ effect: "deny" }] }],
    }),
    (e) => e.code === "policy_denied");
  assert.deepEqual(events, [
    "look:allow:ok", "breaks:allow:handler boom",
    "look:deny:policy_denied", "look:deny:policy_denied",
  ]);
  assert.deepEqual(hookErrors,
    ["observer down", "observer down", "observer down", "observer down"]);
});

test("hooks: invalid hook shape refuses instead of running unguarded", async () => {
  const calls = [];
  const registry = createToolRegistry([fakeTool("look", "read", calls)]);
  await assert.rejects(
    () => executeTool(registry, {
      name: "look", args: {}, env: {}, hooks: { before: ["not-a-function"] },
    }),
    (e) => e.code === "hook_invalid");
  assert.deepEqual(calls, []);
});

// ------------------------------------------------------- orchestrator

test("orchestrator: toolPolicies deny reaches the model as a tool error", async () => {
  const { runAgent } = await import("../functions/_agent/index.js");
  let modelCalls = 0;
  let searchFetches = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("generativelanguage.googleapis.com")) {
      modelCalls++;
      const parts = modelCalls === 1
        ? [{ functionCall: { name: "web_search", args: { query: "weather" } },
             thoughtSignature: "sig" }]
        : [{ text: "Search is blocked by policy; answering from knowledge." }];
      return new Response(JSON.stringify({
        candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    searchFetches++;
    throw new Error(`unexpected fetch ${u}`);
  };
  const hookEvents = [];
  const result = await runAgent({
    env: { GEMINI_API_KEY: "test-key" },
    model: "gemini-flash-lite-latest",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "weather?" }],
    fetchImpl,
    toolPolicies: [{
      name: "system",
      rules: [{ effect: "deny", tools: ["web_search"] }],
    }],
    toolHooks: { after: [(ctx) => hookEvents.push(ctx.tool)] },
  });
  assert.match(result.text, /blocked by policy/);
  assert.equal(searchFetches, 0, "denied handler never fetched");
  assert.deepEqual(hookEvents, ["web_search"], "after-hook observes the deny");
});

test("approval: grant for another user cannot execute in this run", async () => {
  const calls = [];
  const registry = createToolRegistry([fakeTool("send_thing", "external", calls)]);
  const store = createMemoryApprovalStore();
  const approval = await grantFor(store); // user-1
  await assert.rejects(
    () => executeTool(registry, {
      name: "send_thing", args: { to: "a" }, env: {},
      userId: "user-2", approval,
    }),
    (e) => e.code === "approval_mismatch");
  assert.deepEqual(calls, []);
});
