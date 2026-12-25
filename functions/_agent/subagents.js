// Bounded subagents: depth 1, read/artifact tools subset, explicit budget.
export const SUBAGENT_LIMITS = Object.freeze({
  maxDepth: 1,
  maxParallel: 3,
  maxSteps: 3,
  maxToolCalls: 4,
  maxPoints: 4,
  defaultTimeoutMs: 25_000,
});

const ALLOWED = new Set([
  "web_search",
  "fetch_page",
  "browser_inspect",
  "browser_screenshot",
]);

export function planSubagents(objective, { branches = [] } = {}) {
  const list = (branches.length ? branches : [objective])
    .filter((b) => typeof b === "string" && b.trim())
    .slice(0, SUBAGENT_LIMITS.maxParallel);
  return list.map((b, i) => ({
    id: `sub-${i + 1}`,
    objective: String(b).trim().slice(0, 1000),
    depth: 1,
    tools: [...ALLOWED],
    budget: { ...SUBAGENT_LIMITS },
    status: "pending",
  }));
}

export function validateSubagent(s, parentTools = []) {
  return Boolean(
    s &&
      s.depth <= SUBAGENT_LIMITS.maxDepth &&
      Array.isArray(s.tools) &&
      s.tools.every(
        (t) => ALLOWED.has(t) && (!parentTools.length || parentTools.includes(t))
      ) &&
      s.budget &&
      Number.isFinite(s.budget.maxPoints) &&
      s.budget.maxPoints <= SUBAGENT_LIMITS.maxPoints
  );
}

// Heuristic detector for independent read-only comparison/research branches.
export function detectParallelBranches(text, { maxBranches = SUBAGENT_LIMITS.maxParallel } = {}) {
  const raw = String(text || "").trim();
  if (!raw || raw.length < 18) return [];
  const cap = Math.max(2, Math.min(SUBAGENT_LIMITS.maxParallel, maxBranches));

  // Match "compare X vs Y (vs Z)" or "قارن بين X و Y (و Z)".
  const compareEn = /\b(?:compare|difference between|pros and cons of)\s+([^?.!\n]{3,200})/i.exec(raw);
  if (compareEn) {
    const items = compareEn[1]
      .split(/\s*(?:,\s*(?:and\s+)?|\bvs\.?\b|\bversus\b|\band\b)\s*/i)
      .map((x) => x.replace(/^(?:the|a|an)\s+/i, "").trim())
      .filter((x) => x.length >= 2 && x.length <= 80);
    if (items.length >= 2) {
      return [...new Set(items)].slice(0, cap).map((item) => `Research key facts, pros, cons, and pricing for: ${item}`);
    }
  }

  const compareAr = /(?:قارن بين|الفرق بين|مقارنة بين)\s+([^؟.!\n]{3,200})/.exec(raw);
  if (compareAr) {
    const items = compareAr[1]
      .split(/\s*(?:،|,\s*|\s+و\s+|\s+مقابل\s+|\s+أم\s+|\s+أو\s+)\s*/)
      .map((x) => x.trim())
      .filter((x) => x.length >= 2 && x.length <= 80);
    if (items.length >= 2) {
      return [...new Set(items)].slice(0, cap).map((item) => `ابحث عن الحقائق والمزايا والعيوب والتكلفة لـ: ${item}`);
    }
  }

  return [];
}

function withSubagentTimeout(promise, timeoutMs, signal) {
  const ms = Math.max(50, Math.min(60_000, Number(timeoutMs) || SUBAGENT_LIMITS.defaultTimeoutMs));
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onParentAbort, { once: true });
  }
  let timer;
  const timed = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Subagent timed out after ${ms}ms`);
      err.code = "subagent_timeout";
      controller.abort(err);
      reject(err);
    }, ms);
  });
  return {
    signal: controller.signal,
    run: Promise.race([
      Promise.resolve().then(() => promise(controller.signal)),
      timed,
    ]).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onParentAbort);
    }),
  };
}

export async function runBoundedSubagents(
  specs,
  runner,
  { parentTools = [], signal = null, timeoutMs = SUBAGENT_LIMITS.defaultTimeoutMs } = {}
) {
  if (typeof runner !== "function") throw new TypeError("runner required");
  const valid = (Array.isArray(specs) ? specs : [])
    .filter((s) => validateSubagent(s, parentTools))
    .slice(0, SUBAGENT_LIMITS.maxParallel);

  const settled = await Promise.allSettled(
    valid.map((spec) => {
      const { run } = withSubagentTimeout(
        (subSignal) => runner(spec, { signal: subSignal }),
        spec.budget?.timeoutMs || timeoutMs,
        signal
      );
      return run;
    })
  );

  return settled.map((r, i) =>
    r.status === "fulfilled"
      ? { id: valid[i].id, objective: valid[i].objective, ok: true, result: r.value }
      : {
          id: valid[i].id,
          objective: valid[i].objective,
          ok: false,
          error: String(r.reason?.message || r.reason).slice(0, 300),
          ...(r.reason?.code ? { code: String(r.reason.code).slice(0, 64) } : {}),
        }
  );
}

export function mergeSubagentResults(outcomes = []) {
  const list = Array.isArray(outcomes) ? outcomes : [];
  const seenUrls = new Set();
  const sources = [];
  const artifacts = [];
  const findings = [];
  const errors = [];

  for (const out of list) {
    if (!out?.ok) {
      errors.push({ id: out?.id || "sub", error: String(out?.error || "failed").slice(0, 300) });
      continue;
    }
    const res = out.result && typeof out.result === "object" ? out.result : { text: out.result };
    if (typeof res.text === "string" && res.text.trim()) {
      findings.push({ id: out.id, objective: out.objective || "", text: res.text.trim() });
    }
    for (const src of Array.isArray(res.sources) ? res.sources : []) {
      const url = typeof src?.url === "string" ? src.url.trim() : "";
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      sources.push(src);
    }
    for (const art of Array.isArray(res.artifacts) ? res.artifacts : []) {
      if (art) artifacts.push(art);
    }
  }

  return {
    findings,
    sources,
    artifacts,
    errors,
    okCount: list.filter((o) => o?.ok).length,
    failedCount: errors.length,
    partial: errors.length > 0 && findings.length > 0,
  };
}

export function subagentBenefit({ baseline, candidate }) {
  const success = candidate.successRate - baseline.successRate;
  const points = candidate.points - baseline.points;
  return { adopt: success >= 0.05 && points <= 2, successDelta: success, pointsDelta: points };
}
