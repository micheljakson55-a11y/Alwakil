# Fteen Google connectors — owner setup (free, read + manage)

Code is deployed and **dormant** until every item below exists. Guest use
and email accounts are unaffected. Each service (Gmail, Calendar, Drive)
is a separate Google consent and can be disconnected separately.
Fteen reads/manages a service **only** when the signed-in user
explicitly asks for that service in chat. Reads and reversible writes
(draft, new event/file, trash, labels) run directly on that request;
sending, permanent deletion, and editing existing content run only
after the user approves the background task (approval record verified
server-side for the gated step). Every write is verified by reading
the result back before success is reported.

## Scopes (least privilege for management)

| Service | Scope | Why |
|---|---|---|
| Gmail | `https://www.googleapis.com/auth/gmail.modify` | Read/compose/send/drafts/trash/labels, short of permanent message deletion (the broad full-mailbox scope is deliberately not requested; trash is the delete path, drafts delete permanently under modify). Restricted tier. |
| Calendar | `https://www.googleapis.com/auth/calendar.events.owned` | Events on calendars the user owns only — narrower than full calendar access. |
| Drive | `https://www.googleapis.com/auth/drive` | Full Drive is required to update/trash arbitrary existing files the user names; `drive.file` only covers app-created/picker files. Restricted tier — verification + CASA before public launch. Approval gates bound its use. |

**Upgrading existing read-only connections:** add the three scopes
above in Google Auth Platform → Data access, then each user taps
Reconnect in Fteen (status shows "upgrade to manage" until they do).
Old read-only grants keep reading; manage tools refuse until upgraded.
Never silently widen consent.

Plus `openid` + `email` to label the connected account. Read-only does
**not** avoid Google verification for Gmail/Drive: restricted scopes
need OAuth verification and, for server-side access, a CASA security
assessment before the general public can consent. Until then keep the
OAuth app in **Testing** with named test users only (refresh tokens in
Testing expire after about 7 days, so testers reconnect weekly). Do not
market connectors publicly before verification/assessment and a custom
domain with a public privacy policy.

## 1. Supabase first

Finish `docs/accounts-supabase-setup.md`, then run the updated
`supabase/schema.sql` again in the SQL Editor (it adds
`fateen_google_connections`: RLS on, no anon/authenticated policies,
refresh tokens stored only as AES-256-GCM ciphertext).

## 2. Google Cloud project (free)

1. console.cloud.google.com → create/select a project for Fteen.
2. APIs & Services → Library: enable **Gmail API**, **Google Calendar
   API**, and **Google Drive API**.
3. Google Auth Platform → Branding: app name `Fteen`, support email,
   homepage `https://alwakil.pages.dev`, privacy
   `https://alwakil.pages.dev/privacy.html`, terms
   `https://alwakil.pages.dev/terms.html`.
4. Audience: External, **Testing**; add yourself (and beta testers) as
   test users.
5. Data access: add only the five scopes in the table above
   (`openid`, `email`, and the three manage scopes).
6. Clients → Create client → **Web application**:
   - Authorized redirect URI (exact):
     `https://alwakil.pages.dev/api/connectors/google/callback`
   - No JavaScript origins are needed (OAuth starts server-side).
7. Copy the Client ID and Client secret. Never paste them in chat.

## 3. Cloudflare Pages secrets (one by one)

Pages → alwakil → Settings → Variables and secrets (Production), add
each **individually** (never PATCH env vars echoing existing secret
names — see AGENTS.md outage lesson):

Choose type **Secret**, not Text, for every value below (Text values
are readable by anyone with dashboard access; convert existing Text
variables — including Supabase service-role and provider keys — to
Secret, one at a time, then redeploy and live-test):

- `GOOGLE_OAUTH_CLIENT_ID` (Secret)
- `GOOGLE_OAUTH_CLIENT_SECRET` (Secret)
- `GOOGLE_CONNECTOR_ENCRYPTION_KEY` (Secret): 32 random bytes, base64.
  Generate it yourself, e.g. `openssl rand -base64 32`, and store a
  backup in your password manager. Losing/rotating it makes stored
  refresh tokens unreadable (users simply reconnect; no data loss).
- Optional `GOOGLE_OAUTH_REDIRECT_URI` only if the domain changes; it
  must exactly match the Google client redirect URI.

Also required (from accounts setup): `SUPABASE_URL`,
`SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and the `FATEEN_KV`
binding (OAuth state, single-use, 10-minute TTL).

Redeploy, then verify: `/api/config` shows
`connectors.google.enabled: true` (no client id/secret is exposed).

## 4. Test as a test user

1. Sign in to Fteen with email.
2. Ideas → Connect your world → Connect Gmail → Google consent
   (Testing warning is expected) → back to Ideas, "Connected ·
   manages with your approval".
3. Ask explicitly: "لخّص آخر رسائل بريدي في Gmail" /
   "أنشئ مسودة إيميل…" (direct) / "احذف المسودات غير اللازمة"
   (background task, approval before deletion) /
   "What is on my calendar this week?" / "Search my Drive files for …".
   Without explicitly naming the service, Fteen must not touch it.
4. Profile → Connected apps → Disconnect; confirm Google Account →
   Third-party access no longer lists that grant.
5. Repeat per service. Calendar/Drive/Gmail disconnect independently.

## Security notes

- Authorization-code flow with PKCE S256 + encrypted single-use state.
- Refresh tokens: AES-256-GCM, AAD-bound to Fteen user + service,
  service-role-only table. Access tokens are minted on demand, never
  stored, never sent to the browser/model/logs.
- Tool output (mail/events/files) is untrusted data for the model,
  capped, and may be retained in task/manifest records like other
  tool results; disconnecting revokes future reads, it does not erase
  answers already delivered in chat. Account deletion revokes and
  deletes all connector grants first.
- Google API quotas are free at beta scale; restricted-scope public
  launch is the real cost gate (verification + CASA), not API usage.
