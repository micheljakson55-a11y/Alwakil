// V5.1 negative tests: forged/replayed/expired approval, duplicate
// execution, lease overlap, forged session, cross-guest, quota.
import test from "node:test";
import assert from "node:assert/strict";
import { createTask, transitionTask, getTask } from "../functions/_db.js";
import { runTick, claimability, approvalValid, approvalHash } from "../tasks-worker/src/index.js";
import { signSessionToken, verifySessionToken, newSessionPayload } from "../functions/_security/session.js";
import { checkDailyQuota } from "../functions/_security/quota.js";

const G = "guest-12345678-abcd";
function kvMock() {
  const s = new Map();
  return { store: s,
    async get(k){return s.get(k) ?? null;},
    async put(k,v){s.set(k,String(v));},
    async delete(k){s.delete(k);},
    async list({prefix=""}={}){return {keys:[...s.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true};} };
}

test("forged approval on create rejected", async () => {
  const env = { FATEEN_KV: kvMock() };
  await assert.rejects(() => createTask(env, G, { title:"x", status:"approved" }), e=>e.status===400);
  await assert.rejects(() => createTask(env, G, { title:"x", approval:{decision:"approved"} }), e=>e.status===400);
  await assert.rejects(() => createTask(env, G, { title:"x", steps:[{label:"Send",requiresApproval:true,approved:true}] }), e=>e.status===400);
});

test("approval bound, expires, clarify invalidates, cross-guest denied", async () => {
  const env = { FATEEN_KV: kvMock() };
  const t = await createTask(env, G, { title:"Send", prompt:"send it", status:"awaiting_approval",
    steps:[{label:"Send",requiresApproval:true}] });
  await assert.rejects(() => transitionTask(env, "guest-87654321-wxyz", t.id, "approve"), e=>e.status===404);
  const approved = await transitionTask(env, G, t.id, "approve");
  assert.ok(approved.approval.hash && approved.approval.nonce && approved.approval.expiresAt);
  assert.equal(await approvalValid(approved, approved.steps[0]), true);
  const tampered = { ...approved, prompt:"send something else" };
  assert.equal(await approvalValid(tampered, approved.steps[0]), false);
  const expired = { ...approved, approval:{...approved.approval, expiresAt:new Date(Date.now()-1000).toISOString()} };
  assert.equal(await approvalValid(expired, approved.steps[0]), false);
  const clarified = await transitionTask(env, G, t.id, "clarify", "change recipient");
  assert.equal(clarified.status, "awaiting_approval");
  assert.equal(clarified.approval, undefined);
});

test("lease honoured regardless of status; overlap tick skipped", async () => {
  const now = Date.now();
  const task = { id:"t1", status:"pending", objective:"x",
    lease:{owner:"a",expiresAt:new Date(now+60000).toISOString()},
    steps:[{id:"s1",label:"x",status:"pending"}] };
  assert.equal(claimability(task, now).claimable, false);
  const kv = kvMock();
  kv.store.set(`task:${G}:t1`, JSON.stringify({ ...task, lease:null, userId:G, title:"x" }));
  let release; const gate = new Promise(r=>release=r);
  const fetchImpl = async () => { await gate; return { ok:true, status:200, json:async()=>({text:"done"}) }; };
  const first = runTick({ kv, fetchImpl, now });
  const second = await runTick({ kv, fetchImpl, now });
  assert.equal(second.skipped.overlap, 1);
  release();
  const done = await first;
  assert.equal(done.executed, 1);
});

test("forged/expired session rejected; quota enforced server-side", async () => {
  const payload = newSessionPayload();
  const token = await signSessionToken("secret-a", payload);
  assert.ok(await verifySessionToken("secret-a", token));
  assert.equal(await verifySessionToken("secret-b", token), null);
  assert.equal(await verifySessionToken("secret-a", token, Date.now()+8*86400000), null);
  const env = { FATEEN_KV: kvMock(), DAILY_LIMIT:"1", DAILY_IP_LIMIT:"10" };
  assert.equal((await checkDailyQuota(env,{ip:"1.2.3.4",sid:"s1"})).allowed, true);
  assert.equal((await checkDailyQuota(env,{ip:"1.2.3.4",sid:"s1"})).allowed, false);
});
