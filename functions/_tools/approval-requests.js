// Pending exact-action approval requests. UI approves requestId only;
// server loads exact tool/args and issues single-use grant.
import{issueApprovalGrant,createKvApprovalStore}from'./approval.js';
const key=id=>`approval-request:${id}`;
const id=()=>crypto.randomUUID();
export async function createApprovalRequest(kv,{userId,tool,args,summary,taskId=null,ttlMs=900000}){if(!kv)throw new Error('approval storage unavailable');const rec={id:id(),userId,tool,args,summary:String(summary||tool).slice(0,1000),taskId,status:'pending',createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+ttlMs).toISOString()};await kv.put(key(rec.id),JSON.stringify(rec),{expirationTtl:Math.ceil(ttlMs/1000)+60});return publicApprovalRequest(rec)}
export function publicApprovalRequest(r){return r?{id:r.id,tool:r.tool,args:r.args,summary:r.summary,taskId:r.taskId,status:r.status,expiresAt:r.expiresAt}:null}
export async function getApprovalRequest(kv,requestId,userId){const raw=await kv?.get(key(requestId));if(!raw)return null;const r=typeof raw==='string'?JSON.parse(raw):raw;return r.userId===userId?r:null}
export async function decideApprovalRequest(kv,{requestId,userId,decision}){const r=await getApprovalRequest(kv,requestId,userId);if(!r)return{ok:false,code:'not_found'};if(r.status!=='pending')return{ok:false,code:'already_decided'};if(Date.parse(r.expiresAt)<=Date.now())return{ok:false,code:'expired'};if(decision==='reject'){r.status='rejected';await kv.put(key(r.id),JSON.stringify(r),{expirationTtl:3600});return{ok:true,status:'rejected',request:publicApprovalRequest(r)}}
 const grant=await issueApprovalGrant(createKvApprovalStore(kv),{userId,tool:r.tool,args:r.args,source:'approval_ui'});r.status='approved';r.grantId=grant.grantId;await kv.put(key(r.id),JSON.stringify(r),{expirationTtl:3600});
 // Nonce stays server-side in a short-lived execution envelope, never returned to UI/model.
 const envelope=JSON.stringify({grantId:grant.grantId,nonce:grant.nonce,userId,tool:r.tool,args:r.args,taskId:r.taskId});await kv.put(`approval-execution:${r.id}`,envelope,{expirationTtl:900});if(r.taskId)await kv.put(`approval-execution-task:${r.taskId}`,envelope,{expirationTtl:900});
 return{ok:true,status:'approved',request:publicApprovalRequest(r),grantId:grant.grantId,expiresAt:grant.expiresAt}}
export async function loadApprovalExecution(kv,requestId,userId){const raw=await kv?.get(`approval-execution:${requestId}`);if(!raw)return null;const e=typeof raw==='string'?JSON.parse(raw):raw;return e.userId===userId?{...e,store:createKvApprovalStore(kv)}:null}

export async function loadTaskApprovalExecution(kv,taskId,userId){const raw=await kv?.get(`approval-execution-task:${taskId}`);if(!raw)return null;const e=typeof raw==='string'?JSON.parse(raw):raw;return e.userId===userId?{userId:e.userId,grantId:e.grantId,nonce:e.nonce,store:createKvApprovalStore(kv)}:null}
