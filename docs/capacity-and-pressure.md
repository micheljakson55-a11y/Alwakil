# Fteen capacity and pressure design

Standing principle (2026-12-25): Fteen is for many users. There must be
no sudden visible outages or provider limits. The intended user-facing
limit is **Fteen points only** (free 30/day, Pro 6,000/month). Provider
quotas are an internal capacity problem, absorbed by routing, fair
queues, backoff and graceful degradation — never presented as a user
limit. Points are reserved once per request (idempotent charge id),
settled to actual tool cost, and refunded when nothing was produced;
provider retries and fallbacks never re-charge.

## Layers

1. **Paid primary + fallback (production target).** When the owner
   enables paid models (`FTEEN_PAID_MODELS_ENABLED=1`, zero-spend off),
   Pro/heavy work routes Meta Wonder/Spark, Claude, Gemini Pro first,
   then the free chain. Free-tier providers are overflow and
   degradation capacity, not the production ceiling. Before public
   launch at scale, at least one paid provider with a hard budget cap
   and alerts is required; free quotas alone (~310–610 short
   requests/day across all free providers, see
   `docs/free-model-apis.md`) cannot serve many users.
2. **Routing.** Privacy-gated chain per request: sensitive content
   only on no-training/ZDR or paid routes; standard content may use
   Gemini Free outside EEA/CH/UK; OpenRouter exact `:free` allowlist
   with zero max price. Attachments never silently drop to text-only
   providers. File/game/site deliverables force `create_file`; if a
   fallback model returns HTML/code as text, the server rescues it
   into a verified artifact instead of telling the user to save it.
3. **Fair queue.** Per provider+model concurrency gate with a bounded
   wait; requests from one user cannot monopolise a provider slot
   (per-owner in-flight cap), and queue timeout degrades to the next
   provider instead of failing. Background tasks already queue via
   Cloudflare Queue/Worker with checkpoints and idempotent steps.
4. **Backoff.** `Retry-After` / rate-limit reset headers are parsed
   into `retryAfterSeconds`; circuit breakers skip a saturated
   provider+model for that duration (capped), short waits get jittered
   backoff before the next provider, and long waits skip immediately
   to fallback. No identical request is retried against the same
   provider in a loop, and no tool side effect repeats.
5. **Graceful degradation.** Order of sacrifice under pressure:
   smaller/cheaper model → trimmed context → text-only finish from
   gathered tool results → queued background completion → honest
   in-chat status with retry. A created artifact is delivered even if
   the final model call fails. Content-blocked responses never fall
   back to another provider.
6. **Monitoring / headroom.** Provider outcomes, quota errors and
   circuit state feed health aggregates; owner dashboard shows
   provider headroom. Alert thresholds: any provider circuit open
   >15 min, free-chain exhaustion events, queue wait p95, points
   refund rate, and paid spend vs budget cap. Scale trigger: when
   free-chain exhaustion is routine, paid capacity must be raised —
   the answer is never a new visible user limit.

## Honest current state

- Gemini/Groq/OpenRouter free keys are configured; Cloudflare Workers
  AI needs the `AI` binding; Meta/Claude/Gemini Pro and payments are
  dormant until owner keys/budget. Until a paid provider is enabled,
  many-user capacity is bounded by free quotas despite queueing and
  fallback; the design above is the path, not a claim of infinite
  free capacity.
- KV is not atomic under parallel bursts; points/queue counters are
  mutex+fence+idempotency bounded. Supabase RPC row locks
  (`supabase/schema.sql`) are the pre-scale upgrade.
- The per-IP anti-abuse ceiling and per-minute burst limit remain
  abuse controls, not product limits; they must stay high enough
  (shared carrier IPs) never to hit ordinary users.

## v60 — recurring «الخادم غير متاح» root cause (2026-12-25)

The owner repeatedly hit the generic server-unavailable card, including on a
«بطاقة قرار» prompt. Root cause chain: (1) the privacy keyword gate used broad
single words (بطاقة, مفتاح, صحي, token, bank…) and scanned all 50 stored turns,
so ordinary chat classified as *sensitive* — disabling the Gemini agent and
excluding OpenRouter, leaving Groq as the only route (Cloudflare AI binding
still unconfigured); (2) plain routes sent the unbounded 50-turn history to
that single route, blowing free TPM/context limits; (3) upstream 413 mapped to
a generic 502, so the router never trimmed/retried; (4) stale error cards
stacked in the chat. Fixes: narrow high-signal privacy patterns + recent-window
(16-message) scan, 48k-char history budget on plain routes from the first
provider, 413 → provider_rejected_request (trim/next-provider recovery),
Gemini declaration keyword stripping, decision-card salvage when the model
dies after present_decision, one error card at the conversation tail, and a
specific providers-busy message. Regression tests:
tests/provider-resilience.test.mjs. Remaining honest limit: free-tier shared
capacity (~310–610 short requests/day) and the missing Cloudflare AI binding
(owner step) still bound total throughput; points remain disabled for testing.
