import test from 'node:test';import assert from 'node:assert/strict';
import{normalizeTurn,parseOpenAiToolTurn,validateIrTurn}from'../functions/_agent/ir.js';
import{toolEngineRoutes,runOpenAiToolLoop}from'../functions/_agent/openai-tool-engine.js';
import{SKILL_PACKS,selectSkills,validateSkillPack}from'../functions/_agent/skills.js';
import{planSubagents,runBoundedSubagents,subagentBenefit}from'../functions/_agent/subagents.js';
import{createApprovalRequest,decideApprovalRequest,loadTaskApprovalExecution}from'../functions/_tools/approval-requests.js';
import{mcpClientStatus,callMcp}from'../functions/_connectors/mcp-client.js';
import{memorySubstrate,memoriesToMarkdown}from'../functions/_memory-substrate.js';
import{readySteps as planReady,recoverPlan as planRecover}from'../functions/_agent/plan.js';
import{readySteps as workerReady,recoverPlan as workerRecover}from'../tasks-worker/src/index.js';
import{createToolRegistry}from'../functions/_tools/index.js';
const kv=()=>{const m=new Map;return{async get(k){return m.get(k)||null},async put(k,v){m.set(k,v)}}};
test('IR neutral turn',()=>{const t=parseOpenAiToolTurn({choices:[{message:{content:'',tool_calls:[{id:'1',function:{name:'web_search',arguments:'{"query":"x"}'}}]}}]});assert.equal(validateIrTurn(t),true);assert.equal(t.toolCalls[0].args.query,'x')});
test('second engine routes privacy',()=>{assert.equal(toolEngineRoutes({GROQ_API_KEY:'x',OPENROUTER_API_KEY:'y'}).every(r=>r.id==='groq'),true);assert.equal(toolEngineRoutes({OPENROUTER_API_KEY:'y',FTEEN_OPENROUTER_TOOLS_VERIFIED:'1'}).length>0,true)});
test('second engine executes tool then answers',async()=>{let n=0;const fetchImpl=async()=>({ok:true,json:async()=>++n===1?{choices:[{message:{content:'',tool_calls:[{id:'1',function:{name:'web_search',arguments:'{"query":"x"}'}}]}}]}:{choices:[{message:{content:'done'}}]}});const registry=createToolRegistry([{name:'web_search',description:'s',risk:'read',permission:{level:'read'},inputSchema:{type:'object',properties:{query:{type:'string'}},required:['query'],additionalProperties:false},isConfigured:()=>true,handler:async()=>({ok:true})}]);const r=await runOpenAiToolLoop({env:{GROQ_API_KEY:'x'},messages:[{role:'user',content:'x'}],declarations:[{name:'web_search',description:'s',parameters:{type:'object'}}],registry,fetchImpl});assert.equal(r.text,'done');assert.deepEqual(r.toolsUsed,['web_search'])});
test('skills declarative valid/select',()=>{assert.equal(SKILL_PACKS.every(validateSkillPack),true);assert.equal(selectSkills('قارن وابحث')[0].id,'research-compare')});
test('subagents bounded/benefit',async()=>{const specs=planSubagents('x',{branches:['a','b','c','d']});assert.equal(specs.length,3);assert.equal((await runBoundedSubagents(specs,async s=>s.id)).every(x=>x.ok),true);assert.equal(subagentBenefit({baseline:{successRate:.5,points:4},candidate:{successRate:.6,points:5}}).adopt,true)});
test('approval request exact grant server envelope',async()=>{const store=kv();const req=await createApprovalRequest(store,{userId:'u1',tool:'gmail_send',args:{to:'a@b.c'},taskId:'t1'});assert.equal((await decideApprovalRequest(store,{requestId:req.id,userId:'other',decision:'approve'})).ok,false);const d=await decideApprovalRequest(store,{requestId:req.id,userId:'u1',decision:'approve'});assert.equal(d.ok,true);assert.equal(d.nonce,undefined);assert.ok(await loadTaskApprovalExecution(store,'t1','u1'))});
test('mcp dormant/read-only gate',async()=>{assert.equal(mcpClientStatus({}).dormant,true);const env={MCP_SERVERS_JSON:JSON.stringify([{id:'docs',transport:'streamable-http',url:'https://example.com/mcp'}])};await assert.rejects(()=>callMcp(env,'docs','tools/call',{}),/approval/)});
test('memory substrate/export',()=>{assert.equal(memorySubstrate({FATEEN_KV:{}}),'kv');assert.match(memoriesToMarkdown([{text:'a'}]),/- a/)});
test('plan drift contract',()=>{const steps=[{id:'a',label:'A',status:'completed',dependsOn:[]},{id:'b',label:'B',status:'pending',dependsOn:['a']},{id:'c',label:'C',status:'pending',dependsOn:['b'],requiresApproval:true}];assert.deepEqual(planReady(steps).ready,workerReady(steps).ready);const rec=[{id:'a',label:'A',status:'running',dependsOn:[],attempts:0}];assert.equal(planRecover(rec).steps[0].status,workerRecover(rec).plan[0].status)});
test('skills selection: relevance-ranked, Latin word boundaries, tool gate',()=>{
  // Incidental substrings must not select a pack.
  assert.deepEqual(selectSkills('please explain this prefix and decode it'),[]);
  // Two planning triggers beat one incidental file trigger, even though
  // file-deliverable comes earlier in pack order.
  assert.equal(selectSkills('اعمل خطة وجدول لملف المشروع')[0].id,'planning');
  // Arabic stems still match with attached morphology.
  assert.equal(selectSkills('قارن وابحث عن الأفضل')[0].id,'research-compare');
  // A pack whose tools are not all enabled is never selected.
  assert.deepEqual(selectSkills('قارن وابحث',{enabledTools:['web_search']}),[]);
  assert.equal(selectSkills('fix this bug in the code')[0].id,'coding-fix');
});
