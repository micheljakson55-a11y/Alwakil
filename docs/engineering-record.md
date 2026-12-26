# Fteen — Engineering Record (single authoritative record)

Last updated: 2026-12-26 (v75: Hark #45.3 — user stop is never an error; both stop paths set status=stopped unconditionally, empty stop renders «أوقفتَ التوليد.»/"You stopped generation." via new stoppedEmpty i18n, partial stop keeps partial note; regression test in tests/partial-outcome.test.mjs; 749/749. v74 continuation wiring #28, v73 API-ecosystem tools, v72 AI-Studio port, v71 continuation primitives, v70 identity, v69 landing+background planning, v68 design panels, v67: Hark #42 duplicated replies fixed —
foreground mirror tasks (background:false) are preserved through client
sanitising, excluded from main-chat sync and the tasks panel, and
already-duplicated messages are pruned on sync; v66 cancelled/paused
card states #41, v65 honest partial + «كمّل» #33/#43/#40, v64 approval
honesty #39. Earlier v63 live; autonomous cycle: web search fixed —
DuckDuckGo verified returning HTTP 202 block pages from datacenter IPs
(root cause of Hark #37), chain now keyed→DuckDuckGo→Bing web/news RSS→
Wikipedia under one 18s deadline (Hark #29), `/api/config` exposes
`search.providers`; live `/api/config` also now shows Cloudflare Workers
AI `binding:true, configured:true` — the owner dashboard step is done.
Earlier: text-attachment fix cycle, Hark #38:
`text/plain` attachments are now inlined into the last user message in
`functions/_providers/router.js` before any provider route runs, capped at
100k chars with labelled truncation, non-UTF-8 rejected honestly; binary
attachments unchanged. Hark PR #46 reviewed: stamp logic safe but stamped
v62 while v63 is live — restamp requested before merge, #44 stays open). Owner: Abdulrahman. Glint (the owner's
name for his Muse agent — same agent) = builder/fixer/foster, final
merger/deployer. Hark = independent QA/red-team/researcher, limited fixes.
Protocol: [glint-hark-collaboration.md](glint-hark-collaboration.md) §8.
Update this file after meaningful changes; keep it concise and evidence-based.


## Search reliability cycle (2026-12-25 late, Hark #37/#29, v64)

- Root cause verified from a datacenter IP: DuckDuckGo HTML+lite
  answer HTTP 202 "anomaly" bot page (zero results) — search never
  returned sources live. Wikipedia fallback then masked the failure
  with weak matches (مهد الذهب for a gold-price query).
- Adopted: Bing HTML as first no-key surface (cc=SA/setlang for
  Arabic, Mozilla-compatible FteenBot UA; English queries stable
  and relevant live, Arabic intermittently junk), relevance guard
  on all no-key surfaces (strict title match for Wikipedia), DDG
  second, 20s overall chain deadline (Hark #29), empty chain =
  honest `search_unavailable` with English-retry hint, prompt:
  retry Arabic searches in English, never mention tool names.
- Research (2026-12-25): Tavily 1,000 credits/mo no card (adapter
  already wired; owner key would make Arabic search reliable),
  Brave $5/mo credit but card required, Exa ~$10/mo no card
  (no adapter yet), Gemini grounding free only on 2.5 Flash-Lite
  (500/day, routing away Dec 2026) / paid-tier for Gemini 3+.
  Decision: adopt Bing+guard now ($0, no account); defer Exa
  adapter; recommend owner Tavily key as the durable fix.
  Sources: crawlfolio.com/free-web-search-api (8 Dec 2026),
  exa.ai/blog/best-free-web-search-apis (23 Nov 2026),
  fastcrw.com/blog/tavily-vs-brave-search-api (24 Nov 2026).

## Verified architecture (code + live config, 2026-12-25)

- Cloudflare Pages + Functions (`functions/api/*`), static PWA shell
  (app.js/core-ui.js/styles.css/i18n.js), one main chat, guest-first with
  mandatory signed sessions + Turnstile, Supabase email accounts + sync.
- Agent: Gemini function-calling orchestrator (`functions/_agent/`),
  Groq/OpenRouter OpenAI-compat second tool engine, plan DAG, checkpoints,
  depth-1 read-only subagents (max 3), 5 declarative Skills packs, dormant
  MCP read-only client. Precise single-use approval grants, deny-wins tool
  policies/hooks, decision cards «يحتاج قرارك» with before/after summaries.
- Providers (live `/api/config` 2026-12-25): Gemini rotation
  (flash-lite-latest, 3.1-flash-lite, 2.5-flash), Groq (gpt-oss-120b/20b),
  OpenRouter 11-model `:free` allowlist (zdr, data_collection deny, $0 cap);
  Cloudflare Workers AI **bound + configured** (live config 2026-12-25
  23:35 +03, 5 models); Claude/Gemini Pro/Meta dormant;
  Cerebras/Mistral/NVIDIA/SambaNova adapters dormant, `productionFree:false`
  (free terms don't permit production use — verified 2026-12-25).
  Privacy routing: sensitive never to Gemini Free/OpenRouter; personal
  excludes OpenRouter. In-request wait-retry 75s; per-route payload budgets.
- Background: Queue `fateen-tasks-q` + DLQ, Worker `fateen-tasks` (cron
  1m), provider-coordinator Durable Object, D1 `fteen-db` memory substrate
  (`memorySubstrate:"d1"` live), KV for sessions/cards/grants/manifests.
- Google Gmail/Calendar/Drive connectors (manager scopes, approval-gated
  writes; Calendar/Drive connection unconfirmed; Workspace dormant).
  WhatsApp/Telegram dormant. Points («نقاط فطين») built but **disabled**
  (`pointsDisabled:true` live) until owner re-enables before inviting users.
- Tests: 646/646 on main v62; 674/674 with Hark PRs #23/#24/#27/#32 merged
  (this cycle). `npm run check` clean. Live tap-through unverified from
  terminal (Turnstile) — owner device + Hark are the live testers.

## Runtime truth (two different systems)

- **Glint's development operation:** scheduled cron loop
  `fteen-glint-hark-loop` every 3h (checks Hark reports, fixes, self-audits),
  subagents, scheduled jobs. Not continuous; bounded cycles, no infinite
  loop. No GitHub-triggered Glint execution exists.
- **Fteen product runtime:** Queue/Worker/DO/D1 as above; complex tasks run
  in background and report into the one main chat. No push while app closed
  (`push:false` live). Cron Trigger ≠ external coding session.

## Known weaknesses (audit 2026-12-25, incl. Hark reports #28–#36)

- **Capacity (existential):** counted free stack ~310–610 short calls/day
  shared; per-minute buckets absorbed by rotation+wait, daily ceilings not.
  Workers AI binding missing (owner dashboard step). Cloudflare plan
  probably Workers Free — 10ms CPU / 50 subrequests per invocation may be
  below one full agent run (Hark #36, needs owner/Glint dashboard check;
  Workers Paid $5/mo is a spending decision for the owner).
- **Background planning:** fixed generic 4-step plan, no task-specific
  planning/replanning/summary step (Hark #35). Task runtime on KV can't be
  consistent; DO-per-task design proposed (Hark #34). KV has no CAS —
  cards/grants/manifests are best-effort (single-use grant is second lock).
- **Continuation:** foreground runs hitting 8 rounds/16 tools/90s end
  partial with no resume (Hark #28); UI doesn't show partial/stopReason or
  «كمّل» (Hark #33). Second tool engine loses runs (Hark #31; fix PR #24).
- **Observability:** no per-step agent logs in Workers Logs (Hark #30).
  All tools declared every request; search lacks overall deadline (#29).
- **Memory:** D1 substrate + editable/confidence/dedupe verified in code;
  summarisation not wired; no evidence timeline.
- **Security/ops:** Supabase tokens in browser storage (HttpOnly needs auth
  boundary change + owner approval); some Cloudflare vars saved as Text not
  Secret; a pasted connector-key candidate must be rotated before reliance;
  Google verification/CASA needed before public launch; per-IP daily cap
  50 enforced even with points disabled.

## Competitive gap analysis (2026-12-25; [P]=prior repo research, [N]=new)

December 2026 validated Fteen's core: ChatGPT merged Work into one chat
(14 Dec) [N], Gemini agent one continuous conversation (14 Dec) [N],
Dots/Duet/Hark proactive surfaces [N][P]. Fteen's one-chat + approvals +
decision cards + Arabic RTL guest entry are verified differentiators.
Real gaps, in order: **(1) model capacity** (leaders subsidize frontier
models in $20 tiers; Fteen free stack is the binding constraint) —
adapt: Workers AI binding, points before users, paid fallback decision;
reject trial-only providers. **(2) Proactive triggers** (Dots, Duet, Hark
Action Buttons, Grok Bot event triggers 1 Dec [N]) — adapt opt-in read-only
Gmail/Calendar watchers → decision cards, points-gated; reject silent
always-on burn. **(3) Reviewed learning loop** (Hermes 1.0 8 Dec, OpenClaw
Skill Workshop [N]) — adapt procedure-only skill proposals via decision
card with undo; reject silent auto-write. **(4) Connector breadth/MCP**
(Duet marketplace, Gemini 300+ MCP [N]) — adapt curated allowlist; defer
marketplace. **(5) Visible browser** (Muse/Duet takeover, Hark Handoff [P][N])
— adapt visible/stoppable/isolated; reject attaching user's real session.
**(6) Panels** (Hark [N]) — adapt read-only panels from real data; defer
publishing. Voice/calls/commerce/teams/local-desktop: defer/reject (spend,
compliance, one-chat focus). Sources: openai.com/index/introducing-dots,
9to5google.com/2026/12/14/gemini-app-agent, meta.com Connect 2026 blog,
fastcompany Hark Pro (secondary summaries flagged; vendor counts unverified).

## Decisions / rejected alternatives

- One main chat, no personalities, no Task Center (owner direction).
- Decision cards on precise approval grants; before/after summaries (v59).
- Free-stack first; no loyalty to architecture/OpenClaw; best measured wins.
- Rejected: training on user data by default, broad permanent permissions,
  credential vault before mature security, opaque usage limits, multi-account
  quota evasion, trial-only providers in production chain, wrangler.toml
  (would wipe dashboard bindings), bulk env-var PATCH (2026-12-24 incident).

## Prioritized backlog / roadmap

| # | Pri | Task | Evidence | Outcome / acceptance | Cost/risk |
|---|---|---|---|---|---|
| 1 | P1 | Merge Hark PRs #23/#24/#27/#32 (worker reliability, backup engine, prompting, SSE keep-alive) | Open PRs, issues #31 | 674/674 tests, deployed v63, Hark retests | $0; merge conflicts resolved by Glint |
| 2 | ~~P1~~ done | Workers AI `AI` binding | Live config `binding:true` 2026-12-25 | 4th privacy-safe route live | Verify route actually serves + neuron burn |
| 3 | P1 | Verify Cloudflare plan/CPU/subrequests (Hark #36) | KV-limit alert implies Free | Dashboard evidence; mitigation or owner spend decision | $0 check; Paid $5/mo = owner |
| 4 | P1 | Continuation/resume for partial runs + «كمّل» UI (Hark #28/#33) | 8 rounds/16 tools/90s caps | Partial run resumable in same chat, stopReason shown | $0; UI screenshots req. |
| 5 | ~~P1~~ done v69 | Task-specific background planning + summary step (Hark #35) | Fixed 4-step plan in unified.js | Plan from request, replan on failure, final summary | 1 cheap plan call/task; fallback on failure |
| 6 | P2 | DO-per-task runtime behind flag (Hark #34); grants/cards to D1/DO | KV no CAS | Transactional state, one round per alarm | $0; migration risk |
| 7 | P2 | Per-step agent logs (Hark #30); tool filtering + search deadline (#29) | Invisible retries/fallback | stopReason/model/retry in Workers Logs | $0 |
| 8 | P2 | Hermes reviewed learning loop | 5 static packs only | Skill proposals via decision card, undo/archive | Bounded model cost |
| 9 | P2 | Proactive-lite watchers → decision cards | Competitive gap #2 | Opt-in Gmail/Calendar watch, points-gated | Quota burn; gate hard |
| 10 | P3 | Panels from real data; Arabic real-task benchmark | Hark Panels; unproven Arabic edge | Read-only panels; published benchmark | $0; eval time |

## Active tasks / ownership

- Glint: v63 integration (backlog #1) + this record + governance addendum.
- Hark: live testing loop, issues #28–#36, PRs #19/#23/#24/#27/#32
  (#19 AGENTS docs superseded by protocol §8 — close with credit).
- Owner: Workers AI binding; Cloudflare plan check; re-enable points
  before inviting users; paid-capacity decision when ready.

## Completed (recent)

v59 decision cards · v60 privacy-gate/history/413 fix · v61 Groq budgets +
OpenRouter rescue · v62 model rotation + 75s wait-retry + dormant eval
adapters (611/611 then; 646/646 main after PRs #20–#22) · Glint+Hark
protocol + labels + HARK STATUS #25 + Glint mission #26.

## Blockers / next actions

Blockers: Cloudflare plan evidence (owner
dashboard), live tap-through (owner device/Hark), Google CASA before public
launch. Next: deploy v63, comment Hark retest steps on #25/#31, then
backlog #4 (continuation) unless Hark severity reorders it.

## Cycle 2026-12-25 23:47 +03 (Glint autonomous) — approval honesty (#39 slice)
- Discovered: foreground decision-card before-summary was raw tool id +
  JSON truncated at 220 chars; background approval card showed only
  «بانتظار موافقتك» + generic ack, no exact request/plan (Hark #39).
- Changed: new pure `functions/_tools/approval-summary.js`
  (plain-language ar/en: recipient/subject/body, calendar, Drive,
  unknown tools list every scalar arg; capped, no JSON) wired into
  orchestrator decision cards; background approval card now renders
  «طلبك بالضبط» (exact request) + «الخطة» step list; approvalRequest
  fallback shows summary + plain lines instead of raw JSON; ack copy
  matches. Stamp v64 (main/live were still v63 after #49/#50).
- Verified: 6 new tests, full suite 685/685, `npm run check` +
  check:tests clean; approval detail rendered headless mobile
  Arabic RTL + English LTR. Live guest retest still Hark's (Turnstile).
- Remaining #39: guest connector-needed upfront card; prompt preferring
  present_decision over free-text consent. Next: #40/#43 honest
  partial/failed states, #28/#33 continuation, PR #46 restamp to v64.

## Cycle 2026-12-26 00:14 +03 (Glint autonomous) — honest partial outcomes (#33/#43/#40 slice, v65)
- Discovered: `runOutcome`/`publicOutcome` existed server-side but the
  SSE stream never sent it, so partial foreground runs rendered as
  complete with no «كمّل» (Hark #33/#43); background partial tasks
  still notified «اكتملت المهمة» (#40). Also: the v64 stamp broke 13
  hardcoded `v63` test assertions on main (suite was red).
- Changed: SSE `{type:"outcome",stopReason,partial}` on live +
  buffered agent paths; client marks message/task partial (persisted,
  survives sanitising), quiet «نتيجة جزئية» note (quota variant) +
  «كمّل» button sending a continue prompt; core-ui task card shows
  partial state for `task.partial`; worker notification says
  «اكتملت المهمة جزئيًا» for partial tasks. Version assertions in
  foundation/core-ui/audit tests made version-agnostic. Stamp v65.
- Verified: 6 new tests (`tests/partial-outcome.test.mjs`), full
  suite 697/697, `npm run check` + `check:tests` clean; partial
  note/Continue rendered headless 390px Arabic RTL + English LTR.
- Remaining: true engine continuation token (#28) — «كمّل» currently
  re-prompts with history, it does not resume tool state; phone-lock
  background handoff (#33 part 2); PR #46 restamp to v65. Next:
  #42 duplicate replies, #41 cancel terminal state, #35 planning.

## Cycle 2026-12-26 (Glint autonomous, cont.) — cancel terminal state (#41 slice, v66)
- Discovered: cancelled task cards showed no state line at all (and
  could keep approval UI); paused cards showed last step, not
  «متوقفة مؤقتاً» (Hark #41).
- Changed: cancelled/paused/partial cards name their state
  («أُلغيت — لم يُنفَّذ شيء» / «متوقفة مؤقتاً» / «اكتملت جزئياً»);
  decision card + approval request no longer render once cancelled.
  Resume-from-cancelled stays (backend-supported feature).
- Verified: new core-ui test; full suite + check below in PR.

## Cycle 2026-12-26 01:53 +03 (Glint autonomous) — continuation primitives merge (#28 slice 1, v71)
- Discovered: PR #61 (pure continuation decision logic + design) was
  opened unmerged because the prior cycle's checkout was flagged and
  the full suite never ran; live was v70, no other open PRs.
- Changed: clean checkout of the PR branch; reviewed primitives
  against the orchestrator's real stop reasons
  (exhausted/stalled/timeout/budget — match); added
  `tests/continuation.test.mjs` to `npm test` and both new files to
  `npm run check`; stamped v71. No runtime wiring yet — behaviour
  unchanged until checkpoint store + resume path land (design doc).
- Verified: full suite + check (counts in PR #61 merge comment);
  live smoke after deploy.
- Remaining: #28 wiring steps (checkpoint store, signed token,
  orchestrator resumeFrom, dedupe restore); #45.2-6; #34 DO runtime;
  #36 plan evidence (owner dashboard). Points stay disabled.

## Cycle 2026-12-26 02:12 +03 (Glint review of Google AI Studio) — ai-studio-fteen-v1 port, v72
- Source: private repo micheljakson55-a11y/ai-studio-fteen-v1 (AI Studio
  reviewed a v70 snapshot; claimed 723/723 in its container).
- Adopted after independent diff/review: dynamic tool-declaration
  selection (fail-open core/unknown/MCP, intent+skills+context gated;
  fixed hasActiveProject to real projectContext), bounded subagents
  (25s timeout, abort forwarding, parentTools validation, ar/en
  comparison-branch detection, URL-deduped merge — still dormant, no
  production caller yet), search result canonicalisation + bot-title
  filter + Arabic-normalised relevance ranking with provider fallthrough,
  optional onStepLog observability (no text/args/secrets), schedules
  ensureBoundSession before run_due/list/action.
- Rejected: SameSite=None;Partitioned session cookies (weakens
  SameSite=Strict; Fteen is standalone, not iframe-embedded — cookie
  tests adapted back to Strict), express/server.js snapshot scaffolding
  and dev/start/build script changes (Cloudflare Pages stack unchanged).
- Verified: npm test 731/731, npm run check + check:tests clean,
  stamped v72. Points stay disabled.

## Cycle 2026-12-26 02:24 +03 (owner mission) — API ecosystem assessment + keyless tools, v73
- Assessed full API/service ecosystem vs existing architecture;
  docs/api-ecosystem-assessment.md (P1/P2/P3, dated sources, owner-key
  list). Headlines: Z.AI GLM Flash only new LLM lane worth adding
  (owner free key); NVIDIA/Cohere/SambaNova/Cerebras free = trial/
  non-production, rejected; Tavily+Exa+Firecrawl search pools (owner
  free keys); pgvector on Supabase for semantic memory; Groq Whisper
  for voice; Jina free non-commercial, Google Maps billing-required.
- Implemented keyless public-data tools (no key/card/spend):
  get_weather (Open-Meteo, attribution; NON-COMMERCIAL free tier —
  must switch before monetisation), convert_currency (Frankfurter v2
  central-bank rates incl. SAR), lookup_reference (Crossref/Open
  Library/arXiv/Hacker News). Intent-gated in tool-selection (ar/en),
  read-only, untrusted output, SSRF-safe fetch, honest not-found.
- Verified: live probes (Riyadh weather ar, USD→SAR 3.75, Crossref,
  arXiv) + tests/public-data.test.mjs. Full suite/check in PR.
## Cycle 2026-12-26 (Glint autonomous) — continuation wiring (#28 slice 2)
- Changed: KV checkpoint store (`functions/_agent/continuation-store.js`,
  owner-scoped key, 1 h TTL, 512 KB cap, hash-verified, HMAC single-use
  token); orchestrator caps via `resolveCaps` (owner env may raise to
  24/48, plan only lowers, defaults 8/16), genesis clamps to ceilings,
  resume seeds exact contents + continue turn + ledger dedupe under
  remaining per-task budget, checkpoint on foreground partial_budget
  (exhausted|stalled|timeout|budget; never approval/decision/quota/
  background/alt-engine); chat.js consumes token before billing, 409
  `continuation_expired` on refusal; app.js «كمّل» sends token once,
  persisted on the partial message, expired shows neutral notice
  (ar/en). `FATEEN_CONTINUATION=0` disables. Points stay disabled.
- Verified: `tests/continuation-wiring.test.mjs` (store round-trip,
  other-owner/expired/tampered/single-use refusals, caps, mocked
  partial->resume with no completed call re-executed); full suite +
  check counts in PR. Live verification + screenshots after deploy.
- Remaining: background-worker continuation enqueue (#28 step 5, with
  #34 DO store for CAS); timeout-mid-tool checkpoint gap (in-flight
  call not in ledger); #45.2-6; #36 plan evidence.

## Cycle 2026-12-26 03:12 +03 (Glint autonomous) — Hark #45 remainder, v76
- Discovered: #45.1 (v70) and #45.3 (v75) fixed; #45.5 en connector-chip
  keys and #45.7 foreground-mirror task-log filter already present
  (verified, regression-tested). Still open: #45.4 bidi (dir=auto flips
  text-align:start, short LTR reply detaches to far side of RTL thread),
  #45.6 joined text nodes, #45.2 «لا تم» grammar (model output).
- Changed: assistant body aligns physically to page side (rtl→right,
  ltr→left), code/pre stay LTR-left; separator text nodes in message
  SR role, error card, schedule rows, connector suggestion, smart
  banner, plan name, About card; both prompt paths (chat.js base +
  agent guide) require لم + jussive past negation.
- Verified: tests/arabic-polish.test.mjs; full suite/check + screenshots
  in PR. Points stay disabled.
- Remaining: #34 DO task runtime, #36 plan evidence (owner dashboard),
  #28 background continuation enqueue. Hark retest #45.

## Cycle 2026-12-26 (Glint main-chat delegation) — #28 background continuation, v77
- Changed: background partial steps now checkpoint exact contents+ledger
  like foreground. chat.js owner = server-verified task-record owner
  (ProjectContext), token issued in worker non-stream payload, consumed
  single-use before billing, refused = honest 409. Orchestrator allows
  manifest-run checkpoint/resume only when continuation owner matches
  trusted context; background TTL 24h (queue pickup), foreground 1h.
  Worker stores token on inserted continuation step (server-side record
  only), sends it in the step call, clears after use/terminal failure;
  expired 409 closes the step honestly partial with parent result (no
  silent label-only restart, no repeated calls). gate.js strips
  continuationToken from every client task payload incl. DEBUG_TASKS.
- Verified: regression tests in tests/continuation-wiring.test.mjs
  (background exact resume, ledger blocks repeat write, other-owner
  refused, owner-mismatch no token, token absent from public task) and
  tests/tasks-worker.test.mjs (token lifecycle, expiry partial,
  malformed token dropped). Full suite/check in PR. Points disabled.
- Remaining: #34 DO-per-task (CAS single-use), timeout-mid-tool
  checkpoint gap, #36 owner plan evidence. Hark retest #28 background.

## Cycle 2026-12-26 04:13 +03 (Glint autonomous) — Tasks panel start crash (#71, v79)
- Discovered: new Hark highs #69-72 filed 01:09 UTC outrank inert
  TaskRunner slice 2. Root cause of #71 panel crash verified in code:
  `createServerTask` referenced `retryClientRequestId`, a parameter of
  `performRequest` only — ReferenceError on every «بدء المهمة» click,
  after disabling the button, so it stuck on «جارٍ البدء…». Also
  `performRequest` ignored its retry id and always minted a new one,
  defeating retry dedupe. Arabic explicit-background classification
  already worked in isolation (score 3, explicit_background); the live
  miss is consistent with silent foreground fallthrough when task
  storage/guest/agent gating fails.
- Changed: panel start mints its own id, sync failures caught with
  button restored + inline error; chat retry reuses original id;
  explicit-background requests that cannot create a task return honest
  bilingual 503 `background_unavailable` (never silent foreground),
  settled at 0 points. Implicit complex work still falls through.
- Verified: tests/task-start.test.mjs (ar/en classification, source
  guards); full suite/check counts in PR. Points stay disabled.
- Remaining: #69 tools-never-run (plain fallback), #70 approval
  honoured, #72 memory store, PR #81 merge+stamp, #34 slice 2.

## Cycle 2026-12-26 04:15 +03 (Glint autonomous) — plain-route search (#69/#37, v80)
- Discovered: Hark live v76/v77 — every search prompt answered
  «لا أملك أداة بحث» (5/5) while /api/config lists Tavily search.
  Root cause: agent-unavailable/pre-tool-failure requests land on
  the tool-less plain chain whose prompt truthfully denies tools.
- Changed: `functions/_agent/search-fallback.js` — ar/en live-search
  intent (explicit search/sources, current price/news/events/
  weather; never reminders/memory/code/translation), server-side
  `runWebSearch` (12s deadline) injected into the plain prompt as
  guarded untrusted results with cite-only-these-URLs and
  never-claim-no-tool instructions; search failure/empty gives an
  honest «تعذّر إتمام البحث الآن، جرّب بعد قليل» block, no invented
  current facts. Wired lazily+once per request into every plain
  entry point (streaming/non-stream fallback, plain stream/non-
  stream, file-deliverable buffered, mid-run tools-off finisher,
  stripped rescue). Skipped for sensitive privacy, attachments, or
  ALWAKIL_WEB_SEARCH=false. Plain streaming now uses plainOpts.
  Reminder creation on plain route (#69 second half) remains open.
- Verified: tests/search-fallback.test.mjs (intent ar/en, block,
  enrich, failure, skips, wiring guard, Groq-only integration with
  mocked search asserting cited URLs reach the model prompt);
  full suite/check counts in PR. Points stay disabled.
- Remaining: #69 reminders on plain route, #70 approval honoured,
  #72 memory store, PR #81 merge+stamp, #34 slice 2. Hark retest #69.

## Cycle 2026-12-26 04:25 +03 (Glint autonomous) — reminders never refuse (#69 second half, v81)
- Discovered: v80 plain-route search live (health ok, sw v80,
  pointsDisabled). #69 remainder: explicit reminders on the
  tool-less plain route answered «لا أملك أداة جدولة» (2/2).
- Changed: `functions/_agent/reminder-fallback.js` — high-confidence
  explicit reminder (ar/en: tomorrow/today/weekday/relative,
  clock+meridiem incl. Arabic digits/word hours, daily/weekly/
  monthly, consent follow-up «أوافق، اضبط التذكير») created
  deterministically in KV before any model runs, owner =
  server-verified session/schedule context, deterministic
  clientRequestId dedupes retries; confirmation names title,
  local time, timezone, «القادمة», in-app (not push) notification.
  Explicit-but-unsettled (missing/past time, missing title) gets an
  honest clarification on the plain route; plain prompt carries a
  never-claim-no-scheduling-tool block for agent pre-tool failure.
  Agent still owns phrasing the parser cannot settle.
- Verified: tests/reminder-fallback.test.mjs (Hark acceptance
  prompts ar/en, digits/evening/recurrence/relative/weekday,
  clarification, consent, KV create+dedupe, wiring order);
  full suite/check counts in PR. Points stay disabled.
- Remaining: #70 approval honoured, #72 memory store, PR #81
  (Hark #73, needs rebase over v79-v81 + stamp), #34 slice 2.
  Hark retest #69 reminders + search.

## Cycle 2026-12-26 04:32 +03 (Glint autonomous) — approval honoured (#70, v82)
- Discovered: root cause confirmed — idempotency.js verifies
  taskApproved and chat.js sets sensitiveServices, but no prompt
  (agent guide, plain fallback, worker step message) told the model
  consent was given, so its consent rule refused the approved email
  («لم تُمنح هذه الموافقة بعد»). No reject transition existed; Tasks
  panel result was raw markdown; approval copy survived approval.
- Changed: APPROVED_ACTION_BLOCK (prompt.js) wired from verified
  taskApproved into orchestrator guide + chat adapter/plain prompts;
  worker step messages carry approval status on every step after the
  recorded approval; approved guest email-send ends deterministically
  «لم يُرسل البريد: Gmail غير مربوط…» (en equivalent) with no model
  call; reject transition (awaiting_approval → cancelled+rejected,
  control record holds worker) with «رفض»/Reject button and
  «رُفضت — لم يُنفَّذ شيء» label; Tasks-panel result renders escaped
  markdown; stale approval copy suppressed once task leaves approval.
- Verified: tests/approval-honoured.test.mjs (guide gating, worker
  step context ar/en steps, reject state machine + control hold,
  wiring/UI guards); full suite/check counts in PR. Points disabled.
- Remaining: #72 memory store, PR #81 (Hark #73, rebase+stamp),
  #34 slice 2. Hark retest #70 ar/en guest email + reject.

## Cycle 2026-12-26 (Glint) — explicit memory store (#72, v83)
- Discovered: no chat path wrote memories at all — memoryFlushCandidates
  was dead code and persistAgentSuccess only mirrors task history, so
  "Remember my favorite food is kabsa" was confirmed by the model but
  never stored; Arabic was stored verbatim as «تذكر أن…» when it landed.
- Changed: functions/_agent/memory-fallback.js — explicit remember/
  تذكر/احفظ requests (ar/en) parse server-side into normalized facts
  («Favorite food: kabsa», «لوني المفضل: الأخضر» + «اسم قطتي: لؤلؤة»),
  multi-fact split, known-subject keys supersede on change, dedupe via
  createMemory, secrets/identifiers/instruction payloads rejected,
  questions and "remember to…" fall through. chat.js intercepts before
  background/model routing on every route; confirmation only after the
  store succeeded, honest not-saved text otherwise, memory event/field
  in SSE+JSON. memoryFlushCandidates now returns normalized facts.
- Verified: tests/memory-store.test.mjs (acceptance ar/en, 5/5 dedupe,
  supersede, honest failure, secrets, wiring order); full counts in PR.
  Points stay disabled, no env changes.
- Remaining: PR #81 (Hark #73, rebase+stamp), #34 slice 2. Hark retest
  #72 acceptance ar/en + panel count.

## Cycle 2026-12-26 04:48 +03 (Glint autonomous) — approval request text (#73/PR #81, v84)
- Discovered: Hark PR #81 (client strip of «Conversation context: …
  Current request: …») conflicted only in package.json over v79–v83,
  and its newline marker would never match live data: createTask's
  cleanShortText whitespace-collapses the stored prompt to one line.
  Also chat.js slice(0,4000) could truncate the request (and marker)
  away entirely behind long context; client sanitize truncates the
  prompt to 2000 chars before the card strips it.
- Changed: Hark's approvalRequestText landed with collapsed-form +
  truncated-wrapper (empty → title fallback, never leak) + plain-
  request-mentioning-marker handling; server-side publicTaskPrompt in
  gate.js (toPublicStoredTask always sends request-only prompt);
  chat.js records requestText and caps replayed context to the room
  the request leaves; _db.js createTask whitelists requestText.
  PR #81 closed as superseded by this branch (same client fix, credited).
- Verified: tests/approval-request-text.test.mjs 9/9 (ar/en, nested,
  collapsed live form, truncation, server public prompt, wiring);
  full suite/check counts in PR. Points stay disabled, no env changes.
- Remaining: #34 slice 2 (TaskRunner wiring behind TASK_RUNTIME),
  #39 recipient/subject/before-after card fields. Hark retest #73:
  send the test@example.com email twice, «طلبك بالضبط» = request only.

## Cycle 2026-12-26 05:05 +03 (Glint autonomous) — report inline, not file (#74, v87)
- Discovered: v86 live (health ok, pointsDisabled). #74 remainder:
  detectFileDeliverable forced create_file for any create-verb +
  report/document noun, so a 10-section report arrived only as a
  file card labelled partial; whole-text rescue left the bubble with
  only «حفظته في ملف…»; summarize-a-file phrased with a write verb
  could also be captured.
- Changed: prose report/document is a chat answer unless a file,
  format, filename, save or download is explicitly asked
  (game/site/app/code/spreadsheet/presentation stay file
  deliverables); summarize/analyze/explain-a-file (ar/en) stays
  inline without an explicit save/format demand; explicit whole-text
  files carry a deterministic heading+first-paragraph summary
  (≤240 chars, excerpt only) in the bubble; a complete deliverable
  rescued from the fallback provider's full text no longer keeps the
  provider_fallback partial label (truncated text stays partial).
- Verified: tests/file-deliverable.test.mjs 16/16 (detector ar/en
  inline vs explicit, inline chat no artifact, explicit file summary
  bubble); full suite/check counts in PR. Points stay disabled.
- Remaining: #76 reply language/identity, #39 decision-card fields,
  #34 slice 3 (needs TASK_RUNNER binding). Hark retest #74: 10-section
  report inline numbered 1–10 complete; summarize-file inline;
  explicit PDF/file report with summary bubble.

## Cycle 2026-12-26 05:11 +03 (Glint autonomous) — reply language + one name (#76, v88)
- Discovered: v87 live (health ok, sw v87, pointsDisabled). #76 root
  causes confirmed in code: prompts only said "answer in the user's
  language" while system prompt + client memory hint told the model
  to introduce itself with two names on offer (Fteen + chosen
  companion); background tasks stored metadata.language but the
  worker never read it, and its objective mixed Arabic replayed
  context with the English request, so results returned Arabic
  opening «أنا فطين.».
- Changed: functions/_agent/language.js — deterministic latest-
  message language detection (explicit "in English/بالعربية" wins,
  worker marker, letter balance, fallback), explicit THIS-turn
  reply-language + one-name/no-self-introduction block injected on
  agent, plain and stripped-rescue routes; classification language
  from the latest message; companion name stored in task metadata;
  worker stamps Reply language/Assistant name into every step
  (plan/replan/summary included) with legacy-task fallback to
  requestText/Current-request; stripSelfIntroduction backstop in
  sanitizeFinalText and worker final result (apologies and bare
  who-are-you answers untouched); client memory hint aligned.
- Verified: tests/reply-language.test.mjs 5/5 (Hark acceptance
  prompts, block, strip cases, worker steps/summary, wiring);
  full suite/check counts in PR. Points stay disabled, no env changes.
- Remaining: #77 settings persistence/back/owner row, #78 schedules,
  #79 memory clear recall, #80 tasks dialog, #39 decision-card
  fields, #34 slice 3 (needs TASK_RUNNER binding). Hark retest #76:
  English request → English answer + English background result,
  no «أنا …» opening, one name only.

## Cycle 2026-12-26 05:20 +03 (Glint autonomous) — Settings persistence/back/owner row (#77, v89)
- Discovered: v88 live base 00ae025, no open PRs. #77 root causes:
  in-app notifications was static copy (no control/pref at all);
  six duplicate root destinations; view rows exited Settings with
  no visible return; owner row rendered unconditionally while
  /api/config already reports ownerDashboard; agent initial was a
  text node («إ إيلان») and identity label/value ran together.
- Changed: real role=switch toggle persisted as
  prefs.inAppNotifications (localStorage + whole-prefs account
  sync, default on) gating reminder browserNotify + unread badge;
  duplicate rows removed (switchAccount, appLock→security page
  sections, messagingChannels, codeTools, addHome, helpSupport,
  historyData), security row relabelled to its page title;
  «رجوع إلى الإعدادات» return chip for view rows (returns to the
  originating settings page, hides on other navigation/panels);
  owner row hidden unless config.ownerDashboard===true (default
  hidden, settings search cannot unhide it); agent initial via
  CSS attr(data-initial) + aria-hidden, identity separators.
- Verified: tests/settings-77.test.mjs 5/5; full suite/check
  counts in PR. Points stay disabled, no env changes.
- Remaining: #78 schedules, #79 memory clear recall, #80 tasks
  dialog, #39 decision-card fields, #34 slice 3 (TASK_RUNNER
  binding), #82 fallback search. Hark retest #77: toggle off →
  reload still off; no duplicate rows; connectors row shows
  return chip; guest sees no owner row; no «إ إيلان».

## Cycle 2026-12-26 05:31 +03 (Glint autonomous) — schedules honesty (#78, v90)
- Discovered: cancelled reminders were grouped under «المنتهية» and
  still rendered a future «التالي» (server kept nextRunAt on cancel
  and on one-time completion); cancel had no confirmation; the
  sidebar badge trusted the server unread total, which can diverge
  from the inbox the user sees (phantom «1»); the native
  datetime-local input inherited RTL segment order; recurrence copy
  said "Every 1 day(s)".
- Changed: separate «أُلغيت»/Cancelled group showing cancelled-at,
  next-run text only for active/paused (legacy rows included);
  server + tasks-worker clear nextRunAt on cancel/completion;
  cancel confirms «إلغاء هذا التذكير؟» with the title; badge derives
  from unread items in the returned inbox; datetime/interval inputs
  dir=ltr; Arabic/English singular-dual-plural recurrence copy
  (كل يوم/يومين/أيام, Every day/days). Stamp v90.
- Verified: 5 new tests (tests/schedules-78.test.mjs); full suite +
  check + check:tests in PR. Live guest retest is Hark's (Turnstile).
- Remaining #78: save latency (~5–10s «جارٍ الإضافة…») is server/KV
  bound, error path already exists; recheck on Hark retest.
  Next: #79 memory-clear recall, #80 tasks dialog, #82 fallback search.

## Cycle 2026-12-26 05:45 +03 (Glint autonomous) — tasks dialog one list (#80, v92)
- Discovered: base v91 (b71cd78). Tasks dialog rendered two lists:
  server background tasks plus a local device history that only
  foreground tool tasks write (upsertTaskHistory), so it stayed
  «لا مهام بعد…» after background tasks ran. closePanels returned
  to the underlying view (e.g. connectors) with its stale header;
  pause/clarify/cancel aria-labels repeated the whole request;
  panel cards had no explicit status label in the UI language.
- Changed: ONE merged list — visible server tasks + local entries
  not already present (deduped by id, newest first; foreground
  mirrors stay out, their local entry still shows; local data and
  detail/delete path untouched, nothing wiped). Closing the tasks
  dialog lands on Chat (setView + syncViewChrome; settings
  returnTo preserved). Task title once as card heading (h4,
  screen-reader-only inline); buttons/clarify input use short
  names («إيقاف مؤقت»/«إلغاء المهمة») + aria-describedby to the
  heading; local row open name from content, delete short +
  describedby. Panel status line via t(displayState.labelKey),
  re-rendered on language switch (applyI18n). Stamp v92.
- Verified: tests/tasks-dialog-80.test.mjs 5/5; full suite/check/
  check:tests + screenshots in PR. Points stay disabled.
- Remaining: #39 decision-card fields, #34 slice 3 (TASK_RUNNER
  binding), #82 fallback search. Hark retest #80: one list after
  background tasks; open from connectors → close lands on Chat;
  button names short; switch language → status labels follow.
