// One structured JSON log line per /api/chat request.
//
// Fields: evt, taskId, mode, stream, provider, model, steps, tools
// (tool NAMES only), latency_ms, status, outcome, error_code, plus
// session/quota flags. Never logs message text, memory, attachments,
// tool arguments/results, IPs, cookies or keys. Workers Logs (or
// `wrangler pages deployment tail`) picks the line up; LOG_CHAT=0
// silences it.
// Per-run quality fields (2026-12-25): tool_failures (tool name +
// error code only), tokens_in / tokens_out / tokens_estimated and
// cost_usd (null unless the operator configured rates) from the
// agent's usage ledger. LOG_SINK_URL additionally ships each line to
// an HTTP collector (./log-sink.js).

import { flagOff } from "./flags.js";

const MAX_TOOLS = 40;
const MAX_TOOL_FAILURES = 20;

export function createChatLog(env, { now = Date.now, sink, onFinish } = {}) {
  const enabled = !flagOff(env, "LOG_CHAT");
  const startedAt = now();
  const out = sink || ((line) => console.log(line));
  const fields = {
    evt: "chat",
    taskId: null,
    mode: null,
    stream: null,
    provider: null,
    model: null,
    steps: 0,
    tools: [],
    attachments: 0,
    session: false,
    tool_failures: [],
    tokens_in: null,
    tokens_out: null,
    tokens_estimated: null,
    cost_usd: null,
  };
  let finished = false;

  return {
    set(patch) {
      if (!patch || finished) return;
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) fields[k] = v;
    },
    // Feed raw orchestrator events: picks taskId, step count, tool names.
    event(event) {
      if (!event || finished) return;
      if (event.taskId && !fields.taskId) fields.taskId = String(event.taskId).slice(0, 80);
      if (event.event === "step" && event.status === "started" && typeof event.step === "number") {
        fields.steps = Math.max(fields.steps, event.step);
      }
      if (event.event === "tool" && event.status === "started" && event.tool && fields.tools.length < MAX_TOOLS) {
        fields.tools.push(String(event.tool).slice(0, 60));
      }
      if (event.event === "tool" && event.status === "failed" && event.tool &&
          fields.tool_failures.length < MAX_TOOL_FAILURES) {
        const code = typeof event.error?.code === "string" ? event.error.code
          : typeof event.error === "string" ? event.error : "tool_failed";
        fields.tool_failures.push({ tool: String(event.tool).slice(0, 60),
          code: code.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 60) });
      }
    },
    fromTask(task) {
      if (!task || typeof task !== "object" || finished) return;
      if (task.id && !fields.taskId) fields.taskId = String(task.id).slice(0, 80);
      if (typeof task.stepsUsed === "number") fields.steps = Math.max(fields.steps, task.stepsUsed);
      const usage = task.usage;
      if (usage && typeof usage === "object") {
        const num = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
        fields.tokens_in = num(usage.inputTokens);
        fields.tokens_out = num(usage.outputTokens);
        fields.tokens_estimated = Number.isFinite(usage.inputTokensEstimated)
          ? usage.inputTokensEstimated + (usage.outputTokensEstimated || 0) > 0 : null;
        fields.cost_usd = num(usage.costUsd);
      }
    },
    error(code) {
      if (finished) return;
      fields.error_code = typeof code === "string" && code ? code.slice(0, 80) : "internal_error";
    },
    // A failure that was recovered (e.g. answered by a fallback provider).
    clearError() {
      if (!finished) delete fields.error_code;
    },
    finish({ status, outcome } = {}) {
      if (finished) return null;
      finished = true;
      const line = {
        ...fields,
        latency_ms: Math.max(0, now() - startedAt),
        status: typeof status === "number" ? status : null,
        outcome:
          outcome ||
          (status === 499 ? "cancelled" : fields.error_code || status >= 400 ? "error" : "ok"),
        error_code: fields.error_code || null,
      };
      if (enabled) {
        try {
          out(JSON.stringify(line));
        } catch {
          /* logging must never break a request */
        }
      }
      if (onFinish) {
        try { onFinish(line); } catch { /* health never breaks chat */ }
      }
      return line;
    },
    get finished() {
      return finished;
    },
  };
}

// Wraps a Response so the log line is written when the body has been
// fully sent (streams), the client went away, or immediately for
// non-stream bodies. Cancellation still reaches the original stream,
// so a client disconnect keeps aborting the agent run.
export function logOnComplete(response, log) {
  const type = (response.headers.get("content-type") || "").toLowerCase();
  if (!response.body || !type.includes("text/event-stream")) {
    log.finish({ status: response.status });
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          log.finish({ status: response.status });
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        log.error("stream_failed");
        log.finish({ status: response.status, outcome: "error" });
        controller.error(err);
      }
    },
    cancel(reason) {
      log.finish({ status: response.status, outcome: "cancelled" });
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, headers: response.headers });
}
