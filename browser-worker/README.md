# Fteen browser runtime — Cloudflare Worker (Browser Run)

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

## Connect Fteen (Cloudflare Pages → alwakil → Settings → Variables)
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
- `POST /sessions {url, ownerId?}` → `{sessionId, session, url,title,text,elements,dom,fallback}`
- `ownerId` (server-side trusted owner only) binds the session: the
  token carries only its HMAC, later actions must present the same
  owner (`403 session_owner_mismatch` otherwise, session untouched)
- `POST /sessions/:id/inspect|click|type|scroll|screenshot|close`
- `GET /health`
- `GET /usage` → isolate-scoped `{activeSessions,trackedSessions,revokedSessions,totalExecutionMs,successfulOps,failedOps,rateLimitEvents,startedAt}`

## Lifecycle / recovery (V6)
Successes carry `session:{state,actions,maxActions,expiresAt,isolated,ownerBound}`.
Session errors carry `recovery:{action,sessionState,retryable}` —
`reopen` (expired/gone/closed), `reinspect` (element_not_found),
`wait` (busy/duplicate open), `close_and_reopen` (action limit),
`close_or_wait` (session limit), `none` (owner mismatch).
Close/action-limit revoke the session in this isolate (reuse →
`410 session_closed`); cross-isolate revocation still relies on
termination + token expiry. Action counts are monotonic per isolate:
replaying an older token cannot reset the limit, and a stale expired
token never kills a session a newer token already slid forward.
Inspect returns structured DOM (headings; element
role/name/autocomplete/form/visibility/rect; truncation counts) and
`fallback:{visualRecommended:true,nextTool:"browser_screenshot"}`
when the DOM is empty (canvas/JS shell) instead of pretending the
page was read. Screenshots carry `visual:{kind,mimeType,sizeBytes,viewport}`.
Password field values are never returned.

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
