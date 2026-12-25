# Free model APIs — production/commercial reality check

Checked against official provider pages on **2026-12-25**. Free tiers change
often; recheck limits, model availability, and terms before launch and at
least monthly after that. This is an engineering summary, not legal advice.

## Bottom line

There is no unlimited, reliable, commercial-grade free LLM API. The maximum
defensible zero-spend stack for Fteen today is **four hosted providers**:

1. **Cloudflare Workers AI** — real daily free quota, no card, no training,
   standard zero-data-retention.
2. **Groq Free** — production-labelled open models and strong data terms,
   but only about 100 requests/day per chat model.
3. **OpenRouter `:free`** — broad model choice and embedding is allowed, but
   50 requests/day before a lifetime credit purchase, no free SLA, and the
   executing provider's data policy varies.
4. **Gemini API Free** — strong models/tools, but unpublished text limits,
   free-tier content may be used to improve Google products and human-reviewed,
   and API clients offered in the EEA/Switzerland/UK must use Paid Services.

For sensitive user data, the dependable core shrinks to **Cloudflare + Groq**.
Gemini Free and many OpenRouter free routes must not receive confidential,
personal, connector, or otherwise sensitive content. A paid fallback remains
necessary before promising availability to paying users.

Do not create multiple accounts, projects, or keys to evade a provider limit.
That is not a reliable architecture and may violate provider terms.

## Capacity estimate

For a short request of roughly 2,000 input + 500 output tokens:

| Route | Approximate usable calls/day | Main constraint |
|---|---:|---|
| Cloudflare Workers AI | ~100–400 | 10,000 Neurons/day; model choice |
| Groq GPT-OSS 120B + 20B | ~160 total | 100 RPD and 200K TPD per model; 8K TPM |
| OpenRouter `:free`, no purchase | 50 | Daily cap; failed attempts count |
| Gemini Free | Not counted | Text limits are project-specific/unpublished |
| **Counted total** | **~310–610 short calls/day** | Before retries and tool loops |

An agent task commonly needs several model calls. At 4–8 calls/task, the
counted stack supports roughly **40–150 agent tasks/day**, not hundreds of
active users. Buying at least $10 of OpenRouter credit raises its free-model
cap to 1,000 RPD, but that is no longer zero-spend and does not create an SLA
or solve provider data-policy variance.

## Provider-by-provider findings

### 1. Cloudflare Workers AI — include

- **Free:** 10,000 Neurons/day on Workers Free and Paid, resetting 00:00 UTC.
  On Free, requests fail after the quota instead of silently billing. Text
  generation is generally 300 RPM; some models require Workers Paid and have
  lower limits.
- **Examples:** Qwen3-30B-A3B, GLM-4.7-Flash, Gemma-4-26B, GPT-OSS 20B/120B,
  Llama-3.3-70B. Availability and tool support are model-specific.
- **Key/card:** `env.AI` binding inside a Worker, or Account ID + API token
  externally. Officially starts free without a credit card.
- **Tools/streaming:** Function calling and SSE are documented for several
  models. Responses API compatibility is limited to GPT-OSS and non-streaming.
- **Data:** No training on customer content and zero retention for standard
  stateless inference, with exceptions for storage/logging features the
  customer enables and operational metadata.
- **Production:** Generally Available. No SLA was found on the checked pages,
  and model licences remain separate. Treat the daily quota as a hard ceiling
  with fallback, not as guaranteed capacity.

Official: [pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/),
[limits](https://developers.cloudflare.com/workers-ai/platform/limits/),
[data usage](https://developers.cloudflare.com/workers-ai/platform/data-usage/),
[OpenAI compatibility](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility).

### 2. Groq Free — include, production models only

- **Free limits for GPT-OSS 120B/20B and Qwen3.8-27B:** 10 RPM, 100 RPD,
  8,000 TPM, 200,000 TPD per model, at organization level. Verify the exact
  account values in Console; Groq says the public table is a summary.
- **Models:** GPT-OSS 120B/20B are Production models with 131,072 context.
  Qwen3.8-27B is Preview: evaluation only, not production.
- **Key/card:** GroqCloud account and `GROQ_API_KEY`. A payment method is
  required to upgrade to Developer; the checked official pages did not make
  an explicit no-card guarantee for initial Free signup.
- **Tools/streaming:** Tool calling and streaming are supported. Built-in
  browser/code tools have their own model and terms constraints; Fteen should
  keep using its own governed tools.
- **Data:** Inference data is not retained by default; temporary logging up to
  30 days may occur for reliability/abuse. ZDR is available. Groq may not use
  inputs/outputs for training without explicit permission/instruction.
- **Production:** The agreement permits embedding in a customer application.
  Reselling account access is prohibited. No free SLA was found.

Official: [rate limits](https://console.groq.com/docs/rate-limits),
[models](https://console.groq.com/docs/models),
[billing](https://console.groq.com/docs/billing-faqs),
[data](https://console.groq.com/docs/your-data),
[services agreement](https://console.groq.com/docs/legal/services-agreement).

### 3. OpenRouter free models — include with strict allowlisting

- **Free:** 25+ free models were listed at check time. `:free` models are
  limited to 20 RPM and 50 RPD if lifetime purchased credit is under $10;
  1,000 RPD after at least $10. Failed attempts count. Reset is midnight UTC.
  A general TPM limit was not published on the checked pages.
- **Models/context:** The catalogue changes quickly; examples ranged from
  262K to about 1M context. Query the Models API and pin reviewed IDs instead
  of trusting a permanent list. `openrouter/free` can route by requirements,
  but dynamic routing makes quality/data policy less predictable.
- **Key/card:** One API key; no credit purchase is required if every possible
  route and add-on is free. A paid model in `models` fallback or a paid plugin
  can silently spend balance, so Fteen must allowlist exact `:free` IDs and
  disable paid add-ons in zero-spend mode.
- **Tools/streaming:** Available when the underlying model/provider supports
  them; SSE streaming is supported.
- **Data:** OpenRouter does not log prompts/completions by default, but the
  executing provider may retain or train according to its policy. Some free
  models explicitly allow retention/training. Privacy routing/ZDR availability
  on Free was inconsistent across official pages at check time; verify inside
  the account and per route.
- **Production:** Embedding in customer products is allowed subject to model
  and provider terms; reselling API access or building a competing service is
  prohibited. Free access is as-available with no contractual SLA.

Official: [free models](https://openrouter.ai/collections/free-models/),
[pricing](https://openrouter.ai/pricing),
[free variants](https://openrouter.ai/docs/guides/routing/model-variants/free.md),
[limits](https://openrouter.ai/docs/api_reference/limits.md),
[provider logging](https://openrouter.ai/docs/guides/privacy/provider-logging.md),
[terms](https://openrouter.ai/terms).

### 4. Gemini API Free — include only for non-sensitive routes

- **Free:** Several Flash/Flash-Lite and newer models are listed free of
  charge. Google does not publish a stable RPM/RPD/TPM table for most free
  text models; limits are per project in AI Studio, reset at midnight Pacific,
  and are explicitly not guaranteed.
- **Key/card:** AI Studio key tied to a Google Cloud project. The checked
  official pages did not guarantee that every account can start without a
  card or verification. Paid Tier 1 requires billing/prepay.
- **Tools/streaming:** Function calling is supported on relevant models.
  Google Search grounding is not available free on several checked models.
  Fteen already uses Gemini streaming/tool calling in production code.
- **Data:** Critical limitation. On Unpaid Services, Google may use submitted
  content and responses to provide/improve/develop its products and ML
  technologies, and human reviewers may read/annotate them after separation
  from account identifiers. Google warns not to submit sensitive, confidential,
  or personal information.
- **Production/commercial:** Developer/commercial product use is contemplated,
  18+ only, and API clients offered to users in the EEA, Switzerland, or UK
  must use Paid Services. No free SLA was found.

Official: [pricing](https://ai.google.dev/gemini-api/docs/pricing),
[rate limits](https://ai.google.dev/gemini-api/docs/rate-limits),
[terms](https://ai.google.dev/gemini-api/terms),
[AI Studio limits](https://aistudio.google.com/rate-limit).

### 5. SambaNova SambaCloud — evaluation only

- Free while no payment method is linked. The free table lists
  `gpt-oss-120b` and `gemma-4-31B-it`, each 20 RPM, 20 RPD, 200K TPD; verify
  in-account because the free tab was not reliably extractable.
- All SambaCloud models are officially Preview, for evaluation/experimentation,
  not production, with limited capacity and possible short-notice removal.
- No training on personal data under the DPA; prompts/completions may be
  retained up to 30 days for security/abuse. Tool support documentation was
  inconsistent for Gemma; test before any internal use.

Official: [rate limits](https://docs.sambanova.ai/docs/en/models/rate-limits),
[pricing](https://cloud.sambanova.ai/plans/pricing),
[function calling](https://docs.sambanova.ai/docs/en/features/function-calling),
[DPA](https://sambanova.ai/data-processing-agreement-sambanova).

### 6. NVIDIA NIM / build.nvidia.com — prototyping only

- Hosted catalogue models are free for prototyping, generally up to 40 RPM,
  with an account/API key and no token billing. A card requirement was not
  stated in the checked FAQ.
- Trial terms restrict use to limited trial/internal testing/evaluation and
  prohibit production use of the service and generated content. Production
  requires NVIDIA AI Enterprise or another compliant deployment/licence.
- Do not send confidential/personal/health/payment data. The terms allow
  collection/use of user/generated content to improve NVIDIA products,
  including AI models. No SLA; pre-release availability can change.

Official: [NIM FAQ](https://docs.api.nvidia.com/nim/docs/product),
[authentication](https://docs.api.nvidia.com/nim/docs/authentication),
[trial terms](https://assets.ngc.nvidia.com/products/api-catalog/legal/NVIDIA%20API%20Trial%20Terms%20of%20Service.pdf).

### 7. Cohere Trial — evaluation only

- Trial key is created with the account and needs no payment method.
  Cap: 1,000 API calls/month; Chat is generally 20 requests/minute per model.
- Officially, trial keys are **not permitted for production or commercial
  purposes**.
- Trial inputs/outputs may be used for research/development after
  de-identification. Do not send personal data. Tool use and streaming exist,
  but that does not cure the production prohibition.

Official: [rate limits](https://docs.cohere.com/docs/rate-limits),
[pricing](https://cohere.com/pricing),
[privacy](https://cohere.com/privacy),
[tool streaming](https://docs.cohere.com/docs/tool-use-streaming).

### 8. Cerebras — paid-card trial credit, not a free tier

- No permanent free tier. A new account receives one-time $5 credit after a
  verified payment method; it expires after 30 days. Without payment, API and
  Playground remain inactive.
- Trial examples: GPT-OSS 120B at 5 RPM and 1M tokens/day; Qwen3.8-27B had
  much higher temporary limits. Set `max_completion_tokens`, or the service
  may reserve about 16K output tokens per request for rate-limit purposes.
- Self-serve is described for development/evaluation/experimentation, not
  production; uptime guarantees are Enterprise/agreement territory.
- No training on service content and strong retention/ZDR posture. Tools,
  parallel calls, structured outputs, and streaming are model-dependent.

Official: [rate limits](https://inference-docs.cerebras.ai/support/rate-limits),
[pricing](https://www.cerebras.ai/pricing),
[terms](https://www.cerebras.ai/terms-of-service),
[privacy](https://www.cerebras.ai/privacy-policy).

### 9. Mistral La Plateforme — no free API

- Free Mode covers browser Vibe/Studio quotas only. API keys can be created,
  but model requests return HTTP 402 until prepaid pay-as-you-go or a paid
  plan is enabled.
- Paid GA models can be production-ready; Labs/Preview are not production and
  may train on data without opt-out/ZDR. Paid API limits are account-specific.
- Function calling (up to 128 tools) and streaming are supported on main
  models. This is a possible paid fallback, not a free route.

Official: [usage limits](https://docs.mistral.ai/admin/billing-usage/usage-limits),
[glossary](https://docs.mistral.ai/resources/glossary),
[pricing](https://mistral.ai/pricing/),
[model lifecycle](https://docs.mistral.ai/inference/model-lifecycle).

### 10. Hugging Face Inference Providers — no free-account credit

- Free accounts receive **no** monthly Inference Providers credit. Use requires
  purchased credits or PRO; PRO includes $2/month compute credit.
- OpenAI-compatible router, streaming, and tool calling are available, but
  support and data policy depend on the executing provider. Hugging Face says
  it does not store request/response bodies for training while routing, but
  the downstream provider's policy governs its processing.
- Production is supported as a paid service, not a free tier.

Official: [pricing](https://huggingface.co/docs/inference-providers/en/pricing?python-clients=openai),
[security](https://huggingface.co/docs/inference-providers/security),
[providers](https://huggingface.co/docs/inference-providers/providers.md),
[streaming](https://huggingface.co/docs/inference-providers/guides/streaming.md).

### 11. Together AI — first purchase required

- New organizations are Limited: no inference, API keys, or Playground until
  a first credit purchase of at least $15. Promotional credit does not count.
  A catalogue model may be priced Free, but it is not a no-card entry point.
- Serverless is best-effort with possible 429/503 and no published ordinary
  RPM/TPM guarantee. Provisioned Throughput is the production/SLA path.
- New organizations start with ZDR/no training, except passthrough providers.
  Streaming and model-dependent tool calling are supported.

Official: [billing](https://docs.together.ai/docs/administration/billing),
[models](https://docs.together.ai/docs/serverless/models),
[rate limits](https://docs.together.ai/docs/serverless/rate-limits),
[ZDR](https://docs.together.ai/docs/administration/zero-data-retention).

### 12. Fireworks AI — $1 starter credit only

- New accounts receive $1 starter credit. Without a payment method/balance,
  the account limit is 10 RPM and service is suspended when credit is gone;
  continuing requires payment/credit.
- Serverless can return 503 under load. Reserved Throughput is the guaranteed
  production path. ZDR is default for open models, but Responses API defaults
  to `store=true` and may retain conversations up to 30 days; use Chat
  Completions or `store=false` for sensitive work.
- Streaming and model-dependent tool calling are supported. Useful paid
  fallback; not an ongoing free tier.

Official: [starter credit](https://docs.fireworks.ai/faq-new/billing-pricing/what-happens-when-i-finish-my-1-dollar-credit),
[account quotas](https://docs.fireworks.ai/guides/quotas_usage/account-quotas),
[rate limits](https://docs.fireworks.ai/serverless/rate-limits),
[data handling](https://docs.fireworks.ai/guides/security_compliance/data_handling).

### 13. GitHub Models — retired

GitHub retired GitHub Models on 2026-07-30. The playground, catalogue,
Inference API, and BYOK are unavailable to all customers. Remove it from every
provider plan; old daily limits no longer apply.

Official: [retirement notice](https://blog.github.com/changelog/2026-07-30-github-models-is-now-retired/).

### 14. Ollama Cloud and open weights

- **Ollama Cloud:** $0 subscription PAYG exists, but cloud model use is paid
  per token and no starter credit was advertised on the checked pricing page.
  Tool calling/streaming are supported; cloud structured outputs were not.
  No-logging/no-training/ZDR partner posture is stated, but service is AS IS
  with no SLA.
- **Self-host:** Ollama software is MIT and local use has no token limit or
  key. This is the only truly zero-token-cost production route, but only on
  hardware already owned or otherwise paid for. Model licence is separate:
  use Apache/MIT or another licence that expressly permits the intended
  commercial use; never assume “open weights” means commercial.
- Rough weight memory before KV cache/overhead: Q4 ≈0.5GB per 1B parameters,
  Q8 ≈1GB/1B, FP16 ≈2GB/1B. Practical classes: 8B Q4 needs about 8–12GB,
  30B Q4 about 24–32GB, 70B Q4 48GB+. One GPU is a single point of failure;
  rented GPU 24/7 usually costs far more than cheap hosted inference at
  Fteen's early volume.

Official: [pricing](https://ollama.com/pricing),
[cloud](https://docs.ollama.com/cloud),
[privacy](https://ollama.com/privacy),
[terms](https://ollama.com/terms),
[context length](https://docs.ollama.com/context-length).

## Recommended Fteen router

### Route classes

| Work | First choice | Fallback | Never |
|---|---|---|---|
| Sensitive/connector/personal | Groq production model with ZDR, or Cloudflare | Paid provider | Gemini Free; training/unknown OpenRouter routes |
| Ordinary free chat | Cloudflare small/mid model | Groq 20B → reviewed OpenRouter `:free` | Paid IDs/plugins in zero-spend mode |
| Agent/tool loop | Gemini only when data class permits; otherwise a tool-capable Cloudflare/Groq model after adapter tests | Stop honestly or paid route | Preview/trial-only providers |
| Attachments | Provider/model with verified modality support | Ask user to remove file or paid route | Silently dropping attachments |
| Pro/heavy | Paid Spark/Wonder/Claude/Gemini Pro once configured | Queue/degrade with disclosure | Burning all free quotas for one user |

### Required controls

1. **Capability registry:** provider, exact model ID, context, modalities,
   tool/streaming support, production status, data class, region limits,
   licence, quota unit, reset timezone, and last-verified date.
2. **Quota ledger:** reserve estimated requests/tokens/Neurons before calling;
   settle from usage headers/body. Track minute/day/month windows per
   provider+model+organization. Failed OpenRouter attempts still consume RPD.
3. **Health/circuit breaker:** passive success/error/latency stats; open the
   circuit on 429/5xx/timeouts, honour `Retry-After`, exponential backoff with
   jitter, and half-open probes. Do not burn scarce quota on frequent
   synthetic chat health checks; use model-list/status endpoints where useful.
4. **Fallback boundary:** switch providers only before visible text or a tool
   side effect. Never switch mid-stream or repeat an ambiguous tool action.
   Content-blocked responses do not fall back to evade safety decisions.
5. **Cost guard:** zero-spend mode allowlists exact free model IDs, rejects
   paid fallback arrays/plugins, caps input/output tokens and tool steps, and
   stops at a daily provider budget. Any paid route needs an explicit owner
   budget and per-user points reserve.
6. **Privacy router:** classify data before model selection. Connector,
   account, health, financial, identity, and private-file content stays on
   ZDR/no-training routes or paid services. EEA/Switzerland/UK Gemini traffic
   uses Paid Services.
7. **Backpressure:** queue or return an honest retry time when all free routes
   are exhausted. Do not promise Pro availability on free quotas.
8. **Model-change monitor:** daily catalogue diff for OpenRouter/Cloudflare/
   Groq, changelog checks, contract tests with mocked SSE/tool calls, and a
   pinned fallback model for every primary.
9. **Observability:** log provider/model, latency, status class, token/Neuron
   usage, quota remaining, fallback reason, and cost estimate — never prompts,
   responses, keys, or connector data.
10. **Terms review:** recheck production/commercial, data, model licence, age,
    region, and resale restrictions before enabling each route and monthly.

## Owner setup order

1. Cloudflare Workers AI binding/token; choose one small and one mid model and
   verify each is free-plan eligible.
2. Groq key; enable ZDR; verify Console limits; pin GPT-OSS 20B/120B.
3. OpenRouter key; privacy settings reviewed; exact `:free` allowlist; no paid
   fallback/plugin. Decide separately whether the one-time $10 credit purchase
   is worth 1,000 free-model RPD.
4. Gemini key only with data-class/region gating; record actual AI Studio
   project limits instead of assuming published numbers.
5. Add one paid fallback with a hard budget before selling Pro or promising
   uptime. Free routes remain overflow/cost savers, not the SLA.

## Excluded from production routing

SambaNova Preview, NVIDIA trial endpoints, Cohere Trial, Cerebras trial
credit, Mistral Free Mode, Hugging Face free account, Together before first
purchase, Fireworks after the $1 starter credit, and GitHub Models. They may
be useful for internal evaluation where their terms permit, but Fteen must not
serve real customers through them as “free production.”
