// /api/schedules — reminders, recurring tasks, in-app notifications.
//
//   GET  -> { schedules, notifications, unread, timezone }
//   POST { action:"create", kind, title, prompt?/message?,
//          localDateTime|runAt, timezone?, recurrence?, interval?,
//          weekdays?, clientRequestId? } -> 201 { schedule }
//   POST { action:"pause"|"resume"|"cancel", id } -> { schedule }
//   POST { action:"run_due" } -> { fired:[...] }
//   POST { action:"read_notification", id } -> { notification }
//   POST { action:"read_all_notifications" } -> { changed }
//
// Auth: a signed guest session bound to a gid is always required
// (like /api/account); a body guestId must match it. Notifications
// are in-app only — there is no Web Push subscription, and the UI
// must not claim otherwise.
import {
  dbErrorResponse, errorResponse, isValidGuestId, jsonResponse,
  readJsonBody, routePrelude,
} from "../_db.js";
import {
  DEFAULT_TIMEZONE, createSchedule, listNotifications, listSchedules,
  markAllNotificationsRead, markNotificationRead, runDueSchedules,
  toPublicNotification, toPublicSchedule, transitionSchedule,
} from "../_schedules.js";
import { withApiLog } from "../_security/gate.js";
import { sessionFromRequest } from "../_security/session.js";

export const onRequest = withApiLog("schedules", handleSchedules);

async function handleSchedules(context, meta = {}) {
  const { request, env } = context;
  const prelude = routePrelude(request, env, {
    methods: ["GET", "POST"], bucket: "schedules",
  });
  if (prelude) return prelude;
  const session = await sessionFromRequest(request, env);
  meta.session = Boolean(session);
  if (!session?.gid || !isValidGuestId(session.gid)) {
    return errorResponse(401, "session_required",
      "Please refresh the page to start a new session.",
      { "WWW-Authenticate": 'Cookie realm="fateen"' });
  }
  const gid = session.gid;
  try {
    if (request.method === "GET") {
      const [schedules, notifications] = await Promise.all([
        listSchedules(env, gid, { limit: 100 }),
        listNotifications(env, gid, { limit: 50 }),
      ]);
      return jsonResponse({
        schedules: schedules.map(toPublicSchedule),
        notifications: notifications.map(toPublicNotification),
        unread: notifications.filter((n) => !n.readAt).length,
        timezone: DEFAULT_TIMEZONE,
      });
    }
    if (!request.headers.get("origin")) {
      return errorResponse(403, "origin_required",
        "Requests must come from the Fateen app.");
    }
    const body = await readJsonBody(request);
    if (body.guestId !== undefined && body.guestId !== gid) {
      return errorResponse(403, "guest_mismatch",
        "This session does not belong to the requested guest.");
    }
    const action = typeof body.action === "string" ? body.action : "create";
    meta.action = action.slice(0, 32);
    if (action === "create") {
      const { schedule, deduped } = await createSchedule(env, gid, body);
      return jsonResponse(
        { schedule: toPublicSchedule(schedule), ...(deduped ? { deduped: true } : {}) },
        deduped ? 200 : 201);
    }
    if (["pause", "resume", "cancel"].includes(action)) {
      if (!body.id) return errorResponse(400, "invalid_request", '"id" is required.');
      const schedule = await transitionSchedule(env, gid, body.id, action);
      return jsonResponse({ schedule: toPublicSchedule(schedule) });
    }
    if (action === "run_due") {
      const fired = await runDueSchedules(env, gid);
      return jsonResponse({ fired });
    }
    if (action === "read_notification") {
      if (!body.id) return errorResponse(400, "invalid_request", '"id" is required.');
      const notification = await markNotificationRead(env, gid, body.id);
      return jsonResponse({ notification: toPublicNotification(notification) });
    }
    if (action === "read_all_notifications") {
      return jsonResponse({ changed: await markAllNotificationsRead(env, gid) });
    }
    return errorResponse(400, "invalid_request",
      '"action" must be "create", "pause", "resume", "cancel", "run_due", "read_notification" or "read_all_notifications".');
  } catch (err) {
    return dbErrorResponse(err);
  }
}
