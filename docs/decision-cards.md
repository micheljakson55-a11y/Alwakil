# «يحتاج قرارك» — decision cards (v59)

When Fteen needs the user's choice, it prepares options and shows a
decision card in the main chat instead of asking an open-ended
question. Approved by Abdulrahman 2026-12-25, with his key
requirement: **a summary before and after**.

## Before / after summaries

- **Before** (on the card): `summary` = what the agent
  found/prepared, factual with real counts; each option carries
  `effect` = exactly what happens/changes if chosen (scope, counts,
  anything irreversible flagged). No vague buttons.
- **After** (once decided): `outcome` = what was chosen, what
  actually happened with real results, what was left untouched, and
  any failure/partial result stated honestly. The UI collapses to a
  one-line outcome that expands to the full before/after record,
  kept in chat history.

## How it works

- Cards are created and stored server-side in KV
  (`decision-card:<userId>:<id>`, so account deletion purges them),
  bound to the signed session user. The client sends only
  `cardId + optionId` to `POST /api/decisions`.
- Option kinds:
  - `choice` — plain fork; deciding returns the stored resume text
    and the conversation continues with that answer.
  - `decline` — safe keep/nothing-changes (also rejects a linked
    approval request).
  - `action` — one exact consequential tool action. Created **only
    server-side** from the approval flow (the model cannot mint
    one); tapping approves the exact approval request and executes
    once through the precise single-use grant machinery
    (`functions/_tools/approval.js`). Background-task actions wake
    the task, which re-runs with the grant.
- The agent emits choice cards with the `present_decision` tool
  (`functions/_tools/decision.js`); approval refusals in the
  orchestrator render as action/decline cards automatically.
- Decide marks the card decided and persists **before** execution:
  double-tap/replay returns `already_decided`, expired cards fail
  with a clear bilingual message, wrong-user reads as not-found,
  tampered option ids are rejected without burning the card.
- Public card shape never includes tool args, resume values, or
  approval internals.

## Limits (honest)

- KV has no compare-and-swap: decide is exact sequentially and
  best-effort under truly concurrent decides across isolates; the
  single-use grant consume is the second lock for actions.
- Foreground action execution has no Google connector/schedule
  context, so connector actions that need it refuse honestly in the
  after-summary; background-task actions keep their full context.
- Card state persists in chat history on the device and server-side
  in KV (24h pending TTL; decided record kept 7 days).
