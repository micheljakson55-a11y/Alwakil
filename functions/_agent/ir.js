// Provider-neutral agent IR. Gemini/OpenAI shapes stay at adapters.
export const IR_VERSION=1;
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v)?v:{};
export function normalizeToolCall(c,i=0){return{id:String(c?.id||`call-${i+1}`),name:String(c?.name||''),args:obj(c?.args??c?.arguments),...(c?.argsError?{argsError:String(c.argsError)}:{})}};
export function normalizeTurn(t={}){return{version:IR_VERSION,text:String(t.text||''),toolCalls:(t.toolCalls||t.functionCalls||[]).map(normalizeToolCall),usage:t.usage||null,finishReason:t.finishReason||null,providerState:t.providerState??t.modelContent??null}}
export function geminiDeclarationsToOpenAi(decls=[]){return decls.map(d=>({type:'function',function:{name:d.name,description:d.description||'',parameters:d.parameters||{type:'object',properties:{}}}}))}
export function parseOpenAiToolTurn(json){const m=json?.choices?.[0]?.message||{};// Unparseable arguments (often cut off by max_tokens) are flagged, not
// silently turned into {}: the engine answers the model with an
// invalid_args error so it can resend the call (reliability pass).
const calls=(m.tool_calls||[]).map((c,i)=>{let args={};let argsError=null;const raw=c.function?.arguments;if(raw&&typeof raw==='object'){args=raw}else{try{args=JSON.parse(raw||'{}');if(!args||typeof args!=='object'||Array.isArray(args)){args={};argsError='not_an_object'}}catch{argsError='invalid_json'}}return normalizeToolCall({id:c.id,name:c.function?.name,args,argsError},i)});const u=json?.usage;return normalizeTurn({text:typeof m.content==='string'?m.content:'',toolCalls:calls,finishReason:json?.choices?.[0]?.finish_reason||null,usage:u?{inputTokens:u.prompt_tokens||0,outputTokens:u.completion_tokens||0,totalTokens:u.total_tokens||0}:null,providerState:{assistantMessage:m}})}
export function openAiMessages({systemPrompt,messages=[]}={}){return[...(systemPrompt?[{role:'system',content:systemPrompt}]:[]),...messages.filter(m=>['user','assistant','system'].includes(m.role)).map(m=>({role:m.role,content:String(m.content||'')}))]}
export function openAiToolResult(call,result){return{role:'tool',tool_call_id:call.id,name:call.name,content:typeof result==='string'?result:JSON.stringify(result)}}
export function validateIrTurn(t){return Boolean(t&&t.version===IR_VERSION&&Array.isArray(t.toolCalls)&&t.toolCalls.every(c=>c.id&&/^[a-z][a-z0-9_]{0,63}$/.test(c.name)&&c.args&&typeof c.args==='object'))}
