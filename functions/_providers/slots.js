// Unified provider-slot acquisition.
//
// With the FTEEN_PROVIDER_COORDINATOR Durable Object binding present,
// leases/queue/fairness/circuit are coordinated across every Pages
// isolate (one DO per provider+model route). Without it, the existing
// per-isolate queue in shared.js is used unchanged (local dev and the
// pre-binding production posture). A configured-but-unreachable
// coordinator sheds as provider_busy so the router falls back to the
// next route instead of silently bypassing global capacity limits;
// FTEEN_PROVIDER_COORDINATOR_FALLBACK_LOCAL=1 explicitly opts back
// into local-only coordination during a coordinator outage.
import {
  ProviderError, acquireProviderSlot as acquireLocalSlot,
  fairnessBucket, providerPressureLimits, providerQueueKey,
} from "./shared.js";

const LEASE_MS = 120_000;
const RENEW_MS = 30_000;
const POLL_MS = 200;

export function coordinatorBinding(env) {
  const binding = env?.FTEEN_PROVIDER_COORDINATOR;
  return binding && typeof binding.idFromName === "function" &&
    typeof binding.get === "function" ? binding : null;
}

function busy(providerId, model, opts, meta = {}) {
  return new ProviderError(503, "provider_busy",
    "Fateen is handling a lot of requests right now. Please try again in a moment.",
    undefined, {
      providerId, model, freeTier: opts.freeTier,
      limitKind: "concurrency", ...meta,
    });
}

function newTicketId() {
  return globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID().replace(/-/g, "")
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 14)}`;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener?.("abort", () => {
    clearTimeout(timer);
    reject(signal.reason ||
      new DOMException("The request was aborted.", "AbortError"));
  }, { once: true });
});

async function coordinatorCall(stub, path, body, signal) {
  const response = await stub.fetch(`https://coordinator${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
    signal,
  });
  if (!response.ok) throw new Error(`coordinator_${response.status}`);
  return response.json();
}

export async function acquireProviderSlot(providerId, model, opts = {}) {
  const binding = coordinatorBinding(opts.env);
  if (!binding) return acquireLocalSlot(providerId, model, opts);
  const limits = providerPressureLimits(opts.env, opts);
  const stub = binding.get(binding.idFromName(providerQueueKey(providerId, model, opts.credentialSlot)));
  const ticketId = newTicketId();
  const payload = {
    ticketId,
    bucket: fairnessBucket(opts.fairnessKey ?? opts.userKey),
    leaseMs: LEASE_MS,
    queueTimeoutMs: limits.queueTimeoutMs,
    maxConcurrent: limits.maxConcurrent,
    maxConcurrentPerUser: limits.maxConcurrentPerUser,
    maxQueue: limits.maxQueue,
    maxQueuePerUser: limits.maxQueuePerUser,
  };
  const deadline = Date.now() + Math.max(limits.queueTimeoutMs, 0);
  let result;
  try {
    result = await coordinatorCall(stub, "/acquire", payload, opts.signal);
    while (result.status === "queued") {
      if (opts.signal?.aborted) throw opts.signal.reason;
      if (Date.now() >= deadline) {
        coordinatorCall(stub, "/cancel", { ticketId }).catch(() => {});
        throw busy(providerId, model, opts);
      }
      await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())),
        opts.signal);
      result = await coordinatorCall(stub, "/poll",
        { ticketId, leaseMs: LEASE_MS }, opts.signal);
    }
  } catch (err) {
    if (opts.signal?.aborted) {
      coordinatorCall(stub, "/cancel", { ticketId }).catch(() => {});
      throw err;
    }
    if (err?.code === "provider_busy") throw err;
    if (String(opts.env?.FTEEN_PROVIDER_COORDINATOR_FALLBACK_LOCAL) === "1") {
      return acquireLocalSlot(providerId, model, opts);
    }
    throw busy(providerId, model, opts);
  }
  if (result.status === "circuit_open") {
    // Honest labelling: a quota-parked route is quota, not generic
    // busy; the UI message and retry guidance differ.
    if (result.code === "provider_quota_exceeded") {
      throw new ProviderError(429, "provider_quota_exceeded",
        "Fateen is handling a lot of requests right now. Please try again in a moment.",
        undefined, {
          providerId, model, freeTier: opts.freeTier,
          retryAfterSeconds: result.retryAfterSeconds,
          limitKind: result.limitKind || "quota",
        });
    }
    throw busy(providerId, model, opts, {
      retryAfterSeconds: result.retryAfterSeconds,
      limitKind: result.limitKind || "rate_limit",
    });
  }
  if (result.status !== "granted" || !result.leaseId) {
    throw busy(providerId, model, opts);
  }
  const leaseId = result.leaseId;
  let released = false;
  let pendingOutcome;
  const renewTimer = setInterval(() => {
    coordinatorCall(stub, "/renew", { leaseId, leaseMs: LEASE_MS })
      .catch(() => {});
  }, RENEW_MS);
  renewTimer.unref?.();
  // Outcome + release are ONE atomic coordinator operation: a
  // separate fire-and-forget /report could land after /release had
  // already pumped the next ticket past a just-opened circuit.
  // report() therefore only stashes; release() sends it once.
  const release = (outcome) => {
    if (released) return;
    released = true;
    clearInterval(renewTimer);
    coordinatorCall(stub, "/release", {
      leaseId,
      outcome: outcome ?? pendingOutcome,
    }).catch(() => {});
  };
  release.report = (outcome) => {
    if (released || !outcome) return;
    pendingOutcome = outcome;
  };
  release.coordinated = true;
  return release;
}

export async function coordinatedRouteSnapshot(env, providerId, model, credentialSlot) {
  const binding = coordinatorBinding(env);
  if (!binding) return null;
  const stub = binding.get(binding.idFromName(providerQueueKey(providerId, model, credentialSlot)));
  return coordinatorCall(stub, "/snapshot", {});
}
