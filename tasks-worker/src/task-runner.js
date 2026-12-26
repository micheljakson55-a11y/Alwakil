// TaskRunner Durable Object wrapper (Hark #34, slice 1).
//
// NOT YET EXPORTED from tasks-worker/src/index.js and no wrangler
// migration yet: slice 2 adds the export + [[durable_objects.bindings]]
// + new_sqlite_classes migration + Pages TASK_RUNNER binding and gates
// every call behind TASK_RUNTIME=do (default kv = today's path,
// byte-identical). Until then this file is inert and importing it
// changes no runtime behaviour.
//
// Atomicity: every operation runs inside ctx.blockConcurrencyWhile, so
// load -> transition -> persist is one serialized unit per task. That
// is the compare-and-swap KV cannot give: two simultaneous claims, or
// a cancel racing a checkpoint, resolve in exactly one order.
// Storage is the DO SQLite-backed key-value API (one "state" row);
// free-plan row budgets are ample at one row per transition
// (docs/task-runtime-do.md).

import {
  nextTaskRunnerAlarm, taskRunnerAlarm, taskRunnerCheckpoint,
  taskRunnerClaim, taskRunnerControl, taskRunnerEvents, taskRunnerStart,
} from "./task-runner-core.js";

const OPS = {
  "/start": taskRunnerStart,
  "/claim": taskRunnerClaim,
  "/checkpoint": taskRunnerCheckpoint,
  "/control": taskRunnerControl,
  "/events": taskRunnerEvents,
};

export class TaskRunner {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async apply(op, input) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const raw = await this.ctx.storage.get("state");
      const { state, result } = op(raw || null, input || {}, Date.now());
      if (state) {
        await this.ctx.storage.put("state", state);
        const alarm = nextTaskRunnerAlarm(state);
        if (alarm) await this.ctx.storage.setAlarm(alarm);
        else await this.ctx.storage.deleteAlarm();
      }
      return result;
    });
  }

  async alarm() {
    await this.apply(taskRunnerAlarm, {});
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    const op = OPS[pathname];
    if (!op) {
      return Response.json({ ok: false, code: "not_found" }, { status: 404 });
    }
    let body = {};
    try { body = await request.json(); } catch { /* empty body */ }
    const result = await this.apply(op, body);
    return Response.json(result, { status: result.ok ? 200 : 409 });
  }
}
