# Fteen background tasks worker — Cloudflare Worker (queue + cron)

Runs long Fteen tasks in the background, checkpointing after each step so
progress is durable and inspectable in KV. Queue deliveries wake specific
tasks promptly; the one-minute cron tick remains the recovery scan. It
never runs a whole plan in one invocation.

> Status: **deployed** as `fateen-tasks` and Git-connected to `main`
> (root directory `tasks-worker/`, deploy command
> `npx wrangler deploy --keep-vars`, so dashboard variables and secrets
> are preserved). It consumes `fateen-tasks-q` (batch 5, 5 retries,
> max concurrency 2) with `fateen-tasks-dlq` as the dead-letter queue,
> and shares the Pages backend's `FATEEN_KV` namespace.

## How a tick works

1. **Scan** KV with `list({ prefix: "task:" })` (paginated, capped by
   `MAX_SCAN_KEYS`). There is deliberately **no `tasks:all` global
   index** to maintain: a single read-modify-write list would race
   between backend and worker and grow unbounded. `tasks:index:{user}`
   stays backend-owned for per-user listing; the worker never reads it.
2. **Filter** to claimable tasks (see states below), oldest-due first.
3. **Claim** up to `MAX_TASKS_PER_TICK` (default `1` — literally one
   step per tick; raise via env only with provider quota in mind):
   write `status:"running"`, a lease `{owner, claimedAt, expiresAt}`,
   and the step's deterministic idempotency key
   `fateen-task:{taskId}:step:{stepId}` — all *before* executing, so a
   crash mid-step resumes the same step with the same key. The claim is
   re-read to yield if another tick won the write race.
4. **Execute one step**: `POST https://alwakil.pages.dev/api/chat` with
   `{ stream:false, guestId, background:true, messages:[objective +
   plan + checkpoint + current step] }`, plus `Idempotency-Key` and
   `X-Fateen-Task-Id` headers (and `Authorization: Bearer …` when the
   optional `FATEEN_BACKGROUND_TOKEN` secret is set). Timeout
   `FETCH_TIMEOUT_MS` (default 110s, under the 180s lease).
5. **Checkpoint**: re-read the record first (a pause/cancel/approval
   that landed mid-step wins; a lost lease yields), then store the step
   `result`/`artifacts`, `checkpoint {stepIndex, summary, results,
   artifacts}`, clear the lease, and set `status:"pending"` for the
   next step — or `"completed"` (with joined `result`) after the last.

## Task record — `task:{user}:{id}` (JSON)

```json
{
  "id": "t1", "guestId": "guest-…",
  "objective": "Research X and write a report",
  "status": "pending",
  "plan": [
    { "id": "step-1", "label": "Search sources", "status": "pending" },
    { "id": "step-2", "label": "Write report", "status": "pending",
      "requiresApproval": true }
  ],
  "currentStep": 0,
  "checkpoint": null, "result": null, "error": null,
  "lease": null, "nextAttemptAt": null,
  "createdAt": "…", "updatedAt": "…"
}
```

Read tolerantly, written canonically: `goal`/`prompt`/`title` alias
`objective`, `userId`/`user` alias `guestId`, `steps` aliases `plan`,
plan entries may be plain strings, and a task with no plan runs its
objective as a single step. Extra backend fields are preserved.

## States

| Status | Worker behaviour |
|---|---|
| `pending` / `queued` / `resume` / `retry` | Claimable (unless `nextAttemptAt` is in the future). |
| `running`, lease unexpired | Skipped — another tick owns it. |
| `running`, lease expired/missing | Resumed: same step, same idempotency key. |
| `paused` / `pauseRequested` | Never executed; flag is persisted as `paused`. |
| `cancelled` / `cancelRequested` | Never executed; flag is persisted as `cancelled`. |
| `awaiting_approval` (+ aliases) | Never executed. |
| next step `requiresApproval` and not approved | Worker sets `awaiting_approval`, checkpoints, does not call the API. Backend approves via `step.approved:true`, `step.approval.status:"approved"`, or `task.approval:{status:"approved",stepId}` and flips status back to `pending`. |
| `completed` / `failed` | Terminal; skipped. All-steps-done but status stale → flipped to `completed`. |

## Retries

A failed step (non-2xx, invalid JSON/no text, timeout/unreachable)
increments `attempts`, stores `error`/`step.lastError`, and returns to
`pending` with `nextAttemptAt = now + backoff` — 60s, then 120s
(`RETRY_BASE_MS` doubling, capped at 15 min). After **3 attempts**
(`MAX_ATTEMPTS`, clamped to ≤3) the task is `failed`. The idempotency
key is stable across retries, so the backend can dedupe a step whose
first attempt timed out after actually running.

### Requeue, control record, partial steps (2026-12-25)
- A failed step's queue message is re-sent with `delaySeconds` equal to
  its backoff (`retryAt`), so retries happen on time even when the
  recovery sweep runs only every 15 minutes.
- `task-control:{user}:{id}` (written only by the app on
  cancel/pause/resume) is read before a claim and before a step's
  checkpoint; a cancel/pause there wins over the task record.
- `/api/chat` reports `stopReason`; `partial_budget`/`partial_quota`
  steps keep `partial: true`, get one `…-cont1` continuation step
  (`maxStepContinuations`, plan capped at `maxPlanSteps` = 12, never on
  approval-gated plans), and don't count toward `completedSteps`.
- The final `result` is the plan's `summary` step when it has one.

## Honest limits

- **KV is eventually consistent and has no compare-and-swap.** The
  lease + re-reads make double-claims unlikely, not impossible; the
  per-step idempotency key is the real guard, and it only helps if the
  chat backend dedupes background calls on `Idempotency-Key`.
- One step/minute/task is the design (durable, cheap, inspectable) —
  a 10-step plan takes ~10 minutes. `MAX_TASKS_PER_TICK` parallelises
  across tasks, never within one task.
- Step results are capped (20k chars; artifact content 100k each) to
  keep KV values sane; the prompt carries at most 12k chars of prior
  checkpoint.
- The backend must accept `background:true` + `guestId` on
  `POST /api/chat` (unknown fields are ignored by today's handler) and
  ideally verify `FATEEN_BACKGROUND_TOKEN` so anonymous callers can't
  forge background calls.

## Deploy

Pushes to `main` deploy automatically through Cloudflare Workers Builds
(root directory `tasks-worker/`). The deploy command is
`npx wrangler deploy --keep-vars`: `--keep-vars` is required so a deploy
never wipes dashboard-set variables or secrets. Manual equivalent:

```bash
cd tasks-worker
npx wrangler deploy --keep-vars
curl https://fateen-tasks.<account>.workers.dev/health
```

`GET /health` is the only HTTP route; no task data is exposed.

## Tests

Pure logic is exported from `src/index.js` (`runTick`, `claimability`,
`buildStepMessages`, `idempotencyKeyFor`, `backoffMs`, …) and driven
with mock KV + mock fetch — no network, no Cloudflare account:

```bash
node --test tests/tasks-worker.test.mjs   # from repo root
```
