# Fteen browser runtime (Playwright) — fallback only

Primary runtime is Cloudflare Browser Run via `browser-worker/`. This Node service is a documented fallback with the same HTTP contract; do not run both as equals in production.

Separate Node service. NOT operational until deployed and connected —
the main app only declares `browser_*` tools to Gemini when
`BROWSER_RUNTIME_URL` + `BROWSER_RUNTIME_TOKEN` are set.

## Run locally
```bash
cd browser-service
npm install
npx playwright-core install chromium   # or set CHROMIUM_PATH
BROWSER_RUNTIME_TOKEN=$(openssl rand -hex 32) npm start   # :8787
curl localhost:8787/health
```

## Deploy (free/cheap options)
- **Docker host** (Fly.io / Render / Railway / a VPS): `docker build -t fateen-browser .`
  set `BROWSER_RUNTIME_TOKEN`. Free tiers sleep/scale-to-zero — first
  request will be slow; keep sessions short.
- **Cloudflare Browser Run** (formerly Browser Rendering): native
  Workers binding, free 10 browser-min/day, 3 concurrent; Workers
  Paid $5/mo includes 10 h/mo then $0.09/h. Cleanest long-term fit,
  but needs `@cloudflare/playwright` inside a Worker instead of this
  Node service — this service is the portable path.
- **Kernel**: $5/mo free credit, Playwright executes in its VM —
  strongest free external capacity.
- **Steel.dev**: $30 one-time credit (90 days) — good for testing.
- **Browserbase**: only ~1 free hour/mo; Developer $20/mo.

Recommendation: test with Steel/Kernel credit or a free Docker host;
move to Cloudflare Browser Run when usage justifies $5/mo.

## Connect Fteen (Cloudflare Pages secrets)
```
BROWSER_RUNTIME_URL=https://your-browser-service.example.com
BROWSER_RUNTIME_TOKEN=<same token as the service>
```
Redeploy. Tools appear automatically; remove the vars to disable.

## API (Bearer auth)
- `POST /sessions {url}` → `{sessionId,url,title,text,elements}`
- `POST /sessions/:id/inspect|click|type|scroll|screenshot|close`
- `GET /health`

## Safety
Isolated contexts (never user logins), SSRF/private-IP blocking incl.
DNS resolution + per-request route guard, ports 80/443, session TTL
5 min, max 3 sessions / 40 actions, consequential clicks
(submit/purchase/payment/account/delete) and credential fields
blocked pending a real approval flow. Page content is untrusted.
