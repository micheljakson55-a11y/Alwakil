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
} from "../_db.js";

export async function onRequest(context) {
  const { request, env } = context;
  const prelude = routePrelude(request, env, {
    methods: ["GET", "POST", "PATCH"],
    bucket: "tasks",
  });
  if (prelude) return prelude;

  const url = new URL(request.url);
  try {
    if (request.method === "GET") {
      const guestId = requireGuestId(url.searchParams.get("guestId"));
      const id = url.searchParams.get("id");
      if (id) {
        const task = await getTask(env, guestId, id);
        if (!task) return errorResponse(404, "not_found", "Task was not found.");
        return jsonResponse({ task });
      }
      const tasks = await listTasks(env, guestId, {
        limit: url.searchParams.get("limit") || undefined,
        status: url.searchParams.get("status") || undefined,
      });
      return jsonResponse({ tasks });
    }

    const body = await readJsonBody(request);
    const guestId = requireGuestId(body.guestId ?? url.searchParams.get("guestId"));

    if (request.method === "POST" && body.action) {
      const id = body.id ?? body.taskId ?? url.searchParams.get("id");
      if (!id) return errorResponse(400, "invalid_request", '"id" is required.');
      const task = await transitionTask(env, guestId, id, body.action,
        body.note ?? body.clarification ?? body.text ?? body.message);
      if (body.action === "resume" || body.action === "approve") { try { await env.TASK_QUEUE?.send({ taskId: task.id, guestId }); } catch {} }
      return jsonResponse({ task });
    }
    if (request.method === "POST") {
      const task = await createTask(env, guestId, body);
      // Deduped retry of an earlier create: do not enqueue twice.
      if (!task.deduped && task.status !== "awaiting_approval") {
        try { await env.TASK_QUEUE?.send({ taskId: task.id, guestId }); } catch {}
      }
      return jsonResponse(
        {
          task,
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
    return jsonResponse({ task });
  } catch (err) {
    return dbErrorResponse(err);
  }
}
