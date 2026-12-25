# Fteen (فطين)

> English name: **Fteen** (فطين). Internal storage keys (`alwakil_*`), env/secret names (`FATEEN_*`), worker names, the repo name, and the `alwakil.pages.dev` domain are kept intentionally to preserve user data, sessions, secrets and deployment; `fteen.pages.dev` migration needs the Cloudflare account owner to create/attach that Pages project first. First visit (no completed onboarding — existing local chats alone never skip it) shows a premium welcome (line-F logo + فطين wordmark and a top Muse-style smart install banner / وكيلك الذكي / أهلاً بك. / ماذا ننجز اليوم؟, character in the introduction only, black/white with light-brown earthy accent → what an AI agent is/how it works → simple difference vs ChatGPT/Claude → final CTA; the smart banner (dismissible, remembered, hidden once installed) shows a device-aware subtitle and its تنزيل pill installs the PWA via beforeinstallprompt when offered, with honest Android/iOS/desktop steps otherwise — no store claim — and the app icon is the black line-F on white). The primary «ابدأ مع فطين» guest CTA goes straight to chat with no account and no extra steps; email sign-in is available in Profile when Supabase accounts are configured (dormant and honest until then); personalization stays in Settings; completed users go straight to the workspace. Preview anytime with `?welcome=1` or Settings → View introduction page; clearing all device data resets to the landing; email accounts and Google connectors are built but dormant until their server setup exists — no fake auth or access is claimed.

Arabic-first AI assistant platform, live at https://alwakil.pages.dev —
vanilla HTML/CSS/JS frontend (no build step) + Cloudflare Pages
Functions backend. Chat runs through an agent orchestrator (Gemini
function calling over free `web_search` / `fetch_page` / `create_file`
tools — see **Agent Architecture V1** below) with privacy/cost-gated
plain-chat fallbacks (Cloudflare Workers AI, Groq, exact OpenRouter
`:free` models) and dormant paid Meta/Claude/Gemini Pro routes under
a zero-spend default. See `docs/model-providers-setup.md`.

## Design

Premium minimal agent UI, Arabic-first RTL: Inter (Latin/digits) +
IBM Plex Sans Arabic body text, Source Serif 4 + Noto Naskh Arabic
display headings, via Google Fonts with a system fallback stack
(CSP allows only `fonts.googleapis.com`/`fonts.gstatic.com` externally;
offline visits fall back gracefully). Pure-black dark theme, Claude-style pill composer (near-black fill,
thin neutral border, no green frame) with exactly three actions —
+ attach on one side, mic dictation beside the send arrow on the
other (Web Speech API speech-to-text into the composer, ar-SA/en-US,
honest unsupported/denied notices — not a voice conversation; stop
is a small square glyph while generating), message text in clean
Inter sans for English and elegant Noto Naskh serif for Arabic,
streamed replies typing continuously with a fading word tail,
assistant replies as clean plain white text, user messages in
dark blue-grey bubbles, suggestion cards on the empty state, bottom-sheet
panels on mobile, `Ctrl/⌘+K` to jump to the one main chat, and
`prefers-reduced-motion` respected throughout. An icon-only bottom
navigation bar below the composer (no divider line, glow on the
active icon itself, mirrored by UI language — Arabic Goals-right /
Chat-center / Ideas-left, English Goals-left / Chat-center /
Ideas-right — labels kept for assistive tech) switches between Chat (الدردشة), Ideas (الأفكار) and Goals (الأهداف); Ideas/Goals are real working views (saved ideas/goals, connector states, task achievements), and switching preserves chat draft,
attachments, scroll and any in-flight streaming reply. The whole
sidebar is Muse-style: agent name on top, Tabs (one main chat,
Ideas, Goals), More (schedules & reminders, library & tools, connected apps, subscription,
profile), a selectable companion name (COMPANION_NAME_OPTIONS), transparent on-device memory, and a fixed bottom bar (settings / memory). The whole
chrome mirrors with UI language (sidebar side, menus, composer
+/mic/send sides, message sides — user inline-start, assistant
inline-end) via logical CSS properties; only code blocks stay LTR.

## Foundation (PWA + local-first data)

- **Installable PWA**: `manifest.webmanifest` (Arabic, RTL, standalone),
  generated icons in `icons/` (regenerate with `python3 generate-icons.py`,
  requires Pillow), install prompt in Settings (`beforeinstallprompt`;
  iOS gets honest manual steps), `/?new=1` shortcut for a fresh chat.
- **Offline shell**: `sw.js` caches only the app shell
  (HTML/CSS/JS/manifest/icons). Navigations are network-first with cache
  fallback; shell assets are stale-while-revalidate. **`/api/*` and all
  non-GET requests are never cached.** Bump `VERSION` in `sw.js` when the
  shell changes; users get an in-app update banner.
- **Guest identity + optional accounts**: a stable anonymous
  `guest-…` id bound to a signed session; server data keys to it.
  Email accounts (Supabase Auth) and Google connectors (Gmail/
  Calendar/Drive read + manage, approval-gated sensitive writes) are
  built and dormant until configured (`docs/accounts-supabase-setup.md`,
  `docs/google-connectors-setup.md`); WhatsApp/Telegram official
  foundations stay dormant until owner setup
  (`docs/messaging-connectors-setup.md`). Agent pattern decisions:
  `docs/agent-patterns-and-decisions.md`. First sign-in claims the
  guest data instead of discarding it.
- **Data portability**: Settings → export conversations+prefs as JSON
  (`kind: "alwakil-export"`, versioned), import merges (never overwrites;
  colliding ids are regenerated; imported data is sanitised — roles,
  types and sizes capped, `system` messages dropped), clear-all wipes
  chats/prefs/usage/guest identity. Files never leave the device.
- **Resilience**: offline banner + send guard, global error boundary
  banner with reload, retry/regenerate on failed replies.
- **Headers**: `_headers` sets CSP (same-origin scripts, no inline scripts —
  `theme-init.js` is external; Google Fonts is the only external origin),
  frame denial,
  `nosniff`, referrer/permissions policy, no-cache HTML/SW, immutable
  icons, `no-store` API. SEO/social meta + `og-image.png`, `robots.txt`,
  `sitemap.xml` included.
- **Tests**: `npm test` — agent/tool mocks, provider router mocks
  (plain path, `agent: false`) + foundation static checks
  (manifest/icons, SW API exclusion, headers, i18n parity,
  no secrets in frontend, a11y hooks). `npm run check` syntax-checks
  every backend, frontend and test file.

## Architecture

```
Browser (same origin)
   │  POST /api/chat   { messages, model, memory, attachments, agent }
   ▼
functions/api/chat.js          Cloudflare Pages Function
   │  - POST only, same-origin only (no CORS headers emitted)
   │  - validates sizes / counts / model allowlist / attachments
   │  - best-effort in-memory per-IP rate limit (see Limitations)
   │  - owns the system prompt (incl. honest tool-capability note);
   │    injects client "memory" as context
   │  - agent mode (default with Gemini): orchestrator below, task
   │    events translated to the frontend {task}/{artifact} contract
   │  - plain mode ("agent": false, or no Gemini key): provider chain
   │  - streams SSE:  data: {"text":"..."}  …  data: [DONE]
   ▼
functions/_agent/              Orchestrator: Gemini function-calling
   │                           loop (≤6 steps, ≤12 tool calls, timeout,
   │                           cancellation), task events, verification
functions/_tools/              Tool registry + approval gate + SSRF
   │                           guard: web_search / fetch_page /
   │                           create_file enabled; browser_* enabled
   │                           only with BROWSER_RUNTIME_URL+TOKEN
   │                           (browser-service/ Playwright runtime);
   │                           code tools via Wandbox/Judge0 sandboxes;
   │                           execute_task / place_order disabled and never declared to the model
   ▼
functions/_providers/index.js  Adapter registry + model allowlist
functions/_providers/router.js privacy/cost-gated chain + circuit breaker
   │
   ├── catalog.js       allowlists, privacy gate, zero-spend, public posture
   ├── gemini.js        ✅ free primary (standard, non-EEA/CH/UK only)
   ├── cloudflare-ai.js ✅ free fallback (AI binding or REST, @cf/ only)
   ├── groq.js          ✅ free fallback (GPT-OSS 120B → 20B)
   ├── openrouter.js    ✅ free fallback (exact :free, ZDR, $0 max price)
   ├── meta.js          💤 paid Ember/Spark/Wonder (zero-spend dormant)
   ├── claude.js        💤 paid Pro heavy (zero-spend dormant)
   ├── openai-compat.js shared OpenAI-compatible adapter factory
   ├── shared.js        ProviderError, error mapping, SSE parsing
   └── openai.js        ⛔ stub — throws "not configured", not registered
   ▼
Provider APIs (keys from server env only)
```

Key properties:

- **API keys never reach the client.** Provider keys are read from
  the server environment, sent in auth headers (never in a URL), and
  never logged or echoed in errors. Fallback keys are optional:
  absent keys are skipped, so any subset of providers works.
- **Privacy/cost-gated routing.** Standard content outside
  EEA/Switzerland/UK: Gemini Free → Cloudflare Workers AI → Groq
  120B → Groq 20B → two exact OpenRouter `:free` models (ZDR,
  no-collection, $0 max price). Sensitive content (connectors,
  credential/finance/health/identity keywords) never reaches Gemini
  Free or OpenRouter; personal memory excludes OpenRouter. Paid
  Meta/Claude/Gemini Pro routes are dormant under the zero-spend
  default — a key alone never spends; the owner must also set
  `FTEEN_PAID_MODELS_ENABLED=1`. Fallback only before visible text;
  content-blocked never falls back; no mid-stream switch.
  Attachments are never dropped to text-only fallbacks.
- **The model allowlist is derived from the registry.** A model is
  selectable exactly when a wired-up adapter serves it. Today:
  `gemini-flash-lite-latest` (default; served by the pinned
  `gemini-3.5-flash-lite`) and `gemini-2.5-flash`.
  Server-side fallback/premium models are exact allowlists in
  `catalog.js`; env overrides can only pick from the list, and no
  client request can select them.
- **Stateful where it matters.** Chat history is client-sent, but
  memories, background tasks/checkpoints, projects, schedules,
  notifications, feedback and health aggregates persist in
  Cloudflare KV under the bound guest id; optional email accounts
  sync via Supabase when configured (see setup docs).
- **Honest errors.** Every failure is JSON
  `{ "error": { "code", "message" } }` with a matching HTTP status.
  Missing key → `503 provider_not_configured`. Upstream quota →
  `429 provider_quota_exceeded`. Raw upstream bodies are never forwarded.

## API: `POST /api/chat`

Request body (JSON):

```json
{
  "messages": [
    { "role": "user", "content": "مرحباً، كيف حالك؟" },
    { "role": "assistant", "content": "أهلاً بك!" },
    { "role": "user", "content": "اشرح لي ما في هذه الصورة" }
  ],
  "model": "gemini-flash-lite-latest",
  "memory": "المستخدم يفضّل الإجابات القصيرة.",
  "attachments": [
    { "mimeType": "image/png", "data": "<base64>", "name": "photo.png" }
  ]
}
```

| Field         | Required | Notes |
|---------------|----------|-------|
| `messages`    | yes      | 1–50 items, `role` is `user` or `assistant` only (client `system` messages are rejected — the server owns the system prompt), each `content` ≤ 20,000 chars, ≤ 100,000 chars total, at least one `user` message. |
| `model`       | no       | `gemini-flash-lite-latest` (default) or `gemini-2.5-flash`. Anything else → `400`. |
| `memory`      | no       | String, array of strings, or object; ≤ 4,000 chars once flattened. Injected into the system prompt as background context, explicitly labelled as data, not instructions. |
| `attachments` | no       | ≤ 5 files, attached to the last user message as Gemini `inlineData` parts. `mimeType` ∈ `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `application/pdf`, `text/plain`. `data` is base64, ≤ 4 MiB decoded per file, ≤ 8 MiB total. `name` optional, ≤ 200 chars. |
| `stream`      | no       | Default `true`. `false` forces a plain JSON reply. |
| `agent`       | no       | Default `true` when Gemini is configured: tool-calling agent mode. `false` forces plain chat through the provider chain (no tools). Without a Gemini key the plain chain answers either way. |

Whole request body ≤ 12 MiB. `Content-Type` must be `application/json`.

Streaming response (`text/event-stream`):

```
data: {"text":"أهلاً"}

data: {"text":" بك!"}

data: [DONE]
```

In agent mode, task events interleave with the text chunks. The
orchestrator's `{type:"task",event:"plan"|"step"|"tool"|"artifact"|
"error"|"done"}` events are translated by `chat.js` into an
accumulated frontend snapshot, attached only once a tool or artifact
is involved (an ordinary no-tool answer stays plain chat, no task
card); created files ride inline, ready to download:

```
data: {"type":"task","event":"tool","taskId":"…","tool":"web_search",
       "task":{"id":"…","status":"running","step":"web_search",
               "tool":"web_search","message":"query: …",
               "steps":[{"label":"Step 1","status":"running"},
                        {"label":"web_search","status":"running"}]}}

data: {"type":"task","event":"artifact","task":{…},
       "artifact":{"name":"hi.txt","mime":"text/plain; charset=utf-8",
                   "content":"hello\n"}}

data: {"text":"Done — hi.txt attached."}

data: [DONE]
```

Task events are buffered until the first tool call, so a Gemini
failure **before** any tool ran still falls back to plain providers
(or returns a proper JSON error status); after a tool has run there
is no provider switch, and failures arrive in-band as
`{"error":{…},"task":{…},"artifacts":[…]}` so created files stay
downloadable. Non-streaming agent replies are JSON
`{text, model, provider, artifacts:[{name,mime,content}], task:{…}}`.

If the plain stream fails **before** the first chunk, the router falls
back to the next configured provider (Groq, then OpenRouter) and
keeps streaming; with a single provider configured it retries once
with a non-streaming call and replies `200` JSON
`{ "text": "...", "model": "...", "provider": "..." }` (model and
provider name the adapter that actually answered). If it fails
**mid-stream**, an
in-band `data: {"error": {"code", "message"}}` event is sent before
`data: [DONE]`. Clients must handle both shapes.

Other statuses: `400` invalid request, `403` cross-origin,
`405` non-POST, `413` body too large, `415` wrong content type,
`422` content blocked by provider safety filters, `429` rate limited
(ours, with `Retry-After`) or provider quota, `502`/`503`/`504`
provider unreachable / not configured / timeout.

The system prompt makes Fteen Arabic-first: it replies in the user's
language (matching Arabic dialect where reasonable), is helpful and
concise, and is honest about limits — the capability note is built
per request from the tools actually enabled, so it claims search /
fetch / file creation only when they are on, never claims browser
control, code execution or ordering, and treats tool output as
untrusted data, never instructions.

## Environment variables

| Variable         | Where | Purpose |
|------------------|-------|---------|
| `GEMINI_API_KEY` | Cloudflare Pages secret (production + preview), or `.dev.vars` locally | Google AI Studio API key, primary provider. **Server-side only.** Never prefix with anything that exposes it to the frontend, never commit it. |
| `GROQ_API_KEY` | Cloudflare Pages secret, or `.dev.vars` locally | **Optional** first fallback (console.groq.com → API Keys). Absent = skipped. |
| `OPENROUTER_API_KEY` | Cloudflare Pages secret, or `.dev.vars` locally | **Optional** second fallback (openrouter.ai → Keys). Absent = skipped. |
| `GROQ_MODEL` | Plain env var (not secret) | Optional override, default `openai/gpt-oss-120b`. Server-side only; never client-selectable. |
| `OPENROUTER_MODEL` | Plain env var (not secret) | Optional override, reviewed `:free` allowlist only (default `google/gemma-4-31b-it:free`). |
| `AI` binding / `CLOUDFLARE_ACCOUNT_ID`+`CLOUDFLARE_API_TOKEN` | Pages binding (preferred) or secrets | Cloudflare Workers AI free fallback, `@cf/` allowlist only. |
| `MODEL_API_KEY` | Pages secret | Meta Model API (Ember/Spark/Wonder). Dormant until `FTEEN_PAID_MODELS_ENABLED=1`. |
| `FTEEN_PAID_MODELS_ENABLED` / `FTEEN_ZERO_SPEND` | Plain env vars | Paid-model opt-in / force zero-spend (zero-spend wins). |
| `ALWAKIL_FIRST_CHUNK_TIMEOUT_MS` | Plain env var | Optional first-chunk timeout per provider before fallback, default `30000`. |
| `ALWAKIL_WEB_SEARCH` / `ALWAKIL_FETCH_PAGE` / `ALWAKIL_CREATE_FILE` | Plain env vars | Optional kill switches: set to `false` to disable that agent tool (it is then not declared to the model and the capability note says so). Default: enabled. |
| `ALWAKIL_AGENT_TIMEOUT_MS` | Plain env var | Optional overall agent-task timeout, default `90000`, clamped to 5s–180s. |
| `FATEEN_MANIFEST_WRITE_MODE` | Plain env var (Pages) | Background write-ahead manifest KV writes. Default `coalesce`: one verified put per round checkpoint / side-effect boundary / final seal, spaced ≥1 s per key (KV allows 1 write/s/key). `strict` = the old one-put-per-commit behaviour (fails under KV's same-key limit; for debugging only). |
| `FATEEN_AGENT_MAX_OUTPUT_TOKENS` | Plain env var | Optional Gemini output-token budget per agent round, default `8192` (1024–65536). |
| `FATEEN_AGENT_FILE_MAX_OUTPUT_TOKENS` | Plain env var | Optional output budget for file-deliverable rounds (large `create_file` arguments), default `32768` (1024–65536). |
| `FATEEN_AGENT_THINKING_BUDGET` | Plain env var | Optional Gemini thinking budget per round, default `1024`, never more than a quarter of the output budget; `0` disables thinking, `off` omits `thinkingConfig` (a model that rejects it is retried without it automatically). |
| `FATEEN_AGENT_MODEL_ROTATION` | Plain env var | Mid-task Gemini model rotation on 429/5xx (the v62 free-rotation models, each its own quota bucket), default on; `0` disables. |
| `FATEEN_AGENT_RETRY_WAIT_MAX_MS` | Plain env var | Longest provider `retry-after` the agent waits out mid-task before retrying the same model, default `15000` (0–60000); only when ≥20 s of the task deadline would remain. |
| `FATEEN_TOOL_ENGINE_MAX_TOKENS` | Plain env var | Output cap of the second tool engine (Groq/OpenRouter), default `2048`, `4096` when a file is forced (512–16384); the prompt history budget shrinks to stay inside Groq's free 8k TPM. |
| `CLAUDE_API_KEY` | Pages secret | Paid Claude Pro-heavy route. Dormant until `FTEEN_PAID_MODELS_ENABLED=1`. |
| `OPENAI_API_KEY` | — | Reserved for the future OpenAI adapter. Not used today. |

If no provider key is configured, `/api/chat` returns an honest
`503 provider_not_configured` instead of pretending to work. To
enable fallbacks in production: Cloudflare dashboard → Pages →
**alwakil → Settings → Variables and Secrets** → add `GROQ_API_KEY`
and/or `OPENROUTER_API_KEY` as **secrets** (Production), then
redeploy. Free-tier quotas and model rosters change often — check
each provider's current limits, and use `GROQ_MODEL` /
`OPENROUTER_MODEL` to swap models without a code change.

Get a Gemini key from Google AI Studio (aistudio.google.com → API keys).
Restrict the key where possible, and rotate it immediately if it ever
appears in a commit, screenshot, or chat.

## Phase 1 hardening (24 Dec 2026)

All of this is **off by default**: merging changes nothing users see
until the owner sets the env vars below (full list:
[`.dev.vars.example`](.dev.vars.example)).

- **Bot protection for `/api/chat`.** `GET /api/config` tells the app
  whether protection is on. `POST /api/session` issues a signed,
  HttpOnly guest-session cookie (`SESSION_SECRET`, 7 days), after a
  Cloudflare Turnstile check when `TURNSTILE_SECRET_KEY` is set.
  `REQUIRE_SESSION=1` makes `/api/chat` require that cookie;
  `STRICT_ORIGIN=1` refuses requests without an `Origin` header. The
  app loads the Turnstile script only when `TURNSTILE_SITE_KEY` is
  set, and retries once with a fresh session on `401 session_required`.
- **Daily quota.** With a KV namespace bound as `RATE_LIMIT`:
  `DAILY_LIMIT` per guest session (default 50) and `DAILY_IP_LIMIT` per
  IP (default 4 × `DAILY_LIMIT`), resetting at midnight Riyadh time;
  `429 daily_limit_reached` when hit. Without the binding only the
  in-memory 20/min per-IP limit applies (as before).
- **No internals in responses.** Task metadata such as
  `toolsAvailable`, step budgets, persistence and loop-guard counters
  is stripped from everything sent to the client (`DEBUG_TASKS=1`
  restores it).
- **File links.** Once `FILE_SIGNING_SECRET` is set, the key derived
  from `GEMINI_API_KEY` is neither used nor accepted.
- **Structured logs.** One JSON line per chat request (`evt:"chat"`,
  taskId, mode, provider, model, steps, tool names, latency_ms,
  status, outcome, error_code). No message text, memory, arguments,
  IPs or keys. `LOG_CHAT=0` turns it off.
- **Pinned models.** The app still sends `gemini-flash-lite-latest`,
  and the server calls the pinned `gemini-3.5-flash-lite`
  (`GEMINI_MODEL` overrides it; `GEMINI_MODEL_FLASH` overrides
  `gemini-2.5-flash`).
- **V4 endpoints.** `/api/tasks` and `/api/memories` follow the same
  flags: `STRICT_ORIGIN`, `REQUIRE_SESSION` (the app retries once with
  a fresh session on `401 session_required`), and with `RATE_LIMIT`
  creating, resuming or approving a background task counts as one
  daily request. `/api/tasks` hides worker leases, idempotency keys and
  raw step errors unless `DEBUG_TASKS=1`. Each request writes one JSON
  log line (`evt:"tasks"`/`"memories"`, method, action, status,
  latency, error code; never the guestId, memory text, prompts or
  results). See `functions/_security/gate.js`.
- **CI.** `.github/workflows/ci.yml` runs `npm run check` and
  `npm test` on Node 20 and 22 for every push and PR.
- **Not added: root `wrangler.toml`.** When a Pages project has one, it
  replaces the dashboard settings (variables and bindings) on the next
  deploy, so adding it could silently drop production config. Add it
  only after copying every dashboard variable and binding into it.

### Owner setup steps

Nothing changes for users when this PR is merged: every feature below stays off until you do its step. Cloudflare Pages only reads new variables and bindings on a **new deployment**, so after each step go to **Workers & Pages → alwakil → Deployments**, open the latest Production deployment's **⋯ menu → Retry deployment**, then test the app in a private/incognito window. To undo any step, delete the variable (or binding) and retry the deployment again.

Where variables live: **Cloudflare dashboard → Workers & Pages → alwakil → Settings → Variables and Secrets → Production → Add**. Choose **Secret** for anything marked (secret), **Text** for the rest.

- [ ] **1. Signing secrets (do this first).** Make two different random values (at least 32 characters each, e.g. from a password manager, or `openssl rand -hex 32`). Add `SESSION_SECRET` (secret) and `FILE_SIGNING_SECRET` (secret). Retry the deployment. Note: once `FILE_SIGNING_SECRET` is set, file-download links created in the last 7 days with the old Gemini-derived key stop working (new files work normally).
- [ ] **2. Turnstile (bot check).** Cloudflare dashboard → **Turnstile → Add widget**. Name it "Fteen", add hostname `alwakil.pages.dev` (and your custom domain if you have one), widget mode **Managed**, then **Create**. Copy the **Site Key** and **Secret Key**. In Pages variables add `TURNSTILE_SITE_KEY` (text) and `TURNSTILE_SECRET_KEY` (secret). Retry the deployment.
- [ ] **2b. Background-task token (do this before steps 3 and 4).** The V4 `fateen-tasks` worker calls `/api/chat` server-to-server with no `Origin` and no cookie, so steps 3 and 4 would block it. Make a random value (`openssl rand -hex 32`), add it in Pages as `FATEEN_BACKGROUND_TOKEN` (secret), and on the worker run `cd tasks-worker && npx wrangler secret put FATEEN_BACKGROUND_TOKEN` with the same value. Retry the deployment. Calls carrying that bearer token skip the missing-Origin rule, the session requirement and the daily quota (a task already counted once when it was created).
- [ ] **3. Require a guest session.** Add `REQUIRE_SESSION` = `1` (text). Retry the deployment. Open the app in a private window and send a message: it should work (you may briefly see the Cloudflare check). From now on `curl` without a cookie gets `401 session_required`. Only do this after steps 1 and 2; if `SESSION_SECRET` is missing, chat answers `503` (fails closed).
- [ ] **4. Strict origin.** Add `STRICT_ORIGIN` = `1` (text). Retry the deployment. Requests with no `Origin` header (scripts, curl) are refused; browsers are unaffected.
- [ ] **5. Daily quota (KV).** Dashboard → **Storage & Databases → KV → Create namespace**, name it `fateen-rate-limit`. Then **Workers & Pages → alwakil → Settings → Bindings → Add → KV namespace**: variable name `RATE_LIMIT`, namespace `fateen-rate-limit`, Save. Optional: `DAILY_LIMIT` (default 50 per session per day) and `DAILY_IP_LIMIT` (default 200 per IP per day). Retry the deployment. Heads-up: free KV allows 1,000 writes/day and each chat message uses 1–2, so above ~500 messages/day the quota quietly stops counting (chat keeps working). Move to Workers Paid ($5/month) when traffic grows.
- [ ] **6. WAF rate-limit rule on `/api/*`.** This only works on a **custom domain** that is on your Cloudflare account (WAF rules cannot be added to `*.pages.dev`). Add the domain under **alwakil → Custom domains**, then on that domain: **Security → Security rules → Create rule → Rate limiting rule**. Name "API burst"; **If incoming requests match**: URI Path *starts with* `/api/`; **With the same characteristics**: IP; **When rate exceeds**: 10 requests per 10 seconds (the Free plan allows only a 10-second period); **Then**: Block for 10 seconds; Deploy. While the app is still reachable on `alwakil.pages.dev`, attackers can bypass this rule there, so steps 2–5 are the protection that covers both.
- [ ] **7. Logs.** Every chat request now writes one JSON line (task id, provider, model, steps, tool names, latency, outcome, error code; never message text or keys). Cloudflare **Pages does not offer "Workers Logs" (stored logs)**; it only has live logs: **alwakil → Deployments → View details → Functions → Begin log stream**, or `npx wrangler pages deployment tail --project-name alwakil`. Stored, searchable logs need moving the app to Cloudflare Workers (a later phase). Set `LOG_CHAT` = `0` to switch the lines off.
- [ ] **8. Gemini on a paid project with a budget alert.** In Google AI Studio (aistudio.google.com → API keys) note which Google Cloud project your key belongs to, then **Set up billing** for that project (or create a new key in a project with billing). On the paid tier Google does not use your users' prompts to improve its products (it does on the free tier). Then Google Cloud Console → **Billing → Budgets & alerts → Create budget**: scope = that project, amount e.g. $10/month, alerts at 50%, 90% and 100%, email to you. A budget only warns, it does not stop spending; to hard-cap, also lower the per-minute/per-day request quotas under **APIs & Services → Generative Language API → Quotas**. Put the new key in `GEMINI_API_KEY` (secret) and retry the deployment.
- [ ] **9. Browser worker file.** `browser-worker/src/index.js` was missing from the repo; this PR adds a reconstructed one. Before you next redeploy the browser Worker, compare it with the live code (dashboard → **Workers & Pages → fateen-browser → Edit code**) and replace it with the real file if they differ.
- [ ] **Optional:** `GEMINI_MODEL` (default `gemini-3.5-flash-lite`) and `GEMINI_MODEL_FLASH` (default `gemini-2.5-flash`) change the pinned models without a code change. `DEBUG_TASKS` = `1` shows internal task details in responses (for debugging only; leave it off in production).


## Agent run outcome (reliability pass, 2026-12-25)

Every agent run (`runAgent`, `functions/_agent/orchestrator.js`) now ends
with one public stop reason, exported as `STOP_REASONS` from
`functions/_agent/outcome.js`:

| `stopReason` | Meaning |
|---|---|
| `completed` | The model finished the task normally. |
| `partial_budget` | Stopped on a limit (steps, tool calls, token/cost cap, time, a loop with no progress, an answer still cut off after continuation). The answer is built from what was gathered. |
| `partial_quota` | The model provider ran out of quota / was unavailable mid-task; the answer was finished from what was gathered (text fallback or deterministic summary). |
| `error` | The run threw; set on the thrown error (`err.stopReason`, `err.outcome`). |

The result object carries `result.stopReason` and `result.outcome`
(`{ stopReason, detail, partial }`, `detail` = internal cause such as
`exhausted`, `stalled`, `timeout`, `quota`, `provider_fallback`,
`empty_final`, `max_tokens`); `task.outcome` holds the same, and the
`done` task event carries `stopReason` + `partial`. Gathered tool
results are never discarded in a foreground run: an empty forced final
is retried once, then answered from the tool digest (text fallback
provider) or a deterministic summary of the recorded sources. Gemini
`finishReason` is read: `MAX_TOKENS` answers are continued,
`MALFORMED_FUNCTION_CALL` gets one corrective retry. Failed tool calls
no longer count as progress, so two rounds where nothing worked end
tool use early with a partial answer.

Mid-task provider failures (429/5xx/timeouts) are recovered inside the
run before any fallback: a transient 5xx is retried once, a quota error
whose `retry-after` fits the remaining time is waited out, then the
other Gemini free-rotation models are tried (thought signatures kept;
Google's `skip_thought_signature_validator` placeholder on unsigned
calls). Only then does the run fall back (pre-tool: second tool engine
/ chat; post-tool: text fallback or partial answer). `task.recovery`
records each wait/rotation.

The second tool engine (Groq/OpenRouter, used when Gemini fails before
any tool ran) now answers unparseable tool arguments with an
`invalid_args` error instead of running the tool with `{}`, forces a
final answer instead of throwing when over the tool budget, guards
identical repeats and stalls, and reports tools it ran (so a later
failure is never treated as "before any tool ran"). In background
runs it writes a per-invocation `manifest-alt:` marker before a
non-repeatable tool, so a worker retry never repeats that side effect.

## Agent Architecture V1 (audit, 2026-12-24)

What is actually wired in code today — no more, no less. (This section
describes the code in this folder; deploying it is a separate step,
see Deployment needs.)

### Live in V1

- **Orchestrator** (`functions/_agent/orchestrator.js`): Gemini
  function-calling loop, ≤6 model steps, ≤12 tool calls, 90s overall
  timeout (`ALWAKIL_AGENT_TIMEOUT_MS`), client-disconnect cancellation,
  one retry for retryable tool failures, tool errors reported back to
  the model instead of killing the task, one forced final answer
  (tools off) when the step budget runs out, and deterministic final
  verification (non-empty answer, budgets, artifact shape) emitted as
  a step. Verification is structural, not semantic fact-checking.
- **Tools** (`functions/_tools/`): schema-validated arguments,
  approval gate (only `read` / `artifact` levels auto-allowed), and an
  honest capability note in the system prompt built from the real
  registry. Enabled by default, each with a kill switch:
  - `web_search` — free, no key: DuckDuckGo HTML/Lite endpoints,
    Wikipedia (ar/en) fallback. Snippets only, cited by URL.
  - `fetch_page` — one public http/https page as extracted text,
    SSRF-guarded (private/local/metadata hosts and every redirect hop
    revalidated, ports 80/443 only, size/time capped).
  - `create_file` — md/txt/csv/json/html (≤100k chars); JSON
    parse-validated, CSV column counts checked, filename sanitised.
    The backend stores and verifies the file before claiming success
    (`functions/_tools/file-store.js`): R2 binding `FATEEN_FILES` or
    KV binding `FATEEN_FILES_KV` with read-back SHA-256 verification
    when bound, otherwise a signed, expiring (7-day) stateless
    download link `GET /api/files/<id>?t=<token>` (HMAC key from
    `FILE_SIGNING_SECRET`, else derived from `GEMINI_API_KEY` with
    domain separation; set the dedicated secret in production).
    The tool result returned to Gemini carries the verified file id,
    SHA-256, storage mode and download URL (never the body); the
    endpoint re-verifies signature/expiry/id/integrity and serves
    the file as an attachment with sandboxed CSP. Signed links cap
    at 32k token chars — larger files need the R2 binding and fail
    honestly without it. HTML artifacts are
    download-only, never injected into the app origin.
  - `browser_open/inspect/click/type/scroll/screenshot/close`:
    real Playwright via a separate runtime — `browser-worker/`
    (Cloudflare Worker + Browser Run binding, free 10 browser-min/day;
    preferred) or `browser-service/` (Node/Docker) — declared to
    Gemini ONLY when `BROWSER_RUNTIME_URL` + `BROWSER_RUNTIME_TOKEN`
    are set (see browser-worker/README.md for deploy/activation).
    Isolated sessions, SSRF guards, consequential actions blocked
    pending approval.
  - Code execution (V3): `create_project`, `write_code`,
    `execute_code`, `read_execution_output`, `inspect_errors`,
    `run_tests`, `export_project` — Python / Node run in external
    sandboxes, never in Workers: **Wandbox primary**
    (wandbox.org/api/compile.json, free, no key;
    `cpython-3.12.16`, `nodejs-20.17.0`, multi-file via `codes[]`,
    25s client wall cap, stdin/output caps; CPU/memory enforced by
    its sandbox, no per-request knobs), **Judge0 CE fallback** on
    provider-level failure only (ce.judge0.com; optional
    `JUDGE0_BASE_URL`/`JUDGE0_API_KEY`; network disabled, 2s CPU /
    5s wall / 128MB / 30 processes). A real nonzero-exit result is
    never re-run on the other provider. Force one with
    `ALWAKIL_CODE_PROVIDER=wandbox|judge0`. Max 8 executions per
    task, project state per task, zip export artifact. HTML
    projects are browser artifacts, not server-executed. Neither
    public sandbox has an SLA/quota guarantee (Judge0 returned 502
    live) — failures are reported honestly, never as success.
    Kill switch: `ALWAKIL_CODE_EXECUTION=false`.
  - Disabled, never declared to the model, handlers refuse with 503:
    `execute_task`, `place_order`.
- **Prompt-injection guard**: search/fetch output is wrapped as
  untrusted data for the model and the system prompt forbids
  following instructions inside it. Tool results are size-capped;
  artifact bodies are not echoed back to the model.
- **Task visibility**: SSE `{task}` snapshots (accumulated steps /
  status / current tool) + `{artifact}` downloads in the frontend
  task card, with cancel via the existing stop control and on-device
  task history (localStorage, capped; oversized artifact bodies are
  download-in-session only). No card for ordinary no-tool answers.
- **Fallback semantics**: Gemini failure before any tool ran →
  plain Groq/OpenRouter (or honest JSON error); after a tool ran →
  no provider switch, in-band error with task state + artifacts.
  `"agent": false` forces plain chat; no Gemini key → plain chain.

### Audit findings / honest limits

- **No durable persistence.** Task state is isolate-local on the
  server plus localStorage on the device; artifacts exist only
  inline in the response and in local history. Clearing site data
  loses them; there is no cross-device task list, audit log, or
  server-side approval record.
- **No auth, quotas or real rate limiting yet** (see Limitations):
  anyone with the URL can spend Gemini quota and tool calls. Do not
  advertise the endpoint until edge rate limiting + auth/quotas land.
- **Search is unofficial.** DuckDuckGo HTML can change or block
  datacenter IPs at any time (that is what the Wikipedia fallback is
  for); results are snippets, not verified facts. A keyed search API
  is the reliable path (Phase 3).
- **Fetch is public-pages-only**: no JavaScript rendering, no login
  walls, no private URLs — by design (SSRF guard).
- **Tool calling is Gemini-only.** Groq/OpenRouter are plain-chat
  fallbacks; they never receive tool declarations.
- **Approvals do not exist yet**, so every side-effect tool stays
  disabled: a client-sent `{approved:true}` would be forgeable, so
  nothing satisfies the gate until server-issued, single-use,
  user+tool+args-bound approvals exist (needs auth + D1).
- **Step labels** in the task card are tool names plus short English
  phase labels ("Step 1", "Verify result"); card chrome is localised
  ar/en, step labels are not yet.
- **Costs**: each agent task can make up to 7 Gemini calls plus tool
  fetches; free-tier quota burns faster than plain chat. Watch usage
  before promoting agent mode.

### Phases

1. **V1 (this code)** — search / fetch / create_file, task card,
   artifact downloads, honest disabled adapters. Gate: `npm test` +
   `npm run check` green, smoke-tested live (plain chat, search,
   fetch, file download, `agent:false`, kill switches).
2. **Durable + accountable** — Supabase Auth (or equivalent) with
   server-verified identity; **D1** for task records, audit log and
   single-use approvals; **KV** for hot task state / rate-limit
   counters (never the approval source of truth); **R2** for artifact
   bodies behind signed/authenticated downloads; per-user quotas +
   Cloudflare Rate Limiting / Turnstile. Adapter interfaces and the
   planned schemas already live in `functions/_agent/storage.js`;
   bindings alone do nothing until the adapters are implemented and
   tested.
3. **Keyed search** — a real search API (account + server-side secret
   key; check pricing/terms first) as primary, DuckDuckGo/Wikipedia
   demoted to fallback; richer fetch (reader extraction) if needed.
4. **Browser + code, sandboxed** — a real browser service and an
   isolated code sandbox (no network/secrets, CPU/output caps),
   each behind per-action approval. Never drive the user's own
   logged-in browser without explicit, scoped consent.
5. **Execute / order / spend** — only after Phases 2–4: exact-action
   approval shown verbatim (price, address, recipient), hard spend
   caps, payment handling, full audit trail. Money never moves on
   model say-so.

### Deployment needs

Required for V1 agent mode: `GEMINI_API_KEY` as a Pages **secret**
(Production, and Preview if previews should work). Optional:
`GROQ_API_KEY` / `OPENROUTER_API_KEY` secrets for plain fallback, and
the `ALWAKIL_*` kill-switch / timeout vars above. No D1/KV/R2 binding,
browser service, code sandbox or search key is needed for V1 — and
adding those bindings early changes nothing until Phase 2–4 code
lands. Before advertising: Cloudflare Rate Limiting rules (and
ideally auth + quotas), provider-terms check, and a live smoke test
of search, fetch, file download and plain `agent:false` chat.
Frontend shell changes require a `VERSION` bump in `sw.js`.

## Local development

```bash
cd alwakil
cp /dev/null .dev.vars        # then edit: GEMINI_API_KEY=your-key-here
npx wrangler pages dev .      # serves frontend + Functions locally
```

`.dev.vars` is git-ignored. Test the endpoint:

```bash
curl -N http://localhost:8788/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"قل مرحباً بجملة واحدة"}]}'
```

Syntax-check all backend files and run the mock router tests
(no build step; plain ES modules, no network in tests):

```bash
npm run check
npm test
```

## Deploying to Cloudflare Pages

Option A — Git integration (recommended):

1. Push this folder to a GitHub repository.
2. Cloudflare dashboard → **Workers & Pages → Create → Pages →
   Connect to Git**, pick the repo.
3. Build settings: framework preset **None**, build command **empty**,
   build output directory **`.`** (the project root; `functions/` is
   picked up automatically). The frontend and `/api/chat` are served
   from the same origin.
4. **Settings → Environment variables** (or **Settings → Variables and
   Secrets**): add `GEMINI_API_KEY` as a **secret** for Production
   (and Preview if you want previews to work). Redeploy after adding it.
5. Every push to the production branch now deploys automatically.

Option B — Direct upload with Wrangler:

```bash
npx wrangler pages project create alwakil
npx wrangler pages secret put GEMINI_API_KEY --project-name alwakil
npx wrangler pages secret put GROQ_API_KEY --project-name alwakil        # optional fallback
npx wrangler pages secret put OPENROUTER_API_KEY --project-name alwakil  # optional fallback
npx wrangler pages deploy . --project-name alwakil
```

Notes:

- A custom domain can be attached later under the Pages project's
  **Custom domains** tab; the free `*.pages.dev` address works for the MVP.
- Keep the frontend on the **same origin** as `/api/chat` — the
  endpoint rejects cross-origin browser requests by design.
- Agent V1 needs no extra bindings (see Deployment needs under Agent
  Architecture V1); after deploying, smoke-test plain chat, a search
  question, a file request (download works) and `"agent": false`.

## ⚠️ Provider terms — read before charging users

- The Gemini API **free tier** is meant for development and evaluation.
  Before any commercial use (subscriptions, ads against the service,
  paid plans), check the current Gemini API / Google AI Studio terms:
  free-tier rate limits are low, data-use terms differ between the
  free and paid tiers (including whether submitted content may be used
  to improve Google's products), and commercial eligibility can change.
  Verify at ai.google.dev / Google's terms pages at launch time — do
  not rely on this README for the current rules.
- Moving to a paid tier (billing enabled on the Google Cloud project)
  raises limits and changes data-use terms; budget for per-token costs
  and pass them through the `usage` table below before setting prices.
- The same check applies to Claude/OpenAI when those adapters are
  enabled: each provider's terms govern resale/embedding in a product,
  acceptable use, and data retention.

## Supabase schema (accounts/sync — wired, dormant until configured)

Authoritative schema: `supabase/schema.sql`; owner steps:
`docs/accounts-supabase-setup.md` and `docs/google-connectors-setup.md`.
The historical sketch below is kept for reference only; do not run it
instead of the authoritative file:

```sql
create extension if not exists pgcrypto;

-- One row per authenticated user, mirroring auth.users.
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text,
  preferred_language text not null default 'ar',
  plan text not null default 'free' check (plan in ('free', 'pro')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  title text,
  model text not null default 'gemini-flash-lite-latest',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index conversations_user_updated_idx
  on public.conversations (user_id, updated_at desc);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null
    references public.conversations (id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  -- Attachment metadata only (name/mime/size/storage path);
  -- file bytes belong in Supabase Storage, not in Postgres.
  attachments jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index messages_conversation_created_idx
  on public.messages (conversation_id, created_at);

-- One row per model call, written by the backend (service role) for
-- quotas, cost accounting, and abuse detection.
create table public.usage (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles (id) on delete set null,
  conversation_id uuid references public.conversations (id) on delete set null,
  provider text not null default 'gemini',
  model text not null,
  input_tokens integer,
  output_tokens integer,
  -- Estimated provider cost in micro-USD, computed server-side from
  -- the provider's published per-token prices at call time.
  cost_micro_usd bigint,
  status text not null default 'ok' check (status in ('ok', 'error')),
  created_at timestamptz not null default now()
);
create index usage_user_created_idx on public.usage (user_id, created_at desc);

-- Keep updated_at honest.
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;
create trigger profiles_touch before update on public.profiles
  for each row execute function public.touch_updated_at();
create trigger conversations_touch before update on public.conversations
  for each row execute function public.touch_updated_at();

-- Auto-create a profile when a user signs up.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, new.raw_user_meta_data ->> 'display_name')
  on conflict (id) do nothing;
  return new;
end;
$$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Row Level Security: users see and modify only their own rows.
alter table public.profiles enable row level security;
alter table public.conversations enable row level security;
alter table public.messages enable row level security;
alter table public.usage enable row level security;

create policy "profiles: read own" on public.profiles
  for select using (auth.uid() = id);
create policy "profiles: update own" on public.profiles
  for update using (auth.uid() = id) with check (auth.uid() = id);

create policy "conversations: own rows" on public.conversations
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

create policy "messages: via own conversation" on public.messages
  for all using (
    exists (
      select 1 from public.conversations c
      where c.id = messages.conversation_id and c.user_id = auth.uid()
    )
  ) with check (
    exists (
      select 1 from public.conversations c
      where c.id = messages.conversation_id and c.user_id = auth.uid()
    )
  );

-- Usage is read-only for users; only the backend (service role, which
-- bypasses RLS) inserts rows. No insert/update/delete policies = denied.
create policy "usage: read own" on public.usage
  for select using (auth.uid() = user_id);
```

Integration rules when this is wired up:

- The **service-role key is a server secret** like `GEMINI_API_KEY`:
  Cloudflare secret only, never in frontend code. The anon key is the
  only Supabase key the browser may hold, and only because RLS is on.
- The backend must derive `user_id` from a verified Supabase JWT
  (validate signature/expiry server-side), never from a client-sent field.
- Record a `usage` row per model call (including errors) and enforce
  per-plan quotas from it before calling the provider.

## Limitations (current MVP)

- **Rate limiting is best-effort.** The in-memory per-IP limiter in
  `chat.js` (20 requests/minute) lives in a single Cloudflare isolate:
  it resets on recycle, is not shared across isolates/regions, and
  many-IP abuse bypasses it. Before public launch add Cloudflare Rate
  Limiting rules and/or auth + per-user quotas.
- **Guest-first auth.** Signed bound guest sessions + Turnstile +
  daily quotas protect the free service; email accounts are wired
  but dormant until Supabase is configured. A leaked guest id is
  still a device capability until accounts are live.
- **Persistence.** Memories/tasks/projects/schedules/notifications
  persist in KV; provider token accounting is aggregate health
  counters only, not billing truth.

## Roadmap

1. **Frontend** (same origin): Arabic-first RTL chat UI, streaming
   rendering, attachment picker, model switcher.
2. **Auth + persistence:** Supabase Auth, schema above, saved
   conversations, server-verified JWTs, per-user memory.
3. **Quotas & billing:** `usage`-based limits per plan, then
   subscriptions (provider terms check first — see warning above).
4. **More providers:** implement `claude.js` / `openai.js`, register
   them in `_providers/index.js`, add their keys as secrets. The API
   route and frontend contract do not change.
5. **Hardening:** Cloudflare Rate Limiting / Turnstile, abuse
   monitoring, structured logging (never log keys or message content
   by default).

### Tools registry (landed as Agent V1)

The registry described here in earlier drafts now exists —
`functions/_tools/index.js` with `{name, description, risk,
permission, inputSchema, isConfigured, validate, handler}` definitions,
schema validation and the approval gate before any handler runs, and
the capability note generated from the real registry so Fteen never
claims abilities it does not have (or denies ones it does). Still
outstanding from the original plan: per-user plan/permission checks,
the audit log (who, what tool, arguments hash, result status) and
`usage` accounting — all Phase 2 in Agent Architecture V1, since they
need auth + D1.


## Companion name + agent foundation

Only فطين is the brand/agent. A new user is asked inside the one main chat what to call them, then chooses a companion name from `COMPANION_NAME_OPTIONS` in `app.js` (placeholder مارس/لاري/جالي — owner replaces there only). Stored locally, changeable in Settings, returning users skip. The real-agent tools foundation has since landed as Agent Architecture V1 (above): `web_search` / `fetch_page` / `create_file` are wired server-side, while browser/code/execute/order remain honestly disabled until their phases land.

## V4 — Persistent memory & background tasks

- Storage: Cloudflare KV namespace `fateen-data` bound to Pages as `FATEEN_KV`
  (D1 provisioning was blocked by the API token scope, 401; KV is durable
  and survives reloads/restarts). Memories/tasks/checkpoints/artifacts in
  `functions/_db.js`; APIs `/api/memories`, `/api/tasks`.
- Background: Worker `fateen-tasks` (cron `*/1` + Queue `fateen-tasks-q`
  consumer/producer) executes one plan step per tick via `/api/chat`,
  checkpoints to KV, retries max 3 with backoff, lease + idempotency keys,
  cancel/pause/approval states. Queue path verified live; cron schedule
  registered (propagation not yet observed).
- Task center + memory sync in the existing UI; guestId is an
  unauthenticated device capability until real accounts land.

## V5 — Unified autonomous agent experience

- One persistent main conversation: simple chat requests answer directly;
  complex/long guest requests auto-create a background task
  (`functions/_agent/unified.js` heuristic + localized plan) linked to
  `conversationId:"main"`, enqueued on `fateen-tasks-q`, with progress,
  result and artifacts rendered inside the conversation and restored on
  reopen (cache + `/api/tasks` merge, 5s polling while nonterminal).
- Internal specialists (research/coding/browser/analysis/general,
  `functions/_agent/specialists.js`) route prompts; consequential actions
  (send/purchase/submit/delete/publish) start `awaiting_approval` and are
  not enqueued until the user approves in the conversation.
- Interrupt/clarify from chat: cancel/pause/resume/approve phrases and
  `توضيح:` / `clarify:` prefixes act on the active background task;
  clarifications are stored on the task and fed to worker step prompts.
- The task panel is demoted to optional history; nothing requires it.

## V5.1 security & reliability hardening

Production baseline reconciled 2026-12-24: deployed commit
`0382176d938902f0f87fc3babe01ee058f5f6caa` (PR #2 phase1-hardening,
201 tests) was synced into the workspace before changes; V5.1 builds on it.

- Approval: task creation rejects `approved` status/flags. Approval is a
  separate transition from `awaiting_approval`, bound by SHA-256 to task
  content + gated step, with nonce, 24h expiry, single-use consumption.
  Clarify/cancel/resume clears approval and re-gates. Consequential chat
  requests never fall through to foreground when approval storage is absent.
- Idempotency/concurrency: background chat dedupes `Idempotency-Key` in KV
  (running marker + stored completed response, 24h). Worker lease is honoured
  regardless of status, ticks overlap-guard in-isolate, Queue messages target
  one task key. KV has no CAS: cross-isolate duplicate execution is reduced,
  not mathematically eliminated; Durable Objects/D1 remain the strong fix.
- Identity/quota: signed guest session cookie (dedicated `SESSION_SECRET`
  preferred, domain-separated derivation otherwise; `SESSION_SECRET_PREVIOUS`
  accepted during rotation). Daily quota uses `RATE_LIMIT` or falls back to
  `FATEEN_KV`. Turnstile is env-gated (`TURNSTILE_SITE_KEY` +
  `TURNSTILE_SECRET_KEY`); active in production since 2026-12-24
  (session issuance without a token returns 403).
- Worker auth: when `FATEEN_BACKGROUND_TOKEN` is set on Pages, background
  chat without it is 401. Set the same secret on Pages and fateen-tasks
  Worker (single-secret method, never echo secret names in an env PATCH),
  then enable `REQUIRE_SESSION=1` and `STRICT_ORIGIN=1`.
- Queue vs Cron: Queue wakes the worker for the targeted task and chains
  pending steps; Cron every minute is recovery/backstop. Audit observed
  cron-paced steps, so immediate Queue delivery must be re-verified in prod
  after deploy before claiming it.

## Quality & trust layer
`functions/_agent/quality.js` records sources only from real tool outputs
(URL/title/retrieval date/extract). Search snippets are unverified leads;
only fetch_page/browser content counts as verified. Final research answers
carry sources, verification status and limitations; invented citations fail
the deterministic gate and the answer is labelled unverified. Artifacts get
content/format checks (HTML: doctype, UTF-8, RTL-when-Arabic, links, tables,
viewport/responsive CSS) — static checks only, no visual render in the Worker.
Background steps persist sources/verification on the task record.

## V5.1.1 final security closure

- Session enforcement: `REQUIRE_SESSION=1` gates `POST /api/chat`,
  `/api/tasks` and `/api/memories` (all methods). Public by design:
  `GET /api/config`, `POST /api/session` (issuance, throttled, Turnstile
  when configured), and `GET /api/files/[id]` (HMAC-signed bearer link,
  7-day expiry — not guest-bound). The background worker is exempt via
  `FATEEN_BACKGROUND_TOKEN`, never via a guest cookie.
- Bound guest identity: `/api/session` accepts the device `guestId` and
  signs it into the cookie (`gid`); storage routes and guest-scoped chat
  reject a cookie bound to another guest (`403 guest_mismatch`) and
  legacy unbound cookies (`401 session_required`, the app re-issues a
  bound cookie and retries once). Existing devices keep the same
  localStorage guestId and conversation, so tasks/memories carry over.
  Renewal preserves `sid`/`gid`; expiry is 7 days; rotation accepts
  `SESSION_SECRET_PREVIOUS` while issuing under `SESSION_SECRET`.
  Residual limit, honestly: first claim of a guestId is unauthenticated
  (that is what lets existing guests recover), so a leaked guestId can
  still be claimed by whoever presents it first with a fresh session.
  Binding stops using your own session to read another guest; it does
  not turn a guestId into an account. Real accounts remain the fix.
- Turnstile: code is ready and server-verified at session issuance
  (`TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET_KEY`), but it is NOT active
  in production: creating a widget via the API returned 403 (the
  Workers API token lacks Turnstile Edit) and no widget exists.
  `/api/config` honestly reports `turnstileSiteKey: null`. Owner path:
  dashboard Turnstile -> Add widget (Fteen, alwakil.pages.dev,
  Managed), then set both keys as single secrets and redeploy.
- KV concurrency, remaining races: KV is eventually consistent with no
  compare-and-swap. Two isolates can both read a task as claimable
  before either lease write is visible; whole-record checkpoint writes
  can overwrite a concurrent cancel/pause/clarify; quota counters are
  read-modify-write and can overshoot under burst; the idempotency
  running-marker has the same check-then-put window. Leases, overlap
  guards, targeted queue messages and idempotency keys make duplicate
  execution unlikely and detectable, not mathematically impossible.
  Decision: current volume (single-digit users, free tier) does not
  justify Durable Objects (paid-plan coordination) or D1 migration yet;
  revisit when concurrent tasks per minute or paying users make a
  duplicate step cost more than the migration, or before any
  send/purchase tool ships.
- Test count reconciliation: V5.1 reported 205/205; the quality layer
  then added `tests/quality.test.mjs` (4 tests) = 209/209. No tests
  were removed or renamed; V5.1.1 adds 2 bound-session/rotation tests
  = 211/211. All are unit/mock tests; production evidence is reported
  separately and never inferred from mocks.

## Phase A Steps 1–2 (background idempotency + trusted ProjectContext)

Step 1 (`functions/_security/idempotency.js`): background steps are
auth-first and scoped — worker token, then owner derived from the
stored task record (body `guestId` is only a lookup hint), step
binding, scoped completed-replay, and exact claimed-step verification
(running status/current step, stored = header = recomputed key, live
lease) before execution. Retryable outcomes are never cached as
completed; ambiguous outcomes become `recoverable_unknown` and are
never automatically re-executed. Foreground requests have no
cross-request deduplication and none is claimed.

Step 2 (`functions/_security/project-context.js`): a trusted
ProjectContext is constructed server-side only and threaded
`execute` → chat → `runAgent` opts → orchestrator → `executeTool`
`ctx.projectContext`. Background (only after Step 1's exact
verification, never on replay/refusal):
`{ownerId (task record), taskId, stepId, scopeKey (idempotency key),
mode:"background"}`. Foreground: `{ownerId, mode:"foreground"}` only
from a verified signed session's bound `gid`; unbound/forged/expired/
absent session means `null`. Request-body and model/tool arguments
cannot create or override it (body allowlist; tool schemas stay
`additionalProperties:false`), and it is kept out of task state,
events, logs, KV markers and client/model payloads. This step is
threading only: no project persistence, manifest, association load or
invocation ids yet, and in-memory `projectStore` behavior is
unchanged. Covered by `tests/idempotency.test.mjs` and
`tests/project-context.test.mjs` (mock/unit evidence, not production
deployment).


## Agent pillars batch (2026-12-24)

See `docs/agent-pillars-plan.md`. Implemented as one coherent batch:
server invocation IDs, prepare/execute separation, write-ahead manifest
(blobs first, SHA-256 verified, recoverability re-read before execution,
exact Gemini modelContent/functionResponse, final-answer seal), browser
unknown outcomes never auto-repeated for click/type, persistent KV project
store with operation state machine/counters/secret rejection/task-project
association, foreground scoped idempotency, quota fail-closed on KV error,
stronger browser consequential approval, honest UI promises, legal pages,
server-side guest delete and minimal feedback. KV remains best-effort (no
CAS); Durable Object/D1 atomicity is required before send/purchase tools.
Subscriptions, paid accounts and cosmetic menus remain later work.

## Core UI package (2026-12-24)

Pure logic in `core-ui.js` (unit-tested, no DOM/network), wired by
`app.js`; service worker shell (current `alwakil-shell-v44`) precaches it.

- **Smart start**: empty chat leads with «ماذا ننجز اليوم؟» /
  "What shall we get done today?", a time-of-day greeting (name only
  if the user gave one), and suggestions led by actually-loaded data
  — a task awaiting approval / paused / running, then a saved memory
  quoted verbatim — then time-of-day and generic starters. Nothing
  is invented when no task/memory is loaded.
- **Live task cards**: one clear display state (running, awaiting
  approval, partially completed, failed, completed, paused,
  cancelled) with step count, percent, and an accessible progress
  bar. Controls mirror the tasks API state machine exactly
  (`functions/_db.js`): approve only from `awaiting_approval`, pause,
  resume, clarify (inline form, 1000-char backend cap, draft survives
  polling), cancel — each only from statuses the backend accepts.
- **Artifact preview**: inline, inert preview for markdown (escaped
  renderer), code/text (escaped `<pre>`), and HTML as escaped source
  only — artifact HTML is never executed or iframed. Download stays
  one tap away; oversized/server-only files say so honestly.
- **Global search** (top-bar button, Ctrl/⌘+K): Arabic-aware folding
  (hamza/teh/definite-article), AND tokens, grouped results with
  `<mark>` highlights over the main conversation, artifacts, local
  task history, loaded server tasks, and local + server-loaded
  memories. Results navigate/highlight, open the task, expand the
  artifact preview, or download the file. Device-loaded data only.
- **Motion/theme**: subtle rise/highlight motion in both themes and
  directions; `prefers-reduced-motion` collapses all animation and
  transition app-wide. Full ar/en parity for every new string.
  Covered by `tests/core-ui.test.mjs`.


## Schedules, notifications, owner health (2026-12-24)

- **Schedules & reminders** (`functions/_schedules.js`,
  `functions/api/schedules.js`, `schedule-ui.js`): Muse-style
  sidebar section with an in-app notification inbox (unread badge),
  create form (reminder or agent task, once/daily/weekly/monthly with
  interval and weekdays), pause/resume/cancel. Timezone is an IANA
  preference, default `Asia/Riyadh`, editable in Settings and sent
  with chat so relative times resolve correctly; recurrence preserves
  wall-clock time across DST and monthly anchor days (Jan 31 -> Feb
  28/29 -> Mar 31). Storage is the existing `FATEEN_KV`
  (`schedule:{gid}:{id}`, `notification:{gid}:{id}`, 90-day
  notification TTL, 50 active schedules/user, secret-shaped text
  refused). Guest deletion removes schedules/notifications too.
- **Agent tools** `schedule_create` / `schedule_list` /
  `schedule_cancel`: explicit-request gate mirroring Google
  connectors — a trusted server-built context (bound guest owner +
  actions the user's own request approved) is required; model args
  cannot supply owner/approval. Schedule intent routes direct in
  `unified.js` instead of starting the future work immediately.
- **Execution**: due occurrences fire via the `fateen-tasks` worker
  cron (`processDueSchedules`, deterministic occurrence task/
  notification ids, max 25/tick) and via `run_due` when the app
  opens/polls each minute, so reminders still land on reopen if the
  worker deploy lags. Task completion/failure/approval emits an
  in-app notification from the worker.
- **Notifications honesty**: there is no Web Push subscription.
  In-app inbox always; browser `Notification` only with explicit
  permission while the app can run (open/reopened), service-worker
  `notificationclick` focuses the app. The UI, privacy and terms say
  plainly that closed-app push is not guaranteed yet.
- **Owner health** (`functions/_health.js`, `functions/api/health.js`):
  provider outcomes (ok/error/latency/last error code, no message
  text) recorded from the chat log into daily KV counters; summary
  scans tasks/schedules/feedback (capped 1000 each) plus config
  flags. Served only behind `OWNER_DASHBOARD_TOKEN` (secret, min 32
  chars); `GET /api/health` without a token is public liveness
  `{ok,service}` only, and with a token is dormant
  `503 owner_dashboard_not_configured` until the secret is set.
  Success outcomes are sampled 1-in-10 (scaled) to protect the free
  KV write quota; errors are recorded exactly.
  Settings → "Fteen health (owner)" renders it; the token is kept
  only in `sessionStorage`. `/api/config` reports
  `schedules:{enabled,defaultTimezone,push:false}` and
  `ownerDashboard` booleans, never secrets.
- Covered by `tests/schedules.test.mjs` (timezone/DST/recurrence,
  CRUD, idempotent due runs, explicit-request gate, bound-session
  API, worker due/completion notifications, owner-health auth).


## Subscriptions — نقاط فطين

Free: **30 points/day**. Pro: **6,000 points/month** (≈200/day
average, **400/day** fair-use cap) for **59 SAR / 16 USD per month**.
Costs: reply 1, search 2, file/code 3, browser 5, long task 10–20
(hard cap 20, charged once at creation). Points reserve before work,
settle to actual tool cost, and refund failures with no result; every
movement is ledgered. Free uses economical models; Pro heavy work
routes to paid Claude / Gemini Pro once the owner adds paid keys
(dormant until then). Checkout (Paddle global first; Moyasar/Tap for
Saudi/Gulf later; Lemon Squeezy dormant adapter) and webhooks are
built and mock-tested but **no real payment is taken** until the
owner completes provider/legal setup — see `docs/subscriptions.md`.
Free-provider limits/terms and the zero-spend router plan are audited in
`docs/free-model-apis.md` (checked 2026-12-25).

## Improvement plan (2026-12-25) — owner checklist

Each item below shipped as its own small PR. Anything that needs an
external key or account is **off by default**.

### 1. KV list-op budget
- Cause of the 25 Dec "KV daily operation limit exceeded" alert: the
  `fateen-tasks` cron ran two `kv.list()` scans (schedules + tasks)
  every minute = 2,880 list ops/day against the free 1,000/day cap.
  (`GET /api/tasks` itself reads the per-user index key, not `list()`.)
- The cron now sweeps tasks every **15 min** when the `TASK_QUEUE`
  binding exists (the queue drives every step; the sweep only
  recovers stragglers) and schedules every **10 min** = 240 lists/day.
  Without the queue binding tasks still sweep every minute.
  Override with `TASK_SWEEP_MINUTES` / `SCHEDULE_SWEEP_MINUTES` vars.
- The PWA polls `/api/tasks` with backoff (5 s → 30 s while nothing
  changes, fast again after any change/action) and not at all while
  the tab is hidden.
- Deploy: Cloudflare Workers Builds redeploys `fateen-tasks` from
  `main` automatically (confirmed on the merge commit).

### 2. Search providers
- `web_search` tries official APIs first when a key is set: **Tavily**
  (`TAVILY_API_KEY`), then **Brave Search** (`BRAVE_API_KEY`); each
  has an 8 s timeout and clean plain-text snippets. Any error, quota
  or empty answer falls through to the existing DuckDuckGo → Wikipedia
  path. `SEARCH_PROVIDER=tavily|brave|duckduckgo` picks the first.
- **Owner action (optional):** add either key as a Pages secret.
  No key = unchanged free behaviour.

### 4. Security
- **Browser click/type:** consequential actions already need approval
  (element gate, `e905851`). To require approval for *every*
  click/type, set `FTEEN_TOOL_REQUIRE_APPROVAL=browser_click,browser_type`.
- **Public code sandboxes are now opt-in.** wandbox.org and
  ce.judge0.com are free third-party services, so code runs only with
  `CODE_SANDBOX_PUBLIC=1` (results then carry an Arabic/English
  disclosure) or a private `WANDBOX_BASE_URL` / `JUDGE0_BASE_URL`.
  Off = the agent tells the user running code is unavailable and
  nothing is sent. **Owner action:** set `CODE_SANDBOX_PUBLIC=1` if you
  accept the disclosure and want code execution back.
- **Server-side chat history** (`SERVER_HISTORY=1`, off by default):
  with a bound signed session, `/api/chat` keeps only the newest user
  message from the client and loads earlier turns from KV
  (`history:{gid}:{conversationId}`, 40 turns / 60k chars, 30-day TTL),
  so forged "assistant" turns never reach the model. Costs one KV
  write per reply (free plan: 1,000/day). Account deletion removes it.
- **HSTS** (`max-age=31536000; includeSubDomains`) on static assets
  and every API response, alongside the existing headers.

### 5. Quality
- **Saudi-dialect eval set** `evals/saudi-arabic.json` (42 cases:
  chat, research, coding, files, browser, analysis, approvals,
  schedules, long tasks, privacy). CI (`tests/evals-saudi.test.mjs`)
  checks routing properties offline and runs a sample through
  `/api/chat` with a mocked provider (Arabic, sanitized). 10 cases are
  marked `knownGap` — real misroutes found by the set (e.g. "جدول"
  read as a schedule, ID/card numbers not classified sensitive,
  restaurant booking not flagged consequential); fixing one makes the
  test ask you to drop its flag. Live run (spends quota):
  `EVAL_BASE_URL=https://alwakil.pages.dev EVAL_LIMIT=10 npm run eval:live`.
- **Logging:** the per-request JSON line now carries `tool_failures`
  (tool + error code), `tokens_in/out`, `tokens_estimated`, `cost_usd`
  (null unless rates are configured). Optional collector:
  `LOG_SINK_URL` (https) + `LOG_SINK_TOKEN`, `LOG_SINK_SAMPLE`;
  errors are never sampled out. Workers Logs/Logpush get the same line.
- **Model routing:** `AGENT_MODEL_COMPLEX` (e.g. `gemini-2.5-flash`)
  is used only for multi-step/tool/heavy requests; `AGENT_MODEL_SIMPLE`
  optionally for simple chat. Unset = gemini-3.5-flash-lite for all
  (unchanged); the paid Pro route still wins when it applies.

### 6. Memory view
- Settings → وكيلك والذاكرة already lists, edits, adds and deletes
  memories (with server sync). Fixed: it only fetched/showed the newest
  **50** while chat injects up to **200**, so older memories were
  invisible and survived "مسح الذاكرة". The view now loads and keeps the
  full server cap (`MEMORY_VIEW_LIMIT = 200`), and clearing asks for
  confirmation first (AR/EN).

## Agent reliability runtime (2026-12-25)

### Manifest KV write coalescing
Background agent steps keep a write-ahead manifest in `FATEEN_KV`
(`functions/_agent/manifest.js`). It used to `put` the same key on
every state change (round prepare, each tool "running", each result,
round done, final), milliseconds apart: Cloudflare KV allows one write
per second per key, so a background tool run failed on its 2nd put
with `manifest_unavailable`, and each round cost ~7 of the Free plan's
1,000 writes/day. Now (`FATEEN_MANIFEST_WRITE_MODE=coalesce`, default)
every commit still advances the revision in memory, but KV is written
only at durability points: before a never-repeat side effect runs
(browser_click/type/open, execute_code, writes/spends/unknown tools —
idempotency is unchanged), when a round completes, and at the final
seal. Writes are spaced ≥1 s apart and a rejected put is retried with
backoff. A 3-round, 6-tool run went from 20 puts to 4.

### Background task worker
- **Failed steps requeue with their backoff** (`tasks-worker`): a
  `retry_scheduled` step is sent back to `TASK_QUEUE` with
  `delaySeconds` = its `nextAttemptAt` (60 s, 120 s, … capped at 12 h)
  instead of waiting for the 15-min recovery sweep.
- **A user's cancel/pause can't be lost**: `PATCH /api/tasks`
  cancel/pause/resume also writes `task-control:{user}:{id}`, a key only
  the app writes. The worker re-reads it (KV `cacheTtl: 30`) before
  claiming and before checkpointing a step, and `GET /api/tasks`
  overlays it, so a worker write from a stale task copy cannot undo a
  cancel. (KV has no compare-and-swap; a single-writer key is the
  substitute until the Durable Object runtime.)
- **Partial steps are not "completed"**: `/api/chat` background replies
  now carry `stopReason` (`completed | partial_budget | partial_quota`)
  and `partial`. A partial step keeps its result, gets one automatic
  "continue" step (after a backoff for quota), is excluded from
  `completedSteps`, and a task whose gap never closes finishes with
  `partial: true`, `stopReason`, and a plain note in the result.
- **Final result**: a plan's `summary` step is the deliverable; older
  fixed plans drop the "understand/plan" talk and keep the real work in
  labelled sections instead of `join("\n\n")`.
