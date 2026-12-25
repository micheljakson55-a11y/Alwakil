# Fteen component decisions — no-loyalty review (OpenClaw as reference)

Date: 2026-12-25. Scope: fast code inspection of this repo only; no code
changed by this document. OpenClaw is treated as a *pattern reference*
(skills, subagents, plugins/MCP, browser control, heartbeat/cron, session
and memory files), not as a candidate runtime to vendor: no OpenClaw
dependency exists in the tree (grep: zero hits), and its self-hosted,
single-operator gateway assumptions conflict with Fteen's actual shape —
multi-tenant, Arabic-first product, zero-spend free stack, points/billing,
approval-gated consequential actions. Where Fteen's own code is weaker,
this document says so and recommends replacing it; where it is stronger
(recovery, approvals, provider routing), it says keep.

Decision vocabulary: **Keep** (sound, leave it), **Improve** (right shape,
fix named defects), **Replace** (swap implementation/substrate),
**Rebuild** (new interface, semantics preserved), **Adopt** (take the
pattern, build Fteen-native), **Externalize** (run outside the isolate /
outside Fteen).

## Summary

| # | Component | Decision | One-line reason |
|---|---|---|---|
| 1 | Runtime | **Keep + Improve** | Cloudflare Pages/Workers fits zero-spend multi-tenant; monolith files and dormant coordinator are the defect, not the platform. |
| 2 | Orchestration | **Rebuild (interface)** | Loop semantics are good; the loop is hard-coupled to Gemini protocol shapes. |
| 3 | Planning | **Keep + Improve** | Pure DAG/state machine is right; a hand-mirrored copy in tasks-worker will drift. |
| 4 | Tools | **Keep + Improve** (exec already Externalized) | Registry/approval/validation is genuinely strong; deliverables/code files are oversized. |
| 5 | Multi-agent | **Replace + Adopt** | "Specialists" are prompt labels, not agents; adopt bounded subagent tasks only where measured. |
| 6 | Session | **Improve → Replace guest trust** | Signed cookie + Supabase is fine; unauthenticated `guestId` as bearer of memories/tasks is not. |
| 7 | Memory | **Keep model, Replace substrate** | Transparent/editable memory is right; KV index lists without CAS are the ceiling. |
| 8 | Skills | **Adopt** | Does not exist yet (zero hits); declarative SKILL.md-style packs, no code execution at first. |
| 9 | Browser | **Externalize + Replace dual runtime** | Adapter is good; two runtimes (Browser Run + Playwright service) is duplicated surface, free quota is the real cap. |
| 10 | Background | **Keep + Improve** | Queue/cron/lease design is sound; defaults (1 task/tick, 1 step) and unactivated bindings throttle it. |
| 11 | Recovery | **Keep + Improve** | Strongest part of the system (WAL manifest, unknown-outcome policy); foreground runs are uncovered. |
| 12 | Plugin / MCP | **Adopt contract, Externalize execution** | MCP is contract-only/dormant today; never run third-party plugin code in the tenant isolate. |

## 1. Runtime — Keep + Improve

Evidence: Pages Functions backend (`functions/api/chat.js` 2,339 lines),
static PWA frontend (`app.js` 5,735 lines), three side Workers
(`coordinator-worker/`, `tasks-worker/`, `browser-worker/`), 36 test files /
~568 `test()` calls, `package.json` check+test scripts. Provider capacity
is honestly documented (`docs/capacity-and-pressure.md`: ~310–610 short
free requests/day shared) and the Durable Objects coordinator exists but is
dormant until the `FTEEN_PROVIDER_COORDINATOR` binding is added
(`functions/_providers/slots.js`, `docs/scalability.md`).

Judgment: adopting an OpenClaw-style always-on Node gateway would trade a
free, autoscaling, multi-tenant runtime for a server Fteen must pay for,
patch, and scale — for capabilities (channels, local files, shell) that are
liabilities, not features, in a hosted consumer product. The real defects
are local: `chat.js`/`app.js` monoliths concentrate routing, billing,
memory, streaming translation and UI in single files, so every change is
high-blast-radius; and the coordinator/queue bindings being dormant means
production still runs per-isolate provider queues.

Improve: activate coordinator + queue/DLQ bindings (already built, tested,
dormant); split `chat.js` by concern (auth/quota, classification, streaming
translation, persistence) behind the same route; split `app.js` by surface.
No framework adoption — vanilla modules are maintainable for a beginner
owner and the test suite is the safety net.

Measure: p95 TTFT and total latency per route; `provider_busy`/circuit-open
rate before vs after coordinator activation; queue wait p95; deploy
rollback count. Gate: coordinator on only after load test
(`scripts/load-test.mjs`) shows fairness holds at target concurrency.

## 2. Orchestration — Rebuild (interface), keep semantics

Evidence: `functions/_agent/orchestrator.js` (2,200 lines) implements a
bounded loop (≤8 model steps, ≤16 tool calls, timeout, abort), loop guard
against duplicate/repeated-failure calls, parallel-safe read batches,
context compaction, honest failure. But it is a *Gemini* loop: contents /
functionCall / functionResponse pairing and `thoughtSignature` are baked
into the orchestrator and even into the persisted manifest
(`functions/_agent/manifest.js` header). The provider router
(`functions/_providers/router.js`, 825 lines) can fall back for text, but
tool-calling runs are effectively single-provider.

Judgment: this is the largest lock-in in the system and it contradicts the
capacity principle (many users, no sudden stops): if Gemini free quota is
the tool-calling ceiling, routing breadth elsewhere does not help agentic
work. OpenClaw-style provider abstraction is the pattern to adopt here —
not its code.

Rebuild: introduce a provider-neutral internal representation (messages,
tool calls, tool results, opaque provider state blob) with thin adapters
per provider (Gemini first, then one OpenAI-compatible tool-calling
provider). Preserve every current semantic: budgets, loop guard, approval
gates, manifest write-ahead, unknown-outcome policy. Manifest stores IR +
opaque provider blob instead of verbatim Gemini parts.

Measure: eval suite task-success rate per provider (must not regress on
Gemini, must reach ≥90% of Gemini's rate on the second provider before it
serves production tool calls); fallback completion rate when primary is
quota-exhausted; duplicate side-effect count = 0.

## 3. Planning — Keep + Improve

Evidence: `functions/_agent/plan.js` (612 lines) is pure and
dependency-free: objective/plan DAG, `dependsOn`, derived blocked state,
step state machine, checkpoints, recovery, parallel batches, cost ledger
that refuses invented prices. Approval is correctly never read from step
data. Defect: `tasks-worker/src/index.js` (1,350 lines) hand-mirrors
`readySteps`/`recoverPlan` ("mirrors plan.js" comments at lines ~218–272)
because the Worker is standalone — two implementations of one contract,
guaranteed to drift.

Improve: generate the worker's copy from `plan.js` at build/deploy time
(single source, copied artifact, checksum test that fails CI on drift), or
publish plan.js as a shared internal module both import. Then make the DAG
actually drive parallel background execution (today: parallel tool batches
in foreground; background executes one step per task per tick).

Measure: drift-test in CI; plan completion rate; % of multi-step tasks
using parallel branches; blocked-step age.

## 4. Tools — Keep + Improve; execution stays Externalized

Evidence: `functions/_tools/index.js` registry with risk classes
(read/artifact/write/external/execute/spend), JSON-schema validation,
`additionalProperties:false` so model args cannot smuggle owner/context,
prepare/execute split enabling manifest write-ahead, approval gate before
handler, untrusted-output wrapping, SSRF guard (`ssrf.js`), Google
connectors with read-back verification. Code execution is already
externalized to Wandbox/Judge0 with honest limit disclosure
(`functions/_tools/code.js`, 998 lines). Weaknesses: size concentration
(`deliverables.js` 1,247 + data 584 + pdf 570 lines), and tool quality
depends entirely on the single tool-calling provider (see §2).

Judgment: this layer is better than a generic plugin-tool free-for-all;
risk classes + approval + prepare/execute are exactly what a multi-tenant
product needs and what single-operator agents can skip. Keep the contract
unchanged; split deliverables by format; add per-tool success/error
telemetry (currently no generic metrics pipeline, per
`docs/scalability.md` honest gaps).

Measure: per-tool error rate and p95 latency; approval-gate bypass
attempts blocked; % tool errors recovered by model retry vs task failure.

## 5. Multi-agent — Replace prompt-only specialists; Adopt bounded subagents

Evidence: `functions/_agent/specialists.js` (184 lines) is explicitly
"prompt/plan routing only" — five labels (research/coding/browser/
analysis/general) that change the system prompt and grant nothing.
`unified.js` classifies by heuristic (no model call) into
foreground/background. There is no subagent spawn, delegation, or result
merge anywhere (grep: no spawn/delegate; parallelism is tool batches
only).

Judgment: calling this multi-agent would be fake capability, which the
project forbids. But full OpenClaw-style agent swarms are also wrong here:
each subagent is a model call against a shared free-quota pool, so
unbounded delegation burns the capacity principle. Adopt the *bounded*
form: a subagent is a background task (existing queue, lease, manifest,
points charge) with a scoped objective, tool allowlist subset, step/points
budget, and a structured result the parent merges. Spawn only for
parallelizable research/analysis branches the plan DAG already expresses.

Measure: A/B on eval tasks — subagent path must beat single-agent on
success rate or wall-clock by a pre-set margin net of points cost, else it
stays off. Points per completed task is the controlling metric.

## 6. Session — Improve now, Replace guestId trust

Evidence: HMAC-signed guest cookie + Turnstile
(`functions/_security/session.js`, 7-day TTL), mandatory signed sessions
per current deployment, Supabase accounts with sync (`account-sync.js`,
`functions/api/sync.js`). But `functions/api/memories.js` header states
plainly: "`guestId` is an unauthenticated device id (anyone holding it can
access these records)". Conversation history is client-supplied per
request; there is no server-side session/conversation store to resume,
audit, or compact authoritatively.

Judgment: fine for a guest-first launch, not fine as the permanent trust
model once memories/tasks hold real user data. Replace: bind every
memory/task/artifact access to the signed session `gid` or Supabase user
id server-side (the coordinator already does this for fairness buckets —
extend the same rule to data access); treat client `guestId` as a hint,
never a credential. Add a server-side conversation record (one main chat
per user is already the product rule) so compaction/memory injection use
authoritative history.

Measure: % requests with server-verified identity; unauthorized-access
tests in CI (cross-guest read must 404); session-error rate on iPhone/
Android (a known past failure mode).

## 7. Memory — Keep the model, Replace the substrate

Evidence: transparent, editable, local-first with account sync; relevance
scoring is deterministic keyword/recency (`scoreMemoryRelevance` in
`context.js`), secret-shaped text rejected, supersede-by-key supported.
Substrate is KV (`functions/_db.js`, 1,648 lines): `mem:{user}:{id}` +
`mem-index:{user}` JSON array, eventually consistent (~60s), no CAS —
index read-modify-write races lose records under concurrent writes, and
list-by-index needed bounded-parallel reads to avoid ~200 sequential round
trips. No embeddings/vector search.

Judgment: the *product model* (user-visible, editable, never instructions)
is right and better than opaque agent memory files. The substrate is the
ceiling. Replace KV index lists with D1 (relational, transactional) for
memories/tasks/artifacts metadata; keep KV only for caches/leases. Add
embeddings only when keyword recall measurably fails — measure first.
Adopt one OpenClaw-ish pattern: human-readable memory export (Markdown)
so users can take their memory with them.

Measure: recall precision@8 on a labelled Arabic/English query set;
lost-update rate under concurrent-write test (must be 0 on D1); memory
injection latency p95.

## 8. Skills — Adopt (does not exist)

Evidence: zero hits for skill/recipe/playbook in `app.js`, `functions/`,
or the pillars plan. Reusable know-how today lives only in prompts
(specialists) and code (tools).

Adopt Fteen-native: declarative skill packs (SKILL.md-style: name,
description, when-to-use, instructions, required tools/connectors,
approval notes), allowlisted and versioned, loaded into context only when
relevant. Phase 1: first-party skills only, instructions-only, no bundled
code execution — a skill can request tools the runtime already gates, it
cannot grant itself permissions (same rule specialists already follow).
User-authored skills later, behind the same approval/secret-scanning
gates as memories. This is the cheapest capability multiplier available:
new competence without new code or new quota burn.

Measure: task-success delta on evals with/without skill loaded; context
tokens added per skill; skill-trigger precision (loaded when relevant,
not otherwise).

## 9. Browser — Externalize (already), Replace the dual runtime

Evidence: stateless adapter `functions/_tools/browser.js` (401 lines) with
good resilience contract (429 never retried, non-idempotent click/type
never auto-retried, approval gate on consequential actions). Two runtimes
behind it: `browser-worker/` on Cloudflare Browser Run
(@cloudflare/playwright; free plan 10 browser-min/day, 3 concurrent
sessions per its wrangler.toml) and `browser-service/` standalone
Playwright `server.mjs`. The worker entry file itself warns it was
reconstructed and must be compared with the deployed Worker before
redeploy.

Judgment: two runtimes = two behaviours to test, secure, and keep honest.
Pick Browser Run as primary (zero-spend, managed), retire or explicitly
demote `browser-service/` to a documented fallback with parity tests — not
both as equals. Accept the honest ceiling: 10 min/day free cannot serve
many users; browser work must be points-priced, queued, and degradable to
fetch_page/search, and capacity planning must name the paid trigger
instead of discovering it via quota errors.

Measure: browser task success rate; quota-exhaustion events/day; minutes
per completed browser task; parity test pass if fallback kept.

## 10. Background — Keep + Improve

Evidence: `tasks-worker` cron every minute + Cloudflare Queue consumer
(batch 5, retries 5, DLQ `fateen-tasks-dlq`), per-task lease, deterministic
idempotency, round-robin fairness across users, pause/resume/clarify/
cancel/approve, schedules/reminders (`functions/_schedules.js`). Throttles:
`MAX_TASKS_PER_TICK=1`, one plan step per task per tick, queue concurrency
2 in wrangler vars — a 4-step task has a ≥4-minute floor even when idle.
Bindings/queue deployment still pending an owner Cloudflare step per
project status.

Judgment: design is right (this is Fteen's heartbeat/cron equivalent,
already product-shaped with approvals and points). Improve by activating
the queue path fully, then raising concurrency/step batching only against
measured provider headroom from the coordinator snapshot — background work
competes for the same provider slots as foreground chat.

Measure: task completion latency p50/p95 by step count; DLQ depth (alert
>0 sustained); foreground latency degradation while background runs;
points refund rate on failed tasks.

## 11. Recovery — Keep + Improve (strongest component)

Evidence: write-ahead manifest with content-addressed blobs, SHA-256
verification, revision-checked commits, prepare/execute separation,
unknown-outcome policy (idempotent ops may re-run; everything else becomes
honest `recoverable_unknown`, never auto-repeated), plan recovery
requeueing stale running steps, foreground/background idempotency modules,
approval records hash-bound and single-use. This is ahead of typical
agent frameworks, OpenClaw included, because multi-tenant side effects
demand it.

Gap: manifest coverage is background-only — foreground runs have no
write-ahead record, so a mid-run isolate death loses the run and its tool
side-effect knowledge. Improve: extend a lightweight foreground run record
(invocation identity + prepared calls) once session identity is
server-verified (§6); add chaos drills (kill worker mid-step, expire
lease, duplicate queue delivery) to CI as recovery tests, not just unit
tests.

Measure: recovery drill pass rate; duplicate side-effects in drills = 0;
`recoverable_unknown` rate in production and time-to-user-resolution.

## 12. Plugin / MCP — Adopt the contract, Externalize execution

Evidence: `functions/_connectors/framework.js` (335 lines) defines an MCP
adapter *contract* only — config validation, JSON-RPC envelope, tool
mapping with approval-gating — and `mcpStatus()` honestly reports nothing
executes yet. Google connectors are first-party and wired; WhatsApp/
Telegram are dormant foundations.

Judgment: in-process third-party plugins (OpenClaw-style) are a non-starter
in a multi-tenant isolate: arbitrary code + other users' data + shared
secrets. The correct shape is exactly what the contract anticipates:
remote MCP servers over HTTP, allowlisted per user, SSRF-guarded,
approval-gated by risk class, output treated as untrusted. Build the MCP
client (transport + auth + approval wiring) as the plugin system; there
is no separate plugin runtime to build. Read-only MCP tools first;
write/external tools only through the existing approval record flow.

Measure: MCP tool success/error rate per server; approval-gate coverage
100% for write/external; SSRF/prompt-injection test suite pass before any
server is allowlisted.

## Migration order

Order is by dependency and risk, not by excitement. Each phase ships only
when its gate metric holds; nothing here requires spending money until
Phase 5's named trigger.

0. **Baseline (before any change).** Freeze an eval set (Arabic + English,
   research/coding/browser/file/connector tasks) with success, points,
   latency recorded per run. Without this, every later claim is opinion.
   Also wire generic metrics (tool/provider/task outcomes) — the known
   observability gap.
1. **Activate what's built.** Coordinator DO binding + queue/DLQ +
   tasks-worker deployment; raise background concurrency against measured
   headroom. Gate: load test fairness + no foreground p95 regression.
2. **Kill drift + trust holes.** Single-source `plan.js` into
   tasks-worker (checksum CI test); server-verified identity for all
   memory/task/artifact access; retire/demote `browser-service/`.
   Gate: cross-guest access tests, drift test, browser parity or removal.
3. **Provider-neutral orchestration IR.** Gemini adapter first with zero
   eval regression, then second tool-calling provider behind a flag.
   Gate: §2 metrics. This unlocks capacity more than any other phase.
4. **D1 substrate + skills.** Migrate memories/tasks/artifacts metadata
   KV→D1 with dual-read verification; ship first-party declarative skills.
   Gate: zero lost updates under concurrency test; skill eval delta > 0.
5. **MCP client (read-only) + bounded subagents.** Remote MCP with
   approval/SSRF gates; subagent tasks for parallel plan branches.
   Gate: §5/§12 metrics; subagents stay off unless they beat single-agent
   net of points. Named spend trigger: when free-chain exhaustion or
   browser-quota exhaustion is routine (weekly), paid provider/browser
   capacity is raised — never a new visible user limit.

## What is deliberately not adopted

- OpenClaw (or any) always-on gateway runtime, local shell/filesystem
  access, or channel sprawl — wrong trust and cost model for this product.
- In-process third-party plugins; skills/MCP are declarative/remote only.
- Opaque long-term memory; Fteen memory stays user-visible and editable.
- Unbounded multi-agent swarms; delegation is budgeted in points or it
  does not happen.
- Any capability claim ahead of wiring: MCP, subagents, and skills are
  labelled not-yet until their phase gates pass, per project honesty rule.
