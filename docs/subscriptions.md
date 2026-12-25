# Fteen subscriptions — نقاط فطين

Approved 2026-12-25. **No real payment is taken today**: checkout and
premium models are dormant until the owner completes the setup below.
The UI says so honestly and the upgrade button is disabled.

## Plans

| | Free | Pro |
|---|---|---|
| Points | 30/day | 6,000/month (≈200/day average) |
| Fair-use cap | 30/day | 400/day |
| Price | — | 59 SAR / 16 USD per month |
| Models | economical (Gemini Flash family, Groq/OpenRouter fallbacks) | heavy work on paid Meta Wonder/Spark, Claude, or Gemini Pro once keys exist AND FTEEN_PAID_MODELS_ENABLED=1 (zero-spend default); ordinary Pro replies use Meta Ember when paid is enabled, otherwise the free gated chain |

Point costs: reply 1 · search 2 · file/code 3 · browser 5 ·
long task 10–20, hard cap 20 per task. Long tasks are charged once
at creation (estimate, capped), never per hour; worker steps are not
re-charged. Scheduled task runs charge per occurrence; reminders are
free. Charges reserve before work, settle to actual tool cost, and
refund work that fails with no result. Every movement is a ledger
entry (`billing:ledger:*` in FATEEN_KV, 400-day TTL).

Temporary testing switch: set `FTEEN_POINTS_DISABLED=1` on the Pages
project and the `fateen-tasks` worker to allow work without point
reservation, settlement, blocking, or scheduled-task charging. The
daily request cap (`DAILY_LIMIT`/`DAILY_IP_LIMIT`) stays enforced. Existing balances and ledger records are
not changed. Remove the variable or set it to `0` on both to restore
normal enforcement.

Atomicity note: KV has no compare-and-swap. The implementation uses a
per-owner in-isolate mutex, deterministic reservation/ledger ids
(idempotent retries), a version+fence balance record with
verify-after-write and conflict retry. Cross-region simultaneous
writes can still race inside KV's consistency window; the caps bound
the loss. `supabase/schema.sql` now carries relational
subscription/balance/ledger tables plus a row-lock RPC design — run
the updated SQL and switch the store before serious paid volume.

## Owner activation checklist (in order)

1. **Legal/tax first**: decide the selling entity, terms, refund
   policy, support email. Do not sell before this.
2. **Global payments (merchant of record)**: create a **Paddle**
   account (primary; handles global tax/VAT as MoR). Lemon Squeezy
   is kept as a dormant adapter only — as of Dec 2026 it was reported
   to be winding down (no new sign-ups, shutdown planned 2027-03-31);
   recheck before ever using it.
   - Create the Pro product/price (59 SAR / 16 USD monthly).
   - Hosted checkout URL template with `{userId}` / `{email}`
     placeholders → Cloudflare secret/var `PADDLE_CHECKOUT_URL`.
   - Webhook → `https://alwakil.pages.dev/api/billing/webhooks/paddle`,
     secret → `PADDLE_WEBHOOK_SECRET`. Checkout stays disabled until
     BOTH are set.
   - Ensure checkout passes the account id as custom data
     (`custom_data.userId`) so webhooks can attribute the purchase.
3. **Saudi/Gulf later**: Moyasar (mada/Apple Pay) and/or Tap.
   `MOYASAR_CHECKOUT_URL` + `MOYASAR_WEBHOOK_SECRET` (shared
   `secret_token`), webhook `/api/billing/webhooks/moyasar`;
   `TAP_CHECKOUT_URL` + `TAP_SECRET_KEY`, webhook
   `/api/billing/webhooks/tap`. Until recurring billing is configured
   with them, one hosted payment grants one month.
4. **Paid models**: add ONE secret at a time in Cloudflare (never
   PATCH Pages env by echoing secret names — see AGENTS.md lesson),
   redeploy, live-test:
   - `CLAUDE_API_KEY` (or `ANTHROPIC_API_KEY`), optional `CLAUDE_MODEL`.
   - `GEMINI_PRO_API_KEY` — a SEPARATE paid key; the free-tier
     `GEMINI_API_KEY` is never presented as Pro. Optional
     `GEMINI_PRO_MODEL`.
   - Set provider budget alerts/quotas before enabling.
5. **Supabase**: run the updated `supabase/schema.sql` (billing
   tables) before relying on relational billing.
6. Test end-to-end in provider sandbox mode: checkout → webhook →
   Pro entitlement → 6,000 points → premium routing → cancel keeps
   Pro until period end → expiry returns to Free.

## Webhooks

`POST /api/billing/webhooks/{paddle,lemon,moyasar,tap}` — verified
over the raw body (Paddle `ts:body` HMAC + 5-min tolerance; Lemon
`X-Signature` HMAC; Moyasar shared `secret_token`; Tap `hashstring`
HMAC over documented fields), normalized, applied exactly once by
event id. Unconfigured/invalid webhooks refuse and grant nothing.
