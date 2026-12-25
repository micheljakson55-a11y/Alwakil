# Fteen scalability architecture (engineering branch)

Status: **branch only — not merged, not deployed, no bindings/secrets
changed, no paid service activated.** Production still runs the
per-isolate provider queue until the owner actions below are done.

## What changed

### CI cancellation root cause
Provider queue timeout (`functions/_providers/shared.js`) and router
fallback sleep (`functions/_providers/router.js`) called
`timer.unref()`. Those timers are the only thing that can settle a
queued/fallback promise; with `unref()` Node's event loop can drain
first, cancelling the waiter — and under `node --test`, the remaining
tests in the file (the reported "495 pass / 6 cancelled"). Both
`unref()` calls are removed, with the reason documented in code.
CI already runs Node 20 + 22 (`npm run check`, `npm test`); the branch
must show green on both before merge.

### Cross-isolate provider coordination (Durable Objects)
Pages Functions cannot host DO classes, so `coordinator-worker/` is a
separate Worker (`fteen-provider-coordinator`, `workers_dev = false`,
no public surface) with one DO instance **per provider+model route**
— no single global bottleneck. The pure state machine
(`coordinator-worker/src/core.js`) owns: leases with expiry/renewal,
bounded queue + per-user queue cap, fairness by fewest-active then
oldest ticket, ticket idempotency, cancellation, abandoned
ticket/lease pruning, circuit breaker from reported outcomes and
provider `Retry-After`, outcome counters, snapshot/headroom, alarms.
Only hashed fairness buckets are stored — no prompts, secrets, or raw
user ids.

Client adapter `functions/_providers/slots.js` is the single slot
entry point for router generate/stream and the direct Gemini agent
path. With the `FTEEN_PROVIDER_COORDINATOR` binding present it polls
queued tickets (200 ms), renews leases (30 s, 120 s lease), reports
outcomes once, and sheds as generic `provider_busy` on coordinator
outage/circuit so the router falls back instead of bypassing global
limits. `FTEEN_PROVIDER_COORDINATOR_FALLBACK_LOCAL=1` explicitly opts
into per-isolate fallback during an outage. Without the binding,
behavior is exactly the previous per-isolate queue.

Fairness identity is server-verified only: signed-session `gid` for
foreground, verified task owner for background. Client-supplied body
`guestId` can no longer mint fairness buckets.

### Background queue
`tasks-worker` now selects candidates round-robin across users
(oldest-due inside each user, work-conserving fill) and executes
selected tasks with bounded parallelism (`MAX_CONCURRENT_TASKS`,
default 4) instead of strictly sequentially. Queue deliveries naming
one exact task may run concurrently (per-task lease + deterministic
idempotency remain the duplicate guards); cron scans stay
single-flight per isolate. Queue consumer config (not deployed):
batch 10, `max_concurrency = 4`, retries 5 with bounded exponential
delay, DLQ `fateen-tasks-dlq`. Conservative defaults remain:
`MAX_TASKS_PER_TICK=1`, cron every minute, one step per task per tick
— raise only with provider headroom, since each task step is a model
call competing for the same provider slots.

### Performance
- `listByIndex` (memories/tasks/artifacts, schedules) and owner-health
  `scanPrefix` now read records in bounded-parallel chunks of 32,
  order preserved. A 200-memory chat no longer pays ~200 sequential
  KV round trips before the model call.
- Billing per-owner lock map prunes settled tails (no unbounded
  per-owner retention in a long-lived isolate).

### Observability
Owner health capacity now reads the coordinated snapshot when the
binding exists (global queue/circuit/headroom, not whichever isolate
served `/api/health`) and reports `providerCoordinatorConfigured`.
Still missing (honest gaps): generic metrics/SLO code is not wired
into production paths; no durable log pipeline/alerting in repo;
no TTFT/queue-wait/KV latency decomposition or p95/p99 derivation;
several APIs (sync, billing, connectors, files) lack structured
request logs; owner-health scans up to ~3,200 records per request
(now parallel-read, still needs caching/pre-aggregation before being
polled during an incident).

## Load evidence — mock vs real (do not conflate)

`npm run load:mock` (`scripts/load-test.mjs`, deterministic seed, no
network) bursts 5/20/50/100/150 simultaneous users through the real
coordinator core + slots client + task fair-selection: 70% plain
chat, 20% agent (4 sequential calls), 10% heavy (6 calls), 5%
aborts, ~25 ms mock provider latency.

Measured on this branch (local Node, scaled 800 ms queue wait in the
realistic profile vs 8 s production):

| profile | users | completed | shed | max upstream | p95 |
|---|---|---|---|---|---|
| free cap 2, queue 16 | 5 | 5 | 0 | 2 | 585 ms |
| free cap 2, queue 16 | 20 | 10 | 8 | 2 | 2155 ms |
| free cap 2, queue 16 | 50 | 10 | 38 | 2 | 1585 ms |
| free cap 2, queue 16 | 100 | 10 | 88 | 2 | 1961 ms |
| free cap 2, queue 16 | 150 | 10 | 138 | 2 | 1973 ms |
| raised cap 32, queue 256 | 50 | 48 | 0 | 32 | 362 ms |
| raised cap 32, queue 256 | 100 | 97 | 0 | 32 | 780 ms |
| raised cap 32, queue 256 | 150 | 145 | 0 | 32 | 1584 ms |

Background backlog: 150 users × 2 tasks drains in 75 ticks at
4 tasks/tick, first tick serves 4 distinct users (fairness holds).

Reading: the code sheds/fair-queues correctly and never exceeds the
configured upstream cap; throughput is bounded by provider
concurrency, not handler logic. **This is not production capacity
evidence.** It excludes Cloudflare isolate scaling, KV consistency
and latency, Queue delivery, Turnstile/WAF, streaming, and real
provider quotas. 100-user production capacity is **not proven** and
cannot be on the free stack: counted free capacity is ~310–610 short
calls/day across routes (see `docs/free-model-apis.md`), shared by
all users. Many-user reliability requires paid provider capacity
with budget/headroom, then staging load tests (separate Pages/KV/
Queue/Supabase, mock or budget-capped upstream — never load-test
free quotas), then limited real-provider smoke at 5→20 users.

## Remaining bottlenecks (ranked)

1. **Provider capacity** — free routes: 2 concurrent/route, daily
   quotas shared across all users. The binding constraint.
2. **KV transactional limits** — no CAS, eventual consistency.
   Points reserve/settle, task claims/leases, idempotency, indexes,
   quotas are read-modify-write with fence/verify mitigations, not
   atomic across isolates/regions. Supabase schema + atomic
   `fateen_reserve_points` RPC exist but are dormant; live billing
   is KV. Migration needs a deliberate cutover (no casual dual-write)
   covering guest identity, settle/refund, webhooks/entitlements.
3. **Cron scans** — tasks/schedules scan up to 1,000 KV keys each
   tick; queue-triggered exact-key ticks avoid the task scan, cron
   does not. Needs an index/ready-queue design at scale.
4. **Client polling** — task panel polls every 5 s; 150 active
   clients ≈ 30 req/s of index reads before retries.
5. **Coordinator polling cost** — 200 ms ticket polls + DO storage
   writes per transition; evaluate under staging load, consider
   longer poll/backoff or DO hibernation-friendly patterns.
6. **Browser/code/tool concurrency** — provider slots do not bound
   browser sessions (worker cap 3), code execution, or search/fetch
   fan-out; each needs its own global bound.
7. **Observability gaps** above; alerting thresholds in
   `docs/capacity-and-pressure.md` are targets, not implemented alerts.

## Owner deployment requirements (after review, in order)

1. Merge branch only after CI green on Node 20 and 22.
2. Deploy coordinator Worker: `cd coordinator-worker && npx wrangler deploy`
   (creates DO class + migration; check current Cloudflare plan DO
   availability/pricing first — do not assume free).
3. Add Pages binding `FTEEN_PROVIDER_COORDINATOR` →
   `class_name = "ProviderCoordinator"`,
   `script_name = "fteen-provider-coordinator"`; redeploy Pages;
   verify owner health shows coordinated capacity; live-test chat.
   Rollback = remove binding (per-isolate queue resumes).
4. Create DLQ `fateen-tasks-dlq`, deploy tasks-worker with new queue
   consumer config; watch queue age before raising
   `MAX_TASKS_PER_TICK` / concurrency.
5. Decide Supabase billing cutover separately; run schema, migrate,
   verify reserve/settle/refund under parallel bursts before relying.
6. Paid provider capacity only with explicit budget approval and
   provider-side spend caps (`FTEEN_PAID_MODELS_ENABLED=1`, optionally
   `FTEEN_PAID_CAPACITY_FALLBACK=1`); `FTEEN_ZERO_SPEND=1` always wins.
7. Staging load test before any public scale claim.

## Audit hardening (same branch, second commit)

Independent audits of this branch found coordinator defects that are
now fixed and regression-tested: queued tickets could be granted
after the circuit opened (pump is now circuit-aware); no half-open
probe (now exactly one probe lease, probe failure reopens, stale
success cannot close an open circuit); report/release race (outcome
is stashed and sent atomically with release); stream success was
reported at first chunk and stream failures never reached the DO
circuit (outcome now completes with the stream: done=ok, error=
failure, disconnect=neutral); caller-supplied limits overwrote route
limits (first acquire initializes, only higher `limitsVersion`
changes them); cancel now releases a granted-not-started lease.
Tasks queue: malformed messages ack-drop instead of full scan,
overlap retries instead of acking a lost wakeup, pending requeue
has 5s backpressure delay, lease is clamped to fetch timeout + 30s.

Still open from those audits (next engineering pass, in order):
identity multiplication (session rebind without fresh Turnstile,
body-`guestId` points fallback when sessions not required, anonymous
bucket collisions across isolates, account-vs-guest fairness);
task/schedule scan starvation beyond 1,000 keys (needs terminal TTL
+ KV metadata skip); checkpoint record duplication/size; KV
free-tier write budget (~1,000/day) vs cron+points+quota writes;
Supabase reserve RPC is **not safe to enable as written**
(double-charge race, unscoped ledger id, negative points, UTC vs
Riyadh day, no settle/refund, guests excluded); route key should
encode credential slot + resolved model; coordinator poll write
amplification and DO state serialization; background/file admission
caps and settle-on-delivery. Do not bind the coordinator in
production until identity + route-key items are decided.
