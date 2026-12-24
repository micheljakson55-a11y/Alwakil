# Fateen Agent Pillars Plan

Status: implementation plan approved by owner direction on 2026-12-24. Build the
agent foundations as one coherent batch before menus, subscriptions, or cosmetic
product work. Free stack only; no paid accounts in this batch.

## Pillars

1. **Invocation identity** — server-derived deterministic invocation/op IDs;
   model/provider IDs are protocol data only.
2. **Prepare/execute separation** — validate/configure/approval before any
   handler runs; prepared errors are honest tool responses.
3. **Write-ahead manifest** — every tool round persisted before execution;
   blobs first, SHA-256 verified, manifest committed and re-read/recovered
   before invocations; exact Gemini `modelContent` incl. thoughtSignature and
   exact functionResponse payloads; no silent truncation.
4. **Unknown outcomes** — browser_click/type never auto-repeated after an
   ambiguous crash; `recoverable_unknown` is explicit, never success.
5. **Persistent projects** — KV project record, exact file content, secret
   rejection, checksums/backup, writer lease (best-effort on KV), operation
   state machine, persistent execution counters, task-project association.
6. **Foreground idempotency** — scoped to bound signed session; absence of a
   key means no cross-request deduplication claim.
7. **Final-answer seal** — actual final text/artifacts persisted in manifest
   before completion is reported; recovery without model/tool rerun.
8. **Reliability** — partial delivery, retryable classification, honest
   provider/browser failures, no fake success.
9. **Security** — auth-first scoped replay, owner from records, quotas
   fail-closed where practical, browser consequential-action approval beyond
   keyword regex, no secrets in logs/manifests.
10. **Trust surface** — honest UI promises, legal pages, server-side delete,
    minimal monitoring/feedback without paid services.

## Explicitly later

Subscriptions/payments, cosmetic menus, paid Gemini/domain/Workers, real
accounts, Durable Object/D1 atomicity (required before send/purchase tools),
connectors, image generation, voice conversation.

## Acceptance gates

- Full unit/integration suite + `npm run check` green locally and CI.
- Branch PR reviewed by Glint; merge only if green.
- Production smoke: landing/config, Turnstile/session rejection, unauthorized
  background replay rejection, and a successful user-visible path where
  possible without weakening Turnstile.
- Mock evidence is never reported as production evidence.
