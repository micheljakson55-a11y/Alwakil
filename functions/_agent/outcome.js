// Run outcome + partial-answer synthesis (2026-12-25 reliability pass).
//
// Every agent run ends with exactly one public stop reason:
//
//   completed       the model finished the task normally
//   partial_budget  the run stopped early on a limit: step/tool budget,
//                   token/cost cap, time, a loop with no progress, or an
//                   answer still cut off after continuation
//   partial_quota   the model provider ran out of quota / was
//                   unavailable mid-task and the answer was finished
//                   from what had been gathered (text fallback or
//                   deterministic synthesis)
//   error           the run threw (attached to the thrown error)
//
// `detail` keeps the precise internal cause (exhausted, stalled,
// budget, timeout, provider_fallback, quota, empty_final, max_tokens,
// …) for logs and tests. Consumers (SSE done event, worker, logs)
// should branch on `stopReason` only.

export const STOP_REASONS = Object.freeze({
  COMPLETED: "completed",
  PARTIAL_BUDGET: "partial_budget",
  PARTIAL_QUOTA: "partial_quota",
  ERROR: "error",
});

const QUOTA_DETAILS = new Set([
  "provider_fallback",
  "quota",
  "provider_unavailable",
]);

// Map an internal detail to the public stop reason.
export function stopReasonFor(detail) {
  if (!detail) return STOP_REASONS.COMPLETED;
  if (detail === "error") return STOP_REASONS.ERROR;
  if (QUOTA_DETAILS.has(detail)) return STOP_REASONS.PARTIAL_QUOTA;
  return STOP_REASONS.PARTIAL_BUDGET;
}

export function buildOutcome({ detail = null, continuation = null } = {}) {
  const stopReason = stopReasonFor(detail);
  return {
    stopReason,
    detail: detail || null,
    partial: stopReason === STOP_REASONS.PARTIAL_BUDGET ||
      stopReason === STOP_REASONS.PARTIAL_QUOTA,
    ...(continuation ? { continuation } : {}),
  };
}

const clip = (value, max) => {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

// Deterministic last-resort answer built only from what the run
// actually gathered (recorded sources, tool summaries, artifacts).
// Used when the model cannot produce a final answer at all (empty
// forced final, provider quota with no text fallback). Never invents
// facts: it lists what was found, says plainly that the task is not
// finished, and how to continue.
export function synthesizePartialAnswer({
  sources = [],
  steps = [],
  artifacts = [],
  arabic = true,
  reason = "partial_budget",
} = {}) {
  const lines = [];
  const quota = reason === STOP_REASONS.PARTIAL_QUOTA;
  if (arabic) {
    lines.push(quota
      ? "ما قدرت أكمّل المهمة كاملة لأن خدمة الذكاء الاصطناعي مشغولة حالياً، وهذا اللي جمعته لين الحين:"
      : "ما خلّصت المهمة كاملة ضمن الحدّ المتاح لهذا الطلب، وهذا اللي جمعته لين الحين:");
  } else {
    lines.push(quota
      ? "I couldn't finish the whole task because the AI service is busy right now. Here is what I gathered so far:"
      : "I couldn't finish the whole task within this request's limits. Here is what I gathered so far:");
  }
  const usable = (Array.isArray(sources) ? sources : []).filter((s) => s?.url).slice(0, 8);
  if (usable.length) {
    lines.push("");
    for (const s of usable) {
      const extract = clip(s.extract, 220);
      lines.push(`- [${clip(s.title || s.url, 120)}](${s.url})${extract ? ` — ${extract}` : ""}`);
    }
  }
  const done = [];
  for (const step of Array.isArray(steps) ? steps : []) {
    for (const t of step?.tools || []) {
      if (t?.status === "completed" && t.summary && !t.duplicate) {
        done.push(`${t.name}: ${clip(t.summary, 140)}`);
      }
    }
  }
  if (!usable.length && done.length) {
    lines.push("");
    for (const d of done.slice(0, 8)) lines.push(`- ${d}`);
  }
  const files = (Array.isArray(artifacts) ? artifacts : []).map((a) => a?.filename).filter(Boolean);
  if (files.length) {
    lines.push("");
    lines.push(arabic ? `الملفات الجاهزة: ${files.join("، ")}` : `Files ready: ${files.join(", ")}`);
  }
  if (!usable.length && !done.length && !files.length) {
    lines.push(arabic ? "- ما وصلت لنتائج قابلة للاستخدام بعد." : "- No usable results yet.");
  }
  lines.push("");
  lines.push(arabic
    ? "قل «كمّل» وأكمل من حيث وقفت."
    : "Say \"continue\" and I'll pick up where I stopped.");
  return lines.join("\n");
}
