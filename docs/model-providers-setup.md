# Model providers — setup (owner)

Checked 2026-12-25. Research/limits/terms: `docs/free-model-apis.md`.
Code: `functions/_providers/catalog.js` (allowlists + gates),
`router.js` (chain + circuit breaker), one adapter per provider.

## Default posture: zero-spend

Paid providers never run just because a key exists. They run only
when **both** are true:

1. the provider key secret is set, and
2. `FTEEN_PAID_MODELS_ENABLED=1` (and `FTEEN_ZERO_SPEND` is not `1`).

Set a provider-side budget/quota alert before enabling paid models.
`GET /api/config` → `aiProviders` shows the public posture (booleans
and model ids only, never secrets).

## Free routes (exact allowlists, env can only pick from the list)

| Provider | Env / binding | Models |
|---|---|---|
| Gemini Free | `GEMINI_API_KEY` secret | client ids pinned in `gemini.js` |
| Cloudflare Workers AI | `AI` binding (preferred) or `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` secrets | `@cf/openai/gpt-oss-20b` (default), `@cf/openai/gpt-oss-120b` (heavy), `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `@cf/zai-org/glm-4.7-flash`, `@cf/google/gemma-4-26b-a4b-it` |
| Groq | `GROQ_API_KEY` secret | `openai/gpt-oss-120b`, then `openai/gpt-oss-20b` |
| OpenRouter | `OPENROUTER_API_KEY` secret | reviewed `:free` ids in `catalog.js` only |

Optional model overrides (allowlist-checked, anything else ignored):
`CLOUDFLARE_AI_MODEL`, `GROQ_MODEL`, `OPENROUTER_MODEL`, `META_MODEL`.

OpenRouter requests always carry `provider: { zdr: true,
data_collection: "deny", max_price: { prompt: 0, completion: 0 },
require_parameters: true }`. No dynamic `openrouter/free` router, no
aliases, no contributor variants, no paid fallback array, no plugins.
In the OpenRouter account, also set Privacy to deny training/logging
for free models; if no ZDR endpoint exists for a model, that route
fails honestly and the router moves on.

Cloudflare: add the Workers AI binding named `AI` to the Pages
project (Settings → Bindings), then redeploy. Do **not** add a root
`wrangler.toml` (it would replace dashboard settings). Free plan
quota is 10,000 Neurons/day; after that requests fail, they do not
silently bill on the Free plan. Only `@cf/` ids are allowlisted, so
AI Gateway catalogue models can never bill through this adapter.

Groq: enable Zero Data Retention in the Groq console if available
for the account, and verify the account's actual rate limits there.

## Privacy gate

Classified before model selection (`classifyPrivacy`):

- **Sensitive** (connector context, credential/finance/health/
  identity keywords in Arabic or English, sensitive attachment
  names): never Gemini Free, never OpenRouter. Free route is
  Cloudflare Workers AI → Groq. Connected-account agent work needs
  a paid privacy-safe route; until then it refuses honestly with
  `privacy_route_unavailable` and executes nothing.
- **Personal** (saved/client memory only): OpenRouter excluded;
  Gemini Free may serve outside blocked regions.
- **Standard**: Gemini Free → Cloudflare → Groq 120B → Groq 20B →
  two exact OpenRouter `:free` models.
- **EEA / Switzerland / UK** (Cloudflare country): Gemini Free is
  never used (Google requires Paid Services there).

Gemini Free content may be used by Google to improve products and
may be human-reviewed. Do not send sensitive, confidential, or
personal information to it; the gate above is conservative but
keyword-based, not a guarantee.

## Paid routes (dormant until owner enables)

| Provider | Secret | Routing |
|---|---|---|
| Meta Model API | `MODEL_API_KEY` (or `META_MODEL_API_KEY`) | Pro ordinary: `muse-ember-1.1`; Pro heavy: `muse-wonder-1.0`, then `muse-spark-1.3` |
| Claude | `CLAUDE_API_KEY` or `ANTHROPIC_API_KEY` | Pro heavy, after Wonder |
| Gemini Pro | `GEMINI_PRO_API_KEY` (separate paid key) | Pro heavy / sensitive agent |

Meta is pay-as-you-go per token (Standard mode; contributor/training
variants are excluded by allowlist). Create the key at dev.meta.ai,
set billing limits/alerts there, add it as a Pages **secret**
(Production), set `FTEEN_PAID_MODELS_ENABLED=1`, redeploy, then
smoke-test a Pro heavy request and confirm `provider: "meta"` in the
response/log before claiming it live.

Add/change **one secret at a time** via dashboard or
`wrangler pages secret put <NAME> --project-name alwakil`, redeploy,
and live-test chat. Never PATCH Pages `deployment_configs` echoing
existing secret names without values (that cleared provider keys
and caused an outage on 2026-12-24).

## Health / fallback

Fallback only before visible text/tool side effects; content-blocked
never falls back. An in-isolate circuit breaker skips a
provider+model for 60s after 3 retryable failures. Durable
aggregates (ok/error/latency, no message text) are in the owner
health summary (`OWNER_DASHBOARD_TOKEN`) for gemini, cloudflare-ai,
groq, openrouter, meta, and claude. Recheck free model catalogues
and terms monthly; OpenRouter free ids turn over quickly.
