// /api/tasks — guest background tasks in KV (env.FATEEN_KV, see ../_db.js).
//
//   GET   ?guestId=<id>[&limit=50][&status=pending] -> { tasks: [...] }
//   GET   ?guestId=<id>&id=<taskId>                 -> { task } | 404
//   POST  { guestId, title?, prompt?/goal?, steps?/plan?, background? }
//         -> 201 { task, execution, deduped, note }
//         The task is recorded as "pending" with its plan steps
//         (a default 4-step plan when none is supplied). Honest
//         limit: no background runner is wired yet, so a pending
//         task does not execute by itself — the response says so.
//   PATCH { guestId, id, action: "cancel"|"resume"|"approve"|"pause"|"clarify",
//           note?/clarification? (required for clarify) }
//         -> { task } | 409 invalid_transition (with current status
//            in the message) | 404
//
// Same-origin only; guestId is an unauthenticated device id (see
// _db.js header). Without the FATEEN_KV binding every method answers
// an honest 503 storage_not_configured.
//
// Phase 1 gates (OFF by default, same flags as /api/chat — see
// ../_security/gate.js): STRICT_ORIGIN=1 refuses writes without an
// Origin, REQUIRE_SESSION=1 needs the signed guest session cookie, and
// with the RATE_LIMIT KV binding creating/resuming/approving a task
// counts against the daily quota (the worker's own /api/chat calls are
// then exempt). Worker internals (leases, idempotency keys, raw step
// errors) are stripped from responses unless DEBUG_TASKS=1. One JSON
// log line per request, never prompts, results or the guestId.

import {
  createTask,
  dbErrorResponse,
  errorResponse,
  getTask,
  jsonResponse,
  listTasks,
  readJsonBody,
  requireGuestId,
  routePrelude,
  transitionTask,
  TASK_ACTIONS,
} from "../_db.js";
import { clientIp } from "../_security/flags.js";
import { checkDailyQuota } from "../_security/quota.js";
import { guestBindingError, storageGate, toPublicStoredTask, withApiLog } from "../_security/gate.js";

// Creating, resuming or approving a task makes the worker spend model
// calls, so with the RATE_LIMIT KV binding it counts as one request
// against the daily quota. No-op (allowed) without the binding.
async function quotaError(request, env, session) {
  const quota = await checkDailyQuota(env, { ip: clientIp(request), sid: session?.sid });
  if (quota.allowed) return null;
  return errorResponse(
    429,
    "daily_limit_reached",
    "You have reached today's limit. Please come back tomorrow.",
    { "Retry-After": String(quota.retryAfterSeconds || 3600) }
  );
}

export const onRequest = withApiLog("tasks", handleTasks);

async function handleTasks(context, meta = {}) {
  const { request, env } = context;
  const prelude = routePrelude(request, env, {
    methods: ["GET", "POST", "PATCH"],
    bucket: "tasks",
  });
  if (prelude) return prelude;
  const gate = await storageGate(request, env);
  meta.session = Boolean(gate.session);
  meta.worker = gate.worker;
  if (gate.error) return gate.error;
  const pub = (task) => toPublicStoredTask(task, env);

  const url = new URL(request.url);
  try {
    if (request.method === "GET") {
      const guestId = requireGuestId(url.searchParams.get("guestId"));
      const bindErr = guestBindingError(env, gate.session, guestId, { worker: gate.worker });
      if (bindErr) return bindErr;
      const id = url.searchParams.get("id");
      if (id) {
        const task = await getTask(env, guestId, id);
        if (!task) return errorResponse(404, "not_found", "Task was not found.");
        return jsonResponse({ task: pub(task) });
      }
      const tasks = await listTasks(env, guestId, {
        limit: url.searchParams.get("limit") || undefined,
        status: url.searchParams.get("status") || undefined,
      });
      return jsonResponse({ tasks: tasks.map(pub) });
    }

    const body = await readJsonBody(request);
    const guestId = requireGuestId(body.guestId ?? url.searchParams.get("guestId"));
    const bindErr = guestBindingError(env, gate.session, guestId, { worker: gate.worker });
    if (bindErr) return bindErr;
    const action = typeof body.action === "string" ? body.action : "";
    meta.action = action ? (TASK_ACTIONS.includes(action) ? action : "other")
      : request.method === "POST" ? "create" : null;
    if (meta.action === "create" || action === "resume" || action === "approve") {
      const limited = await quotaError(request, env, gate.session);
      if (limited) return limited;
    }

    if (request.method === "POST" && body.action) {
      const id = body.id ?? body.taskId ?? url.searchParams.get("id");
      if (!id) return errorResponse(400, "invalid_request", '"id" is required.');
      const task = await transitionTask(env, guestId, id, body.action,
        body.note ?? body.clarification ?? body.text ?? body.message);
      if (body.action === "resume" || body.action === "approve") { try { await env.TASK_QUEUE?.send({ taskId: task.id, guestId }); } catch {} }
      return jsonResponse({ task: pub(task) });
    }
    if (request.method === "POST") {
      const task = await createTask(env, guestId, body);
      // Deduped retry of an earlier create: do not enqueue twice.
      if (!task.deduped && task.status !== "awaiting_approval") {
        try { await env.TASK_QUEUE?.send({ taskId: task.id, guestId }); } catch {}
      }
      return jsonResponse(
        {
          task: pub(task),
          execution: task.deduped ? task.status : "pending",
          deduped: !!task.deduped,
          note: "Task recorded as pending. The fateen-tasks background worker picks it up on its next cron tick.",
        },
        201
      );
    }

    // PATCH
    const id = body.id ?? url.searchParams.get("id");
    if (!id) {
      return errorResponse(400, "invalid_request", '"id" is required.');
    }
    const task = await transitionTask(env, guestId, id, body.action,
      body.note ?? body.clarification ?? body.text ?? body.message);
    // Approving/resuming must wake the worker now, not on cron.
    if (body.action === "resume" || body.action === "approve") {
      try { await env.TASK_QUEUE?.send({ taskId: task.id, guestId }); } catch {}
    }
    return jsonResponse({ task: pub(task) });
  } catch (err) {
    return dbErrorResponse(err);
  }
}
