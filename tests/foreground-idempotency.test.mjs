import test from "node:test"; import assert from "node:assert/strict";
import { handleForegroundIdempotent } from "../functions/_security/foreground-idempotency.js";
import { newSessionPayload, signSessionToken, SESSION_COOKIE } from "../functions/_security/session.js";
function kv(){const m=new Map();return{m,async get(k){return m.get(k)??null},async put(k,v){m.set(k,v)}}}
async function req(env,gid="guest-11111111-2222-4333-8444-555555555555",key="req-12345678"){
 const tok=await signSessionToken(env.SESSION_SECRET,newSessionPayload(Date.now(),{gid}));
 return new Request("https://alwakil.pages.dev/api/chat",{method:"POST",headers:{"content-type":"application/json",origin:"https://alwakil.pages.dev","idempotency-key":key,cookie:`${SESSION_COOKIE}=${tok}`},body:"{}"});
}
test("foreground replay scoped, execute once",async()=>{
 const env={SESSION_SECRET:"s".repeat(32),FATEEN_KV:kv()}; let n=0;
 const exec=async()=>{n++;return Response.json({text:"ok"})};
 let r=await handleForegroundIdempotent({request:await req(env),env,execute:exec}); assert.equal(r.status,200);
 r=await handleForegroundIdempotent({request:await req(env),env,execute:exec}); assert.equal((await r.json()).text,"ok"); assert.equal(n,1);
 r=await handleForegroundIdempotent({request:await req(env,"guest-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"),env,execute:exec}); assert.equal(n,2);
});
test("no header no dedupe claim, execute each time",async()=>{
 const env={SESSION_SECRET:"s".repeat(32),FATEEN_KV:kv()}; let n=0;
 const request=new Request("https://alwakil.pages.dev/api/chat",{method:"POST",headers:{"content-type":"application/json"},body:"{}"});
 await handleForegroundIdempotent({request,env,execute:async()=>{n++;return Response.json({})}});
 await handleForegroundIdempotent({request,env,execute:async()=>{n++;return Response.json({})}});
 assert.equal(n,2);
});
test("retryable released and unknown not repeated",async()=>{
 const env={SESSION_SECRET:"s".repeat(32),FATEEN_KV:kv()}; let n=0;
 let r=await handleForegroundIdempotent({request:await req(env),env,execute:async()=>{n++;return Response.json({error:{code:"rate_limited",retryable:true}},{status:429})}});
 assert.equal(r.status,429);
 r=await handleForegroundIdempotent({request:await req(env),env,execute:async()=>{n++;throw new Error("boom")}});
 assert.equal(r.status,503); assert.equal(n,2);
 r=await handleForegroundIdempotent({request:await req(env),env,execute:async()=>{n++;return Response.json({text:"x"})}});
 assert.equal(r.status,503); assert.equal(n,2);
});
