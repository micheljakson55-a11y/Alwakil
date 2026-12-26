// Memory substrate: D1 when bound (transactional), KV fallback otherwise.
export const MEMORY_D1_SCHEMA=`CREATE TABLE IF NOT EXISTS fteen_memories(id TEXT NOT NULL,user_id TEXT NOT NULL,text TEXT NOT NULL,key TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(user_id,id));CREATE INDEX IF NOT EXISTS idx_fteen_memories_user ON fteen_memories(user_id,updated_at DESC);`;
export function memorySubstrate(env){return env?.FTEEN_DB?.prepare?'d1':env?.FATEEN_KV?'kv':'none'}
export async function d1ListMemories(env,user,limit=200){if(memorySubstrate(env)!=='d1')return null;const r=await env.FTEEN_DB.prepare('SELECT id,text,key,created_at,updated_at FROM fteen_memories WHERE user_id=? ORDER BY updated_at DESC LIMIT ?').bind(user,Math.min(200,limit)).all();return(r.results||[]).map(x=>({id:x.id,text:x.text,key:x.key,createdAt:x.created_at,updatedAt:x.updated_at}))}
export async function d1PutMemory(env,user,m){if(memorySubstrate(env)!=='d1')return false;await env.FTEEN_DB.prepare('INSERT INTO fteen_memories(id,user_id,text,key,created_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,id) DO UPDATE SET text=excluded.text,key=excluded.key,updated_at=excluded.updated_at').bind(m.id,user,m.text,m.key||null,m.createdAt,m.updatedAt).run();return true}
export function memoriesToMarkdown(memories=[]){return`# ذاكرة فطين\n\n${memories.map(m=>`- ${String(m.text||'').replace(/\n/g,' ')}`).join('\n')}\n`}
// Explicit remember requests flush as NORMALIZED facts (Hark #72),
// never the raw «تذكر أن…» instruction; deduped against existing.
import{parseRememberRequest}from'./_agent/memory-fallback.js';
export function memoryFlushCandidates(messages=[],existing=[]){const known=new Set(existing.map(m=>String(m.text).trim()));const out=[];for(const m of messages){if(m.role!=='user')continue;const parsed=parseRememberRequest(m.content);if(!parsed)continue;for(const f of parsed.facts){if(!known.has(f.text)&&!out.includes(f.text))out.push(f.text)}}return out.slice(0,5)}
