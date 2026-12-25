// Second tool-calling engine (Groq primary, OpenRouter non-sensitive fallback).
// Uses existing free keys/allowlisted models, provider slots, exact registry gates.
//
// Reliability pass (2026-12-25):
//  - Unparseable tool arguments (ir.js argsError) get an invalid_args
//    error result back to the model instead of running with {}.
//  - Over the tool budget no longer throws the whole run away: extra
//    calls get tool_limit_reached and the engine moves to the forced
//    final answer.
//  - Duplicate guard (identical call -> earlier read result reused or
//    an error), recovery hints on tool errors (errorHint from the
//    orchestrator), and a stall stop after 2 rounds where nothing
//    succeeded.
//  - Output cap raised from 1024 (create_file arguments were always
//    cut off): 2048 by default, 4096 when a file is forced, override
//    FATEEN_TOOL_ENGINE_MAX_TOKENS; the history budget shrinks to keep
//    Groq's free 8k-TPM window.
//  - A throw after tools ran carries err.toolsUsed / err.artifacts /
//    err.sources so the orchestrator reports it honestly (not as a
//    pre-tool failure) and keeps what was gathered.
//  - sideEffectGuard(name, args): optional async write-ahead record
//    (background mode) checked before a non-repeatable tool runs; a
//    returned error is sent to the model instead of executing.
import{ProviderError,combinedSignal,providerErrorFromResponse}from'../_providers/shared.js';
import{acquireProviderSlot}from'../_providers/slots.js';
import{GROQ_MODELS,OPENROUTER_FREE_MODELS}from'../_providers/catalog.js';
import{geminiDeclarationsToOpenAi,openAiMessages,openAiToolResult,parseOpenAiToolTurn}from'./ir.js';
import{prepareToolCall,executePreparedTool}from'../_tools/index.js';
import{sourceRecords,mergeSources}from'./quality.js';
const envFlag=(env,n)=>['1','true','yes'].includes(String(env?.[n]||'').toLowerCase());
const ROUTES=[
{id:'groq',base:'https://api.groq.com/openai/v1',key:'GROQ_API_KEY',models:GROQ_MODELS,extra:{}},
{id:'openrouter',base:'https://openrouter.ai/api/v1',key:'OPENROUTER_API_KEY',models:[],extra:{provider:{zdr:true,data_collection:'deny',max_price:{prompt:0,completion:0},require_parameters:true}}}];
let routeRotation=0;
export const TOOL_ENGINE_DEFAULT_MAX_TOKENS=2048;
export const TOOL_ENGINE_FILE_MAX_TOKENS=4096;
const STALL_ROUNDS=2;
export function toolEngineMaxTokens(env,{file=false}={}){
  const n=Number(env?.FATEEN_TOOL_ENGINE_MAX_TOKENS);
  if(Number.isFinite(n)&&n>0)return Math.min(16384,Math.max(512,Math.floor(n)));
  return file?TOOL_ENGINE_FILE_MAX_TOKENS:TOOL_ENGINE_DEFAULT_MAX_TOKENS;
}
// Groq free TPM is 8,000/min and counts max_tokens: keep the prompt
// smaller when the output reserve grows (9,000 chars at 1024).
export function toolEngineHistoryBudget(maxTokens){return Math.max(4000,Math.floor(9000-(maxTokens-1024)*1.5))}
export function toolEngineRoutes(env,{sensitive=false}={}){const n=routeRotation++;return ROUTES.filter(r=>env?.[r.key]&&(!sensitive||r.id==='groq')).flatMap(r=>{const models=(r.id==='openrouter'&&envFlag(env,'FTEEN_OPENROUTER_TOOLS_VERIFIED')?OPENROUTER_FREE_MODELS:r.models);const start=models.length?n%models.length:0;return[...models.slice(start),...models.slice(0,start)].slice(0,3).map(model=>({...r,model}))})}
async function callRoute(route,{env,messages,tools,toolChoice,signal,fetchImpl,fairnessKey,maxTokens=TOOL_ENGINE_DEFAULT_MAX_TOKENS}){const release=await acquireProviderSlot(route.id,route.model,{signal,env,freeTier:true,fairnessKey,credentialSlot:'primary'});try{const res=await(fetchImpl||fetch)(`${route.base}/chat/completions`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${env[route.key]}`},body:JSON.stringify({model:route.model,messages,...(tools&&tools.length?{tools,tool_choice:toolChoice}:{}),temperature:.7,max_tokens:maxTokens,...route.extra}),signal:combinedSignal(signal,60000)});if(!res.ok)throw await providerErrorFromResponse(res,{providerId:route.id,model:route.model,freeTier:true});const turn=parseOpenAiToolTurn(await res.json());release.report?.({ok:true});return turn}catch(e){if(!signal?.aborted)release.report?.({ok:false,code:e?.code,retryAfterSeconds:e?.retryAfterSeconds});throw e}finally{release()}}
const canon=v=>Array.isArray(v)?v.map(canon):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canon(v[k])])):typeof v==='string'?v.trim():v;
const signatureOf=(name,args)=>`${name}:${JSON.stringify(canon(args||{}))}`;
export async function runOpenAiToolLoop({env,systemPrompt,messages,declarations,registry,toolContext={},sensitive=false,signal,fetchImpl,toolFetchImpl,origin,maxSteps=4,maxToolCalls=8,forceTool=null,fairnessKey,onEvent,errorHint=null,sideEffectGuard=null}={}){
 const routes=toolEngineRoutes(env,{sensitive});if(!routes.length)throw new ProviderError(503,'provider_not_configured','No second tool provider configured.');
 const maxTokens=toolEngineMaxTokens(env,{file:forceTool==='create_file'});
 const tools=geminiDeclarationsToOpenAi(declarations);let convo=openAiMessages({systemPrompt,messages});
 {const budget=toolEngineHistoryBudget(maxTokens);let total=convo.reduce((n,m)=>n+String(m.content||'').length,0);while(convo.length>2&&total>budget){const dropped=convo.splice(1,1)[0];total-=String(dropped?.content||'').length}}
 let calls=0;const artifacts=[];const toolsUsed=[];let sources=[];const records=[];let decisionPresented=false;let stopDetail=null;let stalled=0;
 const seen=new Map();
 const withHint=(error)=>({error:{...error,...(errorHint?{hint:errorHint(error)}:{})}});
 const attach=(e)=>{if(e&&typeof e==='object'){e.toolsUsed=toolsUsed.slice();e.artifacts=artifacts.slice();e.sources=sources.slice();e.toolRecords=records.slice()}return e};
 const done=(turn,text,steps)=>({text,artifacts,toolsUsed,sources,toolRecords:records,stopReason:stopDetail,provider:turn?.provider,model:turn?.model,steps});
 try{
 for(let step=0;step<maxSteps;step++){let turn=null,lastErr;const choice=forceTool&&step===0?{type:'function',function:{name:forceTool}}:'auto';
  for(const route of routes){try{turn=await callRoute(route,{env,messages:convo,tools,toolChoice:choice,signal,fetchImpl,fairnessKey,maxTokens});turn.provider=route.id;turn.model=route.model;break}catch(e){lastErr=e;if(signal?.aborted||e?.code==='content_blocked')throw e}}
  if(!turn)throw lastErr;
  if(!turn.toolCalls.length)return done(turn,turn.text,step+1);
  convo.push(turn.providerState.assistantMessage);
  let roundSuccess=false;
  for(const call of turn.toolCalls){
   let result;
   if(calls>=maxToolCalls){stopDetail='exhausted';result=withHint({code:'tool_limit_reached',message:'Tool call limit reached. Answer with what you have.'});convo.push(openAiToolResult(call,result));continue}
   if(call.argsError){result=withHint({code:'invalid_args',message:'The tool arguments were not valid JSON (they may have been cut off). Call the tool again with complete, valid JSON arguments; keep large text compact.'});records.push({name:call.name,status:'failed',error:{code:'invalid_args'}});onEvent?.({event:'tool',status:'failed',tool:call.name,error:{code:'invalid_args'}});convo.push(openAiToolResult(call,result));continue}
   const sig=signatureOf(call.name,call.args);const prior=seen.get(sig);
   if(prior){const tool=registry.get?.(call.name);result=prior.ok&&tool?.risk==='read'?{...prior.result,note:'Duplicate call: this is the same result you already received. Do not repeat this call.'}:withHint(prior.ok?{code:'duplicate_call',message:'This exact call was already made; it was not run again.'}:{code:'repeated_failure',message:'This exact call already failed; it was not run again.'});convo.push(openAiToolResult(call,result));continue}
   calls++;onEvent?.({event:'tool',status:'started',tool:call.name});
   const prepared=prepareToolCall(registry,{name:call.name,args:call.args,env,...toolContext});
   try{
    if(!prepared.ok){result=withHint({code:prepared.error?.code||'tool_error',message:prepared.error?.message||'Tool failed',...(typeof prepared.error?.status==='number'?{status:prepared.error.status}:{})})}
    else{
     const blocked=sideEffectGuard?await sideEffectGuard(call.name,prepared.args):null;
     if(blocked){result=withHint(blocked)}
     else{
      result=await executePreparedTool(registry,prepared,{env,signal,fetchImpl:toolFetchImpl||fetchImpl,origin,...toolContext});
      if(result?.artifact)artifacts.push(result.artifact);
      if(result?.decisionCard){decisionPresented=true;onEvent?.({event:'decision',status:'pending',decisionCard:result.decisionCard})}
      sources=mergeSources(sources,sourceRecords(call.name,result));
      toolsUsed.push(call.name);roundSuccess=true;
     }
    }
    const ok=!result?.error;
    seen.set(sig,{ok,result});
    records.push({name:call.name,status:ok?'completed':'failed',...(ok?{summary:'done'}:{error:{code:result.error.code}})});
    onEvent?.({event:'tool',status:ok?'completed':'failed',tool:call.name,...(ok?{}:{error:{code:result.error.code}})});
   }catch(e){
    if(signal?.aborted)throw e;
    if(e?.code==='manifest_unavailable'||e?.name==='ManifestError')throw e;
    result=withHint({code:e?.code||'tool_error',message:e?.message||'Tool failed',...(typeof e?.status==='number'?{status:e.status}:{})});
    seen.set(sig,{ok:false,result});records.push({name:call.name,status:'failed',error:{code:result.error.code}});
    onEvent?.({event:'tool',status:'failed',tool:call.name,error:{code:result.error.code}});
   }
   convo.push(openAiToolResult(call,result));
  }
  // Capacity: card presented and nothing else ran -> no narration round.
  if(decisionPresented&&toolsUsed.every(n=>n==='present_decision'))return done(turn,(turn.text||'').trim()||'جهّزت لك الخيارات — اختر ما يناسبك:',step+1);
  stalled=roundSuccess?0:stalled+1;
  if(stalled>=STALL_ROUNDS){stopDetail='stalled';break}
  if(calls>=maxToolCalls){stopDetail=stopDetail||'exhausted';break}
  if(step===maxSteps-1)stopDetail='exhausted';
 }
 // Final no-tools turn
 convo.push({role:'user',content:'Give the final answer now from the tool results above, in my language. Do not call tools. Say plainly what is still missing.'});
 let lastErr=null;
 for(const route of routes){try{const turn=await callRoute(route,{env,messages:convo,tools:[],toolChoice:'none',signal,fetchImpl,fairnessKey,maxTokens});turn.provider=route.id;turn.model=route.model;if(!String(turn.text||'').trim()){lastErr=new ProviderError(502,'provider_empty_response','Empty final answer.');continue}return done(turn,turn.text,maxSteps)}catch(e){lastErr=e;if(signal?.aborted)throw e}}
 throw lastErr||new ProviderError(502,'provider_unavailable','Tool providers unavailable.');
 }catch(e){throw attach(e)}
}
