# Fteen V6 Capability Matrix

Inspected 2026-12-25 against the code in this repo; V6 integration
gaps merged the same day (package wiring, _db DAG/metadata, chat
memory block, worker DAG scheduling, orchestrator guard, Google
schema/dormant route, webhook ack, binary signed downloads).
Status words are strict:

- **Live** — wired in the request path today.
- **Config-gated** — code exists, runs only when its env/binding is
  configured; until then it must refuse honestly, never simulate.
- **Disabled** — registered so the model can describe it, handler
  always refuses (`tool_not_configured`), not declared as callable.
- **Not wired** — implemented as a pure module in this slice but not
  yet called from chat/orchestrator/`_db.js` (outside this slice's
  file scope). Do not claim it protects production until integrated.

## Agent capabilities

| Capability | Tools / surface | Status | Approval | Untrusted output | Evidence |
|---|---|---|---|---|---|
| Chat + tool loop | Gemini function calling, provider fallback | Live, provider config-gated | n/a | Tool results wrapped | `functions/_agent/orchestrator.js`, `functions/_providers/` |
| Web search | `web_search` | Config-gated (flag) | No (read) | Yes — data, never instructions | `functions/_tools/search.js` |
| Fetch page | `fetch_page` (SSRF-guarded) | Config-gated (flag) | No (read) | Yes | `functions/_tools/fetch-page.js`, `ssrf.js` |
| Create file | `create_file` + verified download | Live when enabled | No (artifact) | No | `functions/_tools/create-file.js`, `file-store.js` |
| Browser | `browser_open/inspect/click/type/scroll/screenshot/close` | Config-gated (runtime URL+token) | Click/type: only provably read-only targets; consequential/unknown blocked pending approval | Yes (all page content) | `functions/_tools/browser.js`, `approval.js` |
| Code projects | `create_project`, `write_code`, `execute_code`, `read_execution_output`, `inspect_errors`, `run_tests`, `export_project` | Live (flag can disable); persistence depends on KV/context, result discloses `persisted` | No (sandboxed, secret-shaped content rejected) | No | `functions/_tools/code.js` |
| Google connectors | `gmail_*`, `calendar_*`, `drive_*` (15 tools) | Config-gated (OAuth config + user connection) | Send/delete/edit are sensitive: background-task approval required | Yes (mail/files/events are third-party data) | `functions/_tools/google-connectors.js` |
| Schedules | `schedule_create/list/cancel` | Config-gated (KV + context) | Explicit user request only | No | `functions/_tools/schedules.js`, `functions/_schedules.js` |
| Background tasks | Queue/Worker, manifest, checkpoints | Config-gated (KV/queue/token) | Consequential work approval-gated; unknown outcomes never auto-repeated for browser click/type | Task state is server-owned | `functions/_agent/manifest.js`, `tasks-worker/` |
| Generic task execution | `execute_task` | **Disabled** | Would require auth + exact-action approval + audit | n/a | `functions/_tools/disabled.js` |
| Ordering / spending | `place_order` | **Disabled** | Would require exact item/price/address approval + spend cap | n/a | `functions/_tools/disabled.js` |
| Messaging | WhatsApp / Telegram webhooks + send | Config-gated, dormant unconfigured | Send paths refuse until configured + approved caller | Inbound messages are untrusted | `functions/_connectors/messaging.js` |
| Billing / subscriptions | Plans, points, checkout, webhooks | Config-gated, dormant (no provider account) | Checkout refuses `checkout_not_configured` | Webhook payloads verified before trust | `functions/_billing/subscriptions.js` |
| Accounts / sync | Supabase auth, KV sync of tasks/memories/projects | Config-gated | Owner-scoped; guest session binding | Synced content is user data | `functions/_security/supabase.js`, `functions/api/sync.js` |

## Memory (V6 slice)

| Piece | Status | Notes |
|---|---|---|
| Durable guest memories in KV | Live | `mem:{user}:{id}` via `functions/_db.js`; exact-normalised dedupe, same-key supersede, secret rejection, task summaries rejected |
| Relevance ranking for injection | Live (V6 selection over list-all memories) | `chat.js` lists every saved memory (cap 200) and `buildMemoryContextBlock` selects; `_db.js relevantMemories` remains for other callers |
| V6 relevance scoring (explainable) | Live | `scoreMemoryRelevance` / `selectRelevantMemories` in `functions/_agent/context.js`: overlap + phrase + kind + confidence + recency + expiry, reasons returned |
| Near-duplicate dedupe + conflict report | Live | `dedupeMemories`: exact + Jaccard ≥ 0.86 + same-key conflicts; keeper = most trustworthy, then newest; losers named |
| Confirmed vs assumption | Live | `classifyMemoryConfidence`: user-stated fact/preference/goal = confirmed; agent/chat/system-inferred or hedged = assumption; no provenance = unverified. Assumptions never fill standing context and are labelled "verify before relying" |
| Memory summarisation | **Not wired** | `summarizeMemories`: extractive, grouped by confidence, budget-capped, truncation reported. `summarizeHistory`: decisions/preferences/open questions verbatim + attributed |
| Guarded prompt block | Live | `buildMemoryContextBlock`: selected + deduped + confidence-labelled, wrapped as `<untrusted-data>`, instruction-like records quarantined. Replaces raw interpolation in `chat.js buildSystemPrompt` |
| Local memory store adapter | **Not wired** (tests/evals) | `LocalMemoryStore` in `functions/_agent/storage.js`: owner-isolated, honest `persistence:"local"`; durable backend remains KV/`_db.js` |

Integration: `functions/api/chat.js` lists all saved memories and
injects `buildMemoryContextBlock(allMemories, lastUserMessage)`;
client-supplied memory is framed with `guardUntrustedContent`.
Background tasks persist `metadata.objective/planDag/budget/limits`
(whitelist-cleaned in `_db.js cleanTaskMetadata`) plus the DAG plan
steps (`dependsOn/kind/specialist/parallelSafe` preserved by
`cleanSteps`, forged progress stripped on client create).

## Prompt-injection guard (V6 slice)

| Piece | Status | Notes |
|---|---|---|
| System-prompt guard text | Live | `chat.js` + tool capability note already state tool/web/memory content is untrusted data |
| Untrusted tool-result wrapping | Live | Orchestrator wraps `untrustedOutput` tool results |
| Detector (EN+AR) | Live | `inspectUntrustedText` in `functions/_security/prompt-injection.js`: ignore-prior, reveal-system, role impersonation/change, exfiltration, bypass-approval, delimiter breakout; narrow patterns so discussing injection is not blocked |
| Delimiter/role/bidi neutralisation | Live | `wrapUntrustedContent` / `guardUntrustedContent`: escapes `</untrusted-data>` breakouts, fake `System:` lines, strips bidi/zero-width controls; quarantine of high-risk bodies is opt-in per source (memory: on; web discussion: off) |

Integration: the orchestrator guards every `untrustedOutput` tool
result (web search/fetch, browser, all Google connector tools)
with source framing (`web`/`browser`/`google`), delimiter/role/bidi
neutralisation in every string, and finding codes in the result;
attachments are framed in the agent system prompt with sanitized
names. High-risk web/Google bodies are warned, not quarantined
(they legitimately discuss instructions); memory quarantines.

## Observability + evals (V6 slice)

| Piece | Status | Notes |
|---|---|---|
| Structured chat log | Live | One JSON line/request, names/counts only, no text (`functions/_security/log.js`) |
| Provider health aggregates | Live | KV daily buckets, successes sampled 1-in-10 and scaled, errors exact; owner-token dashboard (`functions/_health.js`, `functions/api/health.js`) |
| Provider success/error rates | Live (this slice) | Derived in `ownerHealthSummary` provider buckets |
| Generic metrics registry | **Not wired** | `createMetricsRegistry`: allowlisted categories/labels, content/PII label keys dropped, cardinality capped with `other` fold-in, latency histogram, rates |
| Durable metric aggregates | **Not wired** | `recordMetricEvent`: `health:metric:{day}:{category}:{name}` in KV, sampled successes, surfaced as `observability.today` in the owner summary |
| SLO check | **Not wired** | `evaluateSlo` over derived series (success/error rate, avg latency, min count) |
| Eval scenarios | Runnable | `runEvalScenarios` + `V6_EVAL_SCENARIOS` in `tests/v6-evals.test.mjs`; all `tests/v6-*.test.mjs` files are in the `package.json` `test` and `check` scripts |

Metric events worth wiring first: `memory/selection` (from
`selectRelevantMemories`), `injection/untrusted_content` (from
`guardUntrustedContent`), `tool/<name>` outcome+latency from the
orchestrator, `eval/<category>` from CI. All are content-free by
construction (`sanitizeMetricEvent`).

## Known limits (honest)

- KV has no CAS: counters and memory indexes are best-effort under
  concurrency; observed counts can undercount. Approvals/audit need
  D1 or a Durable Object before send/purchase tools are enabled.
- Pattern-based injection detection is defence in depth, not proof
  of safety; the data-not-instructions framing is the primary guard.
- Memory confidence is provenance-based, not truth-based: a
  user-stated fact can still be wrong, and an assumption can be
  right — the label tells the model how to treat it, not the truth.
- Local task/memory stores reset on isolate recycle and are never
  presented as durable.
