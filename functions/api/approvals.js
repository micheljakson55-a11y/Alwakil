// Exact-action approvals: signed session identity only; client sends requestId+decision.
import{errorResponse,jsonResponse,readJsonBody,routePrelude}from'../_db.js';
import{storageGate,withApiLog}from'../_security/gate.js';
import{decideApprovalRequest,getApprovalRequest,publicApprovalRequest}from'../_tools/approval-requests.js';
export const onRequest=withApiLog('approvals',handle);
async function handle({request,env},meta={}){const pre=routePrelude(request,env,{methods:['GET','POST'],bucket:'approvals'});if(pre)return pre;const gate=await storageGate(request,env);if(gate.error)return gate.error;const userId=gate.session?.gid;if(!userId)return errorResponse(401,'session_required','Sign in session required.');meta.session=true;
 if(request.method==='GET'){const id=new URL(request.url).searchParams.get('id');const r=id?await getApprovalRequest(env.FATEEN_KV,id,userId):null;return r?jsonResponse({request:publicApprovalRequest(r)}):errorResponse(404,'not_found','Approval request not found.')}
 const body=await readJsonBody(request);if(!['approve','reject'].includes(body.decision)||typeof body.requestId!=='string')return errorResponse(400,'invalid_request','requestId and decision required.');
 const result=await decideApprovalRequest(env.FATEEN_KV,{requestId:body.requestId,userId,decision:body.decision});
 if(!result.ok)return errorResponse(result.code==='not_found'?404:409,result.code,'Approval could not be decided.');
 // Wake associated background task; grant nonce remains server-side.
 if(result.status==='approved'&&result.request.taskId){try{await env.TASK_QUEUE?.send({taskId:result.request.taskId,guestId:userId,approvalRequestId:result.request.id})}catch{}}
 return jsonResponse(result)}
