-- ============================================================================
-- VANTA Skill Arena — 0001 Core schema
-- PostgreSQL 15+ / Supabase. Run in order: 0001 -> 0002 -> 0003.
-- ============================================================================

-- pgcrypto lives in the extensions schema on Supabase, so install it there and
-- add that schema to the search path while this migration creates defaults that
-- call gen_random_bytes().
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
set search_path = public, extensions;

-- ----------------------------------------------------------------------------
-- Enums
-- ----------------------------------------------------------------------------
create type public.app_role as enum ('player', 'support', 'hr', 'manager', 'owner');
create type public.staff_status as enum ('active', 'invited', 'suspended');
create type public.kyc_status as enum ('unverified', 'pending', 'verified', 'rejected');
create type public.match_status as enum (
  'open', 'ready_check', 'live', 'score_reported', 'disputed', 'completed', 'voided', 'cancelled'
);
create type public.withdrawal_status as enum (
  'pending_review', 'pending_owner_approval', 'approved', 'paid', 'rejected'
);
create type public.ledger_type as enum (
  'deposit_gocardless', 'ach_fee', 'entry_lock', 'prize_payout', 'platform_fee',
  'withdrawal_request', 'withdrawal_payout', 'refund', 'adjustment'
);
create type public.ledger_status as enum ('pending', 'posted', 'voided', 'rejected');
create type public.dispute_status as enum ('open', 'escalated', 'resolved', 'voided');
create type public.dispute_resolution as enum ('award_a', 'award_b', 'void_refund');
create type public.tournament_status as enum ('scheduled', 'live', 'completed', 'cancelled');
create type public.tournament_format as enum ('single_elimination', 'kill_race_leaderboard');
create type public.anti_cheat_type as enum (
  'stream_offline', 'deleted_vod', 'new_account', 'clip_created', 'clip_missing', 'duplicate_device'
);
create type public.anti_cheat_source as enum ('twitch_eventsub', 'helix_api', 'system');
create type public.ticket_status as enum ('open', 'resolved');

-- ----------------------------------------------------------------------------
-- Utility trigger: keep updated_at fresh
-- ----------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ============================================================================
-- profiles
-- ============================================================================
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null unique check (char_length(username) between 3 and 24),
  display_name text,
  role public.app_role not null default 'player',
  skill_rating integer not null default 1000 check (skill_rating >= 0),
  wins integer not null default 0 check (wins >= 0),
  losses integer not null default 0 check (losses >= 0),
  fair_play_score numeric(5, 2) not null default 100 check (fair_play_score between 0 and 100),
  kyc_status public.kyc_status not null default 'unverified',
  state_code char(2),
  twitch_user_id text,
  twitch_created_at timestamptz,
  linked_gamertags jsonb not null default '{}'::jsonb,
  -- staff roster fields (HR views / shifts / metrics)
  staff_status public.staff_status not null default 'active',
  shift text,
  tickets_resolved integer not null default 0,
  avg_resolution_mins integer not null default 0,
  last_active_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index profiles_role_idx on public.profiles (role) where role <> 'player';
create index profiles_twitch_idx on public.profiles (twitch_user_id) where twitch_user_id is not null;

create trigger profiles_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- wallets & ledger_transactions
-- ----------------------------------------------------------------------------
create table public.wallets (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  available_balance numeric(12, 2) not null default 0 check (available_balance >= 0),
  pending_ach_balance numeric(12, 2) not null default 0 check (pending_ach_balance >= 0),
  locked_escrow_balance numeric(12, 2) not null default 0 check (locked_escrow_balance >= 0),
  withdrawals_this_month integer not null default 0 check (withdrawals_this_month >= 0),
  withdrawal_month_key text not null default to_char(now(), 'YYYY-MM'),
  updated_at timestamptz not null default now()
);

create trigger wallets_updated_at
  before update on public.wallets
  for each row execute function public.set_updated_at();

create table public.ledger_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles (id) on delete set null,
  type public.ledger_type not null,
  amount numeric(12, 2) not null,
  status public.ledger_status not null default 'posted',
  reference text,
  title text,
  detail text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  posted_at timestamptz,
  constraint ledger_platform_entries_have_no_user check (
    type <> 'platform_fee' or user_id is null
  )
);

create index ledger_user_created_idx on public.ledger_transactions (user_id, created_at desc);
create index ledger_type_status_idx on public.ledger_transactions (type, status);
-- Idempotency for webhooks / retries (e.g. GoCardless payment id, Twitch event id).
create unique index ledger_reference_unique_idx
  on public.ledger_transactions (type, reference)
  where reference is not null;

-- Ledger rows are append-only. The only permitted mutation is a pending row
-- settling to posted/voided (amount, user, type, reference and metadata stay frozen).
create or replace function public.ledger_transactions_guard()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'ledger_transactions is append-only: DELETE is not allowed';
  end if;
  if tg_op = 'UPDATE' then
    if old.status = 'pending'
       and new.status in ('posted', 'voided')
       and new.amount = old.amount
       and new.user_id is not distinct from old.user_id
       and new.type = old.type
       and new.reference is not distinct from old.reference
       and new.metadata = old.metadata then
      new.posted_at = coalesce(new.posted_at, now());
      return new;
    end if;
    raise exception 'ledger_transactions is immutable: only pending -> posted/voided is allowed';
  end if;
  return new;
end;
$$;

create trigger ledger_transactions_immutable
  before update or delete on public.ledger_transactions
  for each row execute function public.ledger_transactions_guard();

-- ----------------------------------------------------------------------------
-- platform_settings (single-row table, id is always true)
-- ----------------------------------------------------------------------------
create table public.platform_settings (
  id boolean primary key default true check (id),
  h2h_fee_pct numeric(5, 2) not null default 10.0 check (h2h_fee_pct between 0 and 30),
  tournament_fee_pct numeric(5, 2) not null default 20.0 check (tournament_fee_pct between 0 and 40),
  ach_fee_pct numeric(5, 2) not null default 0.5 check (ach_fee_pct between 0 and 5),
  ach_fee_cap numeric(8, 2) not null default 5.00 check (ach_fee_cap between 0 and 50),
  min_deposit numeric(8, 2) not null default 10.00 check (min_deposit between 5 and 500),
  min_withdrawal numeric(8, 2) not null default 10.00 check (min_withdrawal between 5 and 500),
  free_monthly_withdrawals integer not null default 1 check (free_monthly_withdrawals between 0 and 10),
  extra_withdrawal_fee numeric(8, 2) not null default 1.50 check (extra_withdrawal_fee between 0 and 25),
  max_deposit numeric(10, 2) not null default 5000.00 check (max_deposit >= min_deposit and max_deposit <= 25000),
  high_dollar_payout_threshold numeric(10, 2) not null default 250.00 check (high_dollar_payout_threshold between 0 and 10000),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id) on delete set null
);

insert into public.platform_settings (id) values (true) on conflict (id) do nothing;

-- ============================================================================
-- games_config / h2h_formats / point_systems
-- ============================================================================
create table public.games_config (
  id text primary key default ('g_' || encode(gen_random_bytes(5), 'hex')),
  name text not null check (char_length(name) between 2 and 48),
  slug text not null unique,
  genre text not null default 'Arena',
  icon text,
  accent text not null default '#00f0ff' check (accent ~ '^#[0-9a-fA-F]{6}$'),
  cover_url text,
  platforms text[] not null default array['PC', 'Xbox', 'Crossplay']
    check (cardinality(platforms) > 0 and platforms <@ array['PC', 'PlayStation', 'Xbox', 'Crossplay']),
  gamertag_label text not null default 'Epic Games'
    check (gamertag_label in ('Activision ID', 'Epic Games', 'EA Account', 'PlayStation Network', 'Xbox Gamertag')),
  twitch_category_id text check (twitch_category_id is null or twitch_category_id ~ '^[0-9]{2,20}$'),
  is_active boolean not null default true,
  queue_base integer not null default 250 check (queue_base between 0 and 100000),
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger games_config_updated_at
  before update on public.games_config
  for each row execute function public.set_updated_at();

create table public.h2h_formats (
  id text primary key default ('f_' || encode(gen_random_bytes(5), 'hex')),
  game_id text not null references public.games_config (id) on delete cascade,
  name text not null check (char_length(name) between 3 and 40),
  team_size integer not null default 1 check (team_size between 1 and 5),
  score_type text not null default 'kill_race' check (score_type in ('kill_race', 'direct')),
  rules_markdown text,
  description text,
  tiebreaker text not null default 'Highest Damage'
    check (tiebreaker in ('Highest Damage', 'Rematch', 'Total Score', 'Replay Review', 'Best K/D', 'Sudden Death')),
  tiebreakers text[] not null default array['Highest Damage', 'Rematch', 'Total Score'],
  platform_fee_pct numeric(5, 2) not null default 10.0 check (platform_fee_pct between 0 and 30),
  entry_fee_tiers integer[] not null default array[5, 10, 25, 50, 100]
    check (cardinality(entry_fee_tiers) between 1 and 6),
  match_timer_mins integer not null default 120 check (match_timer_mins between 5 and 480),
  confirm_timer_mins integer not null default 30 check (confirm_timer_mins between 1 and 180),
  dispute_window_mins integer not null default 10 check (dispute_window_mins between 1 and 180),
  party_up_instructions text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (game_id, name)
);

-- Entry fee tiers must live in the $5–$500 range.
create or replace function public.validate_fee_tiers()
returns trigger
language plpgsql
as $$
declare
  tier integer;
begin
  foreach tier in array new.entry_fee_tiers loop
    if tier < 5 or tier > 500 then
      raise exception 'entry_fee_tiers must stay between $5 and $500 (got %)', tier;
    end if;
  end loop;
  return new;
end;
$$;

create trigger h2h_formats_validate_tiers
  before insert or update of entry_fee_tiers on public.h2h_formats
  for each row execute function public.validate_fee_tiers();

create trigger h2h_formats_updated_at
  before update on public.h2h_formats
  for each row execute function public.set_updated_at();

create table public.point_systems (
  id text primary key default ('ps_' || encode(gen_random_bytes(5), 'hex')),
  game_id text not null references public.games_config (id) on delete cascade,
  name text not null check (char_length(name) between 3 and 40),
  points_per_kill numeric(5, 2) not null default 1.0 check (points_per_kill between 0 and 10),
  kill_cap integer check (kill_cap is null or kill_cap between 1 and 100),
  best_of_games integer check (best_of_games is null or best_of_games between 1 and 20),
  window_minutes integer not null default 120 check (window_minutes between 5 and 720),
  placement_tiers jsonb not null default
    '[{"rankFrom":1,"rankTo":1,"points":15},{"rankFrom":2,"rankTo":2,"points":10},{"rankFrom":3,"rankTo":3,"points":7},{"rankFrom":4,"rankTo":5,"points":4},{"rankFrom":6,"rankTo":10,"points":2}]'::jsonb
    check (jsonb_typeof(placement_tiers) = 'array' and jsonb_array_length(placement_tiers) > 0),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (game_id, name)
);

create unique index point_systems_one_active_per_game_idx
  on public.point_systems (game_id) where is_active;

create trigger point_systems_updated_at
  before update on public.point_systems
  for each row execute function public.set_updated_at();

-- ============================================================================
-- tournaments & tournament_registrations & tournament_submissions
-- ============================================================================
create table public.tournaments (
  id text primary key default ('t_' || encode(gen_random_bytes(5), 'hex')),
  title text not null check (char_length(title) between 4 and 60),
  tagline text,
  description text,
  game_id text not null references public.games_config (id),
  format public.tournament_format not null default 'single_elimination',
  division text not null default 'Open Division' check (division in ('Open Division', 'Gold & Under', 'Silver & Under')),
  entry_fee numeric(10, 2) not null check (entry_fee between 1 and 500),
  capacity integer not null check (capacity between 4 and 256),
  prize_split jsonb not null default '[0.5, 0.3, 0.2]'::jsonb check (jsonb_typeof(prize_split) = 'array'),
  status public.tournament_status not null default 'scheduled',
  point_system_id text references public.point_systems (id) on delete set null,
  rules text[] not null default '{}',
  featured boolean not null default false,
  starts_at timestamptz not null,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index tournaments_status_starts_idx on public.tournaments (status, starts_at);

create trigger tournaments_updated_at
  before update on public.tournaments
  for each row execute function public.set_updated_at();

create table public.tournament_registrations (
  tournament_id text not null references public.tournaments (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  seed integer,
  checked_in boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (tournament_id, user_id)
);

create index tournament_registrations_user_idx on public.tournament_registrations (user_id);

create table public.tournament_submissions (
  id uuid primary key default gen_random_uuid(),
  tournament_id text not null references public.tournaments (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  kills integer not null check (kills between 0 and 99),
  placement integer not null check (placement between 1 and 100),
  calculated_points numeric(8, 2) not null default 0,
  video_id text not null check (video_id ~ '^[0-9]{6,32}$'),
  video_timestamp text not null default '00:00:00',
  breakdown jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index tournament_submissions_event_idx on public.tournament_submissions (tournament_id, user_id, created_at desc);

-- ============================================================================
-- matches
-- ============================================================================
create table public.matches (
  id uuid primary key default gen_random_uuid(),
  game_id text not null references public.games_config (id),
  format_id text references public.h2h_formats (id) on delete set null,
  format_name text not null default '1v1 Kill Race',
  status public.match_status not null default 'open',
  entry_fee numeric(10, 2) not null check (entry_fee between 5 and 500),
  platform_fee_pct numeric(5, 2) not null default 10.0 check (platform_fee_pct between 0 and 30),
  loser_payout numeric(10, 2),
  winner_payout numeric(10, 2),
  player_a uuid references public.profiles (id) on delete set null,
  player_b uuid references public.profiles (id) on delete set null,
  winner_id uuid references public.profiles (id) on delete set null,
  player_a_score integer check (player_a_score >= 0),
  player_b_score integer check (player_b_score >= 0),
  tiebreaker text not null default 'Highest Damage',
  room_code text,
  stream_ready_a boolean not null default false,
  stream_ready_b boolean not null default false,
  score_reported_by uuid references public.profiles (id) on delete set null,
  match_deadline timestamptz,
  confirmation_deadline timestamptz,
  dispute_window_mins integer not null default 10,
  payout_amount numeric(10, 2),
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint matches_distinct_players check (player_b is null or player_b <> player_a)
);

create index matches_status_idx on public.matches (status);
create index matches_player_a_idx on public.matches (player_a);
create index matches_player_b_idx on public.matches (player_b);

create trigger matches_updated_at
  before update on public.matches
  for each row execute function public.set_updated_at();

-- ============================================================================
-- disputes & anti_cheat_flags
-- ============================================================================
create table public.disputes (
  id uuid primary key default gen_random_uuid(),
  match_id uuid references public.matches (id) on delete set null,
  opened_by uuid references public.profiles (id) on delete set null,
  game_id text references public.games_config (id) on delete set null,
  format_name text,
  entry_fee numeric(10, 2) not null default 0,
  pot numeric(10, 2) not null default 0,
  player_a uuid references public.profiles (id) on delete set null,
  player_b uuid references public.profiles (id) on delete set null,
  status public.dispute_status not null default 'open',
  reason text not null,
  details text,
  vod_url text,
  vod_timestamp text,
  evidence_files jsonb not null default '[]'::jsonb check (jsonb_typeof(evidence_files) = 'array'),
  messages jsonb not null default '[]'::jsonb check (jsonb_typeof(messages) = 'array'),
  flagged_signals text[] not null default '{}',
  resolution public.dispute_resolution,
  resolution_note text,
  resolved_by uuid references public.profiles (id) on delete set null,
  resolved_at timestamptz,
  escalated_by uuid references public.profiles (id) on delete set null,
  escalated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint disputes_has_parties check (player_a is not null or player_b is not null or match_id is not null)
);

create index disputes_status_idx on public.disputes (status, created_at desc);
create index disputes_match_idx on public.disputes (match_id);
-- At most one live case per match, so settlement can never run twice for the same match.
create unique index disputes_one_active_per_match_idx
  on public.disputes (match_id)
  where match_id is not null and status in ('open', 'escalated');

create trigger disputes_updated_at
  before update on public.disputes
  for each row execute function public.set_updated_at();

create table public.anti_cheat_flags (
  id uuid primary key default gen_random_uuid(),
  type public.anti_cheat_type not null,
  user_id uuid references public.profiles (id) on delete set null,
  username text,
  match_id uuid references public.matches (id) on delete set null,
  dispute_id uuid references public.disputes (id) on delete set null,
  detail text not null,
  source public.anti_cheat_source not null default 'system',
  url text,
  twitch_event_id text,
  resolved boolean not null default false,
  resolved_by uuid references public.profiles (id) on delete set null,
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);

create index anti_cheat_flags_open_idx on public.anti_cheat_flags (resolved, created_at desc);
create unique index anti_cheat_flags_twitch_event_idx
  on public.anti_cheat_flags (twitch_event_id)
  where twitch_event_id is not null;

-- ============================================================================
-- withdrawals
-- ============================================================================
create table public.withdrawals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  method text not null check (method in ('paypal', 'venmo')),
  destination text not null,
  amount numeric(10, 2) not null check (amount > 0),
  fee numeric(8, 2) not null default 0 check (fee >= 0),
  net numeric(10, 2) not null check (net > 0),
  status public.withdrawal_status not null default 'pending_review',
  reviewed_by uuid references public.profiles (id) on delete set null,
  reviewed_at timestamptz,
  review_note text,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index withdrawals_status_idx on public.withdrawals (status, created_at desc);
create index withdrawals_user_idx on public.withdrawals (user_id, created_at desc);

create trigger withdrawals_updated_at
  before update on public.withdrawals
  for each row execute function public.set_updated_at();

-- ============================================================================
-- kyc_records / support_tickets / geo_blocks
-- ============================================================================
create table public.kyc_records (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles (id) on delete set null,
  username text not null,
  legal_name text not null,
  state_code char(2) not null,
  age integer not null check (age between 0 and 120),
  doc_type text not null,
  status public.kyc_status not null default 'pending',
  note text,
  reviewed_by uuid references public.profiles (id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index kyc_records_status_idx on public.kyc_records (status, created_at desc);

create trigger kyc_records_updated_at
  before update on public.kyc_records
  for each row execute function public.set_updated_at();

create table public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  player_id uuid references public.profiles (id) on delete set null,
  subject text not null,
  channel text not null default 'Email' check (channel in ('Live Chat', 'Email', 'Discord')),
  priority text not null default 'Normal' check (priority in ('Low', 'Normal', 'High')),
  status public.ticket_status not null default 'open',
  assignee_id uuid references public.profiles (id) on delete set null,
  resolution_note text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  updated_at timestamptz not null default now()
);

create index support_tickets_status_idx on public.support_tickets (status, created_at desc);

create trigger support_tickets_updated_at
  before update on public.support_tickets
  for each row execute function public.set_updated_at();

-- U.S. state geolocation compliance blocklist (sandbox list, replace with a licensed provider).
create table public.geo_block_rules (
  state_code char(2) primary key,
  state_name text not null,
  is_active boolean not null default true
);

insert into public.geo_block_rules (state_code, state_name) values
  ('HI', 'Hawaii'), ('ID', 'Idaho'), ('MT', 'Montana'), ('NV', 'Nevada'), ('WA', 'Washington')
on conflict (state_code) do nothing;

create table public.geo_blocks (
  state_code char(2) primary key,
  state_name text not null,
  attempts integer not null default 0 check (attempts >= 0),
  last_at timestamptz not null default now()
);

-- ============================================================================
-- staff_audit_logs — immutable, append-only
-- ============================================================================
create table public.staff_audit_logs (
  id bigint generated always as identity primary key,
  actor_id uuid references public.profiles (id) on delete set null,
  actor_name text,
  actor_role public.app_role not null,
  action_type text not null,
  target_table text not null,
  target_id text,
  summary text,
  reason text not null check (char_length(reason) >= 3),
  before_state jsonb,
  after_state jsonb,
  created_at timestamptz not null default now()
);

create index staff_audit_logs_created_idx on public.staff_audit_logs (created_at desc);
create index staff_audit_logs_actor_idx on public.staff_audit_logs (actor_id, created_at desc);
create index staff_audit_logs_target_idx on public.staff_audit_logs (target_table, target_id);

create or replace function public.staff_audit_logs_immutable()
returns trigger
language plpgsql
as $$
begin
  raise exception 'staff_audit_logs is immutable: % is not allowed', tg_op;
end;
$$;

create trigger staff_audit_logs_no_update_delete
  before update or delete on public.staff_audit_logs
  for each row execute function public.staff_audit_logs_immutable();

-- ============================================================================
-- Role & permission helpers (mirror of src/lib/rbac.ts)
-- ============================================================================
create or replace function public.current_app_role()
returns public.app_role
language sql
stable
security definer
set search_path = public
as $$
  select p.role
  from public.profiles p
  where p.id = auth.uid()
    and p.staff_status = 'active'
  limit 1;
$$;

create or replace function public.has_permission(perm text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select case p.role
      when 'owner' then true
      when 'manager' then perm in (
        'overview.view', 'analytics.view', 'tournaments.manage', 'payouts.review',
        'disputes.view', 'disputes.resolve', 'enforcement.manage', 'tickets.manage', 'audit.view'
      )
      when 'hr' then perm in (
        'overview.view', 'staff.manage', 'kyc.review', 'compliance.view', 'tickets.manage', 'audit.view'
      )
      when 'support' then perm in (
        'overview.view', 'disputes.view', 'disputes.resolve', 'disputes.escalate', 'tickets.manage'
      )
      else false
    end
    from public.profiles p
    where p.id = auth.uid()
      and p.staff_status = 'active'
  ), false);
$$;

revoke all on function public.current_app_role() from public;
revoke all on function public.has_permission(text) from public;
grant execute on function public.current_app_role() to authenticated, anon;
grant execute on function public.has_permission(text) to authenticated, anon;

-- ============================================================================
-- New-user provisioning: profile + wallet
-- ============================================================================
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  base_name text;
  final_name text;
  suffix integer := 0;
begin
  base_name := regexp_replace(
    coalesce(new.raw_user_meta_data ->> 'username', split_part(coalesce(new.email, 'player'), '@', 1), 'player'),
    '[^a-zA-Z0-9_]', '', 'g'
  );
  if char_length(base_name) < 3 then
    base_name := 'player' || substr(replace(new.id::text, '-', ''), 1, 6);
  end if;
  final_name := left(base_name, 24);
  while exists (select 1 from public.profiles where lower(username) = lower(final_name)) loop
    suffix := suffix + 1;
    final_name := left(base_name, 20) || suffix::text;
  end loop;

  insert into public.profiles (id, username, role)
  values (new.id, final_name, 'player');

  insert into public.wallets (user_id) values (new.id);
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Create a wallet whenever a profile is inserted outside auth signup (seeding, admin import).
create or replace function public.handle_new_profile_wallet()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.wallets (user_id) values (new.id) on conflict (user_id) do nothing;
  return new;
end;
$$;

create trigger on_profile_created_wallet
  after insert on public.profiles
  for each row execute function public.handle_new_profile_wallet();

-- ============================================================================
-- Generic audit trigger for staff-managed configuration tables.
-- Callers set: select set_config('app.audit_reason', '<why>', true);
-- before UPDATE/INSERT/DELETE; the RPCs / edge functions also write richer logs.
-- ============================================================================
create or replace function public.audit_config_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reason text := nullif(current_setting('app.audit_reason', true), '');
begin
  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    reason, before_state, after_state
  ) values (
    auth.uid(),
    (select username from public.profiles where id = auth.uid()),
    coalesce(public.current_app_role(), 'owner'),
    tg_table_name || '.' || lower(tg_op),
    tg_table_name,
    coalesce(new.id::text, old.id::text),
    coalesce(v_reason, 'configuration change'),
    case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end,
    case when tg_op in ('UPDATE', 'INSERT') then to_jsonb(new) end
  );
  return coalesce(new, old);
end;
$$;

-- NOTE: configuration tables are audited by the edge functions / RPCs that write them
-- (admin-games-config, admin-h2h-formats, admin-point-systems, admin-platform-settings)
-- so each action produces exactly one descriptive staff_audit_logs row. The helper
-- functions above remain available if you prefer DB-level triggers instead.

-- platform_settings has no `id` text column that the generic trigger expects.
create or replace function public.audit_platform_settings_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reason text := nullif(current_setting('app.audit_reason', true), '');
begin
  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    reason, before_state, after_state
  ) values (
    auth.uid(),
    (select username from public.profiles where id = auth.uid()),
    coalesce(public.current_app_role(), 'owner'),
    'platform_settings.update',
    'platform_settings',
    'global',
    coalesce(v_reason, 'configuration change'),
    to_jsonb(old),
    to_jsonb(new)
  );
  return new;
end;
$$;

-- ============================================================================
-- Dynamic tournament prize pool: entrants * entry_fee * (1 - fee_pct)
-- ============================================================================
create or replace function public.calc_tournament_prize_pool(p_tournament_id text)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select round(
    count(r.user_id)::numeric
      * t.entry_fee
      * (1 - coalesce((select s.tournament_fee_pct from public.platform_settings s where s.id), 20) / 100.0),
    2
  )
  from public.tournaments t
  left join public.tournament_registrations r on r.tournament_id = t.id
  where t.id = p_tournament_id
  group by t.entry_fee;
$$;

create or replace function public.calc_tournament_fee(p_tournament_id text)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select round(
    count(r.user_id)::numeric
      * t.entry_fee
      * (coalesce((select s.tournament_fee_pct from public.platform_settings s where s.id), 20) / 100.0),
    2
  )
  from public.tournaments t
  left join public.tournament_registrations r on r.tournament_id = t.id
  where t.id = p_tournament_id
  group by t.entry_fee;
$$;

create or replace view public.tournament_finance as
select
  t.id as tournament_id,
  t.title,
  t.status,
  t.entry_fee,
  t.capacity,
  count(r.user_id)::integer as entrants,
  round(count(r.user_id)::numeric * t.entry_fee, 2) as gross_entries,
  s.tournament_fee_pct as fee_pct,
  public.calc_tournament_fee(t.id) as platform_fee,
  public.calc_tournament_prize_pool(t.id) as prize_pool
from public.tournaments t
cross join public.platform_settings s
left join public.tournament_registrations r on r.tournament_id = t.id
where s.id
group by t.id, t.title, t.status, t.entry_fee, t.capacity, s.tournament_fee_pct;

grant execute on function public.calc_tournament_prize_pool(text) to authenticated, anon;
grant execute on function public.calc_tournament_fee(text) to authenticated, anon;
