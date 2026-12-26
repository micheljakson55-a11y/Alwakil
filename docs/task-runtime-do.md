# Task runtime on a Durable Object per task (Hark #34)

Status: slice 1 (this change) — pure state machine + DO wrapper + tests,
**inert**: not exported from the tasks worker, no migration, no binding,
no call sites. `TASK_RUNTIME` does not exist yet; today's KV path is
untouched and byte-identical.

## Why

Task state on KV is eventually consistent with no compare-and-swap,
1 write/s/key, and 1,000 writes/day on Workers Free. That is the root
behind the manifest write-rate pressure, lost cancels, queue/cron
polling, and the continuation single-use race noted in
`functions/_agent/continuation-store.js` ("the DO store in #34 closes
that"). One SQLite-backed Durable Object per task
(`idFromName(`${ownerId}:${taskId}`)`, owner already server-verified)
gives a single strongly consistent owner: `blockConcurrencyWhile`
serializes load → transition → persist, so claim/cancel/checkpoint
resolve in exactly one order.

## Slice 1 (landed here)

- `tasks-worker/src/task-runner-core.js` — pure, storage-free state
  machine, same pattern as `coordinator-worker/src/core.js`:
  idempotent start; one live lease with expiry takeover (event, never
  silent); cancel/pause recorded mid-round win at checkpoint (no lost
  cancel); per-task budget 40 rounds / 80 tool calls / 15 min, callers
  may only narrow; exhaustion ends **partial**, never failed, so #28
  «كمّل» can resume; append-only seq-numbered event log (cap 200,
  `firstSeq` exposes gaps) for replay after reconnect; alarm times for
  lease-expiry recovery and deadline stop. No prompts, message text,
  secrets, or raw owner ids in state or events (scalar codes only).
- `tasks-worker/src/task-runner.js` — thin DO wrapper: `/start`,
  `/claim`, `/checkpoint`, `/control`, `/events`, `alarm()`; one
  `state` row in DO storage; alarm maintained after every transition.
- `tests/task-runner.test.mjs` — mock-clock core tests.

## Free-plan fit (Cloudflare DO pricing, read 2026-12-26)

Workers Free: SQLite-backed DOs only; 100,000 requests/day (alarms
count), 13,000 GB-s/day duration, 5M rows read/day, 100,000 rows
written/day, 5 GB stored; exceeding a limit fails operations until
00:00 UTC rather than billing. One state row per transition and one
alarm per round keep a task at tens of row writes — orders of
magnitude under the caps, and far cheaper than KV's 1,000 writes/day
shared with sessions/cards/grants/manifests. Source:
developers.cloudflare.com/durable-objects/platform/pricing/

## Slice 2 (next, flag-gated)

1. Export `TaskRunner` from `tasks-worker/src/index.js`; add to
   `tasks-worker/wrangler.toml`:
   `[[durable_objects.bindings]] name="TASK_RUNNER" class_name="TaskRunner"`
   and `[[migrations]] tag="task-runner-v1" new_sqlite_classes=["TaskRunner"]`.
   The worker is Git-connected, so merging deploys it; the class is
   unused until the flag flips, so this step is behaviour-neutral.
2. Bind `TASK_RUNNER` in Pages (Settings → Bindings → Durable Object,
   worker `fateen-tasks`, class `TaskRunner`) — dashboard step, one
   binding, no env bulk-PATCH. Expose `taskRuntime` in `/api/config`.
3. `TASK_RUNTIME=kv|do`, default `kv`. With `do`: task creation calls
   `/start` instead of only queueing; worker claim/checkpoint/control
   go through the DO; KV task record remains the read mirror for
   `GET /api/tasks`, written only by the DO path (one writer).
   Cancel/pause endpoints write control to the DO first.
4. Continuation consume moves behind the same object (atomic
   single-use, closing the KV double-consume race from #28).
5. `GET /api/tasks/:id/stream?after=<seq>` replays events, then polls;
   foreground runs past ~20 s hand off to the DO via the #28 token.

Rollback at every step: unset `TASK_RUNTIME` (or set `kv`) — the KV
path never changes. Removing the Pages binding is the hard rollback,
same as the provider coordinator.

## Open questions for slice 2

- CPU: one round per alarm keeps subrequests small, but Workers Free
  CPU (10 ms, Hark #36) may still bound HTML extraction / injection
  scan inside a round; measure before flipping the flag for everyone.
- Whether the DO executes rounds itself (fetching `/api/chat` like the
  worker does today) or only owns state while the queue worker
  executes: state-ownership first is the smaller, safer step.
