-- ============================================================================
-- VANTA Skill Arena — 0006 Match rules, automated timers & 3-strike penalties
-- PostgreSQL 15+ / Supabase. Run after 0001 -> 0005.
--
-- NOTE: new enum values are added here and only referenced at runtime by the
-- 0007 RPCs / admin-match-rules edge function (a freshly added enum value
-- cannot be used in the same transaction).
-- ============================================================================

alter type public.match_status add value if not exists 'expired';
alter type public.ledger_type add value if not exists 'false_report_penalty';
alter type public.ledger_type add value if not exists 'ban_forfeiture';
alter type public.dispute_resolution add value if not exists 'award_a_penalize_b';
alter type public.dispute_resolution add value if not exists 'award_b_penalize_a';

-- ----------------------------------------------------------------------------
-- match_rules_settings (single row, id is always true) — Owner-editable via
-- the audited admin-match-rules edge function. Mirrors MatchRulesSettings in
-- src/types.ts and src/lib/penalties.ts.
-- ----------------------------------------------------------------------------
create table if not exists public.match_rules_settings (
  id boolean primary key default true check (id),
  no_show_timer_mins integer not null default 15 check (no_show_timer_mins between 1 and 60),
  match_expiration_mins integer not null default 120 check (match_expiration_mins between 5 and 720),
  score_confirm_mins integer not null default 30 check (score_confirm_mins between 1 and 180),
  dispute_evidence_mins integer not null default 10 check (dispute_evidence_mins between 1 and 120),
  max_no_show_strikes integer not null default 3 check (max_no_show_strikes between 1 and 10),
  -- 0 = Forfeit Both; 1–100 = % of the entry refunded on expiration (rest kept as fee).
  abandonment_refund_pct integer not null default 0 check (abandonment_refund_pct between 0 and 100),
  strike_tiers jsonb not null default jsonb_build_array(
    jsonb_build_object('id', 'strike_1', 'fineType', 'fixed', 'fineValue', 5, 'srDeduction', 25, 'action', 'warning'),
    jsonb_build_object('id', 'strike_2', 'fineType', 'fixed', 'fineValue', 25, 'srDeduction', 50, 'action', 'suspend_3d'),
    jsonb_build_object('id', 'strike_3', 'fineType', 'percent', 'fineValue', 100, 'srDeduction', 100, 'action', 'ban')
  ) check (jsonb_typeof(strike_tiers) = 'array' and jsonb_array_length(strike_tiers) between 1 and 10),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id) on delete set null
);

insert into public.match_rules_settings (id) values (true) on conflict (id) do nothing;

create trigger match_rules_settings_updated_at
  before update on public.match_rules_settings
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- profiles: account standing + strike counters
-- ----------------------------------------------------------------------------
alter table public.profiles
  add column if not exists account_status text not null default 'active',
  add column if not exists false_report_strikes integer not null default 0,
  add column if not exists no_show_strikes integer not null default 0,
  add column if not exists suspended_until timestamptz,
  add column if not exists banned_at timestamptz,
  add column if not exists no_show_cooldown_until timestamptz;

do $$ begin
  alter table public.profiles add constraint profiles_account_status_check
    check (account_status in ('active', 'suspended', 'banned'));
exception when duplicate_object then null; end $$;

do $$ begin
  alter table public.profiles add constraint profiles_strikes_non_negative
    check (false_report_strikes >= 0 and no_show_strikes >= 0);
exception when duplicate_object then null; end $$;

-- ----------------------------------------------------------------------------
-- strikes: immutable ledger of every No-Show Strike and false-report strike.
-- tier_index is 0-based; NULL for no-show strikes.
-- ----------------------------------------------------------------------------
create table if not exists public.strikes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  kind text not null check (kind in ('false_report', 'no_show')),
  tier_index integer check (tier_index is null or tier_index >= 0),
  tier_label text,
  fine_type text check (fine_type in ('fixed', 'percent')),
  fine_value numeric(12, 2),
  fine_charged numeric(12, 2) not null default 0 check (fine_charged >= 0),
  forfeited numeric(12, 2) not null default 0 check (forfeited >= 0),
  sr_deduction integer not null default 0 check (sr_deduction >= 0),
  action text not null default 'no_show' check (action in ('no_show', 'warning', 'suspend_24h', 'suspend_3d', 'suspend_7d', 'ban')),
  suspension_days integer check (suspension_days is null or suspension_days between 1 and 365),
  suspended_until timestamptz,
  banned boolean not null default false,
  blacklist jsonb,
  match_id uuid references public.matches (id) on delete set null,
  dispute_id uuid references public.disputes (id) on delete set null,
  tournament_id text references public.tournaments (id) on delete set null,
  reference text,
  reason text not null,
  issued_by uuid references public.profiles (id) on delete set null,
  issued_by_role public.app_role not null default 'manager',
  created_at timestamptz not null default now()
);

create index if not exists strikes_user_created_idx on public.strikes (user_id, created_at desc);
create index if not exists strikes_kind_user_idx on public.strikes (kind, user_id);
create unique index if not exists strikes_reference_unique_idx
  on public.strikes (kind, user_id, reference)
  where reference is not null;

-- ----------------------------------------------------------------------------
-- ban_blacklist: linked gamertags, Twitch ID & withdrawal handles of banned users
-- ----------------------------------------------------------------------------
create table if not exists public.ban_blacklist (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  gamertags text[] not null default '{}',
  twitch_id text,
  payout_handles text[] not null default '{}',
  strike_id uuid references public.strikes (id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists ban_blacklist_user_idx on public.ban_blacklist (user_id);
create index if not exists ban_blacklist_twitch_idx on public.ban_blacklist (twitch_id) where twitch_id is not null;

-- ----------------------------------------------------------------------------
-- matches: lobby check-in timer, mutual cancel, expiration & abandonment rule
-- ----------------------------------------------------------------------------
alter table public.matches
  add column if not exists check_in_deadline timestamptz,
  add column if not exists cancel_requested_by_a boolean not null default false,
  add column if not exists cancel_requested_by_b boolean not null default false,
  add column if not exists cancelled_at timestamptz,
  add column if not exists no_show_claim jsonb,
  add column if not exists expired_at timestamptz,
  add column if not exists abandonment_refund numeric(10, 2) not null default 0,
  add column if not exists abandonment_fee numeric(10, 2) not null default 0,
  add column if not exists sr_deduction integer not null default 0;

-- ----------------------------------------------------------------------------
-- tournament_submissions: staff "Disqualify Game (0 Pts)" / player DQ audit
-- ----------------------------------------------------------------------------
alter table public.tournament_submissions
  add column if not exists disqualified boolean not null default false,
  add column if not exists disqualified_at timestamptz,
  add column if not exists disqualified_by uuid references public.profiles (id) on delete set null,
  add column if not exists disqualify_reason text;

-- tournaments: cancellation policy snapshot (100% mass refund before start,
-- no refunds after start / no refunds for no-shows).
alter table public.tournaments
  add column if not exists cancelled_before_start boolean,
  add column if not exists cancellation_refund_pct integer;

-- ----------------------------------------------------------------------------
-- RLS: reference data is readable; every mutation goes through SECURITY
-- DEFINER RPCs (0007) or the Owner-only admin-match-rules edge function.
-- ----------------------------------------------------------------------------
alter table public.match_rules_settings enable row level security;
alter table public.strikes enable row level security;
alter table public.ban_blacklist enable row level security;

create policy match_rules_settings_read_all
  on public.match_rules_settings for select to anon, authenticated
  using (true);
revoke insert, update, delete on public.match_rules_settings from anon, authenticated;

create policy strikes_select_own_or_fair_play
  on public.strikes for select to authenticated
  using (user_id = auth.uid() or public.has_permission('disputes.resolve'));
revoke insert, update, delete on public.strikes from anon, authenticated;

create policy ban_blacklist_select_fair_play
  on public.ban_blacklist for select to authenticated
  using (public.has_permission('enforcement.manage'));
revoke insert, update, delete on public.ban_blacklist from anon, authenticated;

grant select on public.match_rules_settings to anon, authenticated;
grant select on public.strikes to authenticated;
grant select on public.ban_blacklist to authenticated;
