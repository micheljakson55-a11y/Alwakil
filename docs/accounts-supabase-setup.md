# Fateen accounts — owner setup (one time, free)

Code is deployed and dormant until these exist. Guest use is unaffected.

1. supabase.com → New project: name `fateen`, free plan, region nearest
   (e.g. Frankfurt), set a strong database password (store it yourself).
2. SQL Editor → paste `supabase/schema.sql` → Run.
3. Authentication → Providers → Email: enable. Keep "Confirm email" on.
   Authentication → URL Configuration: Site URL `https://alwakil.pages.dev`,
   add redirect `https://alwakil.pages.dev/**`.
4. Project Settings → API: copy Project URL, anon/publishable key, and
   service_role/secret key.
5. Cloudflare Pages → alwakil → Settings → Variables and secrets
   (Production): add `SUPABASE_URL`, `SUPABASE_ANON_KEY`,
   `SUPABASE_SERVICE_ROLE_KEY` (secret). Add them one by one; never
   PATCH env vars echoing existing secret names (see AGENTS.md lesson).
6. Redeploy (Deployments → Retry, or push any commit), then test:
   open the site → profile → sign in with email → enter the code from
   the email → data syncs; sign in on a second device to verify.

Notes: free Supabase projects pause after ~1 week of inactivity and
built-in email is rate-limited (a few per hour) — fine for beta;
custom SMTP/domain comes with monetization. Google sign-in is a later
step (needs Google OAuth client), email works first.
