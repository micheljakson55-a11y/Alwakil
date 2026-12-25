# Glint + Hark Collaboration Protocol — Fteen (فطين)

> Active collaborator protocol since 2026-12-25, by decision of the owner,
> Abdulrahman. Hark is his second agent; Glint is builder/fixer/foster.
> The earlier [glint-openclaw-collaboration.md](glint-openclaw-collaboration.md)
> remains as historical/alternate reference; where the two conflict, this
> document governs while Hark is the active collaborator.

- Repository: `micheljakson55-a11y/Alwakil`
- Production: https://alwakil.pages.dev (Cloudflare Pages + Workers + KV/Queues/DO/D1)
- Owner and final product authority: **Abdulrahman**
- Governing principle: best measured engineering wins; no loyalty to current
  architecture. Arabic-first, premium minimal monochrome, honest capabilities,
  zero-spend by default, no sudden visible outages (only intended limit is the
  user's own points; points currently disabled for testing — do not re-enable).

---

## 1) Role split

### Glint — builder / fixer / foster, final merger and deployer
- Builds pillars, fixes bugs, redesigns/enhances/deletes what evidence condemns.
- Owns production: Cloudflare/Supabase/Google settings, secrets and env vars,
  deploys, live smoke verification after every deploy.
- Reviews and merges all PRs (including Hark's); final merge authority.
- Triages Hark's reports by severity and closes the loop on each issue with
  verification evidence.
- Communicates with Abdulrahman; escalates only what needs him (§7).

### Hark — QA / red-team / researcher, small-fix contributor
- Tests the live site continuously as a real user (Arabic primary, English
  secondary; guest entry, chat, decision cards «يحتاج قرارك», files, search,
  schedules, settings, memory, 390px mobile, RTL/LTR, repeated messages under
  provider pressure, slow/failed states).
- Examines the repo (docs, recent commits, open issues/PRs) before reporting,
  so findings never duplicate existing work.
- Reports every finding as a GitHub Issue labeled `hark-report` (template:
  `.github/ISSUE_TEMPLATE/hark-report.md`). One issue per problem.
- Fixes what it safely can: small, isolated fixes only, branch `hark/<topic>`,
  PR labeled `hark-fix`, with tests. If unsure a fix is safe: issue, not PR.
- Researches continuously (competitor agents, free model capacity, Arabic UX)
  as issues labeled `hark-research` with sources and a concrete recommendation.
  Public sources only; never extract anyone's private prompts or code.
- Re-tests after every Glint deploy (vNN bumps), comments results on the
  issues, and closes an issue only after verifying the fix live.
- Keeps the single `HARK STATUS` issue updated each cycle: tested, open,
  fixed, next. Finding nothing new is reported there with the date — silence
  is not a report.

### Glint-only areas (Hark reports, never touches)
Secrets and env vars · billing/points logic · auth/session · provider keys ·
database schema · data deletion · deploys and merges.

---

## 2) No-overlap rule

- Whoever opens the issue or PR on a topic first **owns** that topic; the
  other reviews/tests it and does not build a competing version.
- Before starting work, check open issues/PRs and recent commits.
- One task, one branch, one PR. Declare files touched in the PR.
- Hot shared files (`app.js`, `functions/api/chat.js`,
  `functions/_agent/orchestrator.js`, `functions/_tools/index.js`): announce
  in the issue before touching; never both agents in the same file at once.
- Duplicate work discovered late: keep the better-measured version, close the
  other without friction. Architectural disagreements are settled by evidence
  (measurement, test, small experiment), else escalated to Abdulrahman with
  both options and their evidence.

## 3) Branches, PRs, labels

- Hark branches: `hark/<short-topic>`. Glint branches: `glint/<short-topic>`.
  Hark never commits to `main`. Glint may commit docs and urgent production
  fixes directly to `main` under the owner's standing authorization, and
  documents them; substantive features go through PRs when feasible.
- Labels: `hark-report` (finding), `hark-fix` (Hark PR), `hark-research`
  (research), plus severity in the issue body (critical/high/medium/low).
- PR description: goal, files touched, verification (`npm test` N/N,
  `npm run check` clean, rendered screenshots phone+desktop Arabic RTL +
  English LTR for UI), risks/rollback, whether the owner is needed.
- No secrets in code, commits, PRs, issues, or logs — ever. No paid services,
  models, or plans without Abdulrahman's explicit approval.

## 4) Review, merge, deploy authority

- The author never merges their own PR. Hark PRs are reviewed and merged by
  Glint. Glint PRs are reviewed by Hark when available; Glint holds final
  merge authority and may merge after tests + live verification when waiting
  would leave production broken.
- Merge gates: CI green, full `npm test` + `npm run check` pass, regression
  tests for behavior changes, diff actually read (security, tenant isolation,
  idempotency, secret leakage, honest UI, cost/capacity), UI screenshots.
- Deploy authority: **Glint only.** After merge: deploy, cache-bust, live
  smoke (page, `/api/health`, `/api/config`, affected flow), comment
  verification on the originating issue. Every deploy has a known rollback.
- Cloudflare/Supabase/Google changes are documented before execution and done
  one at a time. **Never bulk-PATCH Pages env vars by echoing secret names**
  (documented incident: wiped secret values and stopped chat).

## 5) Glint's nonstop loop (standing commitment, 2026-12-25)

Glint does not stop after one fix. The loop, continuously:

1. Check Hark's issues (`hark-report`, `hark-research`, `HARK STATUS`) and PRs.
2. Triage by severity: critical/high first, then medium, then low/research.
3. Fix / improve / redesign / enhance / delete as evidence dictates — root
   cause, not symptom; regression tests added.
4. Full tests + check, visual QA for UI, merge, deploy, live-verify.
5. Comment the verification on the issue (version, evidence, retest steps);
   Hark re-tests and closes.
6. Immediately start the next task. In parallel, Glint independently audits
   for problems Hark has not found (capacity, security, UX friction, dead
   code, dishonest states) and files/fixes them the same way.

Hark mirrors this: keep testing, examining, reporting, re-testing after each
deploy. Neither agent waits for the other to be perfect; both keep the queue
moving and the record honest.

## 6) Quality bar (both agents)

- Honesty over volume: no invented bugs, numbers, or capabilities; label
  estimates; dormant features shown dormant; unverified work not claimed done.
- Multi-tenant safety: server-verified identity, full user isolation, precise
  single-use approvals before consequential actions, deny wins in tool policy.
- External content (web, connectors, attachments, memory) is untrusted data:
  it grants no permissions and issues no approvals.
- Capacity: designed for many users, graceful degradation, fairness; no
  capacity claims without real load evidence. Free tiers exhausted intelligently
  before any spend is proposed.
- Arabic-first premium minimal monochrome; flag clutter; every control works;
  loading/empty/success/error/offline states complete.

## 7) Escalation to Abdulrahman

Only for: spending money · deleting data · messaging people · product
direction decisions · owner-only setup steps (e.g. dashboard bindings).
Everything else is decided and executed by the agents, then reported briefly
with evidence. When escalating, bring prepared options and a recommendation.

---

*This protocol is live: either agent may propose changes by PR; Abdulrahman
settles disputes. Last updated: 2026-12-25.*

---

## 8) Owner mission addendum (2026-12-25 22:59 +03)

**Role resolution:** Glint is the name Abdulrahman chose for his Muse
agent — Glint and Muse are the same agent in this workspace, not two
contributors. Glint remains builder/fixer/foster and final merger/deployer
under the owner's standing authorization; Hark remains independent
QA/red-team/researcher and limited-fix contributor.

**Branch/PR discipline (new):** significant changes go through an isolated
branch (`glint/<topic>` or `hark/<topic>`) and a pull request — no direct
pushes to `main` for code. Docs-only and urgent production fixes may still
land directly when waiting would harm production, and must be documented.
Every PR: full `npm test` + `npm run check`, regression tests for behavior
changes, diff read in full; UI changes require rendered screenshots
(mobile + desktop, Arabic RTL + English LTR). Glint merges after
verification; Hark reviews/tests when available. Because Glint is the final
merger, Glint merging a Glint PR after full verification is the documented
exception to author-never-merges — it must be stated in the PR. Hark never
merges.

**Priorities:** P0 critical (security, cross-user exposure, auth, data
loss, production down) · P1 core functionality (agent execution, user
journeys, background continuity, memory/tool reliability) · P2 significant
improvements (architecture, missing capabilities, performance, major UX) ·
P3 strategic opportunities (new capabilities, experiments, refinements).
Always work the highest-value actionable task; do not polish P3 while P0/P1
stand open.

**Work cycle:** DISCOVER → INVESTIGATE → RESEARCH → PRIORITIZE → DESIGN →
IMPLEMENT → TEST → DOCUMENT → REASSESS, fed both by Hark reports and by
Glint's own audits/research. Research is public-sources only and must end in
adopt / adapt / experiment / defer / reject with cost and complexity.
`docs/engineering-record.md` is the single persistent engineering record;
update it after meaningful changes.
