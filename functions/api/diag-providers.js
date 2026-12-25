// TEMPORARY owner diagnostic (2026-12-25 incident): probes each
// configured free provider once with a minimal prompt inside the
// production Pages environment and reports sanitised error classes.
// Auth: x-diag-token header whose SHA-256 matches the hash below
// (the token itself is never committed). Remove after diagnosis.
import { buildProviderChain, generateWithFallback } from "../_providers/router.js";
import { resolveGeminiModel } from "../_providers/gemini.js";
import { quotaLimits } from "../_security/quota.js";

const TOKEN_SHA256 =
  "d68698cb306c640b22fab0f14193276f671e0dc70822dddccf719111851bf8c8";

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

function errShape(err) {
  return {
    ok: false,
    status: err?.status ?? null,
    code: err?.code ?? err?.name ?? "unknown",
    upstreamStatus: err?.upstreamStatus ?? null,
    retryAfterSeconds: err?.retryAfterSeconds ?? null,
    limitKind: err?.limitKind ?? null,
    rateLimit: err?.rateLimit ?? null,
    message: String(err?.message || "").slice(0, 200),
  };
}

export async function onRequestPost({ request, env }) {
  const token = request.headers.get("x-diag-token") || "";
  if (!token || (await sha256Hex(token)) !== TOKEN_SHA256) {
    return new Response(JSON.stringify({ error: "unauthorized" }),
      { status: 401, headers: { "Content-Type": "application/json" } });
  }
  const body = await request.json().catch(() => ({}));
  const mode = body?.mode || "probe";

  const bindings = {
    ai: Boolean(env?.AI?.run),
    coordinator: Boolean(env?.FTEEN_PROVIDER_COORDINATOR?.idFromName),
    rateLimitKv: Boolean(env?.RATE_LIMIT?.get),
    fateenKv: Boolean(env?.FATEEN_KV?.get),
    d1: Boolean(env?.FTEEN_DB?.prepare),
    pointsDisabled: String(env?.FTEEN_POINTS_DISABLED || "") === "1",
    quotaLimits: quotaLimits(env),
    modelOverrides: {
      GEMINI_MODEL: env?.GEMINI_MODEL || null,
      GEMINI_MODEL_FLASH: env?.GEMINI_MODEL_FLASH || null,
      GROQ_MODEL: env?.GROQ_MODEL || null,
      OPENROUTER_MODEL: env?.OPENROUTER_MODEL || null,
    },
  };

  // Coordinator circuit/queue snapshot per route (read-only).
  async function coordinatorSnapshots(chain) {
    const binding = env?.FTEEN_PROVIDER_COORDINATOR;
    if (!binding?.idFromName) return null;
    const out = [];
    for (const entry of chain) {
      const model = entry.provider.id === "gemini"
        ? resolveGeminiModel(entry.model, env) : entry.model;
      const key = `${entry.provider.id}:primary:${model}`;
      try {
        const stub = binding.get(binding.idFromName(key));
        const res = await stub.fetch("https://coordinator/snapshot", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        out.push({ route: key, http: res.status,
          snapshot: res.ok ? await res.json() : null });
      } catch (err) {
        out.push({ route: key, error: String(err?.message || err).slice(0, 160) });
      }
    }
    return out;
  }

  const standardChain = buildProviderChain(env, {
    primaryModel: "gemini-flash-lite-latest", tier: "free",
    privacy: { dataClass: "standard", geminiFreeAllowed: true },
  });
  const personalChain = buildProviderChain(env, {
    primaryModel: "gemini-flash-lite-latest", tier: "free",
    privacy: { dataClass: "personal", geminiFreeAllowed: true },
  });
  const chainNames = (chain) => chain.map((e) =>
    `${e.provider.id}:${e.provider.id === "gemini"
      ? resolveGeminiModel(e.model, env) : e.model}`);

  const result = {
    bindings,
    standardChain: chainNames(standardChain),
    personalChain: chainNames(personalChain),
    coordinator: await coordinatorSnapshots(standardChain),
  };

  if (mode === "snapshot") {
    return Response.json(result);
  }

  // Probe each distinct route once, minimal prompt, bypassing the
  // coordinator queue/circuit (direct adapter call) so upstream
  // truth is separated from local gating.
  const seen = new Set();
  const probes = [];
  for (const entry of standardChain) {
    const model = entry.provider.id === "gemini"
      ? resolveGeminiModel(entry.model, env) : entry.model;
    const key = `${entry.provider.id}:${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const started = Date.now();
    try {
      const { text } = await entry.provider.generate({
        env,
        model: entry.model,
        systemPrompt: "Reply with exactly: OK",
        messages: [{ role: "user", content: "Reply with exactly: OK" }],
        attachments: [],
      });
      probes.push({ route: key, ok: true, ms: Date.now() - started,
        text: String(text || "").slice(0, 40) });
    } catch (err) {
      probes.push({ route: key, ms: Date.now() - started, ...errShape(err) });
    }
  }
  result.probes = probes;

  if (mode === "chain") {
    // Full production plain-chat path incl. coordinator slots.
    const started = Date.now();
    try {
      const out = await generateWithFallback(personalChain, {
        env,
        systemPrompt: "Reply with exactly: OK",
        messages: [{ role: "user", content: "Reply with exactly: OK" }],
        attachments: [],
        userKey: "diag-probe",
      });
      result.chainResult = { ok: true, ms: Date.now() - started,
        providerId: out.providerId, model: out.model,
        text: String(out.text || "").slice(0, 40) };
    } catch (err) {
      result.chainResult = { ms: Date.now() - started, ...errShape(err) };
    }
    result.coordinatorAfter = await coordinatorSnapshots(standardChain);
  }

  return Response.json(result);
}
