// Reproducible MOCK load test — local only, no network, no real provider,
// no Cloudflare account. It exercises the real coordinator core + slots
// client + task fair-selection under simultaneous bursts, so it proves
// queueing/fairness/shedding logic and relative scaling of THIS code.
// It does NOT prove production capacity: Cloudflare isolate scaling, KV
// consistency/latency, Queue delivery, Turnstile/WAF, and real provider
// quotas/concurrency are absent by design. See docs/scalability.md.
//
// Usage: node scripts/load-test.mjs [--levels 5,20,50,100,150] [--json]
import {
  createCoordinatorState, coordinatorAcquire, coordinatorPoll,
  coordinatorCancel, coordinatorRenew, coordinatorRelease,
  coordinatorReport, coordinatorSnapshot,
} from "../coordinator-worker/src/core.js";
import { acquireProviderSlot } from "../functions/_providers/slots.js";
import { selectFairCandidates } from "../tasks-worker/src/index.js";

const args = process.argv.slice(2);
const levelsArg = args.find((a) => a.startsWith("--levels="))?.slice(9)
  || (args.includes("--levels") ? args[args.indexOf("--levels") + 1] : null);
const LEVELS = (levelsArg || "5,20,50,100,150").split(",")
  .map(Number).filter((n) => n > 0);
const JSON_OUT = args.includes("--json");
// Deterministic pseudo-random (seeded) so runs are comparable.
let seed = 42;
const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (sorted, p) => sorted.length
  ? Math.round(sorted[Math.min(sorted.length - 1,
      Math.floor((p / 100) * sorted.length))]) : null;

function mockBinding() {
  const states = new Map(); // one DO instance per route key
  return {
    idFromName: (n) => n,
    get: (name) => ({
      async fetch(url, init) {
        const body = JSON.parse(init.body || "{}");
        const path = new URL(url).pathname;
        const now = Date.now();
        let state = states.get(name) || createCoordinatorState();
        let out;
        if (path === "/acquire") out = coordinatorAcquire(state, body, now);
        else if (path === "/poll") out = coordinatorPoll(state, body, now);
        else if (path === "/cancel") out = coordinatorCancel(state, body, now);
        else if (path === "/renew") out = coordinatorRenew(state, body, now);
        else if (path === "/release") out = coordinatorRelease(state, body, now);
        else if (path === "/report") out = coordinatorReport(state, body, now);
        else if (path === "/snapshot") out = coordinatorSnapshot(state, now);
        else return new Response("{}", { status: 404 });
        states.set(name, out.state);
        return Response.json(out.result);
      },
    }),
  };
}

// One burst: N users at once. Mix: 70% plain chat (1 call, ~25ms mock
// provider), 20% agent (4 sequential calls), 10% heavy user repeats.
// 5% abort mid-queue/stream. Returns measured outcomes.
async function burst(users, env, label) {
  seed = 42;
  let active = 0, maxActive = 0, completed = 0, shed = 0, aborted = 0;
  const latencies = [];
  const perUserDone = new Map();
  const started = Date.now();
  const jobs = [];
  for (let i = 0; i < users; i++) {
    const userKey = `user-${i}`;
    const kind = rand();
    const calls = kind < 0.7 ? 1 : kind < 0.9 ? 4 : 6;
    const abort = rand() < 0.05;
    jobs.push((async () => {
      const t0 = Date.now();
      const ctrl = new AbortController();
      if (abort) setTimeout(() => ctrl.abort(), 10 + rand() * 30);
      try {
        for (let c = 0; c < calls; c++) {
          const release = await acquireProviderSlot("groq", "mock-model", {
            env, userKey, signal: ctrl.signal,
          });
          active++; maxActive = Math.max(maxActive, active);
          await sleep(20 + rand() * 15); // mock provider latency
          active--;
          release.report({ ok: true });
          release();
        }
        completed++;
        perUserDone.set(userKey, (perUserDone.get(userKey) || 0) + 1);
        latencies.push(Date.now() - t0);
      } catch (err) {
        if (ctrl.signal.aborted) aborted++;
        else if (err?.code === "provider_busy") shed++;
        else shed++;
      }
    })());
  }
  await Promise.all(jobs);
  const wallMs = Date.now() - started;
  latencies.sort((a, b) => a - b);
  return {
    label, users, completed, shed, aborted, maxConcurrentUpstream: maxActive,
    wallMs, throughputPerSec: +(completed / (wallMs / 1000)).toFixed(1),
    latencyMs: { p50: pct(latencies, 50), p95: pct(latencies, 95),
      p99: pct(latencies, 99) },
    distinctUsersServed: perUserDone.size,
  };
}

// Background backlog: N users each queue 2 tasks; ticks select fairly.
function backlog(users) {
  let pending = [];
  for (let i = 0; i < users; i++) {
    pending.push({ key: `task:user-${i}:a` }, { key: `task:user-${i}:b` });
  }
  let ticks = 0;
  const servedFirstTick = new Set();
  while (pending.length && ticks < 10000) {
    const picked = selectFairCandidates(pending,
      { maxTasksPerTick: 4 });
    if (ticks === 0) {
      for (const p of picked) servedFirstTick.add(p.key.split(":")[1]);
    }
    const keys = new Set(picked.map((p) => p.key));
    pending = pending.filter((p) => !keys.has(p.key));
    ticks++;
  }
  return { users, tasks: users * 2, ticksToDrainAt4PerTick: ticks,
    distinctUsersInFirstTick: servedFirstTick.size };
}

const results = [];
for (const users of LEVELS) {
  // Realistic free-route posture: cap 2, queue 16, 800ms wait (scaled
  // down from production 8s so the mock run finishes; ratios preserved).
  const realistic = {
    FTEEN_PROVIDER_COORDINATOR: mockBinding(),
    ALWAKIL_PROVIDER_CONCURRENCY: "2",
    ALWAKIL_PROVIDER_QUEUE_MAX: "16",
    ALWAKIL_PROVIDER_QUEUE_TIMEOUT_MS: "800",
  };
  results.push(await burst(users, realistic, "realistic-free-cap2"));
  // Handler/coordinator throughput posture: paid-like cap 32, deep queue.
  const raised = {
    FTEEN_PROVIDER_COORDINATOR: mockBinding(),
    ALWAKIL_PROVIDER_CONCURRENCY: "32",
    ALWAKIL_PROVIDER_QUEUE_MAX: "256",
    ALWAKIL_PROVIDER_QUEUE_TIMEOUT_MS: "8000",
  };
  results.push(await burst(users, raised, "raised-cap32"));
  results.push({ label: "background-backlog", ...backlog(users) });
}

if (JSON_OUT) {
  console.log(JSON.stringify({ mock: true,
    note: "Local mock only — not production capacity evidence.",
    results }, null, 2));
} else {
  console.log("MOCK load (local, deterministic seed) — NOT production capacity evidence\n");
  for (const r of results) {
    if (r.label === "background-backlog") {
      console.log(`backlog users=${r.users} tasks=${r.tasks} ` +
        `ticksToDrain@4/tick=${r.ticksToDrainAt4PerTick} ` +
        `usersInFirstTick=${r.distinctUsersInFirstTick}`);
    } else {
      console.log(`${r.label} users=${r.users} completed=${r.completed} ` +
        `shed=${r.shed} aborted=${r.aborted} maxUpstream=${r.maxConcurrentUpstream} ` +
        `wall=${r.wallMs}ms thr=${r.throughputPerSec}/s ` +
        `p50=${r.latencyMs.p50} p95=${r.latencyMs.p95} p99=${r.latencyMs.p99} ` +
        `usersServed=${r.distinctUsersServed}`);
    }
  }
}
