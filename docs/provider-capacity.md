# Provider capacity — internal design and honest limits

Internal engineering doc. Not user-facing copy: users must never see a
free-provider limit presented as their limit. The only intended user
limit is their points balance. Everything below is about absorbing
upstream scarcity server-side — queue, fall back, degrade gracefully —
so capacity problems do not surface as sudden outages.

## Honest free-tier ceiling (checked 2026-12-25)

Detail and sources: `docs/free-model-apis.md`. Summary of what the
current zero-spend stack can actually carry:

| Route | Approx. usable calls/day | Main constraint |
|---|---:|---|
| Cloudflare Workers AI | ~100–400 short calls | 10,000 Neurons/day, resets 00:00 UTC |
| Groq GPT-OSS 120B + 20B | ~160 total | 10 RPM, 100 RPD, 8K TPM, 200K TPD per model |
| OpenRouter `:free` (no purchase) | 50 | 20 RPM / 50 RPD, failed attempts count, resets midnight UTC |
| Gemini Free | not counted | limits unpublished/project-specific, reset midnight Pacific, not guaranteed; EEA/CH/UK clients must use Paid Services |

Counted total ≈ **310–610 short calls/day** before retries and agent
tool loops (an agent task is several model calls, so roughly 40–150
agent tasks/day). This is a launch/bootstrap stack, not many-user
capacity. No free route has an SLA. Do not create extra
accounts/projects/keys to evade a limit.

Consequence: many-user capacity requires paid routes. The code is
built so turning paid on is a configuration decision, not a rewrite.

## Routing and graceful degradation

Chain order (`buildProviderChain` in `functions/_providers/router.js`),
privacy gates unchanged (sensitive content never reaches Gemini Free
or OpenRouter; EEA/CH/UK never Gemini Free):

1. Pro + paid enabled: paid primary first (heavy: Meta Wonder →
   Claude → Meta Spark → Gemini Pro; ordinary: Meta Ember), then the
   free chain, then the paid capacity tail if enabled.
2. Free chain: Gemini Free → Cloudflare AI → Groq 120B → Groq 20B →
   second Cloudflare model → OpenRouter `:free` ×2 (two models only,
   to avoid burning the shared 50/day budget on a failure parade).
3. Paid capacity tail (only with `FTEEN_PAID_CAPACITY_FALLBACK=1`
   **and** `FTEEN_PAID_MODELS_ENABLED=1`; `FTEEN_ZERO_SPEND=1` always
   wins): Meta Ember → Claude → Gemini Pro, after the whole free
   chain. Sensitive content and attachments skip Meta (Claude/Gemini
   Pro only). Paid therefore serves free-tier traffic only when free
   capacity is exhausted — spend is explicit and bounded by points.

Degradation behaviour per request:

- Circuit-open, quota-exhausted, or queue-saturated routes are
  skipped/shed to the next route; no upstream call is wasted
  rediscovering exhaustion.
- The same provider+model is never sent twice in one request (the
  single exception is the trimmed-payload 400 retry, a different,
  smaller request). A queued request that aborts or times out never
  runs later.
- Only when every route is out does the user see an error, and it is
  a generic "handling a lot of requests" busy message — never a
  free-tier quota, never an hours-long wait. Precise waits live in
  internal error metadata (`retryAfterSeconds`, `freeTier`,
  `limitKind`, `providerId`, `model`, `rateLimit` counters).

## Pressure handling

- **Retry-After/reset parsing** (`functions/_providers/shared.js`):
  `Retry-After` (seconds or HTTP-date), `retry-after-ms`,
  `x-ratelimit-reset-{requests,tokens}` durations (Groq/OpenAI),
  epoch resets, `ratelimit-reset`, Anthropic
  `anthropic-ratelimit-*-reset` timestamps, and Google RetryInfo
  `retryDelay` in the error body. All adapters and the agent Gemini
  transport surface it as `ProviderError.retryAfterSeconds`
  (clamped to 24h). Raw bodies/headers are never forwarded.
- **Circuit breaker**: an explicit retry-after opens that
  provider+model circuit immediately for that duration (capped at
  6h); otherwise 3 retryable failures → 60s. Success closes it.
- **Queue/concurrency**: per provider+model cap (free default 2,
  paid default 8) with a bounded FIFO queue (default 16, 8s wait).
  Queue timeout/full sheds to the next route as `provider_busy` and
  does not trip the circuit. Stream slots are held for the stream's
  life.
- **Per-user fairness**: within a route, one user gets at most 1
  concurrent call (default) and a bounded queue share; a freed slot
  goes to the queued user with the fewest active calls. Fairness
  keys are hashed before storage and never appear in stats/errors.
- **Backoff**: between fallbacks, a small retry-after (≤5s) earns a
  short jittered pause (≤1s) to desynchronise concurrent requests; a
  large one falls back immediately — the user never waits out an
  exhausted route, and the exhausted route is not retried.

### Tuning knobs (plain env vars, clamped)

| Var | Default | Meaning |
|---|---:|---|
| `ALWAKIL_PROVIDER_CONCURRENCY` | 2 | concurrent calls per free provider+model |
| `ALWAKIL_PAID_PROVIDER_CONCURRENCY` | 8 | concurrent calls per paid provider+model |
| `ALWAKIL_PROVIDER_CONCURRENCY_PER_USER` | 1 | concurrent calls per user per route |
| `ALWAKIL_PROVIDER_QUEUE_TIMEOUT_MS` | 8000 | max queue wait before shedding (0 = until abort) |
| `ALWAKIL_PROVIDER_QUEUE_MAX` | 16 | queued requests per route |
| `ALWAKIL_PROVIDER_QUEUE_MAX_PER_USER` | 4 | queued requests per user per route |
| `FTEEN_PAID_MODELS_ENABLED` | off | paid routes exist at all (Pro primary) |
| `FTEEN_PAID_CAPACITY_FALLBACK` | off | paid tail serves any tier when free is exhausted |
| `FTEEN_ZERO_SPEND` | off | hard kill switch for all paid routes |

## Monitoring / headroom

`providerCapacitySnapshot(chain)` (router.js, re-exported from
`functions/_providers/index.js`) returns per-route circuit state,
`retryAfterSeconds`, queue `{active, queued, users, maxConcurrent}`,
outcome counters (attempts/successes/failures/quota/busy sheds/
circuit skips, last success/failure), a per-route `headroom`
(`available|queued|saturated|circuit_open`), and a summary
`pressure` (`healthy|degraded|exhausted`). Counts only — no secrets,
prompts, or user keys. State is global per route when the coordinator binding exists,
in-isolate otherwise; durable aggregates belong in the KV health path.

Operational reading: `degraded` for long stretches = free capacity
is the bottleneck (enable paid capacity fallback or raise paid
concurrency); `exhausted` = users are seeing the generic busy error
now. Watch `quotaFailures` per route against the daily ceilings
above, especially OpenRouter's 50/day where failed attempts count.

## Wiring status

Fairness identity and owner-health capacity exposure are wired
(server-verified session/task-owner identity only; coordinated
snapshot when the Durable Object binding exists — see
`docs/scalability.md`). Remaining owner decision: paid activation
(`FTEEN_PAID_MODELS_ENABLED=1` + provider keys + provider-side budget
cap for Pro primary, `FTEEN_PAID_CAPACITY_FALLBACK=1` when free
exhaustion should spend rather than shed). Verify points pricing
covers the paid tail's cost per request before enabling the latter.

## v61 incident fix (2026-12-25 providers-busy round 2)

Saved memory classifies a request "personal", excluding OpenRouter
from the chain (Gemini + Groq only). Groq free TPM is 8,000/min, so
a long main-chat history plus a 4,096 output reserve exceeded it on
every fallback while Gemini's free quota was exhausted. Fixes:
per-route payload budgets in the router (Groq: 9,000-char history,
1,024 output reserve; OpenRouter/Cloudflare: 20,000/1,536), the
same budget in the OpenAI-compat tool engine, honest quota
labelling from the coordinator circuit, and a privacy-stripped
rescue route: when the main chain is exhausted and OpenRouter was
never tried, only the current user message (no memory, no history,
minimal system prompt) goes to OpenRouter/Groq. Never for
sensitive content, attachments, or after a content block.

## v62 capacity expansion (2026-12-25, second-message busy)

v61 answered the first request; the second hit providers-busy
again. Free limits are largely per model, so v62 multiplies routes
with the existing keys and absorbs per-minute limits in-request:

- **Model rotation:** consecutive requests start on different
  models per provider (in-isolate round-robin; env-pinned models
  stay first). Groq GPT-OSS 120B/20B rotate; OpenRouter rides 6
  rotated `:free` models in-chain (was 2); Cloudflare AI rides 3
  rotated models once the `AI` binding exists; Gemini's second
  reviewed free model joins the chain as its own quota bucket, and
  an agent failure now skips only the Gemini model that failed,
  not every Gemini model.
- **In-request wait-and-retry:** when every route is per-minute
  limited, the request waits (default 75s budget,
  `FTEEN_PROVIDER_WAIT_MS` overrides) and retries the chain as
  buckets refill, honouring provider Retry-After. A Retry-After
  longer than the budget (daily quota) is never waited out — the
  honest busy error surfaces immediately. Pages Functions have no
  wall-clock limit for HTTP requests; the client shows its calm
  thinking state and allows 180s to first headers.
- **Fewer calls per turn:** a presented decision card is the
  result — when `present_decision` is the only tool that ran, the
  narration model round is cut (decision turn: 2 calls -> 1, both
  tool engines). Simple chat stays 1 call; tool turns remain
  bounded by MAX_STEPS.
- **Dormant eval adapters:** Cerebras/Mistral/NVIDIA/SambaNova
  adapters exist (`functions/_providers/extra-providers.js`) but
  none offers a free tier whose terms permit production use
  (rechecked 2026-12-25; GitHub Models retired 2026-07-30). They
  enter the chain only with a key AND
  `FTEEN_EVAL_PROVIDERS_ENABLED=1`, standard-class only, behind
  every production free route. `/api/config` reports them as
  `extraEvalProviders` with `productionFree:false`.

Capacity honesty: rotation + waiting fix per-minute exhaustion
(the second-message failure), not daily ceilings. Counted daily
capacity is unchanged in kind (~310–610 short calls/day before
Gemini's unpublished quota; see docs/free-model-apis.md). The
biggest remaining unlocks, in order: Cloudflare Workers AI
binding (10,000 Neurons/day, privacy-safe), OpenRouter $10
lifetime credit (50 -> 1,000 free RPD, a spend decision), then a
paid fallback key with a hard budget.
