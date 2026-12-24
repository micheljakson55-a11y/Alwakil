// Task-state storage: local today, D1/KV/R2 adapter interfaces for
// when persistence is actually provisioned.
//
// Adapter interface every backend must implement:
//   {
//     kind: "local" | "d1" | "kv" | "r2",
//     persistence: "local" | "durable",
//     saveTask(task): Promise<void>,        // upsert by task.id
//     getTask(id): Promise<task | null>,
//     listTasks(limit?): Promise<task[]>,   // newest first
//   }
// Task snapshots contain metadata only (steps, tool names/status,
// artifact metadata) — artifact *content* is returned to the client
// inline today and would move to R2 under the interface below.
//
// Planned durable backends (NOT wired: no bindings exist in the Pages
// project yet, and writing to a guessed schema would be worse than
// honest local state):
//
// D1 (binding env.DB) — task records + audit log + approvals:
//   CREATE TABLE agent_tasks (
//     id TEXT PRIMARY KEY, user_id TEXT, status TEXT NOT NULL,
//     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
//     steps_json TEXT NOT NULL, artifacts_json TEXT NOT NULL,
//     error_code TEXT
//   );
//   CREATE TABLE tool_approvals (
//     id TEXT PRIMARY KEY, task_id TEXT NOT NULL, user_id TEXT NOT NULL,
//     tool TEXT NOT NULL, args_hash TEXT NOT NULL,
//     decision TEXT NOT NULL, created_at INTEGER NOT NULL,
//     expires_at INTEGER NOT NULL, used_at INTEGER
//   );
//   saveTask = INSERT ... ON CONFLICT(id) DO UPDATE; approvals are
//   single-use and bound to user+tool+args_hash (see _tools/approval.js).
//
// KV (binding env.TASKS_KV) — hot task state / rate-limit counters:
//   key `task:{id}` -> JSON snapshot, expirationTtl 86400;
//   key `ratelimit:{userId}:{window}` -> count. Eventually consistent,
//   so KV must never be the approval/audit source of truth (D1 is).
//
// R2 (binding env.ARTIFACTS_R2) — artifact file bodies:
//   key `artifacts/{taskId}/{artifactId}-{filename}`, value = bytes,
//   httpMetadata.contentType = artifact.mimeType, customMetadata =
//   { taskId, format, sizeBytes }. Downloads go through a signed,
//   expiring URL or an authenticated route — never a public bucket,
//   and HTML artifacts are served with a sandboxing CSP / as
//   attachment so they cannot run in the app origin.
//
// createTaskStore(env) detects those bindings and reports them, but
// still returns the local store until the schema above is migrated
// and the adapters are implemented + tested. Local state lives in
// one Worker isolate: it survives across requests on that isolate,
// resets on recycle, and is not shared between regions. The full
// task state is also returned to the client in every response, so
// nothing depends on the isolate remembering it.

const MAX_LOCAL_TASKS = 100;

function clone(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

export class LocalTaskStore {
  constructor() {
    this.kind = "local";
    this.persistence = "local";
    this.tasks = new Map(); // id -> snapshot, insertion ordered
  }

  async saveTask(task) {
    if (!task?.id) return;
    this.tasks.delete(task.id);
    this.tasks.set(task.id, clone(task));
    while (this.tasks.size > MAX_LOCAL_TASKS) {
      this.tasks.delete(this.tasks.keys().next().value);
    }
  }

  async getTask(id) {
    const task = this.tasks.get(id);
    return task ? clone(task) : null;
  }

  async listTasks(limit = 20) {
    return [...this.tasks.values()].slice(-limit).reverse().map(clone);
  }
}

// One store per isolate, shared across requests (see header limits).
const sharedLocalStore = new LocalTaskStore();

export function detectStorageBindings(env) {
  const found = [];
  if (env?.DB) found.push("d1:DB");
  if (env?.TASKS_KV || env?.KV) found.push("kv:TASKS_KV");
  if (env?.ARTIFACTS_R2 || env?.R2) found.push("r2:ARTIFACTS_R2");
  return found;
}

export function createTaskStore(env) {
  const store = sharedLocalStore;
  // Surfaced on the task state so the client/operator can see that
  // persistence is local even if a binding was added prematurely.
  store.detectedBindings = detectStorageBindings(env);
  return store;
}
