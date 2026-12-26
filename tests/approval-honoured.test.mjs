// Hark #70: an approved action must be honoured — the executing
// step carries server-verified approval context, a guest email send
// ends in an honest Gmail-not-connected terminal, «رفض» ends the
// task as rejected, and no approval copy survives approval.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { agentReasoningGuide, APPROVED_ACTION_BLOCK }
  from "../functions/_agent/prompt.js";
import { buildStepMessages, controlHold }
  from "../tasks-worker/src/index.js";
import { createTask, transitionTask, TASK_ACTIONS }
  from "../functions/_db.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const GUEST = "guest-12345678-abcd";

function mockKv() {
  const store = new Map();
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
  };
}

test("agent guide carries approval context only when server-verified", () => {
  const approved = agentReasoningGuide(
    { maxSteps: 8, maxToolCalls: 16, toolNames: ["gmail_send"], approvedAction: true });
  assert.ok(approved.includes("APPROVAL ALREADY GIVEN"));
  assert.ok(approved.includes("do NOT ask for approval again"));
  const plain = agentReasoningGuide(
    { maxSteps: 8, maxToolCalls: 16, toolNames: ["gmail_send"] });
  assert.ok(!plain.includes("APPROVAL ALREADY GIVEN"));
  assert.ok(APPROVED_ACTION_BLOCK.includes("not missing approval"));
});

test("worker step request includes approval context after approval", () => {
  const plan = [
    { id: "step-1", label: "Prepare", status: "completed", result: "draft ready" },
    { id: "step-2", label: "Execute the approved action", status: "pending", requiresApproval: true },
    { id: "step-3", label: "Write the final result", status: "pending", kind: "summary" },
  ];
  const task = {
    id: "task-1", objective: "Send an email to test@example.com",
    approval: { decision: "approved", stepId: "step-2", hash: "h", nonce: "n" },
  };
  for (const idx of [1, 2]) {
    const [msg] = buildStepMessages(task, plan, idx);
    assert.ok(msg.content.includes("ALREADY approved"), `step ${idx}`);
    assert.ok(msg.content.includes("never state that approval was not given"));
    // Objective extraction in chat.js must stay intact.
    assert.ok(msg.content.includes("Objective:\nSend an email to test@example.com\n\nPlan:"));
  }
  const [unapproved] = buildStepMessages(
    { id: "task-1", objective: "Send an email" }, plan, 1);
  assert.ok(!unapproved.content.includes("ALREADY approved"));
});

test("reject ends an awaiting-approval task as rejected, nothing runs", async () => {
  const kv = mockKv();
  const env = { FATEEN_KV: kv };
  assert.ok(TASK_ACTIONS.includes("reject"));
  const task = await createTask(env, GUEST, {
    title: "Send email", status: "awaiting_approval",
    steps: [{ label: "Send", requiresApproval: true }],
  });
  const rejected = await transitionTask(env, GUEST, task.id, "reject");
  assert.equal(rejected.status, "cancelled");
  assert.equal(rejected.rejected, true);
  assert.ok(rejected.rejectedAt);
  assert.equal(rejected.approval, undefined);
  // Control record holds the worker off, like cancel.
  const control = JSON.parse(kv.store.get(`task-control:${GUEST}:${task.id}`));
  assert.equal(control.action, "reject");
  assert.equal(controlHold(control), "cancelled");
  // Reject is only valid from awaiting_approval.
  const other = await createTask(env, GUEST, { title: "Plain" });
  await assert.rejects(
    () => transitionTask(env, GUEST, other.id, "reject"),
    (e) => e.status === 409);
});

test("chat wires approval block + guest Gmail terminal (source guard)", () => {
  const chat = read("functions/api/chat.js");
  assert.ok(chat.includes("APPROVED_ACTION_BLOCK"));
  assert.ok(chat.includes("projectContext?.taskApproved"));
  assert.ok(chat.includes("Gmail غير مربوط"));
  assert.ok(chat.includes("Gmail isn't connected"));
  const orch = read("functions/_agent/orchestrator.js");
  assert.ok(orch.includes("approvedAction: projectContext?.taskApproved === true"));
});

test("UI: reject control, rejected label, markdown result, stale copy", () => {
  const app = read("app.js");
  const core = read("core-ui.js");
  const i18n = read("i18n.js");
  assert.ok(core.includes('actions.push("approve", "reject")'));
  assert.ok(app.includes('action === "reject" ? "rejectAction"'));
  assert.ok(app.includes("taskRejectedNote"));
  assert.ok(i18n.includes("رُفضت — لم يُنفَّذ شيء"));
  assert.ok(i18n.includes("Rejected — nothing was executed"));
  assert.ok(app.includes("body.innerHTML = renderMarkdown(task.result)"));
  assert.ok(app.includes("staleApprovalCopy"));
});
