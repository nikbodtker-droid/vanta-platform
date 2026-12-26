-- ============================================================================
-- VANTA Skill Arena — 20261223000002_app_backend_schema.sql
-- Additive schema for the app-facing match + tournament backend.
--
-- Extends the hosted schema without dropping or renaming anything that the
-- existing admin tools / Edge Functions use.
--
-- NOTE: the enum value 'locked' is added here and only REFERENCED in the next
-- migration (20261223000003_app_backend_rpc.sql): PostgreSQL forbids using a
-- freshly added enum value inside the same transaction.
-- ============================================================================

alter type public.match_status add value if not exists 'locked';

-- ----------------------------------------------------------------------------
-- profiles: public player card fields + eligibility stats
-- ----------------------------------------------------------------------------
alter table public.profiles
  add column if not exists avatar_url text,
  add column if not exists account_level integer not null default 1,
  add column if not exists mmr_rating integer not null default 1000,
  add column if not exists twitch_username text,
  add column if not exists kick_username text,
  add column if not exists referred_by uuid references public.profiles (id) on delete set null;

alter table public.profiles drop constraint if exists profiles_account_level_check;
alter table public.profiles
  add constraint profiles_account_level_check check (account_level between 1 and 1000);

alter table public.profiles drop constraint if exists profiles_mmr_rating_check;
alter table public.profiles
  add constraint profiles_mmr_rating_check check (mmr_rating >= 0);

alter table public.profiles drop constraint if exists profiles_twitch_username_check;
alter table public.profiles
  add constraint profiles_twitch_username_check
  check (twitch_username is null or twitch_username ~ '^[A-Za-z0-9_]{2,30}$');

alter table public.profiles drop constraint if exists profiles_kick_username_check;
alter table public.profiles
  add constraint profiles_kick_username_check
  check (kick_username is null or kick_username ~ '^[A-Za-z0-9_]{2,30}$');

alter table public.profiles drop constraint if exists profiles_avatar_url_check;
alter table public.profiles
  add constraint profiles_avatar_url_check
  check (avatar_url is null or char_length(avatar_url) <= 500);

alter table public.profiles drop constraint if exists profiles_referred_by_not_self;
alter table public.profiles
  add constraint profiles_referred_by_not_self
  check (referred_by is null or referred_by <> id);

create index if not exists profiles_referred_by_idx
  on public.profiles (referred_by) where referred_by is not null;
create index if not exists profiles_mmr_idx on public.profiles (mmr_rating desc);

-- Players may edit only these non-financial columns (role, account_level,
-- mmr_rating, wins/losses, referred_by stay server-only).
grant update (display_name, avatar_url, twitch_username, kick_username) on public.profiles to authenticated;

-- Public player card view: keep the existing column order and append the new
-- public fields (role is exposed so StaffRole styling keeps working).
create or replace view public.public_profiles
with (security_barrier = true) as
select
  id,
  username,
  role,
  skill_rating,
  wins,
  losses,
  fair_play_score,
  created_at,
  avatar_url,
  account_level,
  mmr_rating
from public.profiles;

grant select on public.public_profiles to anon, authenticated;

-- ----------------------------------------------------------------------------
-- wallets: currency
-- ----------------------------------------------------------------------------
alter table public.wallets
  add column if not exists currency text not null default 'USD';

alter table public.wallets drop constraint if exists wallets_currency_check;
alter table public.wallets
  add constraint wallets_currency_check check (currency ~ '^[A-Z]{3}$');

-- ----------------------------------------------------------------------------
-- platform_settings: minimum account level / MMR required to enter matches
-- ----------------------------------------------------------------------------
alter table public.platform_settings
  add column if not exists min_match_account_level integer not null default 1,
  add column if not exists min_match_mmr integer not null default 0;

alter table public.platform_settings drop constraint if exists platform_settings_min_match_account_level_check;
alter table public.platform_settings
  add constraint platform_settings_min_match_account_level_check
  check (min_match_account_level between 0 and 1000);

alter table public.platform_settings drop constraint if exists platform_settings_min_match_mmr_check;
alter table public.platform_settings
  add constraint platform_settings_min_match_mmr_check
  check (min_match_mmr between 0 and 100000);

-- ----------------------------------------------------------------------------
-- matches: app-facing match columns (additive; existing columns untouched)
-- ----------------------------------------------------------------------------
alter table public.matches
  add column if not exists game_title text,
  add column if not exists format text not null default '1v1',
  add column if not exists prize_pool numeric(10, 2) not null default 0,
  add column if not exists teammate1_id uuid references public.profiles (id) on delete set null,
  add column if not exists teammate2_id uuid references public.profiles (id) on delete set null,
  add column if not exists twitch_stream_p1 text,
  add column if not exists twitch_stream_p2 text,
  add column if not exists rules_json jsonb not null default '{}'::jsonb,
  add column if not exists dispute_reason text,
  add column if not exists disputed_at timestamptz;

-- Read-only mirrors of the legacy player_a/player_b & score columns so the
-- requested player1/player2 field names always stay in sync.
alter table public.matches
  add column if not exists player1_id uuid generated always as (player_a) stored,
  add column if not exists player2_id uuid generated always as (player_b) stored,
  add column if not exists player1_score integer generated always as (player_a_score) stored,
  add column if not exists player2_score integer generated always as (player_b_score) stored;

alter table public.matches drop constraint if exists matches_format_check;
alter table public.matches
  add constraint matches_format_check check (format in ('1v1', '2v2', 'tournament'));

alter table public.matches drop constraint if exists matches_prize_pool_check;
alter table public.matches
  add constraint matches_prize_pool_check check (prize_pool >= 0);

alter table public.matches drop constraint if exists matches_game_title_check;
alter table public.matches
  add constraint matches_game_title_check
  check (game_title is null or char_length(game_title) <= 120);

alter table public.matches drop constraint if exists matches_twitch_stream_p1_check;
alter table public.matches
  add constraint matches_twitch_stream_p1_check
  check (twitch_stream_p1 is null or twitch_stream_p1 ~ '^[A-Za-z0-9_]{2,30}$');

alter table public.matches drop constraint if exists matches_twitch_stream_p2_check;
alter table public.matches
  add constraint matches_twitch_stream_p2_check
  check (twitch_stream_p2 is null or twitch_stream_p2 ~ '^[A-Za-z0-9_]{2,30}$');

alter table public.matches drop constraint if exists matches_rules_json_object_check;
alter table public.matches
  add constraint matches_rules_json_object_check check (jsonb_typeof(rules_json) = 'object');

alter table public.matches drop constraint if exists matches_teammates_not_captains_check;
alter table public.matches
  add constraint matches_teammates_not_captains_check
  check (
    (teammate1_id is null or (teammate1_id is distinct from player_a and teammate1_id is distinct from player_b))
    and (teammate2_id is null or (teammate2_id is distinct from player_a and teammate2_id is distinct from player_b))
    and (teammate1_id is null or teammate2_id is null or teammate1_id <> teammate2_id)
  );

create index if not exists matches_status_created_idx on public.matches (status, created_at desc);
create index if not exists matches_teammate1_idx on public.matches (teammate1_id) where teammate1_id is not null;
create index if not exists matches_teammate2_idx on public.matches (teammate2_id) where teammate2_id is not null;

-- Fill app defaults for every writer (RPCs and legacy staff tools alike).
create or replace function public.matches_app_defaults()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
begin
  if tg_op = 'INSERT' then
    if new.prize_pool is null or new.prize_pool = 0 then
      new.prize_pool := round(
        coalesce(new.entry_fee, 0) * 2 * (case when new.format = '2v2' then 2 else 1 end),
        2
      );
    end if;
  end if;

  if new.game_title is null or btrim(new.game_title) = '' then
    select g.name into v_name from public.games_config g where g.id = new.game_id;
    new.game_title := left(coalesce(v_name, new.game_id, 'Match'), 120);
  else
    new.game_title := left(new.game_title, 120);
  end if;

  if new.format_name is null or btrim(new.format_name) = '' then
    new.format_name := case when new.format = '2v2' then '2v2 Match' else '1v1 Match' end;
  end if;

  return new;
end;
$$;

drop trigger if exists matches_app_defaults on public.matches;
create trigger matches_app_defaults
  before insert or update on public.matches
  for each row execute function public.matches_app_defaults();

-- ----------------------------------------------------------------------------
-- match_messages: per-match chat (auto-locked for closed matches, append-only)
-- ----------------------------------------------------------------------------
create table if not exists public.match_messages (
  id uuid primary key default gen_random_uuid(),
  match_id uuid not null references public.matches (id) on delete cascade,
  sender_id uuid references public.profiles (id) on delete set null,
  sender_name text not null check (char_length(sender_name) between 1 and 40),
  sender_role text not null default 'player' check (sender_role in ('player', 'opponent', 'admin', 'system')),
  kind text not null default 'text' check (kind in ('text', 'system')),
  body text not null check (char_length(body) between 1 and 600),
  created_at timestamptz not null default now()
);

create index if not exists match_messages_match_created_idx
  on public.match_messages (match_id, created_at);

create or replace function public.match_messages_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status public.match_status;
begin
  if tg_op in ('UPDATE', 'DELETE') then
    raise exception 'match_messages is append-only: % is not allowed', tg_op;
  end if;

  select m.status into v_status from public.matches m where m.id = new.match_id;
  if v_status is null then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_status in ('completed', 'cancelled', 'voided', 'expired') then
    raise exception 'MATCH_CHAT_LOCKED: Chat is locked because the match is finished.';
  end if;
  return new;
end;
$$;

drop trigger if exists match_messages_guard on public.match_messages;
create trigger match_messages_guard
  before insert or update or delete on public.match_messages
  for each row execute function public.match_messages_guard();

alter table public.match_messages enable row level security;

drop policy if exists match_messages_select on public.match_messages;
create policy match_messages_select
  on public.match_messages for select to authenticated
  using (
    exists (
      select 1 from public.matches m
      where m.id = match_messages.match_id
        and (
          auth.uid() in (m.player_a, m.player_b, m.teammate1_id, m.teammate2_id)
          or public.has_permission('overview.view')
        )
    )
  );

revoke all on public.match_messages from anon, authenticated;
grant select on public.match_messages to authenticated;

-- ----------------------------------------------------------------------------
-- lobby_channels: per-game public lobby channels (synced from games_config)
-- ----------------------------------------------------------------------------
create table if not exists public.lobby_channels (
  game_id text primary key references public.games_config (id) on delete cascade,
  name text not null check (char_length(name) between 2 and 64),
  slug text not null check (char_length(slug) between 2 and 80),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists lobby_channels_active_idx on public.lobby_channels (is_active, name);
create unique index if not exists lobby_channels_slug_idx on public.lobby_channels (slug);

drop trigger if exists lobby_channels_updated_at on public.lobby_channels;
create trigger lobby_channels_updated_at
  before update on public.lobby_channels
  for each row execute function public.set_updated_at();

insert into public.lobby_channels (game_id, name, slug, is_active)
select g.id, g.name, g.slug, g.is_active
from public.games_config g
on conflict (game_id) do update set
  name = excluded.name,
  slug = excluded.slug,
  is_active = excluded.is_active;

create or replace function public.sync_lobby_channel_from_game()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.lobby_channels (game_id, name, slug, is_active)
  values (new.id, new.name, new.slug, new.is_active)
  on conflict (game_id) do update set
    name = excluded.name,
    slug = excluded.slug,
    is_active = excluded.is_active;
  return new;
end;
$$;

drop trigger if exists games_config_sync_lobby_channel on public.games_config;
create trigger games_config_sync_lobby_channel
  after insert or update of name, slug, is_active on public.games_config
  for each row execute function public.sync_lobby_channel_from_game();

alter table public.lobby_channels enable row level security;

drop policy if exists lobby_channels_read_active on public.lobby_channels;
create policy lobby_channels_read_active
  on public.lobby_channels for select to anon, authenticated
  using (is_active);

revoke all on public.lobby_channels from anon, authenticated;
grant select on public.lobby_channels to anon, authenticated;

-- Public lobby messages: a read-only projection over the existing moderated
-- public chat table (writes go through send_public_chat_message()).
create or replace view public.lobby_messages
with (security_barrier = true) as
select
  m.id,
  m.game_id,
  m.author_id,
  m.author_name,
  m.author_role,
  m.body,
  m.kind,
  m.created_at
from public.public_chat_messages m
join public.lobby_channels c on c.game_id = m.game_id and c.is_active = true
where m.moderation_status = 'visible'
  and m.kind in ('text', 'system');

revoke all on public.lobby_messages from anon, authenticated;
grant select on public.lobby_messages to anon, authenticated;

-- ----------------------------------------------------------------------------
-- tournaments: standings + max teams (bracket_size is the bracket capacity)
-- ----------------------------------------------------------------------------
alter table public.tournaments
  add column if not exists standings jsonb not null default '[]'::jsonb;

alter table public.tournaments drop constraint if exists tournaments_standings_array_check;
alter table public.tournaments
  add constraint tournaments_standings_array_check check (jsonb_typeof(standings) = 'array');

alter table public.tournaments
  add column if not exists max_teams integer generated always as (coalesce(bracket_size, capacity)) stored;

-- ----------------------------------------------------------------------------
-- tournament_entries: team entries with a two-partner spot lock
--   * base table is private (RLS on, no client grants)
--   * public.tournament_entries view exposes usernames (never spend/cents)
-- ----------------------------------------------------------------------------
create table if not exists public.tournament_entries_base (
  id uuid primary key default gen_random_uuid(),
  tournament_id text not null references public.tournaments (id) on delete cascade,
  captain_id uuid not null references public.profiles (id) on delete cascade,
  teammate_id uuid references public.profiles (id) on delete set null,
  teammate_username text,
  bracket_mode text not null default '1v1' check (bracket_mode in ('1v1', '2v2')),
  payment_mode text not null default 'captain_covers' check (payment_mode in ('captain_covers', 'split')),
  team_entry_fee numeric(10, 2) not null default 0 check (team_entry_fee >= 0),
  captain_paid boolean not null default false,
  teammate_paid boolean not null default false,
  spend jsonb not null default '{}'::jsonb check (jsonb_typeof(spend) = 'object'),
  status text not null default 'pending_partner'
    check (status in ('pending_partner', 'locked', 'declined', 'expired', 'cancelled')),
  spot_locked boolean not null default false,
  spot_number integer check (spot_number is null or spot_number >= 1),
  invite_status text not null default 'none'
    check (invite_status in ('none', 'pending', 'accepted', 'declined', 'cancelled', 'expired')),
  expires_at timestamptz,
  locked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint tournament_entries_spot_lock_consistency
    check (
      (status = 'locked' and spot_locked = true and spot_number is not null)
      or (status <> 'locked' and spot_locked = false)
    ),
  constraint tournament_entries_duo_consistency
    check (bracket_mode = '1v1' or (teammate_id is not null and teammate_username is not null))
);

create index if not exists tournament_entries_tournament_status_idx
  on public.tournament_entries_base (tournament_id, status);
create index if not exists tournament_entries_captain_idx on public.tournament_entries_base (captain_id);
create index if not exists tournament_entries_teammate_idx on public.tournament_entries_base (teammate_id);

drop trigger if exists tournament_entries_updated_at on public.tournament_entries_base;
create trigger tournament_entries_updated_at
  before update on public.tournament_entries_base
  for each row execute function public.set_updated_at();

alter table public.tournament_entries_base enable row level security;

drop policy if exists tournament_entries_base_read on public.tournament_entries_base;
create policy tournament_entries_base_read
  on public.tournament_entries_base for select to anon, authenticated
  using (true);

-- No client writes: every mutation goes through the SECURITY DEFINER RPCs.
revoke all on public.tournament_entries_base from anon, authenticated;

create or replace view public.tournament_entries
with (security_barrier = true) as
select
  e.id,
  e.tournament_id,
  e.captain_id,
  cp.username as captain_username,
  e.teammate_id,
  e.teammate_username,
  e.bracket_mode,
  e.payment_mode,
  e.team_entry_fee,
  e.captain_paid,
  e.teammate_paid,
  e.status,
  e.spot_locked,
  e.spot_number,
  e.invite_status,
  e.expires_at,
  e.locked_at,
  e.created_at,
  e.updated_at
from public.tournament_entries_base e
left join public.profiles cp on cp.id = e.captain_id;

revoke all on public.tournament_entries from anon, authenticated;
grant select on public.tournament_entries to anon, authenticated;

-- ----------------------------------------------------------------------------
-- app_matches: public read view over matches (usernames + catalog art,
-- no room codes, spend splits or moderation fields). Bypasses RLS because it
-- is owned by the migration role; only public columns are projected.
-- ----------------------------------------------------------------------------
create or replace view public.app_matches
with (security_barrier = true) as
select
  m.id,
  m.game_id,
  coalesce(nullif(btrim(m.game_title), ''), g.name, m.game_id) as game_title,
  g.icon as game_icon,
  g.accent as game_accent,
  m.format,
  m.format_name,
  m.status,
  m.entry_fee,
  m.prize_pool,
  m.platform_fee_pct,
  m.player1_id,
  m.player2_id,
  m.teammate1_id,
  m.teammate2_id,
  p1.username as player1_username,
  p2.username as player2_username,
  t1.username as teammate1_username,
  t2.username as teammate2_username,
  m.player1_score,
  m.player2_score,
  m.winner_id,
  w.username as winner_username,
  m.twitch_stream_p1,
  m.twitch_stream_p2,
  m.rules_json,
  m.score_reported_by,
  m.confirmation_deadline,
  m.match_deadline,
  m.created_at,
  m.updated_at,
  m.completed_at
from public.matches m
left join public.games_config g on g.id = m.game_id
left join public.profiles p1 on p1.id = m.player1_id
left join public.profiles p2 on p2.id = m.player2_id
left join public.profiles t1 on t1.id = m.teammate1_id
left join public.profiles t2 on t2.id = m.teammate2_id
left join public.profiles w on w.id = m.winner_id;

revoke all on public.app_matches from anon, authenticated;
grant select on public.app_matches to anon, authenticated;

-- ----------------------------------------------------------------------------
-- Realtime publication: wallets, ledger, matches, match chat, lobby channels
-- ----------------------------------------------------------------------------
do $$ begin
  alter publication supabase_realtime add table public.wallets;
exception when duplicate_object then null; when undefined_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.ledger_transactions;
exception when duplicate_object then null; when undefined_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.matches;
exception when duplicate_object then null; when undefined_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.match_messages;
exception when duplicate_object then null; when undefined_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.lobby_channels;
exception when duplicate_object then null; when undefined_object then null; end $$;

-- ============================================================================
-- End of 20261223000002_app_backend_schema.sql
-- ============================================================================
