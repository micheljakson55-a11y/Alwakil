-- Fateen account sync — run once in Supabase SQL editor.
-- One JSON state document per user; RLS: a user sees only own row.
create table if not exists public.fateen_sync (
  user_id uuid primary key references auth.users(id) on delete cascade,
  guest_id text,
  revision bigint not null default 0,
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  constraint fateen_sync_state_size check (pg_column_size(state) < 1000000)
);
alter table public.fateen_sync enable row level security;
drop policy if exists fateen_sync_own on public.fateen_sync;
create policy fateen_sync_own on public.fateen_sync
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Google connectors: one read-only grant per service. Refresh tokens
-- are AES-256-GCM ciphertext (server key); RLS on with NO policies
-- for anon/authenticated, so only service_role (server) can touch it.
create table if not exists public.fateen_google_connections (
  user_id uuid not null references auth.users(id) on delete cascade,
  service text not null check (service in ('gmail','calendar','drive')),
  google_sub text not null,
  google_email text not null default '',
  scopes text[] not null default '{}',
  refresh_token_ciphertext text not null,
  connected_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_error text,
  primary key (user_id, service)
);
alter table public.fateen_google_connections enable row level security;
revoke all on public.fateen_google_connections from anon, authenticated;
