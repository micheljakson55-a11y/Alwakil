// V4 persistence: memories / tasks / checkpoints / artifacts in KV.
//
// Binding: env.FATEEN_KV (Cloudflare KV namespace) — the only backend.
// D1 (env.DB) is deliberately NOT used: its provisioning token returned
// 401 and no schema has been migrated, so pretending to support it
// would be fake. If FATEEN_KV is absent every function here throws a
// 503 `storage_not_configured` (see requireKv) and the API routes
// surface that honestly instead of silently dropping data. Bind a KV
// namespace as FATEEN_KV in the Pages project to enable this layer;
// no code change needed.
//
// Key layout (user = guestId, see isValidGuestId):
//   mem:{user}:{id}                 memory record (JSON)
//   mem-index:{user}                JSON array of memory ids, newest first
//   task:{user}:{id}                task record (JSON)
//   task-index:{user}               JSON array of task ids, newest first
//   ckpt:{user}:{taskId}:{id}       checkpoint record (JSON)
//   ckpt-index:{user}:{taskId}      JSON array of checkpoint ids, newest first
//   artifact:{user}:{id}            artifact *metadata* only (JSON)
//   artifact-index:{user}           JSON array of artifact ids, newest first
//   project:{user}:{id}             sealed code-project record (+ backup/lease/
//                                   task-project/active/exec-scope keys, see below)
//
// KV is eventually consistent: a record written in one region can take
// up to ~60s to be visible in another, and index lists are
// read-modify-write, so two simultaneous writes for the same user can
// lose one index entry (the record itself still exists). That is an
// accepted MVP trade-off for guest memories/tasks; it is NOT a source
// of truth for approvals, billing, or audit.
//
// Identity: guestId is an unauthenticated, device-generated id. Anyone
// who learns it can read/write that guest's records (same-origin checks
// in the routes only stop other *websites* in a browser). Treat it as a
// capability secret until real auth (Supabase) lands.
//
// Secrets are never stored: memory text containing a credential is
// rejected (or redacted on the internal chat path), and free-form
// metadata/checkpoint state is deep-redacted before writing.

export const LIMITS = {
  maxMemoriesPerUser: 200,
  maxTasksPerUser: 100,
  maxCheckpointsPerTask: 50,
  maxArtifactsPerUser: 200,
  maxMemoryChars: 1000,
  maxTaskTitleChars: 200,
  maxTaskPromptChars: 4000,
  maxPlanSteps: 20,
  maxStepLabelChars: 200,
  maxArtifactNameChars: 200,
};

export class DbError extends Error {
  constructor(status, code, message, { retryable = false } = {}) {
    super(message);
    this.name = "DbError";
    this.status = status;
    this.code = code;
    this.retryable = Boolean(retryable);
  }
}

const validation = (message) => new DbError(400, "invalid_request", message);
const notFound = (what) => new DbError(404, "not_found", `${what} was not found.`);

// ------------------------------------------------------------- KV access
export function kvBinding(env) {
  const kv = env?.FATEEN_KV;
  return kv && typeof kv.get === "function" && typeof kv.put === "function" &&
    typeof kv.delete === "function"
    ? kv
    : null;
}

export function isStorageConfigured(env) {
  return kvBinding(env) !== null;
}

export function requireKv(env) {
  const kv = kvBinding(env);
  if (!kv) {
    throw new DbError(
      503,
      "storage_not_configured",
      "Storage is not configured on the server (missing FATEEN_KV binding). Nothing was saved."
    );
  }
  return kv;
}

async function kvGetJson(kv, key) {
  const raw = await kv.get(key);
  if (raw == null) return null;
  if (typeof raw === "object") return raw; // tolerant of json-typed mocks
  try {
    return JSON.parse(raw);
  } catch {
    return null; // corrupt entry behaves as absent, never crashes a route
  }
}

const kvPutJson = (kv, key, value) => kv.put(key, JSON.stringify(value));

// --------------------------------------------------------------- identity
// Frontend guest ids look like "guest-<uuid>". Keep the charset tight so
// an id can never break out of its KV key prefix (no ":" / "/").
const GUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
export function isValidGuestId(value) {
  return typeof value === "string" && GUEST_ID_RE.test(value);
}
export function requireGuestId(value) {
  if (!isValidGuestId(value)) {
    throw validation(
      '"guestId" is required and must be 8-128 characters of letters, digits, "-" or "_".'
    );
  }
  return value;
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
function requireId(value, field = "id") {
  if (typeof value !== "string" || !ID_RE.test(value)) {
    throw validation(`"${field}" must be a valid id.`);
  }
  return value;
}

function newId() {
  return globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}
const nowIso = () => new Date().toISOString();

// --------------------------------------------------------- secret filter
// Credential shapes that must never land in KV. Deliberately specific
// (provider key formats + labelled assignments) to avoid redacting
// ordinary prose that merely mentions the word "password".
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g, // Google API key
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g, // OpenAI / Anthropic style
  /\bgsk_[A-Za-z0-9]{16,}\b/g, // Groq
  /\bsk-or-[A-Za-z0-9_-]{16,}\b/g, // OpenRouter
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token|private[_-]?key)\s*[:=]\s*\S+/gi,
  /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\b/g, // JWT-shaped
];

export function containsSecret(text) {
  if (typeof text !== "string") return false;
  return SECRET_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}

export function redactSecrets(text) {
  if (typeof text !== "string") return text;
  let out = text;
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, "[redacted]");
  }
  return out;
}

const SECRET_KEY_RE = /(api[_-]?key|secret|password|passwd|token|authorization|private[_-]?key|credential)/i;

// Deep-copy a JSON-ish value with secret-looking keys and credential
// strings redacted. Depth/size bounded so checkpoint state stays small.
export function redactSecretsDeep(value, depth = 0) {
  if (typeof value === "string") return redactSecrets(value).slice(0, 4000);
  if (value === null || typeof value !== "object") return value;
  if (depth > 4) return "[truncated]";
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((v) => redactSecretsDeep(v, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value).slice(0, 50)) {
    out[k] = SECRET_KEY_RE.test(k) ? "[redacted]" : redactSecretsDeep(v, depth + 1);
  }
  return out;
}

// ------------------------------------------------------------ index lists
async function readIndex(kv, key) {
  const list = await kvGetJson(kv, key);
  return Array.isArray(list) ? list.filter((id) => typeof id === "string") : [];
}

// Prepend id (newest first), dedupe, cap, and delete pruned records.
async function indexAdd(kv, indexKey, id, cap, recordKeyFor) {
  const ids = [id, ...(await readIndex(kv, indexKey)).filter((x) => x !== id)];
  const kept = ids.slice(0, cap);
  await kvPutJson(kv, indexKey, kept);
  for (const pruned of ids.slice(cap)) {
    await kv.delete(recordKeyFor(pruned)).catch(() => {});
  }
  return kept;
}

async function indexRemove(kv, indexKey, id) {
  const ids = (await readIndex(kv, indexKey)).filter((x) => x !== id);
  await kvPutJson(kv, indexKey, ids);
}

async function listByIndex(kv, indexKey, recordKeyFor, limit) {
  const ids = await readIndex(kv, indexKey);
  const records = [];
  // Bounded-parallel record reads (order preserved): a 200-memory chat
  // previously paid ~200 sequential KV round trips before the model call.
  for (let i = 0; i < ids.length && records.length < limit; i += 32) {
    const chunk = await Promise.all(ids.slice(i, i + 32)
      .map((id) => kvGetJson(kv, recordKeyFor(id))));
    for (const record of chunk) {
      if (record && records.length < limit) records.push(record);
    }
  }
  return records;
}

function clampLimit(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.floor(n));
}

// ---------------------------------------------------------------- memories
const MEMORY_KINDS = new Set(["fact", "preference", "goal", "note"]);
// Legacy agent task summaries are task history, not user memory. They
// are rejected on write and purged lazily when an old list is read.
export function isTaskSummaryMemory(memory) {
  return !!memory && (memory.kind === "task_summary" ||
    /^task summary\s*:/i.test(String(memory.text || "").trim()));
}
const MEMORY_SOURCES = new Set(["user", "chat", "agent", "system"]);

const memKey = (user, id) => `mem:${user}:${id}`;
const memIndexKey = (user) => `mem-index:${user}`;

// Normal form for dedupe/conflict comparison: case, Arabic diacritics
// and alef variants, punctuation and whitespace differences don't count
// as different memories (mirrors the frontend's normMemory).
export function normalizeMemoryText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[إأآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanMemoryText(text, onSecret) {
  if (typeof text !== "string") throw validation('"text" must be a string.');
  let cleaned = text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length < 3) throw validation('"text" is too short to remember (min 3 characters).');
  if (cleaned.length > LIMITS.maxMemoryChars) {
    throw validation(`"text" is too long (max ${LIMITS.maxMemoryChars} characters).`);
  }
  if (/^task summary\s*:/i.test(cleaned)) {
    throw validation("Task summaries belong in task history, not memory.");
  }
  if (containsSecret(cleaned)) {
    if (onSecret !== "redact") {
      throw new DbError(
        400,
        "secret_detected",
        "That looks like it contains a credential (API key, password or token). Secrets are never stored in memory; remove it and try again."
      );
    }
    cleaned = redactSecrets(cleaned).replace(/\s+/g, " ").trim();
    if (cleaned.replace(/\[redacted\]/g, "").trim().length < 3) {
      throw new DbError(400, "secret_detected", "Nothing but a credential to remember; not saved.");
    }
  }
  return cleaned;
}

function cleanEnum(value, allowed, fallback, field) {
  if (value === undefined || value === null || value === "") return fallback;
  if (!allowed.has(value)) {
    throw validation(`"${field}" must be one of: ${[...allowed].join(", ")}.`);
  }
  return value;
}

// Optional topic key ("name", "goal:fitness", …). Two memories with the
// same key but different text conflict: the newer supersedes the older.
function cleanMemoryKey(key) {
  if (key === undefined || key === null || key === "") return null;
  if (typeof key !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/.test(key)) {
    throw validation('"key" must be 1-64 characters of letters, digits, ":", "-" or "_".');
  }
  return key;
}

// Returns { memory, deduped, supersededId }.
// - Exact (normalized) duplicate -> existing record, deduped: true.
// - Same `key`, different text -> old record deleted, supersededId set.
// options.onSecret: "reject" (default, user-facing) | "redact" (chat).
export async function createMemory(env, user, input = {}, options = {}) {
  const kv = requireKv(env);
  requireGuestId(user);
  const text = cleanMemoryText(input.text, options.onSecret);
  const kind = cleanEnum(input.kind, MEMORY_KINDS, "note", "kind");
  const source = cleanEnum(input.source, MEMORY_SOURCES, "user", "source");
  const key = cleanMemoryKey(input.key);
  const normalized = normalizeMemoryText(text);

  const existing = await listMemories(env, user, { limit: LIMITS.maxMemoriesPerUser });
  const duplicate = existing.find((m) => normalizeMemoryText(m.text) === normalized);
  if (duplicate) return { memory: duplicate, deduped: true, supersededId: null };

  let supersededId = null;
  if (key) {
    const conflict = existing.find((m) => m.key === key);
    if (conflict) {
      supersededId = conflict.id;
      await deleteMemory(env, user, conflict.id);
    }
  }

  const ts = nowIso();
  const memory = {
    id: newId(),
    userId: user,
    text,
    kind,
    source,
    ...(key ? { key } : {}),
    createdAt: ts,
    updatedAt: ts,
  };
  await kvPutJson(kv, memKey(user, memory.id), memory);
  await indexAdd(kv, memIndexKey(user), memory.id, LIMITS.maxMemoriesPerUser,
    (id) => memKey(user, id));
  return { memory, deduped: false, supersededId };
}

export async function listMemories(env, user, { limit } = {}) {
  const kv = requireKv(env);
  requireGuestId(user);
  const all = await listByIndex(kv, memIndexKey(user), (id) => memKey(user, id),
    LIMITS.maxMemoriesPerUser);
  const clean = [];
  for (const memory of all) {
    if (isTaskSummaryMemory(memory)) {
      await kv.delete(memKey(user, memory.id)).catch(() => {});
      await indexRemove(kv, memIndexKey(user), memory.id).catch(() => {});
    } else clean.push(memory);
  }
  return clean.slice(0, clampLimit(limit, 50, LIMITS.maxMemoriesPerUser));
}

export async function getMemory(env, user, id) {
  const kv = requireKv(env);
  requireGuestId(user);
  requireId(id);
  return kvGetJson(kv, memKey(user, id));
}

export async function updateMemory(env, user, id, patch = {}, options = {}) {
  const kv = requireKv(env);
  const current = await getMemory(env, user, id);
  if (!current) throw notFound("Memory");
  const next = { ...current, updatedAt: nowIso() };
  if (patch.text !== undefined) {
    next.text = cleanMemoryText(patch.text, options.onSecret);
    const normalized = normalizeMemoryText(next.text);
    const others = (await listMemories(env, user, { limit: LIMITS.maxMemoriesPerUser }))
      .filter((m) => m.id !== id);
    if (others.some((m) => normalizeMemoryText(m.text) === normalized)) {
      throw new DbError(409, "duplicate_memory", "Another memory already says that.");
    }
  }
  if (patch.kind !== undefined) next.kind = cleanEnum(patch.kind, MEMORY_KINDS, current.kind, "kind");
  if (patch.key !== undefined) {
    const key = cleanMemoryKey(patch.key);
    if (key) next.key = key; else delete next.key;
  }
  await kvPutJson(kv, memKey(user, id), next);
  return next;
}

export async function deleteMemory(env, user, id) {
  const kv = requireKv(env);
  requireGuestId(user);
  requireId(id);
  const existing = await kvGetJson(kv, memKey(user, id));
  if (!existing) return false;
  await kv.delete(memKey(user, id));
  await indexRemove(kv, memIndexKey(user), id);
  return true;
}

function tokensOf(text) {
  return new Set(normalizeMemoryText(text).split(" ").filter((t) => t.length >= 2));
}

// Memories relevant to a query (chat injection): token overlap first,
// then newest fact/preference/goal memories as standing context.
// Only durable user facts/preferences/goals/notes live here; task
// history is stored separately and never injected as memory.
export async function relevantMemories(env, user, query, { limit = 8 } = {}) {
  const all = await listMemories(env, user, { limit: LIMITS.maxMemoriesPerUser });
  const queryTokens = tokensOf(query || "");
  const scored = all.map((memory, index) => {
    let overlap = 0;
    for (const token of tokensOf(memory.text)) if (queryTokens.has(token)) overlap += 1;
    return { memory, overlap, index };
  });
  const cap = clampLimit(limit, 8, 20);
  const hits = scored
    .filter((s) => s.overlap > 0)
    .sort((a, b) => b.overlap - a.overlap || a.index - b.index)
    .slice(0, cap)
    .map((s) => s.memory);
  if (hits.length < Math.min(3, cap)) {
    for (const { memory } of scored) {
      if (hits.length >= Math.min(3, cap)) break;
      if (["fact", "preference", "goal"].includes(memory.kind) && !hits.includes(memory)) {
        hits.push(memory);
      }
    }
  }
  return hits;
}

// ------------------------------------------------------------------- tasks
export const TASK_STATUSES = new Set([
  "pending", "awaiting_approval", "approved", "running",
  "paused", "completed", "failed", "cancelled",
]);
const TERMINAL = new Set(["completed", "cancelled"]);

const taskKey = (user, id) => `task:${user}:${id}`;
// User control record: written only here (cancel/pause/resume), read
// by the tasks worker before claiming/checkpointing and overlaid on
// reads, so a worker write from a stale task copy cannot erase a
// user's cancel (KV has no compare-and-swap; one writer per key is the
// substitute). Must not start with "task:" (the worker's scan prefix).
export const taskControlKey = (user, id) => `task-control:${user}:${id}`;
const CONTROL_HOLD = { cancel: "cancelled", pause: "paused" };
const CONTROL_OVERLAY_WINDOW_MS = 30 * 60 * 1000;
async function readControl(kv, user, id) {
  try {
    const raw = await kv.get(taskControlKey(user, id));
    if (!raw) return null;
    const c = typeof raw === "string" ? JSON.parse(raw) : raw;
    return c && typeof c === "object" ? c : null;
  } catch {
    return null;
  }
}
// Apply a control record to a task read (status only; results stay).
export function overlayTaskControl(task, control) {
  const hold = CONTROL_HOLD[String(control?.action || "")];
  if (!task || !hold || task.status === hold) return task;
  // A cancel always wins; a pause wins unless the task already ended.
  if (hold === "paused" && ["completed", "cancelled", "failed"].includes(task.status)) return task;
  return { ...task, status: hold };
}
const taskIndexKey = (user) => `task-index:${user}`;

export const DEFAULT_PLAN_STEPS = [
  "Understand the request",
  "Plan the work",
  "Execute the plan",
  "Verify the result",
];

const STEP_KIND_RE = /^[a-z][a-z0-9_-]{0,39}$/;
// Artifact metadata whitelist for step records: bodies/base64 and any
// secret-shaped field never ride along in a stored step. A signed
// downloadUrl is kept (it is how the owner re-opens the file) but
// only in the exact same-origin /api/files/ shape file-store mints,
// or an https URL without credentials.
function cleanStepArtifacts(value) {
  if (!Array.isArray(value) || !value.length) return null;
  const out = [];
  for (const a of value.slice(0, 10)) {
    if (!a || typeof a !== "object" || Array.isArray(a)) continue;
    const text = (v, max) => typeof v === "string" && v
      ? redactSecrets(v).slice(0, max) : null;
    const downloadUrl = text(a.downloadUrl || a.url, 2000);
    const safeUrl = downloadUrl &&
      (/^\/api\/files\/[A-Za-z0-9._~%/-]+(?:\?t=[A-Za-z0-9._~-]+)?$/.test(downloadUrl) ||
       /^https:\/\/[^/@\s]+(?:\/[^\s]*)?$/.test(downloadUrl))
      ? downloadUrl : null;
    out.push({
      ...(text(a.id, 128) && ID_RE.test(a.id) ? { id: a.id } : {}),
      name: text(a.name || a.filename, 200) || "artifact",
      ...(text(a.mime || a.mimeType, 100)
        ? { mime: text(a.mime || a.mimeType, 100) } : {}),
      ...(safeUrl ? { downloadUrl: safeUrl, url: safeUrl } : {}),
      ...(Number.isFinite(Number(a.sizeBytes ?? a.size))
        ? { sizeBytes: Math.max(0, Math.floor(Number(a.sizeBytes ?? a.size))) } : {}),
      ...(typeof a.sha256 === "string" && /^[0-9a-f]{64}$/i.test(a.sha256)
        ? { sha256: a.sha256.toLowerCase() } : {}),
      ...(text(a.expiresAt, 64) ? { expiresAt: text(a.expiresAt, 64) } : {}),
      ...(a.verified === true ? { verified: true } : {}),
      ...(typeof a.kind === "string" && STEP_KIND_RE.test(a.kind)
        ? { kind: a.kind } : {}),
      ...(a.encoding === "base64" ? { encoding: "base64" } : {}),
    });
  }
  return out.length ? out : null;
}

// V6 DAG-preserving step cleaner. Structural fields (dependsOn,
// kind, specialist, parallelSafe, requiresApproval) survive storage
// so the worker can schedule ready branches; progress fields
// (attempts, result, error, completedAt, idempotencyKey, artifacts)
// survive ONLY on the internal mirror / update paths
// (preserveProgress) — a client creating a task cannot forge a
// completed step, an attempt count, or an idempotency key. Approval
// itself is never read from step data. The DAG is validated here
// (duplicate ids, unknown/self dependencies, cycles, gated root in
// a multi-step plan) so a stored plan is always schedulable.
export function cleanSteps(steps, { forcePending = false, preserveProgress = false } = {}) {
  const raw = steps === undefined || steps === null || (Array.isArray(steps) && steps.length === 0)
    ? DEFAULT_PLAN_STEPS
    : steps;
  if (!Array.isArray(raw)) throw validation('"steps" must be an array of strings or {label} objects.');
  if (raw.length > LIMITS.maxPlanSteps) {
    throw validation(`Too many plan steps (max ${LIMITS.maxPlanSteps}).`);
  }
  const cleaned = raw.map((step, i) => {
    const obj = step && typeof step === "object" && !Array.isArray(step) ? step : null;
    const label = typeof step === "string" ? step : obj?.label;
    if (typeof label !== "string" || !label.trim()) {
      throw validation(`steps[${i}] must be a non-empty string or {label}.`);
    }
    if (label.length > LIMITS.maxStepLabelChars) {
      throw validation(`steps[${i}] is too long (max ${LIMITS.maxStepLabelChars} characters).`);
    }
    const status = forcePending ? "pending"
      : obj && obj.status !== undefined ? obj.status : "pending";
    if (!["pending", "running", "completed", "failed", "skipped"].includes(status)) {
      throw validation(`steps[${i}].status is not a valid step status.`);
    }
    if (obj && obj.id !== undefined &&
        (typeof obj.id !== "string" || !ID_RE.test(obj.id))) {
      throw validation(`steps[${i}].id is not a valid step id.`);
    }
    const stepId = obj?.id || `step-${i + 1}`;
    let dependsOn;
    if (obj && obj.dependsOn !== undefined) {
      if (!Array.isArray(obj.dependsOn) ||
          obj.dependsOn.length > LIMITS.maxPlanSteps ||
          obj.dependsOn.some((d) => typeof d !== "string" || !ID_RE.test(d))) {
        throw validation(`steps[${i}].dependsOn must be an array of step ids.`);
      }
      dependsOn = [...new Set(obj.dependsOn)];
    }
    const kind = obj && typeof obj.kind === "string" && STEP_KIND_RE.test(obj.kind)
      ? obj.kind : null;
    const specialist = obj && typeof obj.specialist === "string" &&
      STEP_KIND_RE.test(obj.specialist) ? obj.specialist : null;
    const attempts = preserveProgress && obj
      ? Math.min(99, Math.max(0, Math.floor(Number(obj.attempts) || 0))) : 0;
    const artifacts = preserveProgress && obj
      ? cleanStepArtifacts(obj.artifacts) : null;
    return {
      id: stepId,
      label: redactSecrets(label.trim()),
      status,
      ...(dependsOn !== undefined ? { dependsOn } : {}),
      ...(kind ? { kind } : {}),
      ...(specialist ? { specialist } : {}),
      ...(obj?.parallelSafe === true ? { parallelSafe: true } : {}),
      // V5 approval gate must survive storage: the worker holds a
      // requiresApproval step until the task itself is approved.
      ...(obj && (obj.requiresApproval === true || obj.approvalRequired === true)
        ? { requiresApproval: true }
        : {}),
      ...(attempts ? { attempts } : {}),
      ...(preserveProgress && obj && typeof obj.idempotencyKey === "string" &&
          /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/.test(obj.idempotencyKey)
        ? { idempotencyKey: obj.idempotencyKey } : {}),
      ...(preserveProgress && obj && typeof obj.completedAt === "string" &&
          obj.completedAt.length <= 64 && !Number.isNaN(Date.parse(obj.completedAt))
        ? { completedAt: obj.completedAt } : {}),
      ...(preserveProgress && obj && typeof obj.result === "string" && obj.result
        ? { result: redactSecrets(obj.result).slice(0, 20_000) } : {}),
      ...(preserveProgress && obj && obj.error && typeof obj.error === "object"
        ? { error: {
            code: cleanShortText(String(obj.error.code || "step_failed"), "error.code", 80),
            message: cleanShortText(String(obj.error.message || ""), "error.message", 500),
          } }
        : {}),
      ...(artifacts ? { artifacts } : {}),
      // Never accept a client-supplied approval flag: approval is a
      // separate backend transition (see transitionTask "approve").
    };
  });
  const ids = new Set();
  for (const step of cleaned) {
    if (ids.has(step.id)) {
      throw validation(`Duplicate plan step id "${step.id}".`);
    }
    ids.add(step.id);
  }
  for (const step of cleaned) {
    for (const dep of step.dependsOn || []) {
      if (dep === step.id) {
        throw validation(`Plan step "${step.id}" cannot depend on itself.`);
      }
      if (!ids.has(dep)) {
        throw validation(`Plan step "${step.id}" depends on unknown step "${dep}".`);
      }
    }
    if (step.requiresApproval && Array.isArray(step.dependsOn) &&
        step.dependsOn.length === 0 && cleaned.length > 1) {
      throw validation(
        `Approval-gated step "${step.id}" needs a dependency so work is prepared before approval.`);
    }
  }
  // Cycle check over explicit edges (absent dependsOn = legacy chain,
  // acyclic by construction).
  const state = new Map(); // id -> 1 visiting | 2 done
  const byId = new Map(cleaned.map((s) => [s.id, s]));
  const visit = (id) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) {
      throw validation("Plan steps contain a dependency cycle.");
    }
    state.set(id, 1);
    for (const dep of byId.get(id)?.dependsOn || []) visit(dep);
    state.set(id, 2);
  };
  for (const step of cleaned) visit(step.id);
  return cleaned;
}

// Bounded, whitelist-cleaned V6 task metadata (objective / planDag /
// budget / limits / specialist). Unknown keys are dropped and every
// number is clamped, so metadata can never smuggle secrets, huge
// blobs, or limits above the hard caps the worker enforces anyway.
export function cleanTaskMetadata(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out = {};
  const str = (v, max) => typeof v === "string" && v
    ? redactSecrets(v).slice(0, max) : null;
  const int = (v, min, max) => Number.isFinite(Number(v))
    ? Math.min(max, Math.max(min, Math.floor(Number(v)))) : null;
  if (str(value.source, 40)) out.source = str(value.source, 40);
  if (typeof value.specialist === "string" && STEP_KIND_RE.test(value.specialist)) {
    out.specialist = value.specialist;
  }
  if (str(value.conversationId, 128) && ID_RE.test(value.conversationId)) {
    out.conversationId = value.conversationId;
  }
  if (str(value.complexity, 40)) out.complexity = str(value.complexity, 40);
  if (str(value.language, 16)) out.language = str(value.language, 16);
  if (typeof value.requiresApproval === "boolean") {
    out.requiresApproval = value.requiresApproval;
  }
  if (Array.isArray(value.consequentialActions)) {
    out.consequentialActions = value.consequentialActions
      .filter((a) => typeof a === "string" && STEP_KIND_RE.test(a)).slice(0, 10);
  }
  if (str(value.scheduleId, 128) && ID_RE.test(value.scheduleId)) {
    out.scheduleId = value.scheduleId;
  }
  if (str(value.occurrenceAt, 64) &&
      !Number.isNaN(Date.parse(value.occurrenceAt))) {
    out.occurrenceAt = value.occurrenceAt;
  }
  if (str(value.model, 120)) out.model = str(value.model, 120);
  if (str(value.provider, 60)) out.provider = str(value.provider, 60);
  const objective = value.objective;
  if (objective && typeof objective === "object" && !Array.isArray(objective)) {
    out.objective = {
      ...(str(objective.fingerprint, 64)
        ? { fingerprint: str(objective.fingerprint, 64) } : {}),
      ...(int(objective.chars, 0, 1_000_000) !== null
        ? { chars: int(objective.chars, 0, 1_000_000) } : {}),
      ...(typeof objective.truncated === "boolean"
        ? { truncated: objective.truncated } : {}),
      ...(str(objective.language, 16)
        ? { language: str(objective.language, 16) } : {}),
      ...(typeof objective.specialist === "string" &&
          STEP_KIND_RE.test(objective.specialist)
        ? { specialist: objective.specialist } : {}),
    };
  }
  const dag = value.planDag;
  if (dag && typeof dag === "object" && !Array.isArray(dag)) {
    const layers = Array.isArray(dag.layers)
      ? dag.layers.slice(0, LIMITS.maxPlanSteps).map((layer) =>
          Array.isArray(layer)
            ? layer.filter((id) => typeof id === "string" && ID_RE.test(id))
                .slice(0, LIMITS.maxPlanSteps)
            : [])
      : [];
    out.planDag = {
      valid: dag.valid === true,
      errors: Array.isArray(dag.errors)
        ? dag.errors.slice(0, 10).map((e) => ({
            code: str(e?.code, 60) || "invalid_plan",
            ...(str(e?.stepId, 128) ? { stepId: str(e.stepId, 128) } : {}),
          }))
        : [],
      layers,
      ...(int(dag.criticalPath, 0, LIMITS.maxPlanSteps) !== null
        ? { criticalPath: int(dag.criticalPath, 0, LIMITS.maxPlanSteps) } : {}),
      ...(int(dag.parallelWidth, 0, LIMITS.maxPlanSteps) !== null
        ? { parallelWidth: int(dag.parallelWidth, 0, LIMITS.maxPlanSteps) } : {}),
    };
  }
  const budget = value.budget;
  if (budget && typeof budget === "object" && !Array.isArray(budget)) {
    out.budget = {};
    for (const key of ["planSteps", "layers", "criticalPath", "parallelWidth",
      "maxAttemptsPerStep", "worstCaseStepExecutions", "worstCaseModelCalls"]) {
      const n = int(budget[key], 0, 100_000);
      if (n !== null) out.budget[key] = n;
    }
    if (str(budget.basis, 60)) out.budget.basis = str(budget.basis, 60);
  }
  const limits = value.limits;
  if (limits && typeof limits === "object" && !Array.isArray(limits)) {
    // Hard caps mirror plan.js DEFAULT_PLAN_LIMITS / worker caps:
    // stored limits may only narrow execution, never widen it.
    const caps = {
      maxPlanSteps: LIMITS.maxPlanSteps,
      maxAttemptsPerStep: 3,
      maxParallelTools: 8,
      maxModelStepsPerRun: 8,
      maxToolCallsPerRun: 16,
    };
    out.limits = {};
    for (const [key, cap] of Object.entries(caps)) {
      const n = int(limits[key], 1, cap);
      if (n !== null) out.limits[key] = n;
    }
  }
  if (Array.isArray(value.clarifications)) {
    out.clarifications = cleanClarifications(value.clarifications);
  }
  return Object.keys(out).length ? out : null;
}

function cleanShortText(value, field, max, { required = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw validation(`"${field}" is required.`);
    return "";
  }
  if (typeof value !== "string") throw validation(`"${field}" must be a string.`);
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (required && !cleaned) throw validation(`"${field}" is required.`);
  if (cleaned.length > max) throw validation(`"${field}" is too long (max ${max} characters).`);
  return redactSecrets(cleaned);
}

// User clarifications appended to a task (V5): short notes, secrets
// redacted, newest last so the worker reads them in order.
export function cleanClarifications(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw validation('"clarifications" must be an array.');
  return value.slice(-20).map((item) => {
    const text = typeof item === "string" ? item : item?.text ?? item?.note;
    return {
      text: cleanShortText(String(text ?? ""), "clarification", 1000, { required: true }),
      at: typeof item === "object" && item !== null && typeof item.at === "string"
        ? item.at : nowIso(),
    };
  });
}

// Create a task record. This only *records* the task as pending —
// there is no background runner wired yet, so nothing executes until
// one picks pending tasks up (the API says so in its response).
// input.id lets chat mirror an agent task under its existing id.
export async function createTask(env, user, input = {}, { internalMirror = false } = {}) {
  const kv = requireKv(env);
  requireGuestId(user);
  const prompt = cleanShortText(input.prompt ?? input.goal, "prompt", LIMITS.maxTaskPromptChars);
  const title = cleanShortText(input.title, "title", LIMITS.maxTaskTitleChars) ||
    prompt.slice(0, LIMITS.maxTaskTitleChars);
  if (!title) throw validation('Either "title" or "prompt" is required.');
  if (input.background !== undefined && typeof input.background !== "boolean") {
    throw validation('"background" must be a boolean when provided.');
  }
  const status = input.status === undefined ? "pending" : input.status;
  // Creation can never grant approval or a terminal/running state.
  if (!internalMirror && !["pending", "awaiting_approval"].includes(status)) {
    throw validation('"status" on create must be "pending" or "awaiting_approval"; approval is a separate action.');
  }
  if (input.approval !== undefined || input.approved !== undefined) {
    throw validation("Approval cannot be supplied when creating a task.");
  }
  if (Array.isArray(input.steps ?? input.plan) &&
      (input.steps ?? input.plan).some((s) => s && typeof s === "object" && (s.approved === true || s.approval !== undefined))) {
    throw validation("Step approval cannot be supplied when creating a task.");
  }
  // Idempotent create: a clientRequestId (or explicit id) that already
  // exists returns the existing record instead of duplicating the task
  // when a create is retried after a network failure / page close.
  const clientRequestId = input.clientRequestId !== undefined
    ? requireId(input.clientRequestId, "clientRequestId") : null;
  const id = input.id !== undefined ? requireId(input.id)
    : clientRequestId || newId();
  if (input.id !== undefined || clientRequestId) {
    const existing = await kvGetJson(kv, taskKey(user, id));
    if (existing) return { ...existing, deduped: true };
  }
  const ts = nowIso();
  const task = {
    id,
    userId: user,
    title,
    ...(prompt ? { prompt } : {}),
    ...(input.requestText !== undefined && input.requestText !== null
      ? { requestText: cleanShortText(String(input.requestText), "requestText", LIMITS.maxTaskPromptChars) }
      : {}),
    status,
    background: input.background !== false,
    steps: cleanSteps(input.steps ?? input.plan,
      { forcePending: !internalMirror, preserveProgress: internalMirror }),
    ...(input.result !== undefined
      ? { result: cleanShortText(String(input.result), "result", LIMITS.maxTaskPromptChars) }
      : {}),
    ...(cleanTaskMetadata(input.metadata)
      ? { metadata: cleanTaskMetadata(input.metadata) }
      : {}),
    ...(clientRequestId ? { clientRequestId } : {}),
    ...(input.conversationId !== undefined && input.conversationId !== null
      ? { conversationId: requireId(input.conversationId, "conversationId") } : {}),
    ...(input.specialist !== undefined && input.specialist !== null
      ? { specialist: cleanShortText(String(input.specialist), "specialist", 40, { required: true }) } : {}),
    ...(input.clarifications !== undefined
      ? { clarifications: cleanClarifications(input.clarifications) } : {}),
    createdAt: ts,
    updatedAt: ts,
  };
  await kvPutJson(kv, taskKey(user, id), task);
  await indexAdd(kv, taskIndexKey(user), id, LIMITS.maxTasksPerUser,
    (x) => taskKey(user, x));
  return task;
}

export async function listTasks(env, user, { limit, status } = {}) {
  const kv = requireKv(env);
  requireGuestId(user);
  if (status !== undefined && status !== null && status !== "" && !TASK_STATUSES.has(status)) {
    throw validation(`"status" must be one of: ${[...TASK_STATUSES].join(", ")}.`);
  }
  const listed = await listByIndex(kv, taskIndexKey(user), (id) => taskKey(user, id),
    LIMITS.maxTasksPerUser);
  // Overlay control records only where a worker race is possible: a
  // task the worker touched recently and that is not already held.
  const cutoff = Date.now() - CONTROL_OVERLAY_WINDOW_MS;
  const tasks = await Promise.all(listed.map(async (t) => {
    const touched = Date.parse(t?.updatedAt || "") || 0;
    if (!t?.id || touched < cutoff || ["cancelled", "paused"].includes(t.status)) return t;
    return overlayTaskControl(t, await readControl(kv, user, t.id));
  }));
  return tasks
    .filter((t) => !status || t.status === status)
    .slice(0, clampLimit(limit, 50, LIMITS.maxTasksPerUser));
}

export async function getTask(env, user, id) {
  const kv = requireKv(env);
  requireGuestId(user);
  requireId(id);
  const task = await kvGetJson(kv, taskKey(user, id));
  if (!task) return task;
  return overlayTaskControl(task, await readControl(kv, user, id));
}

export async function updateTask(env, user, id, patch = {}) {
  const kv = requireKv(env);
  const current = await getTask(env, user, id);
  if (!current) throw notFound("Task");
  const next = { ...current, updatedAt: nowIso() };
  if (patch.approval !== undefined || patch.approved !== undefined || patch.status === "approved") {
    throw validation("Approval cannot be set directly; use the approve action.");
  }
  if (patch.status !== undefined) {
    if (!TASK_STATUSES.has(patch.status)) {
      throw validation(`"status" must be one of: ${[...TASK_STATUSES].join(", ")}.`);
    }
    next.status = patch.status;
  }
  if (patch.steps !== undefined || patch.plan !== undefined) {
    next.steps = cleanSteps(patch.steps ?? patch.plan, { preserveProgress: true });
  }
  if (patch.title !== undefined) {
    next.title = cleanShortText(patch.title, "title", LIMITS.maxTaskTitleChars, { required: true });
  }
  if (patch.result !== undefined) {
    next.result = cleanShortText(String(patch.result), "result", LIMITS.maxTaskPromptChars);
  }
  if (patch.error !== undefined) {
    next.error = patch.error === null
      ? null
      : {
          code: cleanShortText(patch.error?.code || "task_failed", "error.code", 80),
          message: cleanShortText(patch.error?.message || "", "error.message", 500),
        };
  }
  if (patch.metadata !== undefined) {
    const cleaned = cleanTaskMetadata(patch.metadata);
    if (cleaned) next.metadata = cleaned; else delete next.metadata;
  }
  if (patch.clarifications !== undefined) {
    next.clarifications = cleanClarifications(patch.clarifications);
  }
  if (patch.specialist !== undefined) {
    if (patch.specialist === null) delete next.specialist;
    else if (typeof patch.specialist === "string" &&
        STEP_KIND_RE.test(patch.specialist)) next.specialist = patch.specialist;
    else throw validation('"specialist" is not a valid specialist id.');
  }
  await kvPutJson(kv, taskKey(user, id), next);
  return next;
}

export async function deleteTask(env, user, id) {
  const kv = requireKv(env);
  requireGuestId(user);
  requireId(id);
  if (!(await kvGetJson(kv, taskKey(user, id)))) return false;
  await kv.delete(taskKey(user, id));
  await kv.delete(taskControlKey(user, id)).catch?.(() => {});
  await indexRemove(kv, taskIndexKey(user), id);
  return true;
}


// Approval is bound to the exact task content, expires, and is
// single-use for one gated step. Hash is SHA-256 over canonical fields.
export async function approvalHash(task) {
  const canonical = JSON.stringify({
    id: task.id, userId: task.userId, prompt: task.prompt || "", title: task.title || "",
    steps: (task.steps || task.plan || []).map((s) => [
      s.id, s.label, !!s.requiresApproval,
      Array.isArray(s.dependsOn) ? [...s.dependsOn] : null,
      s.kind || null, s.specialist || null, s.parallelSafe === true,
    ]),
    clarifications: (task.clarifications || []).map((c) => c.text || c),
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
function gatedIncomplete(task) {
  return (task.steps || []).some((s) => s.requiresApproval && !["completed","skipped"].includes(s.status));
}
function clearApproval(task) {
  const { approval, ...rest } = task;
  return rest;
}

// State machine for the user-facing actions. Invalid moves are a 409
// carrying the current status, never a silent no-op.
const TRANSITIONS = {
  pause: {
    from: ["pending", "awaiting_approval", "approved", "running"],
    apply: (task) => ({ status: "paused", pausedFrom: task.status }),
  },
  resume: {
    from: ["paused", "cancelled", "failed"],
    apply: (task) => ({
      approval: null,
      status: gatedIncomplete(task) ? "awaiting_approval"
        : task.status === "paused" && task.pausedFrom !== "approved" ? task.pausedFrom || "pending" : "pending",
      pausedFrom: null,
      error: null,
      steps: task.steps.map((s) =>
        s.status === "running" ? { ...s, status: "pending" } : s),
    }),
  },
  cancel: {
    from: ["pending", "awaiting_approval", "approved", "running", "paused", "failed"],
    apply: () => ({ status: "cancelled", cancelledAt: nowIso(), approval: null }),
  },
  approve: {
    from: ["awaiting_approval"],
    apply: () => ({ status: "approved" }), // record added in transitionTask
  },
  // Hark #70: the decision card needs the approve/reject pair.
  // Reject ends the task terminally as rejected (cancelled status +
  // rejected flag so the UI names it «رُفضت», nothing executed).
  reject: {
    from: ["awaiting_approval"],
    apply: () => ({ status: "cancelled", cancelledAt: nowIso(),
      rejected: true, rejectedAt: nowIso(), approval: null }),
  },
};
export const TASK_ACTIONS = [...Object.keys(TRANSITIONS), "clarify"];

// Append a user clarification without changing status: an
// awaiting_approval task stays gated, a pending/approved task keeps
// running with the extra context. Terminal tasks reject it (409).
export async function clarifyTask(env, user, id, note) {
  const kv = requireKv(env);
  const text = cleanShortText(
    typeof note === "string" ? note : note?.text ?? note?.note ?? "",
    "clarification", 1000, { required: true });
  const current = await getTask(env, user, id);
  if (!current) throw notFound("Task");
  if (TERMINAL.has(current.status)) {
    throw new DbError(409, "invalid_transition",
      `Cannot clarify a task that is "${current.status}".`);
  }
  const clarifications = [
    ...(Array.isArray(current.clarifications) ? current.clarifications : []),
    { text, at: nowIso() },
  ].slice(-20);
  const next = {
    ...clearApproval(current),
    ...(gatedIncomplete(current) ? { status: "awaiting_approval" } : {}),
    clarifications,
    metadata: {
      ...(current.metadata && typeof current.metadata === "object" ? current.metadata : {}),
      clarifications,
    },
    updatedAt: nowIso(),
  };
  await kvPutJson(kv, taskKey(user, id), next);
  return next;
}

export async function transitionTask(env, user, id, action, note) {
  if (action === "clarify") return clarifyTask(env, user, id, note);
  const kv = requireKv(env);
  if (!TRANSITIONS[action]) {
    throw validation(`"action" must be one of: ${TASK_ACTIONS.join(", ")}.`);
  }
  const current = await getTask(env, user, id);
  if (!current) throw notFound("Task");
  const rule = TRANSITIONS[action];
  if (!rule.from.includes(current.status)) {
    throw new DbError(
      409,
      "invalid_transition",
      `Cannot ${action} a task that is "${current.status}".`
    );
  }
  const next = { ...current, ...rule.apply(current), updatedAt: nowIso() };
  if (action === "approve") {
    const gated = (current.steps || []).find((s) => s.requiresApproval && !["completed","skipped"].includes(s.status));
    if (!gated) throw new DbError(409, "invalid_transition", "Task has no gated step awaiting approval.");
    next.approval = {
      decision: "approved", at: nowIso(), by: user, stepId: gated.id,
      hash: await approvalHash(current), nonce: newId(),
      expiresAt: new Date(Date.now() + APPROVAL_TTL_MS).toISOString(), consumedAt: null,
    };
  }
  if (next.approval === null) delete next.approval;
  if (next.pausedFrom === null) delete next.pausedFrom;
  if (next.error === null) delete next.error;
  await kvPutJson(kv, taskKey(user, id), next);
  if (action === "cancel" || action === "reject" || action === "pause" || action === "resume") {
    // Single-writer control record (see taskControlKey). Resume
    // replaces a cancel/pause so the worker may claim again.
    await kv.put(taskControlKey(user, id), JSON.stringify({ action, at: nowIso() }),
      { expirationTtl: 30 * 24 * 60 * 60 });
  }
  return next;
}

// -------------------------------------------------------------- checkpoints
const ckptKey = (user, taskId, id) => `ckpt:${user}:${taskId}:${id}`;
const ckptIndexKey = (user, taskId) => `ckpt-index:${user}:${taskId}`;

// Snapshot progress on a task (step + free-form state, deep-redacted).
// Also stamps the task with the latest checkpoint id / step status.
export async function createCheckpoint(env, user, taskId, input = {}) {
  const kv = requireKv(env);
  requireGuestId(user);
  requireId(taskId, "taskId");
  const task = await getTask(env, user, taskId);
  if (!task) throw notFound("Task");
  const label = cleanShortText(input.label, "label", LIMITS.maxStepLabelChars) || "Checkpoint";
  let stepIndex = null;
  if (input.stepIndex !== undefined && input.stepIndex !== null) {
    stepIndex = Number(input.stepIndex);
    if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex >= task.steps.length) {
      throw validation('"stepIndex" must point at an existing plan step.');
    }
  }
  const checkpoint = {
    id: newId(),
    userId: user,
    taskId,
    label,
    ...(stepIndex !== null ? { stepIndex } : {}),
    ...(input.note !== undefined
      ? { note: cleanShortText(String(input.note), "note", 1000) }
      : {}),
    ...(input.state !== undefined ? { state: redactSecretsDeep(input.state) } : {}),
    createdAt: nowIso(),
  };
  await kvPutJson(kv, ckptKey(user, taskId, checkpoint.id), checkpoint);
  await indexAdd(kv, ckptIndexKey(user, taskId), checkpoint.id,
    LIMITS.maxCheckpointsPerTask, (id) => ckptKey(user, taskId, id));

  const steps = task.steps.map((step, i) => {
    if (stepIndex === null) return step;
    if (i < stepIndex) return { ...step, status: "completed" };
    if (i === stepIndex) {
      return { ...step, status: input.stepStatus === "completed" ? "completed" : "running" };
    }
    return step;
  });
  await kvPutJson(kv, taskKey(user, taskId), {
    ...task,
    steps,
    lastCheckpointId: checkpoint.id,
    updatedAt: nowIso(),
  });
  return checkpoint;
}

export async function listCheckpoints(env, user, taskId, { limit } = {}) {
  const kv = requireKv(env);
  requireGuestId(user);
  requireId(taskId, "taskId");
  return listByIndex(kv, ckptIndexKey(user, taskId),
    (id) => ckptKey(user, taskId, id),
    clampLimit(limit, 20, LIMITS.maxCheckpointsPerTask));
}

export async function getCheckpoint(env, user, taskId, id) {
  const kv = requireKv(env);
  requireGuestId(user);
  requireId(taskId, "taskId");
  requireId(id);
  return kvGetJson(kv, ckptKey(user, taskId, id));
}

export async function deleteCheckpoint(env, user, taskId, id) {
  const kv = requireKv(env);
  requireGuestId(user);
  requireId(taskId, "taskId");
  requireId(id);
  if (!(await kvGetJson(kv, ckptKey(user, taskId, id)))) return false;
  await kv.delete(ckptKey(user, taskId, id));
  await indexRemove(kv, ckptIndexKey(user, taskId), id);
  return true;
}

// --------------------------------------------------------------- artifacts
// Metadata only — file bodies stay in the file store (R2/KV/signed
// link, see _tools/file-store.js). Signed download tokens are stripped
// from stored URLs so KV never holds a live download capability.
const artifactKey = (user, id) => `artifact:${user}:${id}`;
const artifactIndexKey = (user) => `artifact-index:${user}`;

function cleanDownloadPath(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 500) {
    throw validation('"downloadUrl" must be a string of at most 500 characters.');
  }
  let path = value;
  try {
    path = new URL(value).pathname; // drop origin + signed ?t= token
  } catch {
    path = value.split(/[?#]/)[0];
  }
  if (!path.startsWith("/")) throw validation('"downloadUrl" must be a path or absolute URL.');
  return path;
}

export async function createArtifact(env, user, input = {}) {
  const kv = requireKv(env);
  requireGuestId(user);
  const name = cleanShortText(input.name ?? input.filename, "name",
    LIMITS.maxArtifactNameChars, { required: true });
  // Idempotent create: a clientRequestId (or explicit id) that already
  // exists returns the existing record instead of duplicating the task
  // when a create is retried after a network failure / page close.
  const clientRequestId = input.clientRequestId !== undefined
    ? requireId(input.clientRequestId, "clientRequestId") : null;
  const id = input.id !== undefined ? requireId(input.id)
    : clientRequestId || newId();
  if (input.id !== undefined || clientRequestId) {
    const existing = await kvGetJson(kv, artifactKey(user, id));
    if (existing) return { ...existing, deduped: true };
  }
  const downloadPath = cleanDownloadPath(input.downloadUrl ?? input.downloadPath);
  const artifact = {
    id,
    userId: user,
    name,
    mime: cleanShortText(input.mime ?? input.mimeType, "mime", 120) || "application/octet-stream",
    ...(typeof (input.sizeBytes ?? input.size) === "number"
      ? { sizeBytes: Math.max(0, Math.floor(input.sizeBytes ?? input.size)) }
      : {}),
    ...(typeof input.sha256 === "string" && /^[0-9a-f]{64}$/i.test(input.sha256)
      ? { sha256: input.sha256.toLowerCase() }
      : {}),
    ...(input.taskId !== undefined ? { taskId: requireId(input.taskId, "taskId") } : {}),
    ...(downloadPath ? { downloadPath } : {}),
    ...(input.kind !== undefined
      ? { kind: cleanShortText(String(input.kind), "kind", 40) }
      : {}),
    createdAt: nowIso(),
  };
  await kvPutJson(kv, artifactKey(user, id), artifact);
  await indexAdd(kv, artifactIndexKey(user), id, LIMITS.maxArtifactsPerUser,
    (x) => artifactKey(user, x));
  return artifact;
}

export async function listArtifacts(env, user, { limit, taskId } = {}) {
  const kv = requireKv(env);
  requireGuestId(user);
  const artifacts = await listByIndex(kv, artifactIndexKey(user),
    (id) => artifactKey(user, id), LIMITS.maxArtifactsPerUser);
  return artifacts
    .filter((a) => !taskId || a.taskId === taskId)
    .slice(0, clampLimit(limit, 50, LIMITS.maxArtifactsPerUser));
}

export async function getArtifact(env, user, id) {
  const kv = requireKv(env);
  requireGuestId(user);
  requireId(id);
  return kvGetJson(kv, artifactKey(user, id));
}

export async function deleteArtifact(env, user, id) {
  const kv = requireKv(env);
  requireGuestId(user);
  requireId(id);
  if (!(await kvGetJson(kv, artifactKey(user, id)))) return false;
  await kv.delete(artifactKey(user, id));
  await indexRemove(kv, artifactIndexKey(user), id);
  return true;
}


// ------------------------------------------------------- project store
// Persistent code projects (Phase A Step 3). Key layout:
//   project:{owner}:{projectId}            sealed project record
//   project-backup:{owner}:{projectId}     last sealed record written
//                                          before the primary commit
//   project-lease:{owner}:{projectId}      best-effort writer lease
//   task-project:{owner}:{taskId}          task -> active project
//   project-active:{owner}                 foreground active project
//   project-exec-scope:{owner}:{sha256}    per-scope execution counter
// Every record is sealed with a SHA-256 checksum over its canonical
// JSON (checksum field excluded). KV has no compare-and-swap, so the
// lease + fence/version re-checks are best-effort detection, never a
// claim of transactional isolation: a commit re-reads before writing
// (expected fence) and verifies fence token + checksum after writing,
// and any mismatch is surfaced as a retryable conflict / unverified
// commit instead of success. A corrupt primary falls back to the
// backup record and restores it; corrupt primary + backup is an
// explicit error, never a silently empty project.
export const PROJECT_LIMITS = Object.freeze({
  maxFiles: 20,
  maxFileChars: 50_000,
  maxProjectChars: 150_000,
  maxSerializedBytes: 1_000_000,
  maxExecutionsPerScope: 8,
  maxExecutionsLifetime: 40,
  writerLeaseTtlMs: 180_000,
});

export const projectKey = (owner, id) => `project:${owner}:${id}`;
export const projectBackupKey = (owner, id) => `project-backup:${owner}:${id}`;
export const projectLeaseKey = (owner, id) => `project-lease:${owner}:${id}`;
export const taskProjectKey = (owner, taskId) => `task-project:${owner}:${taskId}`;
export const projectActiveKey = (owner) => `project-active:${owner}`;
export const projectExecScopeKey = (owner, scopeHash) =>
  `project-exec-scope:${owner}:${scopeHash}`;

export async function sha256Hex(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Stable JSON: object keys sorted recursively, so checksums and
// fingerprints do not depend on insertion order.
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export async function sealRecord(record) {
  const { checksum: _drop, ...rest } = record;
  return { ...rest, checksum: await sha256Hex(canonicalJson(rest)) };
}

export async function verifySealedRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record) ||
      typeof record.checksum !== "string") return false;
  const { checksum, ...rest } = record;
  return checksum === (await sha256Hex(canonicalJson(rest)));
}

// Code-aware secret shapes: provider tokens / private keys / bearer /
// JWT / credential URLs, plus labelled assignments to a quoted literal
// or an env-style NAME=value. Reading a secret from the environment
// (os.environ[...], process.env.X, ${VAR}) is NOT flagged — only
// embedding the credential itself is. Callers reject (422) rather than
// redact, so secret-shaped content never reaches KV or a sandbox.
const CODE_SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bsk-(?:ant-|or-)?[A-Za-z0-9_-]{16,}\b/,
  /\bgsk_[A-Za-z0-9]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\b/, // JWT-shaped
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{4,}@/i, // credential URL
  /\b(?:api[_-]?key|client[_-]?secret|secret|password|passwd|access[_-]?token|auth[_-]?token|private[_-]?key)\s*[:=]\s*(["'`])[^"'`\s]{4,}\1/i,
  /^(?:export\s+)?[A-Z0-9_]*(?:API[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE[_-]?KEY)[A-Z0-9_]*\s*=\s*(?!\$\{|\$[A-Z_])[^\s#]{8,}$/m,
];
export function containsSecretShapedContent(text) {
  if (typeof text !== "string") return false;
  return CODE_SECRET_PATTERNS.some((re) => re.test(text));
}

async function kvGetRaw(kv, key) {
  try {
    return await kv.get(key);
  } catch {
    throw new DbError(503, "project_store_unavailable",
      "Project storage could not be read. Nothing was changed; retry.", { retryable: true });
  }
}
async function kvPutRaw(kv, key, value, what) {
  try {
    await kv.put(key, value);
  } catch {
    throw new DbError(503, "project_store_unavailable",
      `Project storage failed while writing ${what}. The operation was not confirmed; retry with the same operation.`,
      { retryable: true });
  }
}
function parseSealed(raw) {
  if (raw == null) return null;
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined; // corrupt, distinct from absent (null)
  }
}
// Returns the record when present + checksum-valid (+ optional async
// validate), null when absent, undefined when present-but-corrupt.
async function readSealed(kv, key, validate) {
  const record = parseSealed(await kvGetRaw(kv, key));
  if (record == null) return record;
  if (!(await verifySealedRecord(record))) return undefined;
  if (validate && !(await validate(record).catch(() => false))) return undefined;
  return record;
}

// Load a project record for exactly this owner (the owner is part of
// the key, so another owner's project id simply does not exist here).
// Corrupt/missing primary + valid backup -> backup is restored to the
// primary key and returned with recoveredFromBackup: true. Both
// corrupt -> 503 project_corrupt. Absent -> null.
export async function loadProjectRecord(env, owner, projectId, { validate } = {}) {
  const kv = requireKv(env);
  const primary = await readSealed(kv, projectKey(owner, projectId), validate);
  if (primary && primary.ownerId === owner && primary.id === projectId) {
    return { record: primary, recoveredFromBackup: false };
  }
  const backup = await readSealed(kv, projectBackupKey(owner, projectId), validate);
  if (backup && backup.ownerId === owner && backup.id === projectId) {
    let restoreFailed = false;
    try {
      await kv.put(projectKey(owner, projectId), JSON.stringify(backup));
    } catch { restoreFailed = true; }
    return { record: backup, recoveredFromBackup: true, restoreFailed };
  }
  if (primary === undefined || backup === undefined ||
      (primary && (primary.ownerId !== owner || primary.id !== projectId)) ||
      (backup && (backup.ownerId !== owner || backup.id !== projectId))) {
    throw new DbError(503, "project_corrupt",
      "The stored project failed its integrity check and no valid backup exists. It was not modified.",
      { retryable: true });
  }
  return null;
}

// Commit one sealed project record: serialized cap first (no partial
// write), expected-fence re-check, backup put, primary put, read-back
// verification of fence token + checksum. expectedFence is the fence
// the caller based its change on, or null for a create (must not
// already exist). Returns the sealed record as stored.
export async function commitProjectRecord(env, owner, record, { expectedFence } = {}) {
  const kv = requireKv(env);
  const sealed = await sealRecord(record);
  const serialized = JSON.stringify(sealed);
  const bytes = new TextEncoder().encode(serialized).length;
  if (bytes > PROJECT_LIMITS.maxSerializedBytes) {
    throw new DbError(413, "project_too_large",
      `Serialized project is ${bytes} bytes (max ${PROJECT_LIMITS.maxSerializedBytes}). Nothing was written.`);
  }
  const current = await readSealed(kv, projectKey(owner, record.id));
  if (expectedFence === null) {
    if (current) {
      throw new DbError(409, "project_version_conflict",
        "This project already exists; reload it instead of recreating it.", { retryable: true });
    }
  } else if (!current || current.fence !== expectedFence) {
    throw new DbError(409, "project_version_conflict",
      "The project changed since it was loaded (version/fence mismatch). Reload and retry; nothing was overwritten.",
      { retryable: true });
  }
  await kvPutRaw(kv, projectBackupKey(owner, record.id), serialized, "the project backup");
  await kvPutRaw(kv, projectKey(owner, record.id), serialized, "the project");
  const back = await readSealed(kv, projectKey(owner, record.id));
  if (!back || back.fence !== sealed.fence || back.fenceToken !== sealed.fenceToken ||
      back.checksum !== sealed.checksum) {
    throw new DbError(409, "project_commit_unverified",
      "The project write could not be verified (a concurrent writer may have won). Outcome is recoverable-unknown; reload before retrying.",
      { retryable: true });
  }
  return sealed;
}

// Best-effort writer lease (KV has no CAS): claim, then read back and
// verify our token won. Same opId may reclaim its own lease (retry
// after a crash); another live holder is a retryable 409. Expired
// leases are taken over. Release only deletes our own token.
export async function acquireProjectLease(env, owner, projectId,
    { opId, mode, taskId = null, stepId = null, ttlMs = PROJECT_LIMITS.writerLeaseTtlMs } = {}) {
  const kv = requireKv(env);
  const key = projectLeaseKey(owner, projectId);
  const existing = await readSealed(kv, key);
  const now = Date.now();
  if (existing && existing.expiresAtMs > now && existing.opId !== opId) {
    throw new DbError(409, "project_writer_lease_held",
      `Another writer (${existing.mode || "unknown"}${existing.taskId ? ` task ${existing.taskId}` : ""}) holds this project until ${new Date(existing.expiresAtMs).toISOString()}. Retry after it finishes.`,
      { retryable: true });
  }
  const lease = await sealRecord({
    ownerId: owner, projectId, opId: opId || null, mode: mode || null,
    taskId, stepId, token: newId(), acquiredAt: nowIso(),
    expiresAtMs: now + ttlMs,
  });
  await kvPutRaw(kv, key, JSON.stringify(lease), "the writer lease");
  const back = await readSealed(kv, key);
  if (!back || back.token !== lease.token) {
    throw new DbError(409, "project_writer_lease_held",
      "A concurrent writer claimed this project first. Retry after it finishes.",
      { retryable: true });
  }
  return lease;
}

export async function releaseProjectLease(env, owner, projectId, lease) {
  if (!lease?.token) return;
  const kv = kvBinding(env);
  if (!kv) return;
  try {
    const current = await readSealed(kv, projectLeaseKey(owner, projectId));
    if (current?.token === lease.token) await kv.delete(projectLeaseKey(owner, projectId));
  } catch { /* lease expiry is the backstop */ }
}

// Task -> project association. Registered only after the project
// commit itself verified; failure here is a retryable 503 so the
// caller reports no success and a retry (same deterministic project
// id) re-registers. Read-back verified.
export async function registerTaskProjectAssociation(env, owner, taskId, projectId) {
  const kv = requireKv(env);
  const key = taskProjectKey(owner, taskId);
  const existing = await readSealed(kv, key);
  const projectIds = [...new Set([
    ...(Array.isArray(existing?.projectIds) ? existing.projectIds : []), projectId,
  ])].slice(-50);
  const record = await sealRecord({
    ownerId: owner, taskId, activeProjectId: projectId, projectIds,
    createdAt: existing?.createdAt || nowIso(), updatedAt: nowIso(),
  });
  try {
    await kv.put(key, JSON.stringify(record));
  } catch {
    throw new DbError(503, "task_project_association_failed",
      `Project ${projectId} was saved but registering it for this task failed. Retry create_project to finish registration; do not create a different project.`,
      { retryable: true });
  }
  const back = await readSealed(kv, key);
  if (!back || back.activeProjectId !== projectId || !back.projectIds?.includes(projectId)) {
    throw new DbError(503, "task_project_association_failed",
      `Project ${projectId} was saved but its task registration could not be verified. Retry create_project to finish registration.`,
      { retryable: true });
  }
  return back;
}

export async function loadTaskProjectAssociation(env, owner, taskId) {
  const kv = requireKv(env);
  const record = await readSealed(kv, taskProjectKey(owner, taskId));
  if (!record || record.ownerId !== owner || record.taskId !== taskId ||
      typeof record.activeProjectId !== "string") return null;
  return record;
}

// Foreground active-project pointer (no task to associate with).
export async function setActiveProject(env, owner, projectId) {
  const kv = requireKv(env);
  const record = await sealRecord({
    ownerId: owner, activeProjectId: projectId, updatedAt: nowIso(),
  });
  try {
    await kv.put(projectActiveKey(owner), JSON.stringify(record));
  } catch {
    throw new DbError(503, "active_project_failed",
      `Project ${projectId} was saved but marking it active failed. Retry create_project to finish.`,
      { retryable: true });
  }
  const back = await readSealed(kv, projectActiveKey(owner));
  if (!back || back.activeProjectId !== projectId) {
    throw new DbError(503, "active_project_failed",
      `Project ${projectId} was saved but its active marker could not be verified. Retry create_project to finish.`,
      { retryable: true });
  }
  return back;
}

export async function loadActiveProject(env, owner) {
  const kv = requireKv(env);
  const record = await readSealed(kv, projectActiveKey(owner));
  return record?.ownerId === owner && typeof record.activeProjectId === "string"
    ? record.activeProjectId : null;
}

// Per-scope execution counter, deduped by opId so a retry of the same
// operation never double-counts. Cap breach is a 429 before anything
// runs. Best-effort under concurrency (fence token read-back).
export async function reserveExecutionScope(env, owner, scopeKey, opId,
    cap = PROJECT_LIMITS.maxExecutionsPerScope) {
  const kv = requireKv(env);
  const key = projectExecScopeKey(owner, await sha256Hex(String(scopeKey)));
  const existing = await readSealed(kv, key);
  const opIds = Array.isArray(existing?.opIds) ? existing.opIds : [];
  const count = Number.isInteger(existing?.count) ? existing.count : 0;
  if (opId && opIds.includes(opId)) return { count, cap, alreadyCounted: true };
  if (count >= cap) {
    throw new DbError(429, "code_quota_exhausted",
      `Execution limit for this scope reached (${cap}). Stop and report.`);
  }
  const record = await sealRecord({
    ownerId: owner, count: count + 1,
    opIds: [...opIds, opId].filter(Boolean).slice(-64),
    fenceToken: newId(), updatedAt: nowIso(),
  });
  await kvPutRaw(kv, key, JSON.stringify(record), "the execution counter");
  const back = await readSealed(kv, key);
  if (!back || back.fenceToken !== record.fenceToken) {
    throw new DbError(409, "project_version_conflict",
      "The execution counter changed concurrently. Retry; the code did not run.",
      { retryable: true });
  }
  return { count: record.count, cap, alreadyCounted: false };
}

export async function loadExecutionScopeCount(env, owner, scopeKey) {
  const kv = requireKv(env);
  const key = projectExecScopeKey(owner, await sha256Hex(String(scopeKey)));
  const record = await readSealed(kv, key);
  return Number.isInteger(record?.count) ? record.count : 0;
}

// ------------------------------------------------------------- HTTP helpers
// Shared by functions/api/memories.js and functions/api/tasks.js so the
// routes stay thin. Same conventions as chat.js: same-origin only, no
// CORS headers ever, security headers on every response.
export const SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Robots-Tag": "noindex",
  "Cache-Control": "no-store",
};

export function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

export function errorResponse(status, code, message, extraHeaders = {}) {
  return jsonResponse({ error: { code, message } }, status, extraHeaders);
}

export function dbErrorResponse(err) {
  if (err instanceof DbError) return errorResponse(err.status, err.code, err.message);
  return errorResponse(500, "internal_error", "Something went wrong. Please try again.");
}

export function isCrossOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).origin !== new URL(request.url).origin;
  } catch {
    return true;
  }
}

// Best-effort per-IP fixed window (one isolate only — see chat.js for
// the same limitation). Blunts loops, not a real quota.
const rateBuckets = new Map();
export function checkRateLimit(request, bucket, { max = 60, windowMs = 60_000 } = {}) {
  const ip = request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  let entry = rateBuckets.get(key);
  if (!entry || now - entry.windowStart >= windowMs) {
    if (!entry && rateBuckets.size >= 10_000) {
      rateBuckets.delete(rateBuckets.keys().next().value);
    }
    entry = { count: 0, windowStart: now };
    rateBuckets.set(key, entry);
  }
  entry.count += 1;
  return {
    allowed: entry.count <= max,
    retryAfterSeconds: Math.max(1, Math.ceil((entry.windowStart + windowMs - now) / 1000)),
  };
}

const MAX_BODY_BYTES = 64 * 1024;
export async function readJsonBody(request) {
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    throw new DbError(415, "unsupported_media_type", 'Content-Type must be "application/json".');
  }
  const raw = await request.text().catch(() => {
    throw validation("Could not read the request body.");
  });
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    throw new DbError(413, "payload_too_large", "Request body is too large.");
  }
  if (!raw.trim()) return {};
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw validation("Request body must be valid JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw validation("Request body must be a JSON object.");
  }
  return body;
}

// Common route prelude: cross-origin, OPTIONS, method allowlist, rate
// limit, storage presence. Returns a Response to send, or null to go on.
export function routePrelude(request, env, { methods, bucket }) {
  if (isCrossOrigin(request)) {
    return errorResponse(403, "cross_origin_forbidden", "Cross-origin requests are not allowed.");
  }
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { ...SECURITY_HEADERS, Allow: [...methods, "OPTIONS"].join(", ") },
    });
  }
  if (!methods.includes(request.method)) {
    return errorResponse(405, "method_not_allowed",
      `Only ${methods.join(", ")} are supported.`,
      { Allow: [...methods, "OPTIONS"].join(", ") });
  }
  const rate = checkRateLimit(request, bucket);
  if (!rate.allowed) {
    return errorResponse(429, "rate_limited",
      "Too many requests. Please wait a moment and try again.",
      { "Retry-After": String(rate.retryAfterSeconds) });
  }
  if (!isStorageConfigured(env)) {
    return errorResponse(503, "storage_not_configured",
      "Storage is not configured on the server (missing FATEEN_KV binding). Nothing was saved.");
  }
  return null;
}
