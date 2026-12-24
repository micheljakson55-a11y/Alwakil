// Secure code execution via Judge0 CE public instance.
// Code never runs in Workers/app server. Judge0 sandbox: network
// disabled, cpu/wall/memory/process/output caps, no env/secrets sent.
import { ToolError } from "./errors.js";
import { storeFile } from "./file-store.js";

export const JUDGE0_BASE = "https://ce.judge0.com";
export const CODE_LANGUAGES = {
  python: { judge0Id: 100, label: "Python 3.12.5", entry: "main.py", exts: [".py"] },
  javascript: { judge0Id: 102, label: "Node.js 22.08.0", entry: "main.js", exts: [".js", ".mjs", ".cjs"] },
  html: { judge0Id: null, label: "HTML/CSS/JS (browser artifact, not server-executed)", entry: "index.html", exts: [".html", ".htm", ".css", ".js"] },
};
const MAX_FILES = 20, MAX_FILE_CHARS = 50_000, MAX_PROJECT_CHARS = 150_000;
const MAX_EXECUTIONS_PER_TASK = 8;
const LIMITS = { cpu_time_limit: 2, cpu_extra_time: 0.5, wall_time_limit: 5, memory_limit: 131072, stack_limit: 65536, max_processes_and_or_threads: 30, max_file_size: 1024, enable_network: false };

export function createProjectStore() {
  return { projects: new Map(), executions: 0, lastProjectId: null };
}
function store(ctx) {
  if (!ctx.projectStore) ctx.projectStore = createProjectStore();
  return ctx.projectStore;
}
function bad(msg) { return new ToolError(400, "invalid_args", msg); }
function cleanPath(p) {
  p = String(p || "").trim().replace(/\\/g, "/");
  if (!p || p.startsWith("/") || p.includes("..") || p.includes("\0") || !/^[A-Za-z0-9._/-]+$/.test(p)) throw bad("path must be a safe relative project path.");
  return p.slice(0, 120);
}
function getProject(ctx, id) {
  const s = store(ctx);
  const p = s.projects.get(id || s.lastProjectId);
  if (!p) throw bad("No project yet. Call create_project first.");
  return p;
}
function summary(p) {
  return { projectId: p.id, name: p.name, language: p.language, version: p.version,
    files: [...p.files.entries()].map(([path, content]) => ({ path, sizeBytes: new TextEncoder().encode(content).length })),
    executions: p.history.length, lastStatus: p.history.at(-1)?.status || null };
}

// Minimal ZIP (STORE) writer for export + Judge0 additional_files.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(bytes) { let c = 0xffffffff; for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
export function zipStore(files) {
  const enc = new TextEncoder(), chunks = [], central = []; let offset = 0;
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

async function executeProject(ctx, p, { entry, stdin, kind }) {
  const s = store(ctx);
  if (s.executions >= MAX_EXECUTIONS_PER_TASK) throw new ToolError(429, "code_quota_exhausted", `Execution limit for this task reached (${MAX_EXECUTIONS_PER_TASK}). Stop and report.`);
  const entryPath = cleanPath(entry || CODE_LANGUAGES[p.language].entry);
  const source = p.files.get(entryPath);
  if (source == null) throw bad(`Entry file ${entryPath} not found. Write it first.`);
  if (p.language === "html") {
    const result = { kind, entry: entryPath, status: "not_server_executed", ok: /<html|<!doctype/i.test(source),
      stdout: "", stderr: "", note: "HTML/CSS/JS runs in the user's browser as a downloadable artifact; export_project to deliver it. Do not claim server execution." };
    p.history.push({ ...result, at: new Date().toISOString() }); return result;
  }
  const others = [...p.files.entries()].filter(([path]) => path !== entryPath);
  s.executions += 1;
  const r = await runJudge0(ctx, { language: p.language, source, stdin, additionalFiles: others.length ? others : null });
  const result = { kind, entry: entryPath, provider: "Judge0 CE (ce.judge0.com)", network: "disabled", limits: LIMITS, ...r,
    ...(others.length ? { additionalFiles: others.map(([path]) => path), note: "Multi-file: entry source submitted with other files as additional_files; imports depend on Judge0 working directory layout." } : {}) };
  p.history.push({ kind, entry: entryPath, status: r.status, ok: r.ok, exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, compileOutput: r.compileOutput, at: new Date().toISOString() });
  return result;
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
  base("create_project", "Create a code project (python, javascript, or html) in this task. Then write_code files, execute_code, run_tests, export_project.",
    { name: { type: "string", minLength: 1, maxLength: 80 }, language: { type: "string", enum: Object.keys(CODE_LANGUAGES) } }, ["name", "language"],
    async (args, ctx) => {
      const s = store(ctx);
      const p = { id: globalThis.crypto?.randomUUID?.() || `proj-${Date.now().toString(36)}`,
        name: String(args.name).trim().slice(0, 80), language: args.language, files: new Map(), history: [], version: 1 };
      s.projects.set(p.id, p); s.lastProjectId = p.id;
      return { ...summary(p), entry: CODE_LANGUAGES[p.language].entry, note: "Project state lives for this task; export_project for a downloadable artifact." };
    }),
  base("write_code", "Write/replace a file in the project (safe relative path, max 20 files).",
    { projectId, path: { type: "string", minLength: 1, maxLength: 120 }, content: { type: "string", maxLength: MAX_FILE_CHARS } }, ["path", "content"],
    async (args, ctx) => {
      const p = getProject(ctx, args.projectId), path = cleanPath(args.path);
      if (!p.files.has(path) && p.files.size >= MAX_FILES) throw bad(`Project file limit (${MAX_FILES}).`);
      const total = [...p.files.entries()].reduce((n, [k, v]) => n + (k === path ? 0 : v.length), 0) + args.content.length;
      if (total > MAX_PROJECT_CHARS) throw bad("Project too large.");
      p.files.set(path, String(args.content)); p.version += 1;
      return summary(p);
    }),
  base("execute_code", "Execute the project entry file in the Judge0 isolated sandbox (network disabled, 2s CPU, 128MB). Returns real stdout/stderr/status. HTML is not server-executed.",
    { projectId, entry: { type: "string", maxLength: 120 }, stdin: { type: "string", maxLength: 10000 } }, [],
    async (args, ctx) => ({ project: summary(getProject(ctx, args.projectId)), execution: await executeProject(ctx, getProject(ctx, args.projectId), { ...args, kind: "run" }) })),
  base("read_execution_output", "Read the latest execution output/history for the project.",
    { projectId }, [],
    async (args, ctx) => { const p = getProject(ctx, args.projectId); return { project: summary(p), history: p.history.slice(-5) }; }),
  base("inspect_errors", "Inspect latest execution errors and suggest the failing area. Fix with write_code then execute again (max executions per task applies).",
    { projectId }, [],
    async (args, ctx) => {
      const p = getProject(ctx, args.projectId), last = p.history.at(-1);
      if (!last) return { project: summary(p), errors: [], note: "No execution yet." };
      const errors = [last.stderr, last.compileOutput].filter(Boolean);
      return { project: summary(p), status: last.status, ok: last.ok, errors,
        hint: last.ok ? "Last run succeeded." : "Read the traceback, fix the entry file with write_code, rerun execute_code/run_tests." };
    }),
  base("run_tests", "Run a test file (default test_main.py / test.js if present, else entry) in the sandbox and return real pass/fail output.",
    { projectId, entry: { type: "string", maxLength: 120 }, stdin: { type: "string", maxLength: 10000 } }, [],
    async (args, ctx) => {
      const p = getProject(ctx, args.projectId);
      const entry = args.entry || [...p.files.keys()].find((f) => /(^|\/)test[_-].*\.(py|js)$/.test(f) || /\.(test|spec)\.js$/.test(f)) || CODE_LANGUAGES[p.language].entry;
      return { project: summary(p), execution: await executeProject(ctx, p, { entry, stdin: args.stdin, kind: "test" }) };
    }),
  base("export_project", "Export the project as a downloadable zip artifact (verified signed link when possible).",
    { projectId }, [],
    async (args, ctx) => {
      const p = getProject(ctx, args.projectId);
      if (!p.files.size) throw bad("Project has no files to export.");
      const zip = zipStore([...p.files.entries()]);
      const filename = `${p.name.replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "") || "project"}.zip`;
      const artifact = { id: globalThis.crypto?.randomUUID?.() || `file-${Date.now().toString(36)}`, kind: "file",
        filename, format: "zip", mimeType: "application/zip", encoding: "base64",
        content: bytesToBase64(zip), sizeBytes: zip.length, verified: true };
      try {
        const stored = await storeFile(ctx.env, { ...artifact, content: artifact.content }, ctx.origin);
        Object.assign(artifact, stored);
      } catch { /* base64 artifact still downloadable in-session */ }
      return { project: summary(p), artifact, message: `Exported ${filename} (${zip.length} bytes, ${p.files.size} files). Download button attached.` };
    }),
];
