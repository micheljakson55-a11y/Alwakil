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
