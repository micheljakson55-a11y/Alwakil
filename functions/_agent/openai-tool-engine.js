// Second tool-calling engine (Groq primary, OpenRouter non-sensitive fallback).
// Uses existing free keys/allowlisted models, provider slots, exact registry gates.
import{ProviderError,combinedSignal,providerErrorFromResponse}from'../_providers/shared.js';
import{acquireProviderSlot}from'../_providers/slots.js';
import{GROQ_MODELS,OPENROUTER_FREE_MODELS}from'../_providers/catalog.js';
import{geminiDeclarationsToOpenAi,openAiMessages,openAiToolResult,parseOpenAiToolTurn}from'./ir.js';
import{prepareToolCall,executePreparedTool}from'../_tools/index.js';
const envFlag=(env,n)=>['1','true','yes'].includes(String(env?.[n]||'').toLowerCase());
const ROUTES=[
{id:'groq',base:'https://api.groq.com/openai/v1',key:'GROQ_API_KEY',models:GROQ_MODELS,extra:{}},
{id:'openrouter',base:'https://openrouter.ai/api/v1',key:'OPENROUTER_API_KEY',models:[],extra:{provider:{zdr:true,data_collection:'deny',max_price:{prompt:0,completion:0},require_parameters:true}}}];
let routeRotation=0;
export function toolEngineRoutes(env,{sensitive=false}={}){const n=routeRotation++;return ROUTES.filter(r=>env?.[r.key]&&(!sensitive||r.id==='groq')).flatMap(r=>{const models=(r.id==='openrouter'&&envFlag(env,'FTEEN_OPENROUTER_TOOLS_VERIFIED')?OPENROUTER_FREE_MODELS:r.models);const start=models.length?n%models.length:0;return[...models.slice(start),...models.slice(0,start)].slice(0,3).map(model=>({...r,model}))})}
async function callRoute(route,{env,systemPrompt,messages,tools,toolChoice,signal,fetchImpl,fairnessKey}){const release=await acquireProviderSlot(route.id,route.model,{signal,env,freeTier:true,fairnessKey,credentialSlot:'primary'});try{const res=await(fetchImpl||fetch)(`${route.base}/chat/completions`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${env[route.key]}`},body:JSON.stringify({model:route.model,messages,tools,tool_choice:toolChoice,temperature:.7,max_tokens:1024,...route.extra}),signal:combinedSignal(signal,60000)});if(!res.ok)throw await providerErrorFromResponse(res,{providerId:route.id,model:route.model,freeTier:true});const turn=parseOpenAiToolTurn(await res.json());release.report?.({ok:true});return turn}catch(e){if(!signal?.aborted)release.report?.({ok:false,code:e?.code,retryAfterSeconds:e?.retryAfterSeconds});throw e}finally{release()}}
export async function runOpenAiToolLoop({env,systemPrompt,messages,declarations,registry,toolContext={},sensitive=false,signal,fetchImpl,toolFetchImpl,origin,maxSteps=4,maxToolCalls=8,forceTool=null,fairnessKey,onEvent}={}){
 const routes=toolEngineRoutes(env,{sensitive});if(!routes.length)throw new ProviderError(503,'provider_not_configured','No second tool provider configured.');
 const tools=geminiDeclarationsToOpenAi(declarations);let convo=openAiMessages({systemPrompt,messages});
// Groq free TPM is 8,000/min: full main-chat history + agent system
// prompt + tool declarations + 4,096 output reserve exceeded it on
// every fallback. Keep system + most recent turns within budget.
{let total=convo.reduce((n,m)=>n+String(m.content||'').length,0);while(convo.length>2&&total>9000){const dropped=convo.splice(1,1)[0];total-=String(dropped?.content||'').length}}let calls=0;const artifacts=[];const toolsUsed=[];let decisionPresented=false;
 for(let step=0;step<maxSteps;step++){let turn=null,lastErr;const choice=forceTool&&step===0?{type:'function',function:{name:forceTool}}:'auto';
  for(const route of routes){try{turn=await callRoute(route,{env,messages:convo,tools,toolChoice:choice,signal,fetchImpl,fairnessKey});turn.provider=route.id;turn.model=route.model;break}catch(e){lastErr=e;if(signal?.aborted||e?.code==='content_blocked')throw e}}
  if(!turn)throw lastErr;
  if(!turn.toolCalls.length)return{text:turn.text,artifacts,toolsUsed,provider:turn.provider,model:turn.model,steps:step+1};
  convo.push(turn.providerState.assistantMessage);
  for(const call of turn.toolCalls){if(++calls>maxToolCalls)throw new ProviderError(429,'tool_budget_exceeded','Tool budget exceeded.');onEvent?.({event:'tool',status:'running',tool:call.name});const prepared=prepareToolCall(registry,{name:call.name,args:call.args,env,...toolContext});let result;try{result=prepared.ok?await executePreparedTool(registry,prepared,{env,signal,fetchImpl:toolFetchImpl||fetchImpl,origin,...toolContext}):{error:{code:prepared.error?.code||'tool_error',message:prepared.error?.message||'Tool failed'}};if(result?.artifact)artifacts.push(result.artifact);if(result?.decisionCard){decisionPresented=true;onEvent?.({event:'decision',status:'pending',decisionCard:result.decisionCard})}toolsUsed.push(call.name);onEvent?.({event:'tool',status:result?.error?'error':'completed',tool:call.name})}catch(e){result={error:{code:e?.code||'tool_error',message:e?.message||'Tool failed'}};onEvent?.({event:'tool',status:'error',tool:call.name})}convo.push(openAiToolResult(call,result));}
  // Capacity: card presented and nothing else ran -> no narration round.
  if(decisionPresented&&toolsUsed.every(n=>n==='present_decision'))return{text:(turn.text||'').trim()||'جهّزت لك الخيارات — اختر ما يناسبك:',artifacts,toolsUsed,provider:turn.provider,model:turn.model,steps:step+1};
 }
 // Final no-tools turn
 convo.push({role:'user',content:'Give the final answer now from tool results. Do not call tools.'});
 for(const route of routes){try{const turn=await callRoute(route,{env,messages:convo,tools:[],toolChoice:'none',signal,fetchImpl,fairnessKey});return{text:turn.text,artifacts,toolsUsed,provider:route.id,model:route.model,steps:maxSteps}}catch(e){if(signal?.aborted)throw e}}
 throw new ProviderError(502,'provider_unavailable','Tool providers unavailable.');
}
