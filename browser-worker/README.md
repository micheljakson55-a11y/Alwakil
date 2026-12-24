# Fateen browser runtime — Cloudflare Worker (Browser Run)

Same HTTP API as `browser-service/` (Node/Docker), but hosted as a
Cloudflare Worker using `@cloudflare/playwright` + the Browser Run
binding. This is the free path: **Workers Free includes 10
browser-minutes/day and 3 concurrent sessions** — enough to test;
idle sessions still consume minutes, so close sessions when done.

Sessions are real Browser Run sessions (`acquire` + `connect` per
action), so page/cookies survive across Worker requests. The
`sessionId` returned is an HMAC-signed token (expiry + action count
inside), because Workers keep no reliable in-memory state. Every
action response returns a fresh `sessionId` — always use the latest.

## Deploy (one time)
```bash
cd browser-worker
npm install
npx wrangler login
npx wrangler secret put BROWSER_RUNTIME_TOKEN   # paste a random secret:
                                                #   openssl rand -hex 32
npm run deploy
```
Note the deployed URL, e.g. `https://fateen-browser.<account>.workers.dev`.

## Connect Fateen (Cloudflare Pages → alwakil → Settings → Variables)
```
BROWSER_RUNTIME_URL=https://fateen-browser.<account>.workers.dev
BROWSER_RUNTIME_TOKEN=<same secret as above>
```
Redeploy Pages. `browser_*` tools appear automatically; remove the
vars to disable. Verify: `curl $BROWSER_RUNTIME_URL/health`.

## Local bundle check (no deploy)
```bash
npm run bundle   # wrangler deploy --dry-run, prints bundle size
```
`wrangler dev` needs `--remote` for the browser binding
(`npm run dev` already passes it) and a logged-in account.

## API (Bearer auth)
- `POST /sessions {url}` → `{sessionId,url,title,text,elements}`
- `POST /sessions/:id/inspect|click|type|scroll|screenshot|close`
- `GET /health`
- `GET /usage` → isolate-scoped `{activeSessions,totalExecutionMs,successfulOps,failedOps,rateLimitEvents,startedAt}`

## Safety
Isolated contexts (never user logins), SSRF URL validation on open
and after clicks plus a per-connection route guard, ports 80/443,
60s inactivity timeout (`SESSION_INACTIVITY_MS`, sliding on activity;
idle sessions close and stop burning quota), opportunistic cleanup of
expired sessions on every authed request, max 3 sessions / 40 actions,
quota errors return `browser_quota_exhausted` (never retried),
consequential clicks (submit/purchase/payment/account/delete) and
credential fields blocked pending a real approval flow. Page content
is untrusted. Residual risk: DNS rebinding cannot be resolved from a
Worker; Cloudflare's platform refuses private-address connections as
the backstop.
