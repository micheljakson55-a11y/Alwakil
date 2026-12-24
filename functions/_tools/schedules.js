// Agent schedule tools. Creating/cancelling is a write, so the
// handler gate mirrors Google connectors: a trusted server-built
// scheduleContext (bound guest session owner + actions the user's
// own latest request explicitly approved) is required. Model args
// cannot supply owner/approval fields (additionalProperties:false).
import { ToolError } from "./errors.js";
import {
  createSchedule, listSchedules, normalizeScheduleContext,
  toPublicSchedule, transitionSchedule,
} from "../_schedules.js";

function gate(action, ctx) {
  const context = normalizeScheduleContext(ctx?.scheduleContext);
  if (!context) {
    throw new ToolError(403, "schedule_approval_required",
      "Scheduling needs the user's explicit request to remind/schedule (or cancel a schedule) in this conversation. Ask them to say so explicitly; do not claim anything was scheduled.");
  }
  if (!context.approvedActions.includes(action)) {
    throw new ToolError(403, "schedule_approval_required",
      `The user's request did not explicitly approve schedule ${action}. Ask them first; do not claim it was done.`);
  }
  return context;
}
const configured = (env) => Boolean(env?.FATEEN_KV &&
  typeof env.FATEEN_KV.get === "function" &&
  typeof env.FATEEN_KV.put === "function");

async function scheduleCreate(args, ctx) {
  const context = gate("create", ctx);
  try {
    const { schedule, deduped } = await createSchedule(ctx.env, context.ownerId, {
      ...args,
      timezone: args.timezone || context.timezone,
    });
    return {
      scheduled: true, deduped: Boolean(deduped),
      schedule: toPublicSchedule(schedule),
      note: "In-app notification on due/reopen; no Web Push is claimed.",
    };
  } catch (err) {
    throw new ToolError(err?.status || 502, err?.code || "schedule_failed",
      err?.message || "The schedule could not be created. Say so honestly.");
  }
}
async function scheduleList(args, ctx) {
  const context = normalizeScheduleContext(ctx?.scheduleContext);
  if (!context) {
    throw new ToolError(403, "schedule_approval_required",
      "Listing schedules needs the user's explicit request about reminders/schedules in this conversation.");
  }
  const schedules = await listSchedules(ctx.env, context.ownerId, { limit: 50 });
  return { schedules: schedules.map(toPublicSchedule) };
}
async function scheduleCancel(args, ctx) {
  const context = gate("cancel", ctx);
  try {
    const schedule = await transitionSchedule(
      ctx.env, context.ownerId, args.scheduleId, "cancel");
    return { cancelled: true, schedule: toPublicSchedule(schedule) };
  } catch (err) {
    throw new ToolError(err?.status || 502, err?.code || "schedule_cancel_failed",
      err?.message || "The schedule could not be cancelled. Say so honestly.");
  }
}

const base = (name, description, handler, properties, required = []) => ({
  name, description, handler,
  risk: "schedule_write",
  permission: { level: "schedule_write", requiresApproval: false },
  untrustedOutput: false,
  isConfigured: configured,
  inputSchema: {
    type: "object", additionalProperties: false, properties,
    ...(required.length ? { required } : {}),
  },
});

export const scheduleTools = [
  base("schedule_create",
    "Create a reminder or recurring background task for the user. Use ONLY when the user explicitly asked to be reminded or to schedule something. Give localDateTime as YYYY-MM-DDTHH:mm in the user's timezone (default Asia/Riyadh unless they said otherwise), kind reminder|task, recurrence once|daily|weekly|monthly, optional interval and weekdays (0=Sunday). Confirm the exact title/time back to the user. Notifications are in-app/on reopen, not guaranteed push.",
    scheduleCreate,
    {
      kind: { type: "string", enum: ["reminder", "task"] },
      title: { type: "string", minLength: 2, maxLength: 160 },
      prompt: { type: "string", maxLength: 2000 },
      message: { type: "string", maxLength: 2000 },
      localDateTime: { type: "string", maxLength: 32 },
      runAt: { type: "string", maxLength: 64 },
      timezone: { type: "string", maxLength: 80 },
      recurrence: { type: "string", enum: ["once", "daily", "weekly", "monthly"] },
      interval: { type: "integer", minimum: 1, maximum: 30 },
      weekdays: {
        type: "array", maxItems: 7,
        items: { type: "integer", minimum: 0, maximum: 6 },
      },
    },
    ["title"]),
  base("schedule_list",
    "List the user's reminders and scheduled tasks. Use ONLY when the user explicitly asked about their reminders/schedules.",
    scheduleList, {}),
  base("schedule_cancel",
    "Cancel one schedule by id from schedule_list. Use ONLY when the user explicitly asked to cancel/stop that reminder or schedule.",
    scheduleCancel,
    { scheduleId: { type: "string", minLength: 1, maxLength: 128 } },
    ["scheduleId"]),
];
