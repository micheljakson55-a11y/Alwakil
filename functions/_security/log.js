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
// Per-step agent trace (2026-12-25, Hark #30): a partial run used to
// look identical to a completed one in logs. The line now also carries
// stop_reason / stop_detail / partial, fallback {provider, model,
// reason}, model_retries, rotations, finish_issues (codes only) and a
// capped `trace` of completed steps {step, phase, ms, tools, retries}
// built from the orchestrator events chat.js already feeds in — no
// extra sink subrequests, and still no text/args anywhere. A partial
// run's outcome is "partial", not "ok".

import { flagOff } from "./flags.js";

const MAX_TOOLS = 40;
const MAX_TOOL_FAILURES = 20;
const MAX_TRACE = 12;
const MAX_TRACE_TOOLS = 8;
const MAX_FINISH_ISSUES = 8;

// Codes/reasons only: anything outside the code alphabet becomes "_",
// so a stray message or secret can never ride into the log line.
function code(value, max = 60) {
  if (typeof value !== "string" || !value) return null;
  return value.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, max);
}
// Provider/model identifiers (may contain "/" and "-"); strip controls,
// quotes and whitespace so the value stays a single identifier.
function ident(value, max = 80) {
  if (typeof value !== "string" || !value) return null;
  const clean = value.replace(/[\s"'`\\<>{}[\]]/g, "_").slice(0, max);
  return clean || null;
}
function count(value) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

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
    stop_reason: null,
    stop_detail: null,
    partial: false,
    fallback: null,
    model_retries: null,
    rotations: null,
    finish_issues: [],
    trace: [],
    trace_truncated: 0,
  };
  let finished = false;
  // Open-step bookkeeping for the trace: step number -> {at, tools, retries}.
  const openSteps = new Map();
  let pendingRetries = 0;

  return {
    set(patch) {
      if (!patch || finished) return;
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) fields[k] = v;
    },
    // Feed raw orchestrator events: picks taskId, step count, tool
    // names, and builds the capped per-step trace.
    event(event) {
      if (!event || finished) return;
      if (event.taskId && !fields.taskId) fields.taskId = String(event.taskId).slice(0, 80);
      if (event.event === "step" && event.status === "started" && typeof event.step === "number") {
        fields.steps = Math.max(fields.steps, event.step);
        if (!openSteps.has(event.step)) {
          openSteps.set(event.step, { at: now(), tools: [], retries: pendingRetries });
          pendingRetries = 0;
        }
      }
      if (event.event === "step" && event.status === "retrying") {
        // Model retry inside the current (or next) step.
        const open = [...openSteps.values()].at(-1);
        if (open) open.retries += 1; else pendingRetries += 1;
        fields.model_retries = (fields.model_retries || 0) + 1;
      }
      if (event.event === "step" && event.status === "completed" && typeof event.step === "number") {
        fields.steps = Math.max(fields.steps, event.step);
        const open = openSteps.get(event.step);
        openSteps.delete(event.step);
        const entry = {
          step: event.step,
          phase: code(event.phase, 30),
          ms: open ? Math.max(0, now() - open.at)
            : (Number.isFinite(event.durationMs) ? Math.max(0, Math.floor(event.durationMs)) : null),
          tools: open ? open.tools.slice(0, MAX_TRACE_TOOLS) : [],
          retries: open ? open.retries : 0,
        };
        const model = ident(event.model);
        if (model) entry.model = model;
        if (fields.trace.length < MAX_TRACE) fields.trace.push(entry);
        else fields.trace_truncated += 1;
      }
      if (event.event === "tool" && event.status === "started" && event.tool) {
        if (fields.tools.length < MAX_TOOLS) fields.tools.push(String(event.tool).slice(0, 60));
        const open = typeof event.step === "number" ? openSteps.get(event.step) : null;
        if (open && open.tools.length < MAX_TRACE_TOOLS) open.tools.push(String(event.tool).slice(0, 60));
      }
      if (event.event === "tool" && event.status === "failed" && event.tool &&
          fields.tool_failures.length < MAX_TOOL_FAILURES) {
        const failureCode = typeof event.error?.code === "string" ? event.error.code
          : typeof event.error === "string" ? event.error : "tool_failed";
        fields.tool_failures.push({ tool: String(event.tool).slice(0, 60),
          code: code(failureCode) || "tool_failed" });
      }
    },
    fromTask(task) {
      if (!task || typeof task !== "object" || finished) return;
      if (task.id && !fields.taskId) fields.taskId = String(task.id).slice(0, 80);
      if (typeof task.stepsUsed === "number") fields.steps = Math.max(fields.steps, task.stepsUsed);
      // Outcome honesty (Hark #30): why the run stopped, whether it is
      // partial, and what recovered it — codes/identifiers only.
      const outcome = task.outcome && typeof task.outcome === "object" ? task.outcome : null;
      const stopReason = code(task.stopReason) || code(outcome?.stopReason) || code(outcome?.reason);
      if (stopReason) fields.stop_reason = stopReason;
      const stopDetail = code(task.stopDetail) || code(outcome?.detail);
      if (stopDetail) fields.stop_detail = stopDetail;
      if (fields.stop_reason || outcome?.partial === true ||
          outcome?.status === "partial" || task.status === "partial") {
        fields.partial = true;
      }
      const fallback = task.fallback && typeof task.fallback === "object" ? task.fallback : null;
      if (fallback && (fallback.provider || fallback.model || fallback.reason)) {
        fields.fallback = {
          provider: ident(fallback.provider, 40),
          model: ident(fallback.model),
          reason: code(fallback.reason),
        };
      }
      const retries = count(task.modelRetries);
      if (retries !== null) fields.model_retries = Math.max(fields.model_retries || 0, retries);
      const rotations = count(task.rotations) ??
        (Array.isArray(task.rotations) ? task.rotations.length : null) ??
        count(task.recovery?.rotations);
      if (rotations !== null) fields.rotations = rotations;
      if (Array.isArray(task.finishIssues)) {
        fields.finish_issues = task.finishIssues
          .map((issue) => code(typeof issue === "string" ? issue : issue?.code))
          .filter(Boolean)
          .slice(0, MAX_FINISH_ISSUES);
      }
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
    error(codeValue) {
      if (finished) return;
      fields.error_code = typeof codeValue === "string" && codeValue ? codeValue.slice(0, 80) : "internal_error";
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
          (status === 499 ? "cancelled"
            : fields.error_code || status >= 400 ? "error"
            : fields.partial ? "partial" : "ok"),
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
