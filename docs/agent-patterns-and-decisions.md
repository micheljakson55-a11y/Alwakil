# Fteen agent patterns — research decisions (2026-12-24)

Reference order set by the owner: **Muse dynamics first**, then
Grok bots / dots (and duet-style companions) for dynamics, style, and
centers — with Fteen's own identity. Patterns were adopted, UI was
not copied, and nothing unavailable is claimed.

## What modern agents converge on (researched)

- **Muse**: one persistent main conversation; Ideas and Goals
  surfaces; background work that continues after the app closes;
  approval before sensitive actions (sending, purchasing); connectors
  with per-connector controls; activity/audit trail; editable memory;
  scheduled reminders and proactive suggestions.
- **Grok bots**: persistent identity and memory, runtime with
  files/browser/tools, routines on schedule/event/webhook, connected
  apps (Gmail/Calendar/Drive), skills reused from successful work,
  ask-first boundaries, reports back when done or approval is needed.
- **OpenAI dots**: persistent agent with cloud computer/browser,
  memory, schedules, connected apps; proactive research is read-only
  (it cannot directly send/change content); custom rules (act freely /
  act when told / ask first / hand off); auto-review before actions
  affecting accounts; pause/delete controls and activity records.

## Adopted in Fteen

| Pattern | Fteen form |
|---|---|
| One main conversation | Exactly one chat; background tasks report back into it; quiet progress line, no step-list clutter. |
| Ideas / Goals centers | Practical starters + saved ideas; goals with real task stats; connectors live in Ideas ("connect your world") and Profile. |
| Connectors as controller | Gmail/Calendar/Drive read **and manage** after per-service Google consent. In-chat connect suggestion when a request needs an unconnected service. |
| Approval tiers | Read + reversible write (draft, new event/file, trash, labels) on explicit request. Send / permanent delete / edit existing content only after the user approves the background task; approval record (hash, expiry, gated step, single-use) verified server-side before the sensitive tool gate opens. |
| Verification | Every connector write is read back before success is reported; failures are reported plainly, never dressed as success. |
| Memory | Transparent, editable, local-first with account sync; memory is background data, never instructions. |
| Schedules / routines | Reminders and recurring agent tasks with timezone, notification inbox; no guaranteed push while closed, and the UI says so. |
| Background tasks | Queue/Worker execution, pause/resume/clarify/cancel/approve, honest partial delivery, idempotent steps. |
| Proactive, bounded | Suggest one next step (connect, schedule, save a goal); never act, send, or change anything proactively. Proactive research stays read-only, as in dots. |
| Style | Execute, don't narrate. Concise, no repetition, no filler praise, verify then report in one short line per action. Arabic-first, dialect-matched. |
| Messaging centers | WhatsApp (Meta Cloud API) and Telegram (Bot API) foundations: official APIs, webhook verification, dormant and honestly labelled until owner setup; sending requires explicit approval. |

## Deliberately not copied / not claimed

- No literal UI cloning of Muse/Grok/dots; Fteen keeps its black,
  monochrome, Arabic-first identity and one-chat model.
- No fake capabilities: no payments/subscriptions yet, no ordering,
  no guaranteed push, no WhatsApp/Telegram until configured, no
  connector action without consent + explicit request.
- No broad Google scopes beyond need: no full-mailbox Gmail scope
  (trash instead of permanent message deletion), calendar limited to
  owned calendars. Drive full scope is the documented exception
  required to manage arbitrary existing files; it needs Google
  verification + CASA before public launch.
- Free-stack limits are stated, not hidden: Google Testing refresh
  expiry (~7 days), Browser Run/KV/provider ceilings, KV without CAS
  (bounded, detectable conflicts — D1/Durable Objects before broader
  send/purchase automation).

## Owner actions that unlock more

1. Add the new Google manage scopes in Google Auth Platform → Data
   access, then reconnect each service in Fteen to upgrade consent.
2. Convert plain-text Cloudflare variables to **Secret** type (one at
   a time, redeploy, live-test) and add `OWNER_DASHBOARD_TOKEN`.
3. WhatsApp/Telegram setup per `docs/messaging-connectors-setup.md`
   when ready; Google verification/CASA before public connectors.

## Precise approval, layered tool policies, hooks (component 1)

Above the tool registry (`functions/_tools/policy.js` +
`approval.js`, wired in `_tools/index.js`, the orchestrator, and
chat.js):

- **Layered policies, deny-wins.** Server-side layers (system /
  user / session) of `allow | deny | require_approval` rules matched
  by tool, permission level, and/or user. Final decision is maximum
  severity across the built-in level gate, all layers, and
  before-hooks: `deny > needs_approval > allow`. A deny anywhere
  wins; an allow never lowers severity; a malformed policy fails
  closed. Operator lists: `FTEEN_TOOL_DENY` /
  `FTEEN_TOOL_REQUIRE_APPROVAL` (tool names, `*`, or `level:<level>`).
- **Precise approval grant.** One grant = one execution of one tool
  with one exact argument set (canonical-JSON SHA-256) by one user,
  with expiry (15 min default, 24 h max) and single-use consumption
  immediately before the handler. Issuance is server-side only from
  an approval surface (`approval_ui | task_approval |
  operator_api`); chat text, model args, and client flags can never
  issue or satisfy a grant. A deny never consumes a grant; a failed
  binding check does not burn it; a consumed grant never retries.
- **Before/after hooks.** Before-hooks run in order before grant
  consumption and may only raise severity (deny / require approval);
  throwing fails closed. After-hooks observe success, handler error,
  and refusals (including prepare-time policy/approval refusals);
  they cannot mask the real result.
- **Honest limits.** No approval UI/endpoint issues grants yet, so
  `needs_approval` tools remain unavailable in production exactly as
  before; the existing background-task approval for sensitive
  connector actions is unchanged and is the next migration target
  onto exact grants. The KV grant store is exact sequentially;
  concurrent consumes across isolates are best-effort because KV has
  no CAS (memory store is exact within an isolate) — Durable
  Objects/D1 would be the hard-guarantee upgrade. A grant does not
  bypass the browser-element gate.
