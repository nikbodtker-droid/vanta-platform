-- ============================================================================
-- VANTA Skill Arena — 0004 Monetization: three-bucket wallet, VIP & affiliates
-- PostgreSQL 15+ / Supabase. Run after 0001 -> 0002 -> 0003.
--
-- NOTE: new ledger_type values are added here but only referenced at runtime by
-- the 0005 RPCs (a freshly added enum value cannot be used in the same tx).
-- ============================================================================

alter type public.ledger_type add value if not exists 'vip_subscription';
alter type public.ledger_type add value if not exists 'vip_cashback';
alter type public.ledger_type add value if not exists 'affiliate_commission';

do $$ begin
  create type public.payout_bucket as enum ('play_credits', 'available_cash');
exception when duplicate_object then null; end $$;

-- ----------------------------------------------------------------------------
-- Three-bucket wallet: play_credits_balance is non-withdrawable and spent first.
-- ----------------------------------------------------------------------------
alter table public.wallets
  add column if not exists play_credits_balance numeric(12, 2) not null default 0;

do $$ begin
  alter table public.wallets
    add constraint wallets_play_credits_non_negative check (play_credits_balance >= 0);
exception when duplicate_object then null; end $$;

-- Free-entry tournaments ($0) are allowed; paid entries keep the $500 cap.
alter table public.tournaments drop constraint if exists tournaments_entry_fee_check;
alter table public.tournaments
  add constraint tournaments_entry_fee_check check (entry_fee between 0 and 500);

-- Record the bucket split used to pay an entry so refunds restore it exactly.
alter table public.tournament_registrations
  add column if not exists spend_split jsonb not null default '{"play_credits":0,"cash":0}'::jsonb;
alter table public.tournament_registrations
  add column if not exists cashback_credited numeric(10, 2) not null default 0;

do $$ begin
  alter table public.tournament_registrations
    add constraint tournament_registrations_cashback_non_negative check (cashback_credited >= 0);
exception when duplicate_object then null; end $$;

alter table public.matches
  add column if not exists player_a_spend jsonb,
  add column if not exists player_b_spend jsonb,
  add column if not exists cashback_credited numeric(10, 2) not null default 0;

-- ----------------------------------------------------------------------------
-- monetization_settings (single row, id is always true) — Owner-editable
-- via the audited admin-monetization edge function.
-- ----------------------------------------------------------------------------
create table if not exists public.monetization_settings (
  id boolean primary key default true check (id),
  tier_name text not null default 'VIP Pass' check (char_length(tier_name) between 1 and 28),
  price_monthly numeric(6, 2) not null default 9.99 check (price_monthly between 0.99 and 199.99),
  vip_active boolean not null default true,
  cashback_pct numeric(5, 2) not null default 2.0 check (cashback_pct between 0 and 50),
  cashback_bucket public.payout_bucket not null default 'play_credits',
  vip_free_withdrawals_unlimited boolean not null default true,
  vip_free_withdrawals integer not null default 1 check (vip_free_withdrawals between 0 and 100),
  vip_affiliate_bucket public.payout_bucket not null default 'available_cash',
  standard_affiliate_bucket public.payout_bucket not null default 'play_credits',
  affiliate_unlock_h2h integer not null default 10 check (affiliate_unlock_h2h between 1 and 100),
  affiliate_unlock_tournaments integer not null default 1 check (affiliate_unlock_tournaments between 1 and 50),
  affiliate_commission_pct numeric(5, 2) not null default 2.0 check (affiliate_commission_pct between 0 and 10),
  perks jsonb not null default jsonb_build_array(
    jsonb_build_object('id', 'perk_badge', 'icon', 'crown', 'label', 'VIP Gold Profile Badge',
      'detail', 'Stand out in lobbies, match rooms and player cards with an animated gold VIP crest.', 'enabled', true),
    jsonb_build_object('id', 'perk_withdrawals', 'icon', 'banknote', 'label', 'Unlimited Free Standard Withdrawals',
      'detail', 'Withdraw to PayPal or Venmo as often as you like — no extra withdrawal fees, ever.', 'enabled', true),
    jsonb_build_object('id', 'perk_disputes', 'icon', 'shield', 'label', 'Priority Dispute Review',
      'detail', 'Disputed matches jump to the front of the support queue with senior review.', 'enabled', true),
    jsonb_build_object('id', 'perk_support', 'icon', 'headset', 'label', 'Priority Support Desk',
      'detail', 'Front-of-queue live chat and email support, 24/7.', 'enabled', false)
  ) check (jsonb_typeof(perks) = 'array' and jsonb_array_length(perks) <= 12),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id) on delete set null
);

insert into public.monetization_settings (id) values (true) on conflict (id) do nothing;

create trigger monetization_settings_updated_at
  before update on public.monetization_settings
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- vip_memberships — one row per player; status active => VIP perks apply.
-- Existing VIPs keep perks while the program is paused (vip_active = false);
-- pausing only blocks NEW subscriptions.
-- ----------------------------------------------------------------------------
create table if not exists public.vip_memberships (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  status text not null default 'inactive' check (status in ('inactive', 'active', 'cancelled')),
  plan_name text,
  price_monthly numeric(6, 2) check (price_monthly >= 0),
  started_at timestamptz,
  renews_at timestamptz,
  canceled_at timestamptz,
  cashback_earned numeric(12, 2) not null default 0 check (cashback_earned >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists vip_memberships_active_idx on public.vip_memberships (user_id) where status = 'active';

create trigger vip_memberships_updated_at
  before update on public.vip_memberships
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- Affiliate: account (referral code) -> referrals (referred friends) ->
-- affiliate_commissions (audit ledger of credited AND blocked events).
-- ----------------------------------------------------------------------------
create table if not exists public.affiliate_accounts (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  referral_code text not null unique check (referral_code ~ '^VANTA-[A-Z0-9]{4,10}$'),
  total_earned numeric(12, 2) not null default 0 check (total_earned >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger affiliate_accounts_updated_at
  before update on public.affiliate_accounts
  for each row execute function public.set_updated_at();

create table if not exists public.referrals (
  id uuid primary key default gen_random_uuid(),
  referrer_id uuid not null references public.profiles (id) on delete cascade,
  code text not null,
  friend_user_id uuid references public.profiles (id) on delete set null,
  friend_username text,
  signup_ip inet,
  signup_device_hash text,
  same_ip_flag boolean not null default false,
  paid_h2h_count integer not null default 0 check (paid_h2h_count >= 0),
  paid_tournament_count integer not null default 0 check (paid_tournament_count >= 0),
  commission_earned numeric(12, 2) not null default 0 check (commission_earned >= 0),
  created_at timestamptz not null default now(),
  constraint referrals_no_self check (friend_user_id is null or friend_user_id <> referrer_id)
);

create index if not exists referrals_referrer_idx on public.referrals (referrer_id, created_at desc);
create unique index if not exists referrals_friend_unique_idx
  on public.referrals (friend_user_id) where friend_user_id is not null;

create table if not exists public.affiliate_commissions (
  id uuid primary key default gen_random_uuid(),
  referrer_id uuid not null references public.profiles (id) on delete cascade,
  referral_id uuid references public.referrals (id) on delete set null,
  friend_user_id uuid references public.profiles (id) on delete set null,
  source text not null check (source in ('h2h', 'tournament')),
  reference text not null,
  base_amount numeric(12, 2) not null default 0 check (base_amount >= 0),
  commission_pct numeric(5, 2) not null default 2.0,
  amount numeric(12, 2) not null default 0 check (amount >= 0),
  bucket public.payout_bucket not null default 'play_credits',
  status text not null default 'credited' check (status in ('credited', 'blocked', 'reversed')),
  reason text,
  created_at timestamptz not null default now(),
  constraint affiliate_commissions_blocked_has_no_amount check (status <> 'blocked' or amount = 0)
);

create index if not exists affiliate_commissions_referrer_idx
  on public.affiliate_commissions (referrer_id, created_at desc);
create unique index if not exists affiliate_commissions_credited_unique_idx
  on public.affiliate_commissions (referral_id, source, reference)
  where status = 'credited';

-- ----------------------------------------------------------------------------
-- Provision a VIP membership row + affiliate code for every profile.
-- ----------------------------------------------------------------------------
create or replace function public.handle_new_profile_monetization()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text;
  v_attempt integer := 0;
begin
  insert into public.vip_memberships (user_id) values (new.id) on conflict (user_id) do nothing;
  loop
    v_attempt := v_attempt + 1;
    v_code := 'VANTA-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    begin
      insert into public.affiliate_accounts (user_id, referral_code) values (new.id, v_code);
      exit;
    exception when unique_violation then
      if v_attempt >= 5 then raise; end if;
    end;
  end loop;
  return new;
end;
$$;

drop trigger if exists on_profile_created_monetization on public.profiles;
create trigger on_profile_created_monetization
  after insert on public.profiles
  for each row execute function public.handle_new_profile_monetization();

-- Backfill rows for profiles that already existed before this migration.
insert into public.vip_memberships (user_id)
select id from public.profiles
on conflict (user_id) do nothing;

insert into public.affiliate_accounts (user_id, referral_code)
select id, 'VANTA-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6)) from public.profiles
on conflict do nothing;

-- ----------------------------------------------------------------------------
-- RLS: read-only for clients; every mutation goes through SECURITY DEFINER
-- RPCs (0005) or the Owner-only admin-monetization edge function.
-- ----------------------------------------------------------------------------
alter table public.monetization_settings enable row level security;
alter table public.vip_memberships enable row level security;
alter table public.affiliate_accounts enable row level security;
alter table public.referrals enable row level security;
alter table public.affiliate_commissions enable row level security;

create policy monetization_settings_read_all
  on public.monetization_settings for select to anon, authenticated
  using (true);
revoke insert, update, delete on public.monetization_settings from anon, authenticated;

create policy vip_memberships_select_own_or_treasury
  on public.vip_memberships for select to authenticated
  using (auth.uid() = user_id or public.has_permission('treasury.view'));
revoke insert, update, delete on public.vip_memberships from anon, authenticated;

create policy affiliate_accounts_select_own_or_treasury
  on public.affiliate_accounts for select to authenticated
  using (auth.uid() = user_id or public.has_permission('treasury.view'));
revoke insert, update, delete on public.affiliate_accounts from anon, authenticated;

create policy referrals_select_own_or_treasury
  on public.referrals for select to authenticated
  using (referrer_id = auth.uid() or public.has_permission('treasury.view'));
revoke insert, update, delete on public.referrals from anon, authenticated;

create policy affiliate_commissions_select_own_or_treasury
  on public.affiliate_commissions for select to authenticated
  using (referrer_id = auth.uid() or public.has_permission('treasury.view'));
revoke insert, update, delete on public.affiliate_commissions from anon, authenticated;

-- Table privileges: settings are public reference data, the rest is per-user.
grant select on public.monetization_settings to anon, authenticated;
grant select on public.vip_memberships, public.affiliate_accounts, public.referrals,
  public.affiliate_commissions to authenticated;
