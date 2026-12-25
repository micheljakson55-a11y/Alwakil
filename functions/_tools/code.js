// Secure code execution via external sandboxes: Wandbox primary
// (verified live; Judge0 CE public instance returned 502), Judge0
// fallback. Code never runs in Workers/app server and no env/secrets
// are sent. Judge0 gets explicit network-off/cpu/memory caps; Wandbox
// enforces its own sandbox CPU/memory limits (no per-request knobs),
// so we additionally cap input/output sizes and wall time client-side
// and never claim limits the provider did not confirm.
//
// Persistent project store (Phase A Step 3): when ctx carries a
// trusted projectContext (Step 2: background {ownerId, taskId, stepId,
// scopeKey, mode} or foreground {ownerId, mode}) AND env.FATEEN_KV is
// bound, projects persist in KV under project:{owner}:{projectId}
// with a sealed backup, per-file SHA-256/byte counts, a best-effort
// writer lease, version/fence commit checks, an operation state
// machine (reserved -> running -> completed | failed |
// recoverable_unknown), per-scope (8) + project-lifetime (40)
// execution counters, and task/foreground active-project recovery.
// Without KV or without a trusted context the store is the original
// per-run in-memory map and every result discloses persisted:false —
// never a silent claim of durability. Secret-shaped file content is
// rejected 422 before any write (no partial state), in both modes.
import { ToolError } from "./errors.js";
import { storeFile } from "./file-store.js";
import { normalizeProjectContext } from "../_security/project-context.js";
import {
  PROJECT_LIMITS, kvBinding, containsSecretShapedContent, redactSecrets,
  sha256Hex, canonicalJson, loadProjectRecord, commitProjectRecord,
  acquireProjectLease, releaseProjectLease, registerTaskProjectAssociation,
  loadTaskProjectAssociation, setActiveProject, loadActiveProject,
  reserveExecutionScope,
} from "../_db.js";

export { PROJECT_LIMITS };
export const JUDGE0_BASE = "https://ce.judge0.com";
export const WANDBOX_BASE = "https://wandbox.org";
export const CODE_LANGUAGES = {
  python: { judge0Id: 100, wandboxCompiler: "cpython-3.12.16", label: "Python 3.12.16 (Wandbox) / 3.12.5 (Judge0)", entry: "main.py", exts: [".py"] },
  javascript: { judge0Id: 102, wandboxCompiler: "nodejs-20.17.0", label: "Node.js 20.17.0 (Wandbox) / 22.08.0 (Judge0)", entry: "main.js", exts: [".js", ".mjs", ".cjs"] },
  html: { judge0Id: null, wandboxCompiler: null, label: "HTML/CSS/JS (browser artifact, not server-executed)", entry: "index.html", exts: [".html", ".htm", ".css", ".js"] },
};
const MAX_FILES = PROJECT_LIMITS.maxFiles;
const MAX_FILE_CHARS = PROJECT_LIMITS.maxFileChars;
const MAX_PROJECT_CHARS = PROJECT_LIMITS.maxProjectChars;
const MAX_EXECUTIONS_PER_TASK = PROJECT_LIMITS.maxExecutionsPerScope;
const MAX_EXECUTIONS_LIFETIME = PROJECT_LIMITS.maxExecutionsLifetime;
const OP_STALE_MS = 60_000; // reserved/running older than this = crashed attempt
const LIMITS = { cpu_time_limit: 2, cpu_extra_time: 0.5, wall_time_limit: 5, memory_limit: 131072, stack_limit: 65536, max_processes_and_or_threads: 30, max_file_size: 1024, enable_network: false };

export function createProjectStore() {
  return { projects: new Map(), executions: 0, lastProjectId: null };
}
function store(ctx) {
  if (!ctx.projectStore) ctx.projectStore = createProjectStore();
  return ctx.projectStore;
}
function bad(msg) { return new ToolError(400, "invalid_args", msg); }
function notFound() {
  // One generic shape for missing, malformed, and another owner's id:
  // existence across owners is never disclosed.
  return new ToolError(404, "project_not_found",
    "Project not found. Call create_project first, or pass a projectId from this task/owner.");
}
function secretError(what) {
  return new ToolError(422, "secret_detected",
    `${what} looks like it contains a credential (API key, token, password or private key). ` +
    "Secret-shaped content is never stored or sent to a sandbox; read secrets from environment variables instead. Nothing was written.");
}
function mapDbError(e) {
  if (e instanceof ToolError) return e;
  if (e && typeof e.status === "number" && typeof e.code === "string") {
    return new ToolError(e.status, e.code, e.message, { retryable: e.retryable === true });
  }
  return e;
}
async function dbCall(fn) {
  try { return await fn(); } catch (e) { throw mapDbError(e); }
}
const nowIso = () => new Date().toISOString();
const newToken = () => globalThis.crypto?.randomUUID?.() ||
  `tok-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
const enc = new TextEncoder();
const byteLen = (s) => enc.encode(s).length;

function cleanPath(p) {
  p = String(p ?? "").trim().replace(/\\/g, "/");
  if (!p || p.length > 120 || p.startsWith("/") || p.endsWith("/") || p.includes("\0") ||
      !/^[A-Za-z0-9._/-]+$/.test(p) ||
      p.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw bad("path must be a safe relative project path.");
  }
  return p;
}

// Trusted context + KV decides persistence. Anything else is the
// in-memory fallback with the reason disclosed in results.
function persistence(ctx) {
  const pc = normalizeProjectContext(ctx.projectContext);
  const kv = kvBinding(ctx.env);
  if (pc && kv) {
    return { persisted: true, ownerId: pc.ownerId, mode: pc.mode,
      taskId: pc.taskId || null, stepId: pc.stepId || null, scopeKey: pc.scopeKey || null };
  }
  return { persisted: false, ownerId: pc?.ownerId || null, mode: pc?.mode || null,
    taskId: pc?.taskId || null, stepId: pc?.stepId || null, scopeKey: pc?.scopeKey || null,
    reason: !pc ? "no trusted project context" : "FATEEN_KV is not configured" };
}
function persistedNote(pers) {
  return pers.persisted
    ? "Project persisted in KV for this owner; it can be recovered by projectId or as the active project."
    : `Project is in-memory only (${pers.reason}); it will not survive this run. export_project for a downloadable artifact.`;
}

// Operation identity: a server-provided opId is used verbatim; a
// server-provided invocation id is combined with kind+fingerprint;
// otherwise the id is deterministic from owner/scope/kind/fingerprint
// so an exact retry dedupes instead of double-applying. Model args
// have no path to any of these (schemas are additionalProperties:false).
const OP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
function providedIds(ctx) {
  const pick = (...vals) => vals.find((v) => typeof v === "string" && OP_ID_RE.test(v)) || null;
  return {
    opId: pick(ctx.opId, ctx.operationId, ctx.projectContext?.opId, ctx.projectContext?.operationId),
    invocationId: pick(ctx.invocationId, ctx.toolInvocationId,
      ctx.projectContext?.invocationId, ctx.projectContext?.toolInvocationId),
  };
}
async function fingerprintOf(kind, data) {
  return sha256Hex(canonicalJson({ kind, ...data }));
}
async function deriveOpId(ctx, pers, kind, fingerprint, projectId) {
  const { opId, invocationId } = providedIds(ctx);
  if (opId) return { opId, provided: true };
  const seed = invocationId
    ? ["invocation", invocationId, kind, fingerprint]
    : [pers.ownerId || "memory", pers.mode || "memory",
       pers.scopeKey || pers.taskId || "foreground", kind, projectId || "", fingerprint];
  return { opId: `op-${(await sha256Hex(seed.join("\n"))).slice(0, 32)}`, provided: false };
}

// ------------------------------------------------------------ project shape
function newProject({ id, ownerId, name, language }) {
  const ts = nowIso();
  return { id, ownerId: ownerId || null, name, language, version: 1, fence: 0,
    files: new Map(), history: [], operations: {}, executionsLifetime: 0,
    createdAt: ts, updatedAt: ts, recoveredFromBackup: false };
}
async function fileMeta(content) {
  return { sha256: await sha256Hex(content), sizeBytes: byteLen(content) };
}
async function contentHashOf(p) {
  const parts = [];
  for (const path of [...p.files.keys()].sort()) {
    parts.push(`${path}:${await sha256Hex(p.files.get(path))}`);
  }
  return sha256Hex(parts.join("\n"));
}
function pruneOperations(operations, keepMax = 50) {
  const entries = Object.entries(operations);
  if (entries.length <= keepMax) return operations;
  const keep = new Set(entries
    .filter(([, op]) => ["reserved", "running", "recoverable_unknown"].includes(op.state))
    .map(([id]) => id));
  for (const [id] of entries.sort((a, b) =>
      String(b[1].updatedAt).localeCompare(String(a[1].updatedAt)))) {
    if (keep.size >= keepMax) break;
    keep.add(id);
  }
  return Object.fromEntries(entries.filter(([id]) => keep.has(id)));
}
async function serializeProject(p, fence, fenceToken) {
  const files = [];
  for (const [path, content] of p.files) {
    files.push({ path, content, ...(await fileMeta(content)) });
  }
  const record = { schemaVersion: 1, id: p.id, ownerId: p.ownerId, name: p.name,
    language: p.language, version: p.version, fence, fenceToken,
    createdAt: p.createdAt, updatedAt: nowIso(), files,
    history: p.history.slice(-10), operations: pruneOperations(p.operations),
    executionsLifetime: p.executionsLifetime };
  // Serialized-cap backstop: files alone are limit-checked before any
  // write, so only accumulated history/operation results can push a
  // later commit over the cap. Trim oldest bookkeeping (never files,
  // never non-terminal ops) instead of failing a completed operation.
  const size = () => byteLen(JSON.stringify(record));
  if (size() > PROJECT_LIMITS.maxSerializedBytes) {
    record.history = record.history.slice(-3);
    record.operations = pruneOperations(record.operations, 15);
  }
  if (size() > PROJECT_LIMITS.maxSerializedBytes) {
    record.history = record.history.slice(-1);
    record.operations = pruneOperations(record.operations, 8);
    for (const op of Object.values(record.operations)) {
      if (op.result) {
        for (const k of ["stdout", "stderr", "compileOutput", "message"]) {
          if (typeof op.result[k] === "string") op.result[k] = op.result[k].slice(0, 1000);
        }
      }
    }
  }
  if (size() > PROJECT_LIMITS.maxSerializedBytes) {
    record.history = [];
    record.operations = pruneOperations(record.operations, 3);
  }
  return record;
}
// Strict record validation incl. exact per-file sha/bytes and limits;
// any mismatch makes the record corrupt (backup is then tried).
async function deserializeProject(record) {
  const fail = () => { throw new Error("invalid project record"); };
  if (!record || record.schemaVersion !== 1 || typeof record.id !== "string" ||
      typeof record.ownerId !== "string" || typeof record.name !== "string" ||
      !CODE_LANGUAGES[record.language] ||
      !Number.isInteger(record.version) || record.version < 1 ||
      !Number.isInteger(record.fence) || record.fence < 1 ||
      !Array.isArray(record.files) || record.files.length > MAX_FILES ||
      !Array.isArray(record.history) ||
      !record.operations || typeof record.operations !== "object" ||
      Array.isArray(record.operations) ||
      !Number.isInteger(record.executionsLifetime) || record.executionsLifetime < 0) fail();
  const files = new Map();
  let total = 0;
  for (const f of record.files) {
    if (!f || typeof f.content !== "string" || f.content.length > MAX_FILE_CHARS) fail();
    const path = cleanPath(f.path);
    if (files.has(path)) fail();
    total += f.content.length;
    if (total > MAX_PROJECT_CHARS) fail();
    const meta = await fileMeta(f.content);
    if (f.sha256 !== meta.sha256 || f.sizeBytes !== meta.sizeBytes) fail();
    files.set(path, f.content);
  }
  return { id: record.id, ownerId: record.ownerId, name: record.name,
    language: record.language, version: record.version, fence: record.fence,
    files, history: record.history.slice(-10),
    operations: record.operations, executionsLifetime: record.executionsLifetime,
    createdAt: record.createdAt || nowIso(), updatedAt: record.updatedAt || nowIso(),
    recoveredFromBackup: false };
}
async function summary(p, pers) {
  const files = [];
  for (const [path, content] of p.files) {
    files.push({ path, ...(await fileMeta(content)) });
  }
  return { projectId: p.id, name: p.name, language: p.language, version: p.version,
    fence: p.fence, persisted: pers.persisted,
    ...(p.recoveredFromBackup ? { recoveredFromBackup: true } : {}),
    files, executions: p.history.length,
    executionsLifetime: p.executionsLifetime,
    lastStatus: p.history.at(-1)?.status || null };
}
function cacheProject(ctx, p) {
  const s = store(ctx);
  s.projects.set(p.id, p);
  s.lastProjectId = p.id;
}

// Commit the in-memory project object. Persisted: fence+1 with a fresh
// fence token, expected-fence check + backup + verify in _db.js.
// In-memory: fence+1 only. On failure p.fence is unchanged and the
// caller must reload rather than trust its mutated copy.
async function commitProject(ctx, pers, p, { create = false } = {}) {
  const nextFence = p.fence + 1;
  if (!pers.persisted) { p.fence = nextFence; p.updatedAt = nowIso(); return; }
  const record = await serializeProject(p, nextFence, newToken());
  await dbCall(() => commitProjectRecord(ctx.env, pers.ownerId, record,
    { expectedFence: create ? null : p.fence }));
  p.fence = nextFence;
  p.updatedAt = record.updatedAt;
}
async function loadPersisted(ctx, pers, projectId) {
  const loaded = await dbCall(() => loadProjectRecord(ctx.env, pers.ownerId, projectId,
    { validate: async (r) => { await deserializeProject(r); return true; } }));
  if (!loaded) return null;
  const p = await deserializeProject(loaded.record);
  p.recoveredFromBackup = loaded.recoveredFromBackup === true;
  cacheProject(ctx, p);
  return p;
}
// Resolve which project a tool call means: explicit id, else the
// task association (background) / active pointer (foreground) /
// in-memory last project. Cross-owner ids resolve to not-found
// because the owner is part of the KV key.
async function resolveProjectId(ctx, pers, explicit) {
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    if (typeof explicit !== "string" || explicit.length > 80 || /[:/\0]/.test(explicit)) {
      throw notFound();
    }
    return explicit;
  }
  if (pers.persisted && pers.mode === "background" && pers.taskId) {
    const assoc = await dbCall(() =>
      loadTaskProjectAssociation(ctx.env, pers.ownerId, pers.taskId));
    if (assoc?.activeProjectId) return assoc.activeProjectId;
  }
  if (pers.persisted && pers.mode === "foreground") {
    const active = await dbCall(() => loadActiveProject(ctx.env, pers.ownerId));
    if (active) return active;
  }
  return store(ctx).lastProjectId || null;
}
async function loadProject(ctx, pers, explicit) {
  const id = await resolveProjectId(ctx, pers, explicit);
  if (!id) throw notFound();
  if (pers.persisted) {
    const p = await loadPersisted(ctx, pers, id);
    if (!p) throw notFound();
    return p;
  }
  const p = store(ctx).projects.get(id);
  if (!p) throw notFound();
  return p;
}
// Writer lease around a mutation (persisted only). The lease holder
// is the operation; mode/task/step are recorded for diagnosis.
async function withLease(ctx, pers, projectId, opId, fn) {
  if (!pers.persisted) return fn();
  const lease = await dbCall(() => acquireProjectLease(ctx.env, pers.ownerId, projectId,
    { opId, mode: pers.mode, taskId: pers.taskId, stepId: pers.stepId }));
  try {
    return await fn();
  } finally {
    await releaseProjectLease(ctx.env, pers.ownerId, projectId, lease);
  }
}
// After a successful mutation, point recovery (task association /
// foreground active) at this project. Create treats failure as
// no-success; later mutations disclose but do not un-happen.
async function registerActive(ctx, pers, p, { strict = false } = {}) {
  if (!pers.persisted) { cacheProject(ctx, p); return { registered: false }; }
  try {
    if (pers.mode === "background" && pers.taskId) {
      await registerTaskProjectAssociation(ctx.env, pers.ownerId, pers.taskId, p.id);
    } else {
      await setActiveProject(ctx.env, pers.ownerId, p.id);
    }
    cacheProject(ctx, p);
    return { registered: true, activeProjectId: p.id };
  } catch (e) {
    if (strict) throw mapDbError(e);
    return { registered: false, activeProjectId: p.id,
      warning: "Project saved, but updating the active-project recovery pointer failed." };
  }
}

// -------------------------------------------------------- operation machine
function setOp(p, opId, patch) {
  const prev = p.operations[opId] || {};
  p.operations[opId] = { ...prev, id: opId, ...patch, updatedAt: nowIso() };
  return p.operations[opId];
}
function opView(op, extra = {}) {
  return op ? { id: op.id, kind: op.kind, state: op.state, ...extra } : null;
}
function opIsStale(op) {
  const t = Date.parse(op?.updatedAt || "");
  return !Number.isFinite(t) || Date.now() - t > OP_STALE_MS;
}
function findOpByFingerprint(p, fingerprint) {
  return Object.values(p.operations)
    .filter((op) => op.fingerprint === fingerprint)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0] || null;
}
function checkOpFingerprint(op, fingerprint) {
  if (op && op.fingerprint !== fingerprint) {
    throw new ToolError(409, "operation_conflict",
      "This operation id was already used for a different operation. Use a new invocation/operation id.");
  }
}
function storedOpError(op) {
  const e = op?.error || {};
  return new ToolError(e.status || 409, e.code || "operation_failed",
    e.message || "This operation already failed; use a new invocation to retry.",
    { retryable: e.retryable === true });
}
const capStored = (v) => {
  const s = redactSecrets(String(v ?? ""));
  return s.length > 4000 ? `${s.slice(0, 4000)}\n[truncated in stored history]` : s;
};
function storedExecution(result) {
  const out = { ...result };
  for (const k of ["stdout", "stderr", "compileOutput", "message"]) {
    if (typeof out[k] === "string") out[k] = capStored(out[k]);
  }
  return out;
}

// Minimal ZIP (STORE) writer for export + Judge0 additional_files.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(bytes) { let c = 0xffffffff; for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
export function zipStore(files) {
  const chunks = [], central = []; let offset = 0;
  for (const [name, content] of files) {
    const nameB = enc.encode(name), data = typeof content === "string" ? enc.encode(content) : content, crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);
    local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    local.setUint16(26, nameB.length, true);
    chunks.push(new Uint8Array(local.buffer), nameB, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(8, 0x0800, true);
    cen.setUint32(16, crc, true); cen.setUint32(20, data.length, true); cen.setUint32(24, data.length, true);
    cen.setUint16(28, nameB.length, true); cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameB);
    offset += 30 + nameB.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true); end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0)); let pos = 0;
  for (const c of all) { out.set(c, pos); pos += c.length; }
  return out;
}
export function bytesToBase64(bytes) {
  let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function judge0(ctx, path, init = {}) {
  const fetchImpl = ctx.fetchImpl || fetch;
  const base = String(ctx.env?.JUDGE0_BASE_URL || JUDGE0_BASE).replace(/\/$/, "");
  let res;
  try {
    res = await fetchImpl(`${base}${path}`, { ...init, signal: ctx.signal,
      headers: { "content-type": "application/json", ...(ctx.env?.JUDGE0_API_KEY ? { "X-Auth-Token": ctx.env.JUDGE0_API_KEY } : {}) } });
  } catch (e) {
    if (ctx.signal?.aborted) throw e;
    throw new ToolError(502, "code_provider_unreachable", "Judge0 sandbox is unreachable. Do not claim the code ran.");
  }
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = null; }
  if (!res.ok || !data) {
    const quota = res.status === 429;
    throw new ToolError(quota ? 429 : 502, quota ? "code_quota_exhausted" : "code_provider_error",
      `Judge0 sandbox returned HTTP ${res.status}. Do not claim the code ran; ${quota ? "quota/rate limit, do not retry repeatedly" : "provider may be down, retry later"}.`);
  }
  return data;
}

export async function runJudge0(ctx, { language, source, stdin = "", additionalFiles = null }) {
  const spec = CODE_LANGUAGES[language];
  if (!spec?.judge0Id) throw bad(`language ${language} is not server-executable.`);
  const body = { language_id: spec.judge0Id, source_code: source, stdin: String(stdin).slice(0, 10000), ...LIMITS,
    ...(additionalFiles ? { additional_files: bytesToBase64(zipStore(additionalFiles)) } : {}) };
  const created = await judge0(ctx, "/submissions?base64_encoded=false", { method: "POST", body: JSON.stringify(body) });
  if (!created.token) throw new ToolError(502, "code_provider_error", "Judge0 returned no submission token.");
  const deadline = Date.now() + 30_000;
  for (;;) {
    const r = await judge0(ctx, `/submissions/${encodeURIComponent(created.token)}?base64_encoded=false`);
    const id = r.status?.id;
    if (id > 2) {
      const cap = (v) => String(v || "").slice(0, 12000);
      return { token: created.token, status: r.status?.description || String(id), statusId: id,
        stdout: cap(r.stdout), stderr: cap(r.stderr), compileOutput: cap(r.compile_output),
        message: cap(r.message), exitCode: r.exit_code ?? null, timeSec: r.time ?? null, memoryKb: r.memory ?? null,
        ok: id === 3 };
    }
    if (Date.now() > deadline) throw new ToolError(504, "code_execution_timeout", "Judge0 execution timed out waiting for result.");
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 700);
      ctx.signal?.addEventListener?.("abort", () => { clearTimeout(t); reject(ctx.signal.reason); }, { once: true });
    });
  }
}

const capOut = (v) => String(v ?? "").slice(0, 12000);

export async function runWandbox(ctx, { language, source, stdin = "", additionalFiles = null }) {
  const spec = CODE_LANGUAGES[language];
  if (!spec?.wandboxCompiler) throw bad(`language ${language} is not server-executable.`);
  const fetchImpl = ctx.fetchImpl || fetch;
  const base = String(ctx.env?.WANDBOX_BASE_URL || WANDBOX_BASE).replace(/\/$/, "");
  const body = {
    compiler: spec.wandboxCompiler,
    code: source,
    stdin: String(stdin ?? "").slice(0, 10000),
    // Multi-file: Wandbox `codes` places extra files alongside the
    // entry source, so imports/requires of sibling modules work.
    ...(additionalFiles?.length
      ? { codes: additionalFiles.map(([file, code]) => ({ file, code })) }
      : {}),
    save: false,
  };
  // Client-side wall cap: Wandbox has no per-request timeout knob and
  // an infinite loop can hang the response.
  const timeoutMs = Math.min(Math.max(Number(ctx.env?.WANDBOX_TIMEOUT_MS) || 25_000, 1_000), 60_000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("wandbox_timeout")), timeoutMs);
  const onAbort = () => ctrl.abort(ctx.signal?.reason);
  ctx.signal?.addEventListener?.("abort", onAbort, { once: true });
  let res;
  try {
    res = await fetchImpl(`${base}/api/compile.json`, {
      method: "POST", signal: ctrl.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    if (ctx.signal?.aborted) throw e;
    if (ctrl.signal.aborted) throw new ToolError(504, "code_execution_timeout",
      `Wandbox execution exceeded ${Math.round(timeoutMs / 1000)}s wall limit (possible infinite loop). Do not claim the code completed.`);
    throw new ToolError(502, "code_provider_unreachable", "Wandbox sandbox is unreachable. Do not claim the code ran.");
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener?.("abort", onAbort);
  }
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = null; }
  if (!res.ok || !data || data.status === undefined) {
    const quota = res.status === 429;
    throw new ToolError(quota ? 429 : 502, quota ? "code_quota_exhausted" : "code_provider_error",
      `Wandbox sandbox returned HTTP ${res.status}. Do not claim the code ran; ${quota ? "quota/rate limit, do not retry repeatedly" : "provider may be down"}.`);
  }
  const exitCode = Number.parseInt(data.status, 10);
  const signal = data.signal ? String(data.signal) : null;
  const ok = exitCode === 0 && !signal;
  return {
    provider: "Wandbox (wandbox.org)",
    compiler: spec.wandboxCompiler,
    status: ok ? "Accepted" : signal ? `Terminated (${signal})` : "Runtime Error",
    statusId: null,
    stdout: capOut(data.program_output),
    stderr: capOut(data.program_error),
    compileOutput: capOut(data.compiler_error || data.compiler_message),
    message: capOut(signal || ""),
    exitCode: Number.isNaN(exitCode) ? null : exitCode,
    timeSec: null, memoryKb: null, ok,
  };
}

// Provider order: Wandbox primary, Judge0 fallback on provider-level
// failure only (unreachable/5xx/quota). A real execution result —
// including a nonzero exit / traceback — is returned as-is and never
// re-run on the other provider. Execution timeout is also returned
// honestly without fallback (likely infinite loop; re-running would
// just burn the second provider). Env ALWAKIL_CODE_PROVIDER may force
// "wandbox" or "judge0".
//
// Public-sandbox gate (2026-12-25): wandbox.org and ce.judge0.com are
// free PUBLIC services run by third parties, so user code (and any
// data in it) leaves Fteen. They are used only when the owner opts in
// with CODE_SANDBOX_PUBLIC=1, and every result then carries a
// disclosure. A self-hosted/private endpoint (WANDBOX_BASE_URL or
// JUDGE0_BASE_URL pointing elsewhere) is always allowed. Otherwise
// execution is refused with a clear message and nothing is sent.
export const CODE_SANDBOX_DISCLOSURE =
  "Code ran on a free public third-party sandbox (wandbox.org / ce.judge0.com), not on Fteen servers. Do not put private data or secrets in code. " +
  "شُغّل الكود على بيئة تجريبية عامة لطرف ثالث (wandbox.org / ce.judge0.com) وليس على خوادم فطين؛ لا تضع بيانات خاصة أو أسرارًا في الكود.";

function isPublicSandboxBase(value, fallback) {
  const base = String(value || fallback).replace(/\/$/, "");
  return base === fallback;
}

export function allowedCodeProviders(env = {}) {
  const publicOk = String(env?.CODE_SANDBOX_PUBLIC || "").trim() === "1" ||
    String(env?.CODE_SANDBOX_PUBLIC || "").trim().toLowerCase() === "true";
  const forced = String(env?.ALWAKIL_CODE_PROVIDER || "").toLowerCase();
  const order = forced === "judge0" ? ["judge0"]
    : forced === "wandbox" ? ["wandbox"] : ["wandbox", "judge0"];
  const isPublic = {
    wandbox: isPublicSandboxBase(env?.WANDBOX_BASE_URL, WANDBOX_BASE),
    judge0: isPublicSandboxBase(env?.JUDGE0_BASE_URL, JUDGE0_BASE),
  };
  const providers = order.filter((name) => publicOk || !isPublic[name]);
  return { providers, publicUsed: providers.some((name) => isPublic[name]) };
}

export async function runCode(ctx, opts) {
  const { providers, publicUsed } = allowedCodeProviders(ctx.env);
  if (!providers.length) {
    throw new ToolError(403, "code_sandbox_disabled",
      "Code execution is turned off: the only configured sandboxes are free public third-party services (wandbox.org, ce.judge0.com) and the owner has not enabled them (CODE_SANDBOX_PUBLIC). Nothing was sent or run. " +
      "Tell the user plainly that running code is not available right now, give them the code to run themselves, and do not claim it ran. " +
      "(بالعربية: تشغيل الكود غير متاح حاليًا؛ لم يُرسل أو يُشغّل أي شيء.)");
  }
  let lastErr = null;
  for (const name of providers) {
    try {
      const r = name === "wandbox" ? await runWandbox(ctx, opts) : await runJudge0(ctx, opts);
      const out = name === "judge0" ? { provider: "Judge0 CE (ce.judge0.com)", ...r } : r;
      return publicUsed ? { ...out, sandboxDisclosure: CODE_SANDBOX_DISCLOSURE } : out;
    } catch (e) {
      if (ctx.signal?.aborted) throw e;
      if (!(e instanceof ToolError) || e.code === "invalid_args" || e.code === "code_execution_timeout") throw e;
      lastErr = e;
    }
  }
  throw new ToolError(lastErr?.status || 502, lastErr?.code || "code_provider_error",
    `All code sandbox providers failed (${providers.join(", ")}). Last error: ${lastErr?.message || "unknown"} Do not claim the code ran.`);
}

// Execute one project entry under the operation state machine.
// Counters: per-scope 8 (background scopeKey; in-memory per run) and
// project-lifetime 40, both reserved before the provider is called so
// a crash/retry of the same op never double-counts or double-runs.
// HTML is never server-executed and does not consume execution quota.
async function executeProject(ctx, pers, p, { entry, stdin, kind }) {
  const entryPath = cleanPath(entry || CODE_LANGUAGES[p.language].entry);
  const source = p.files.get(entryPath);
  if (source == null) throw bad(`Entry file ${entryPath} not found. Write it first.`);
  if (typeof stdin === "string" && stdin && containsSecretShapedContent(stdin)) {
    throw secretError("stdin");
  }
  for (const [path, content] of p.files) {
    if (containsSecretShapedContent(content)) throw secretError(`File ${path}`);
  }
  const contentHash = await contentHashOf(p);
  const fingerprint = await fingerprintOf(kind, {
    projectId: p.id, entry: entryPath, contentHash,
    stdinHash: await sha256Hex(String(stdin ?? "")),
  });
  let { opId, provided } = await deriveOpId(ctx, pers, kind, fingerprint, p.id);
  let op = p.operations[opId];
  checkOpFingerprint(op, fingerprint);
  if (!provided) {
    const prior = findOpByFingerprint(p, fingerprint);
    if (prior && ["failed", "recoverable_unknown"].includes(prior.state)) {
      // A fresh attempt after a definitive/unknown failure gets the
      // next deterministic attempt id; the old op stays as history.
      const attempts = Object.values(p.operations)
        .filter((o) => o.fingerprint === fingerprint).length;
      opId = `${opId}-a${attempts + 1}`;
      op = p.operations[opId];
      checkOpFingerprint(op, fingerprint);
    } else if (prior) {
      opId = prior.id; op = prior;
    }
  }
  if (op?.state === "completed") {
    return { execution: { ...op.result, deduplicated: true },
      operation: opView(op, { deduplicated: true }),
      executionCounters: op.counters || null };
  }
  if (op?.state === "failed") throw storedOpError(op);
  if (op && ["reserved", "running"].includes(op.state)) {
    if (!opIsStale(op)) {
      throw new ToolError(409, "operation_in_progress",
        "This execution operation is already reserved/running. Wait for it or check read_execution_output; do not start a duplicate.",
        { retryable: true });
    }
    // Crashed attempt: the provider may or may not have run it.
    setOp(p, opId, { state: "recoverable_unknown",
      error: { status: 409, code: "operation_recoverable_unknown",
        message: "A previous attempt of this execution was interrupted; whether the code ran is unknown. Inspect output, then retry as a new invocation if needed." } });
    p.version += 1;
    await commitProject(ctx, pers, p);
    throw storedOpError(p.operations[opId]);
  }
  if (op?.state === "recoverable_unknown") throw storedOpError(op);

  const isHtml = p.language === "html";
  let scopeCount = null;
  if (!isHtml) {
    if (p.executionsLifetime >= MAX_EXECUTIONS_LIFETIME) {
      throw new ToolError(429, "code_quota_exhausted",
        `Project lifetime execution limit reached (${MAX_EXECUTIONS_LIFETIME}). Export the project or create a new one; stop and report.`);
    }
    if (pers.persisted && pers.mode === "background" && pers.scopeKey) {
      const reserved = await dbCall(() =>
        reserveExecutionScope(ctx.env, pers.ownerId, pers.scopeKey, opId));
      scopeCount = reserved.count;
    } else if (!pers.persisted) {
      const s = store(ctx);
      if (s.executions >= MAX_EXECUTIONS_PER_TASK) {
        throw new ToolError(429, "code_quota_exhausted",
          `Execution limit for this task reached (${MAX_EXECUTIONS_PER_TASK}). Stop and report.`);
      }
      s.executions += 1;
      scopeCount = s.executions;
    }
    p.executionsLifetime += 1;
  }
  const counters = { scope: scopeCount,
    scopeCap: scopeCount === null ? null : MAX_EXECUTIONS_PER_TASK,
    lifetime: p.executionsLifetime, lifetimeCap: MAX_EXECUTIONS_LIFETIME };

  setOp(p, opId, { kind, state: "reserved", fingerprint, contentHash,
    createdAt: nowIso(), counters });
  await commitProject(ctx, pers, p);
  setOp(p, opId, { state: "running" });
  await commitProject(ctx, pers, p);

  let result;
  try {
    if (isHtml) {
      result = { kind, entry: entryPath, status: "not_server_executed",
        ok: /<html|<!doctype/i.test(source), stdout: "", stderr: "",
        note: "HTML/CSS/JS runs in the user's browser as a downloadable artifact; export_project to deliver it. Do not claim server execution." };
    } else {
      const others = [...p.files.entries()].filter(([path]) => path !== entryPath);
      const r = await runCode(ctx, { language: p.language, source, stdin,
        additionalFiles: others.length ? others : null });
      const isWandbox = r.provider?.startsWith("Wandbox");
      result = { kind, entry: entryPath,
        network: isWandbox ? "provider sandbox (Wandbox); no app secrets sent" : "disabled",
        limits: isWandbox
          ? { wall_time_limit_sec: 25, stdin_max_chars: 10000, output_max_chars: 12000,
              executions_per_scope: MAX_EXECUTIONS_PER_TASK,
              executions_lifetime: MAX_EXECUTIONS_LIFETIME,
              note: "CPU/memory enforced by Wandbox sandbox; no per-request knobs available." }
          : LIMITS,
        ...r,
        ...(others.length ? { additionalFiles: others.map(([path]) => path), note: isWandbox
          ? "Multi-file: entry source sent as code, other files via Wandbox codes[] alongside it; sibling imports/requires should resolve."
          : "Multi-file: entry source submitted with other files as additional_files; imports depend on Judge0 working directory layout." } : {}) };
    }
  } catch (e) {
    // Definitive non-execution (quota/validation) = failed; anything
    // where the sandbox may have run (timeout, unreachable, 5xx,
    // abort) = recoverable_unknown. Recorded before rethrowing.
    const definitive = e instanceof ToolError &&
      ["code_quota_exhausted", "invalid_args"].includes(e.code);
    const state = definitive ? "failed" : "recoverable_unknown";
    const errInfo = { status: e?.status || 502, code: e?.code || "code_provider_error",
      message: String(e?.message || e), retryable: e?.retryable === true };
    setOp(p, opId, { state, error: errInfo });
    p.history.push({ id: opId, kind, entry: entryPath, status: state, ok: false,
      stdout: "", stderr: capStored(errInfo.message), compileOutput: "",
      at: nowIso() });
    p.history = p.history.slice(-10);
    p.version += 1;
    try {
      await commitProject(ctx, pers, p);
    } catch {
      // The provider outcome is the primary fact; a failed bookkeeping
      // commit leaves the op "running", which stale-recovery will
      // surface as recoverable_unknown instead of a false success.
    }
    throw e;
  }

  const stored = storedExecution(result);
  setOp(p, opId, { state: "completed", result: stored,
    projectVersion: p.version + 1 });
  p.history.push({ id: opId, kind, entry: entryPath,
    provider: result.provider || null, status: result.status, ok: result.ok,
    exitCode: result.exitCode ?? null, stdout: capStored(result.stdout),
    stderr: capStored(result.stderr), compileOutput: capStored(result.compileOutput),
    at: nowIso() });
  p.history = p.history.slice(-10);
  p.version += 1;
  try {
    await commitProject(ctx, pers, p);
  } catch (e) {
    if (!pers.persisted || e?.code !== "project_version_conflict") throw e;
    // A concurrent writer committed while the sandbox ran (lease
    // expired). History/op completion is append-only, so merge it
    // onto the fresh record instead of losing a real execution.
    const fresh = await loadPersisted(ctx, pers, p.id);
    if (!fresh) throw e;
    if (!fresh.history.some((h) => h.id === opId)) {
      fresh.history.push(p.history.at(-1));
      fresh.history = fresh.history.slice(-10);
    }
    fresh.operations[opId] = p.operations[opId];
    fresh.executionsLifetime = Math.max(fresh.executionsLifetime, p.executionsLifetime);
    fresh.version += 1;
    await commitProject(ctx, pers, fresh);
    Object.assign(p, fresh);
    result = { ...result, persistenceMergedAfterConflict: true };
  }
  cacheProject(ctx, p);
  return { execution: result, operation: opView(p.operations[opId]),
    executionCounters: counters };
}

const base = (name, description, properties, required, handler) => ({
  name, description, risk: "execute",
  permission: { level: "code", requiresApproval: false },
  untrustedOutput: false,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
  isConfigured: (env) => env?.ALWAKIL_CODE_EXECUTION !== "false",
  validate: (a) => a, handler,
});
const projectId = { type: "string", maxLength: 80 };

export const codeTools = [
  base("create_project", "Create a code project (python, javascript, or html). Persisted for the owner when storage/context allow (result says persisted true/false); then write_code files, execute_code, run_tests, export_project. Retrying the same invocation returns the same project.",
    { name: { type: "string", minLength: 1, maxLength: 80 }, language: { type: "string", enum: Object.keys(CODE_LANGUAGES) } }, ["name", "language"],
    async (args, ctx) => {
      const pers = persistence(ctx);
      const name = String(args.name ?? "").trim();
      if (!name || name.length > 80) throw bad("name must be 1-80 characters.");
      if (!CODE_LANGUAGES[args.language]) throw bad(`language must be one of: ${Object.keys(CODE_LANGUAGES).join(", ")}.`);
      if (containsSecretShapedContent(name)) throw secretError("Project name");
      const fingerprint = await fingerprintOf("create_project",
        { name, language: args.language });
      const { opId, invocationId } = providedIds(ctx);
      // Deterministic id from a provided invocation/op; in background
      // the verified scope+fingerprint is the fallback seed so a step
      // retry recovers its project. Foreground without an invocation
      // id is an intentional new project (random id).
      const seed = opId ||
        (invocationId ? `${invocationId}\n${fingerprint}` : null) ||
        (pers.mode === "background" && pers.scopeKey ? `${pers.scopeKey}\n${fingerprint}` : null);
      const id = seed
        ? `proj-${(await sha256Hex([pers.ownerId || "memory", seed].join("\n"))).slice(0, 32)}`
        : (globalThis.crypto?.randomUUID?.() || `proj-${Date.now().toString(36)}`);
      const { opId: operationId } = await deriveOpId(ctx, pers, "create_project", fingerprint, id);

      return withLease(ctx, pers, id, operationId, async () => {
        let p = pers.persisted
          ? await loadPersisted(ctx, pers, id)
          : store(ctx).projects.get(id) || null;
        let deduplicated = false;
        if (p) {
          if (p.name !== name || p.language !== args.language) {
            throw new ToolError(409, "operation_conflict",
              "This invocation/operation id already created a different project. Use a new invocation to create another.");
          }
          deduplicated = true;
          const op = p.operations[operationId];
          checkOpFingerprint(op, fingerprint);
          if (!op || op.state !== "completed") {
            // Recovery: project commit exists but the op never
            // completed (crash / association failure). Finish it.
            setOp(p, operationId, { kind: "create_project", state: "running",
              fingerprint, createdAt: op?.createdAt || nowIso() });
            await commitProject(ctx, pers, p);
          }
        } else {
          p = newProject({ id, ownerId: pers.ownerId, name, language: args.language });
          setOp(p, operationId, { kind: "create_project", state: "reserved",
            fingerprint, createdAt: nowIso() });
          await commitProject(ctx, pers, p, { create: true });
          setOp(p, operationId, { state: "running" });
          await commitProject(ctx, pers, p);
        }
        // Association/active registration after project commit verify;
        // failure is retryable and reports NO success.
        const reg = await registerActive(ctx, pers, p, { strict: true });
        if (p.operations[operationId]?.state !== "completed") {
          setOp(p, operationId, { state: "completed", projectVersion: p.version });
          await commitProject(ctx, pers, p);
        }
        cacheProject(ctx, p);
        return { ...(await summary(p, pers)), activeProjectId: p.id,
          entry: CODE_LANGUAGES[p.language].entry,
          operation: opView(p.operations[operationId], { deduplicated }),
          ...(reg.registered ? { association: { activeProjectId: p.id } } : {}),
          note: persistedNote(pers) };
      });
    }),
  base("write_code", "Write/replace a file in the project (safe relative path, max 20 files, 50k chars/file, 150k total). Secret-shaped content is rejected 422 with nothing written. projectId may be omitted to use the active project.",
    { projectId, path: { type: "string", minLength: 1, maxLength: 120 }, content: { type: "string", maxLength: MAX_FILE_CHARS } }, ["path", "content"],
    async (args, ctx) => {
      const pers = persistence(ctx);
      const path = cleanPath(args.path);
      if (typeof args.content !== "string") throw bad("content must be a string.");
      if (args.content.length > MAX_FILE_CHARS) {
        throw bad(`File too large (max ${MAX_FILE_CHARS} characters).`);
      }
      if (containsSecretShapedContent(path) || containsSecretShapedContent(args.content)) {
        throw secretError(`File ${path}`);
      }
      const resolvedId = await resolveProjectId(ctx, pers, args.projectId);
      if (!resolvedId) throw notFound();
      const contentHash = await sha256Hex(args.content);
      const fingerprint = await fingerprintOf("write_code",
        { projectId: resolvedId, path, contentHash });
      let { opId, provided } = await deriveOpId(ctx, pers, "write_code", fingerprint, resolvedId);

      return withLease(ctx, pers, resolvedId, opId, async () => {
        const p = await loadProject(ctx, pers, resolvedId);
        let op = p.operations[opId];
        checkOpFingerprint(op, fingerprint);
        if (!op && !provided) {
          const prior = findOpByFingerprint(p, fingerprint);
          if (prior?.state === "completed" &&
              p.files.get(path) !== undefined &&
              (await sha256Hex(p.files.get(path))) === contentHash) {
            opId = prior.id; op = prior;
          } else if (prior && ["reserved", "running", "recoverable_unknown"].includes(prior.state)) {
            opId = prior.id; op = prior;
          }
        }
        if (op?.state === "completed") {
          const effectCurrent = p.files.get(path) !== undefined &&
            (await sha256Hex(p.files.get(path))) === contentHash;
          if (provided || effectCurrent) {
            const reg = await registerActive(ctx, pers, p);
            return { ...(await summary(p, pers)), activeProjectId: p.id,
              operation: opView(op, { deduplicated: true }), ...regExtra(reg),
              note: persistedNote(pers) };
          }
          // Deterministic replay whose effect was later overwritten is
          // a genuinely new write of the same content.
          opId = `${opId}-v${p.version}`;
          op = p.operations[opId];
          checkOpFingerprint(op, fingerprint);
          if (op?.state === "completed") {
            return { ...(await summary(p, pers)), activeProjectId: p.id,
              operation: opView(op, { deduplicated: true }), note: persistedNote(pers) };
          }
        }
        if (op?.state === "failed" && provided) throw storedOpError(op);
        if (op && ["reserved", "running"].includes(op.state) && !opIsStale(op)) {
          throw new ToolError(409, "operation_in_progress",
            "This write operation is already reserved/running. Retry shortly; do not start a duplicate.",
            { retryable: true });
        }
        // Limits validated against the loaded project before any
        // state transition, so a rejection writes nothing at all.
        if (!p.files.has(path) && p.files.size >= MAX_FILES) {
          throw bad(`Project file limit (${MAX_FILES}).`);
        }
        const total = [...p.files.entries()]
          .reduce((n, [k, v]) => n + (k === path ? 0 : v.length), 0) + args.content.length;
        if (total > MAX_PROJECT_CHARS) {
          throw bad(`Project too large (max ${MAX_PROJECT_CHARS} characters total).`);
        }
        if (pers.persisted) {
          const candidate = { ...p, files: new Map(p.files).set(path, args.content) };
          const serialized = JSON.stringify(
            await serializeProject(candidate, p.fence + 1, "candidate"));
          if (byteLen(serialized) > PROJECT_LIMITS.maxSerializedBytes) {
            throw new ToolError(413, "project_too_large",
              `Serialized project would exceed ${PROJECT_LIMITS.maxSerializedBytes} bytes. Nothing was written.`);
          }
        }
        if (!op || op.state === "failed") {
          setOp(p, opId, { kind: "write_code", state: "reserved", fingerprint,
            path, contentHash, createdAt: nowIso() });
          await commitProject(ctx, pers, p);
        }
        setOp(p, opId, { state: "running" });
        await commitProject(ctx, pers, p);
        p.files.set(path, args.content); // exact content, never normalized
        p.version += 1;
        setOp(p, opId, { state: "completed", projectVersion: p.version });
        await commitProject(ctx, pers, p);
        const reg = await registerActive(ctx, pers, p);
        cacheProject(ctx, p);
        return { ...(await summary(p, pers)), activeProjectId: p.id,
          operation: opView(p.operations[opId]), ...regExtra(reg),
          note: persistedNote(pers) };
      });
    }),
  base("execute_code", "Execute the project entry file in an isolated external sandbox (Wandbox primary, Judge0 fallback; per-scope cap 8, project lifetime cap 40, output caps, no app secrets). Returns real stdout/stderr/status/provider. HTML is not server-executed. projectId may be omitted to use the active project.",
    { projectId, entry: { type: "string", maxLength: 120 }, stdin: { type: "string", maxLength: 10000 } }, [],
    async (args, ctx) => {
      const pers = persistence(ctx);
      const resolvedId = await resolveProjectId(ctx, pers, args.projectId);
      if (!resolvedId) throw notFound();
      // Lease op id is best-effort here; executeProject derives the
      // authoritative op id from content inside the lease.
      const leaseOp = providedIds(ctx).opId || newToken();
      return withLease(ctx, pers, resolvedId, leaseOp, async () => {
        const p = await loadProject(ctx, pers, resolvedId);
        const { execution, operation, executionCounters } =
          await executeProject(ctx, pers, p, { ...args, kind: "run" });
        const reg = await registerActive(ctx, pers, p);
        return { project: await summary(p, pers), activeProjectId: p.id,
          persisted: pers.persisted, execution, operation,
          ...(executionCounters ? { executionCounters } : {}), ...regExtra(reg) };
      });
    }),
  base("read_execution_output", "Read the latest execution output/history for the project (projectId may be omitted for the active project).",
    { projectId }, [],
    async (args, ctx) => {
      const pers = persistence(ctx);
      const p = await loadProject(ctx, pers, args.projectId);
      return { project: await summary(p, pers), activeProjectId: p.id,
        persisted: pers.persisted, history: p.history.slice(-5),
        note: persistedNote(pers) };
    }),
  base("inspect_errors", "Inspect latest execution errors and suggest the failing area. Fix with write_code then execute again (execution caps apply).",
    { projectId }, [],
    async (args, ctx) => {
      const pers = persistence(ctx);
      const p = await loadProject(ctx, pers, args.projectId);
      const last = p.history.at(-1);
      if (!last) {
        return { project: await summary(p, pers), activeProjectId: p.id,
          persisted: pers.persisted, errors: [], note: "No execution yet." };
      }
      const errors = [last.stderr, last.compileOutput].filter(Boolean);
      return { project: await summary(p, pers), activeProjectId: p.id,
        persisted: pers.persisted, status: last.status, ok: last.ok, errors,
        hint: last.ok ? "Last run succeeded." : "Read the traceback, fix the entry file with write_code, rerun execute_code/run_tests." };
    }),
  base("run_tests", "Run a test file (default test_main.py / test.js if present, else entry) in the sandbox and return real pass/fail output.",
    { projectId, entry: { type: "string", maxLength: 120 }, stdin: { type: "string", maxLength: 10000 } }, [],
    async (args, ctx) => {
      const pers = persistence(ctx);
      const resolvedId = await resolveProjectId(ctx, pers, args.projectId);
      if (!resolvedId) throw notFound();
      const leaseOp = providedIds(ctx).opId || newToken();
      return withLease(ctx, pers, resolvedId, leaseOp, async () => {
        const p = await loadProject(ctx, pers, resolvedId);
        const entry = args.entry || [...p.files.keys()]
          .find((f) => /(^|\/)test[_-].*\.(py|js)$/.test(f) || /\.(test|spec)\.js$/.test(f)) ||
          CODE_LANGUAGES[p.language].entry;
        const { execution, operation, executionCounters } =
          await executeProject(ctx, pers, p, { entry, stdin: args.stdin, kind: "test" });
        const reg = await registerActive(ctx, pers, p);
        return { project: await summary(p, pers), activeProjectId: p.id,
          persisted: pers.persisted, execution, operation,
          ...(executionCounters ? { executionCounters } : {}), ...regExtra(reg) };
      });
    }),
  base("export_project", "Export the project as a downloadable zip artifact (verified signed link when possible; exact SHA-256 and byte size included).",
    { projectId }, [],
    async (args, ctx) => {
      const pers = persistence(ctx);
      const p = await loadProject(ctx, pers, args.projectId);
      if (!p.files.size) throw bad("Project has no files to export.");
      const zip = zipStore([...p.files.entries()]);
      const filename = `${p.name.replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "") || "project"}.zip`;
      const zipSha = await sha256Hex(zip);
      const artifact = { id: `file-${zipSha.slice(0, 32)}`, kind: "file",
        filename, format: "zip", mimeType: "application/zip", encoding: "base64",
        content: bytesToBase64(zip), sizeBytes: zip.length, sha256: zipSha,
        verified: true, storage: "inline-base64" };
      try {
        const stored = await storeFile(ctx.env, { ...artifact }, ctx.origin);
        // Binary-aware file-store signs the exact zip bytes, so
        // stored.sha256 IS the zip hash; payloadSha256 is only
        // recorded if a future store ever hashes a wrapper payload.
        const { sha256: storedSha256, ...rest } = stored;
        Object.assign(artifact, rest, { sha256: zipSha },
          storedSha256 !== zipSha ? { payloadSha256: storedSha256 } : {});
      } catch { /* base64 artifact still downloadable in-session */ }
      return { project: await summary(p, pers), activeProjectId: p.id,
        persisted: pers.persisted, artifact,
        message: `Exported ${filename} (${zip.length} bytes, ${p.files.size} files, sha256 ${zipSha}). Download button attached.` };
    }),
];

function regExtra(reg) {
  return reg?.warning ? { warning: reg.warning } : {};
}
