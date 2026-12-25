# Fteen API & Service Ecosystem Assessment — 2026-12-26

Owner mission 2026-12-26 02:24 +03. Method: inspect existing Fteen
(v72: Gemini/Groq/OpenRouter/Workers AI rotation + privacy routing,
search chain Tavily/Brave dormant adapters → DuckDuckGo → Bing RSS →
Wikipedia, Browser Run, Supabase + D1/KV/Queues/DO, Google
Gmail/Calendar/Drive connectors, approvals/decision cards, points
disabled, zero-spend), verify current free tiers/restrictions/auth/
Cloudflare Workers compatibility (dated sources below), verdict per
service: adds / existing equivalent / genuinely free for production /
complexity / now-later-reject. Core fact: free limits are per
account/project shared by ALL users — diversity, not 100-user capacity.

## P1 — Essential (reliability, no sudden stops)

| Service | Verdict | Why |
|---|---|---|
| Gemini (existing) | Keep, privacy-gated | Best Arabic; free tier may train on content, EEA/CH/UK paid-only. Never sensitive data. |
| Groq (existing) | Keep | Fast; free cut Dec 2026 to 10 RPM/100 RPD/8K TPM per model. "Not for consumer use" ambiguity — clarify before commercial reliance. |
| OpenRouter (existing) | Keep last-resort | 20 RPM/50 RPD free (1,000 only after $10 spend); per-model training terms — privacy toggles must stay off. |
| Workers AI (existing, bound) | Keep | Cleanest production rights; 10,000 Neurons/day/account hard cap. |
| Z.AI GLM Flash | **Add later-this-cycle (owner key)** | GLM-4.7/4.5-Flash + 4.6V-Flash priced Free, OpenAI-compatible, no-training API claim. Verify console limits/Arabic/tool-calling + China data terms; allowlist free IDs only. Needs owner API key (free signup). |
| Tavily (adapter exists) | **Activate (owner key)** | 1,000 credits/mo, no card, LLM-oriented search/extract. |
| Exa | **Add (owner key)** | ~$10/mo free ≈2,500 Lite searches, semantic/scholarly. Best extra search pool. |
| Firecrawl | Add (owner key) | 1,000 credits/mo no card; extraction fallback behind Browser Run. |
| pgvector on Supabase | **Now (design)** | Semantic memory in existing Postgres; no new DB. HNSW ≤2,000 dims. |
| Keyless public data | **Implemented v73** | `get_weather` (Open-Meteo), `convert_currency` (Frankfurter v2, incl. SAR via SAMA), `lookup_reference` (Crossref/Open Library/arXiv/Hacker News). See licence notes. |

## P2 — High value

- Browser: `@cloudflare/playwright` on Browser Run for approved
  interactive tasks (free 10 browser-min/day — reserve, don't read web
  with it). `@cloudflare/playwright-mcp` later; upstream Playwright/MCP
  cannot run in Workers — reject direct deployment.
- Memory/DB: keep Supabase (add backups + pause monitoring; free pauses
  ~1wk idle, no auto-backups) + DO SQLite + KV cache. Neon = free
  overflow/exit later. Upstash/Qdrant only on measured need. Chroma
  Cloud shut down Dec 2026 — reject. sqlite-vec unsupported on D1/DO.
- Langfuse later, sampled/redacted only (50k units/mo hobby; raw Arabic
  conversations to a third party is a privacy decision).
- Search niches: Wikipedia (audit UA/cache), arXiv (research intent,
  ≤1 req/3s global — implemented in lookup_reference), HN (implemented),
  GDELT later (429-prone), You.com MCP 100/day overflow later.
- External: GitHub public-read with cache now, per-user OAuth writes
  later (never shared PAT); Google Calendar keep (track Feb/Apr 2027
  Workspace MCP/billing changes); Nominatim narrow/later (1 req/s whole
  app, no autocomplete); NASA later (free key); Unsplash later
  (attribution/hotlink compliance).

## P3 — Advanced / multimodal

- Groq Whisper: primary STT when voice ships (free 100 RPD/7,200
  audio-sec/day org-wide — gate with points/queue). Existing Groq key.
- Gemini Vision: keep primary image/PDF (free-tier data-use disclosure).
- Voyage embeddings: conditional (200M one-time tokens; verify no-card
  limits) for memory prototype. Deepgram: reserve $200 credit for live
  voice. OCR.space: bulk small-image fallback later.
- Resend: later, needs own domain (3,000/mo, 100/day free).

## Reject (free tier not production-legal or not zero-spend)

NVIDIA NIM, Cohere, SambaNova, Cerebras — trial/eval/non-production
terms explicitly. Ollama cloud (no free usage; local impossible in
Workers). Pollinations (zero-price needs paid/quest balance). Vercel AI
Gateway later only if card-on-file acceptable ($5/mo credit). Brave
later only if card/attribution/storage terms accepted. SerpApi (250/mo,
legal exposure). Jina free tokens (non-commercial CC BY-NC) for paid
Fteen. AssemblyAI (finite credit, duplicate). Google Maps (billing
account required). Pexels (key issuance paused Dec 2026).

## Licence notes for implemented keyless tools

- Open-Meteo free API is **non-commercial only** (<10k calls/day,
  CC BY 4.0 attribution returned by tool). Fteen is pre-monetisation
  (points disabled); BEFORE charging/ads, switch to paid Open-Meteo,
  self-host, or another weather source. Tracked as launch blocker.
- Frankfurter blended rates: commercial use allowed, no key/quota,
  reference (not trading) rates, cache encouraged.
- Crossref polite pool (mailto/UA identification, spacing); Open
  Library identified UA, 1–3 req/s, low-volume human lookup, cache;
  arXiv ≤1 req/3s, metadata CC0; HN Algolia 10k req/hr/IP.

## Owner-key list (free signup, no card, paste in Cloudflare secrets)

1. `TAVILY_API_KEY` — tavily.com (1,000 credits/mo) → search activates.
2. `EXA_API_KEY` — exa.ai (~$10/mo free) → adapter to add next cycle.
3. `FIRECRAWL_API_KEY` — firecrawl.dev (1,000 credits/mo) → extraction.
4. `ZAI_API_KEY` — z.ai (GLM Flash free models) → extra LLM fallback.
5. Optional later: `NASA_API_KEY`, Unsplash access key, Voyage key.
Never paste keys in chat; Cloudflare dashboard → alwakil → Settings →
Variables and Secrets → add as Secret, one at a time, redeploy.

## Sources (checked 2026-12-25/26, official preferred)

Providers: docs.z.ai/guides/overview/pricing · openrouter.ai/collections/free-models ·
developers.cloudflare.com/workers-ai/platform/pricing · docs.sambanova.ai/docs/en/models/rate-limits
Search: docs.tavily.com/documentation/api-credits · exa.ai/pricing ·
firecrawl.dev/pricing · mediawiki.org/wiki/Wikimedia_APIs/Rate_limits
Browser/memory: developers.cloudflare.com/changelog/product/browser-run ·
supabase.com/docs/guides/ai/vector-indexes · trychroma.com/cloud-wind-down
Multimodal/external: console.groq.com/docs/rate-limits ·
open-meteo.com/en/terms · operations.osmfoundation.org/policies/nominatim ·
frankfurter.dev · crossref.org/documentation/retrieve-metadata/rest-api ·
openlibrary.org/developers/api · resend.com/pricing ·
developers.google.com/maps/billing-and-pricing/overview
