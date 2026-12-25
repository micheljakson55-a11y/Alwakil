-- Fteen account sync — run once in Supabase SQL editor.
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

-- Google connectors: one grant per service (Gmail/Calendar/Drive +
-- Workspace Docs/Sheets/Slides, dormant until the owner flag +
-- Google Cloud scopes/APIs are enabled). Refresh tokens
-- are AES-256-GCM ciphertext (server key); RLS on with NO policies
-- for anon/authenticated, so only service_role (server) can touch it.
create table if not exists public.fateen_google_connections (
  user_id uuid not null references auth.users(id) on delete cascade,
  service text not null check (service in
    ('gmail','calendar','drive','docs','sheets','slides')),
  google_sub text not null,
  google_email text not null default '',
  scopes text[] not null default '{}',
  refresh_token_ciphertext text not null,
  connected_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_error text,
  primary key (user_id, service)
);
-- Existing installs: widen the service check idempotently (the
-- create-table above is a no-op there). Constraint name is the
-- Postgres default for the inline check; drop/re-add is safe to
-- re-run and never touches stored grants.
alter table public.fateen_google_connections
  drop constraint if exists fateen_google_connections_service_check;
alter table public.fateen_google_connections
  add constraint fateen_google_connections_service_check
  check (service in ('gmail','calendar','drive','docs','sheets','slides'));
alter table public.fateen_google_connections enable row level security;
revoke all on public.fateen_google_connections from anon, authenticated;

-- Subscriptions / نقاط فطين (relational billing; server-only).
-- KV is the live store today; these tables + the row-lock RPC below
-- are the true-atomicity replacement to switch to before paid volume.
-- Owner: run this updated file once in the Supabase SQL editor.
create table if not exists public.fateen_subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  plan text not null default 'free' check (plan in ('free','pro')),
  status text not null default 'free',
  provider text,
  provider_subscription_id text,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  updated_at timestamptz not null default now()
);
create table if not exists public.fateen_points_balance (
  user_id uuid primary key references auth.users(id) on delete cascade,
  day date not null default current_date,
  day_used integer not null default 0 check (day_used >= 0),
  month text not null default to_char(current_date, 'YYYY-MM'),
  month_used integer not null default 0 check (month_used >= 0),
  version bigint not null default 0,
  updated_at timestamptz not null default now()
);
create table if not exists public.fateen_points_ledger (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  type text not null check (type in ('reserve','settle','refund','subscription')),
  points integer not null,
  category text,
  plan text,
  created_at timestamptz not null default now()
);
create index if not exists fateen_points_ledger_user_idx
  on public.fateen_points_ledger (user_id, created_at desc);
alter table public.fateen_subscriptions enable row level security;
alter table public.fateen_points_balance enable row level security;
alter table public.fateen_points_ledger enable row level security;
revoke all on public.fateen_subscriptions from anon, authenticated;
revoke all on public.fateen_points_balance from anon, authenticated;
revoke all on public.fateen_points_ledger from anon, authenticated;

-- Atomic reserve: row lock serializes writers; idempotent by ledger id.
create or replace function public.fateen_reserve_points(
  p_user uuid, p_charge_id text, p_points integer,
  p_period_limit integer, p_daily_cap integer, p_category text, p_plan text
) returns boolean
language plpgsql security definer set search_path = public as $$
declare b public.fateen_points_balance%rowtype;
begin
  if exists (select 1 from public.fateen_points_ledger
             where id = p_charge_id || ':reserve') then
    return true;
  end if;
  insert into public.fateen_points_balance (user_id) values (p_user)
    on conflict (user_id) do nothing;
  select * into b from public.fateen_points_balance
    where user_id = p_user for update;
  if b.day <> current_date then b.day := current_date; b.day_used := 0; end if;
  if b.month <> to_char(current_date, 'YYYY-MM') then
    b.month := to_char(current_date, 'YYYY-MM'); b.month_used := 0;
  end if;
  if (case when p_plan = 'pro' then b.month_used else b.day_used end)
       + p_points > p_period_limit then
    return false;
  end if;
  if b.day_used + p_points > p_daily_cap then return false; end if;
  update public.fateen_points_balance
     set day = b.day, month = b.month,
         day_used = b.day_used + p_points,
         month_used = b.month_used + p_points,
         version = version + 1, updated_at = now()
   where user_id = p_user;
  insert into public.fateen_points_ledger (id, user_id, type, points, category, plan)
  values (p_charge_id || ':reserve', p_user, 'reserve', -p_points, p_category, p_plan)
  on conflict (id) do nothing;
  return true;
end $$;
revoke all on function public.fateen_reserve_points(uuid,text,integer,integer,integer,text,text)
  from anon, authenticated;
