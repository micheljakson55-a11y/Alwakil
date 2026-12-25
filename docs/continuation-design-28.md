# Continuation / resume for partial runs — design (Hark #28)

Status: **foreground wiring implemented, pending merge/deploy + live
verification.** `functions/_agent/continuation.js` holds the shared
decision logic; `functions/_agent/continuation-store.js` is the KV
checkpoint store (owner-scoped `ckpt:<ownerId>:<taskId>`, 1 h TTL,
SHA-256-verified contents, HMAC-signed single-use token naming only
task+expiry). The orchestrator checkpoints foreground
`partial_budget` runs (exhausted|stalled|timeout|budget; never
approval/decision-blocked, quota, background/manifest, or alt-engine
runs), chat.js consumes the token before billing (refused = honest
409 `continuation_expired`, never a silent restart), and «كمّل» in
app.js hands the token back exactly once. Caps resolve through
`resolveCaps` (owner env may raise to 24/48; plan only lowers;
defaults unchanged). `FATEEN_CONTINUATION=0` disables issue+consume.
Still open: background-worker continuation (step 5 below), live
verification after deploy, screenshots. Do not claim resumable runs
in product copy until live-verified.

## Problem (verified)

- Foreground caps are hard: 8 model steps, 16 tool calls, ~90 s
  (`functions/_agent/orchestrator.js`). Env/plan limits can only lower
  them; a plan allowing more is clamped back to 8/16.
- v65 made partial outcomes honest in the UI («كمّل» button, stopReason),
  and v69 gave background tasks model-planned steps + replan + summary
  (#35). But «كمّل» today sends a fresh prompt («كمّل من حيث وقفت») — the
  server has no checkpoint of where the run stopped, so the model can
  repeat searches and, worse, repeat writes that are not idempotent.
- Phone lock / disconnect still loses a foreground run (#33 remainder).

## Research basis (public sources, checked 2026-12-26)

- Checkpoint before acting, persist the result right after; a resumed run
  replays recorded decisions instead of re-asking the model, and classifies
  half-finished tool calls by type: read-only may rerun, idempotent writes
  rerun with the same key, non-idempotent writes without dedupe must stop
  and ask rather than guess.
  (technologyonthe.net, Oct 2026; apbld.com; srihayavadhana.tech — secondary
  engineering write-ups, used for patterns, not product claims.)
- Cloudflare's own Durable Objects guidance now shows the exact shape Fteen
  needs: one agent step per `alarm()`, checkpoint state first, then report
  progress; alarms are at-least-once with automatic retry/backoff.
  (developers.cloudflare.com/durable-objects — alarms + architecture
  examples, incl. an `AgentRun` example.)
- LangGraph-style checkpointers confirm the schema-versioning rule: a new
  release must still read checkpoints written by the previous one.

Adapted to Fteen: checkpoint = compacted model contents + completed-call
ledger + budget counters + prompt/tool-schema version, owner-scoped,
hash-verified, 1 h TTL. Rejected: silent auto-resume of writes, client-held
checkpoint contents, fresh budget on resume.

## Primitives (this change)

`functions/_agent/continuation.js`, pure and dependency-free:

- `resolveCaps({env, requested})` — owner env
  (`FATEEN_AGENT_MAX_STEPS` ≤ 24, `FATEEN_AGENT_MAX_TOOL_CALLS` ≤ 48) may
  raise the 8/16 defaults; plan/client requests may only lower.
- `remainingTaskBudget(used)` — per-task totals (40 rounds / 80 tools /
  15 min) that continuation can never reset.
- `continuationEligibility(...)` — only `partial` + budget stop reasons
  (`exhausted|stalled|timeout|budget`) with budget left are resumable.
  Completed, refused, and approval-blocked runs never resume.
- `toolCallDedupeKey(taskId, callId)` — stable identity for the
  duplicate guard a resumed run restores.
- `buildCheckpointMeta` / `validateCheckpointMeta` — server-side record
  (owner, stop reason, used/remaining, contents ref + SHA-256, TTL) and
  resume-time refusal reasons (`owner_mismatch`, `expired`, `version`,
  `incomplete`, `task_budget_exhausted`) so the UI can answer honestly
  instead of silently restarting.

## Wiring plan (steps 1-4 + 6 implemented foreground; 5 open)

1. **Checkpoint store.** On `partial_budget`, orchestrator writes compacted
   contents (thought signatures verbatim) + completed-call ledger to an
   owner-scoped key (`ckpt:<ownerId>:<taskId>`, TTL 1 h) in KV first;
   D1/DO when #34 lands. Store the SHA-256 in the meta record.
2. **Opaque token.** Chat API returns `outcome.continuation =
   {v:1, resumable:true, reason, roundsUsed, toolCallsUsed, token}` where
   `token` is a signed, expiring reference — never the contents. Reuse the
   existing approval-grant signing discipline (single-purpose, bound to
   owner + task + expiry).
3. **Resume path.** `runAgent({resumeFrom: token})` verifies owner, TTL,
   and hash; reloads contents; skips the genesis prompt; appends one user
   turn («Continue from where you stopped; do not repeat completed
   calls»); restores the duplicate guard from the ledger; runs with a
   fresh per-request budget under the remaining per-task budget.
4. **Caps.** Orchestrator and chat API resolve caps through
   `resolveCaps` so owner env can raise them; defaults unchanged.
5. **Worker.** When a background step returns `partial_budget` with a
   continuation, enqueue the continuation instead of marking the step
   completed (composes with #34's one-round-per-alarm DO design).
6. **UI.** «كمّل» sends the token when present; expired/refused tokens show
   a neutral «انتهت صلاحية الاستئناف — ابدأ طلباً جديداً» state, not an
   error. Screenshots: phone + desktop, Arabic RTL + English LTR.

## Tests required before merge of wiring

- Mocked 12-round task: first run partial + token; resume finishes
  `completed`; no completed call re-executes (ledger asserted).
- Token from another owner refused; expired token refused; tampered
  contents (hash mismatch) refused.
- Per-task budget: repeated continuations stop at 40/80/15 min.
- Approval-blocked run offers no continuation (decision card still owns it).
- Full `npm test` + `npm run check`; new test file added to the test list
  and `check` script in the same PR (test-list guard).

## Risks / rollback

- Checkpoint contents may hold connector/personal data: owner-scoped keys,
  1 h TTL, never logged, never sent to the client, privacy routing rules
  unchanged on resume (sensitive stays off Gemini Free/OpenRouter).
- KV has no CAS: a double-tap «كمّل» could resume twice. Mitigate with the
  single-use token discipline (consume on resume) until #34's DO store.
- Rollback: feature-flag the token issue path; with the flag off, partial
  runs behave exactly as v70.
