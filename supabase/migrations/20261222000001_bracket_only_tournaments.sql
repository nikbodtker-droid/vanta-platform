-- ============================================================================
-- VANTA Skill Arena — 0020 Bracket-only tournaments (site-wide point-system removal)
-- PostgreSQL 15+ / Supabase. Run after 0013.
--
-- * Removes point-system tournaments, Kills + Placement scoring and leaderboards:
--   drops calc_placement_bonus / calc_game_points / submit_tournament_result /
--   get_tournament_leaderboard / lock_tournament_leaderboard / disqualify_tournament_*
--   and drops the point_systems + tournament_submissions tables.
-- * Removes Best-of-3 play windows, 35-minute submission grace buffers and final
--   leaderboard audit clocks from match_rules_settings and tournaments.
-- * Locks every tournament to Win-and-Advance Single Elimination with any organizer-set
--   capacity from 2 to 10,000 entrants (the bracket starts with all registered teams at
--   its scheduled date/time): 1v1 Solo or 2v2 Duo Team Kill-Race brackets for COD: Warzone,
--   Fortnite and Battlefield 6; direct 1v1 brackets for Sports and 1v1 Gunfight titles.
-- * Guaranteed Fixed Prize Pool events are free to enter ($0) with the fixed cash prize
--   funded by the platform.
-- * Adds tournament_templates (Tournament Builder bracket templates) with bracket mode,
--   format card, bracket size, prize structure and top-place prize split.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Drop legacy point-system / leaderboard RPCs before removing their tables.
-- ----------------------------------------------------------------------------
drop function if exists public.disqualify_tournament_game(text, uuid, text, uuid, public.app_role) cascade;
drop function if exists public.disqualify_tournament_player(text, uuid, text, uuid, public.app_role) cascade;
drop function if exists public.lock_tournament_leaderboard(text) cascade;
drop function if exists public.get_tournament_leaderboard(text) cascade;
drop function if exists public.submit_tournament_result(text, integer, integer, text, text) cascade;
drop function if exists public.calc_game_points(numeric, integer, jsonb, integer, integer) cascade;
drop function if exists public.calc_game_points(integer, integer, jsonb, integer, integer) cascade;
drop function if exists public.calc_placement_bonus(jsonb, integer) cascade;

drop table if exists public.tournament_submissions cascade;
drop table if exists public.point_systems cascade;

-- ----------------------------------------------------------------------------
-- 2) Remove point-system clock columns and lock tournaments to Single Elimination.
-- ----------------------------------------------------------------------------
alter table public.match_rules_settings
  drop column if exists tournament_play_window_mins,
  drop column if exists tournament_grace_mins,
  drop column if exists tournament_audit_mins;

alter table public.tournaments
  drop column if exists point_system_id,
  drop column if exists play_window_mins,
  drop column if exists grace_mins,
  drop column if exists audit_mins,
  drop column if exists play_ends_at,
  drop column if exists grace_ends_at,
  drop column if exists audit_ends_at,
  drop column if exists grace_notified_at,
  drop column if exists leaderboard_locked_at;

alter table public.tournaments alter column format drop default;
alter type public.tournament_format rename to tournament_format_legacy;
create type public.tournament_format as enum ('single_elimination');
alter table public.tournaments
  alter column format type public.tournament_format
  using 'single_elimination'::public.tournament_format;
alter table public.tournaments alter column format set default 'single_elimination'::public.tournament_format;
drop type public.tournament_format_legacy;

alter table public.tournaments
  add column if not exists bracket_mode text not null default '1v1',
  add column if not exists format_card text,
  add column if not exists bracket_size integer;

update public.tournaments
   set bracket_size = case
     when capacity <= 8 then 8
     when capacity <= 16 then 16
     when capacity <= 32 then 32
     else 64
   end
 where bracket_size is null;

update public.tournaments
   set format_card = case
     when game_id in ('warzone', 'fortnite', 'bf6') then
       case when bracket_mode = '2v2' then '2v2 Kill Race' else '1v1 Kill Race' end
     else '1v1 Direct'
   end
 where format_card is null;

update public.tournaments set capacity = bracket_size where capacity <> bracket_size;
update public.tournaments set format = 'single_elimination' where format::text <> 'single_elimination';
update public.tournaments set bracket_mode = '1v1'
 where game_id not in ('warzone', 'fortnite', 'bf6') and bracket_mode <> '1v1';

alter table public.tournaments alter column bracket_size set not null;

alter table public.tournaments drop constraint if exists tournaments_capacity_check;
alter table public.tournaments
  add constraint tournaments_capacity_check check (capacity between 2 and 10000);
alter table public.tournaments drop constraint if exists tournaments_bracket_size_check;
alter table public.tournaments
  add constraint tournaments_bracket_size_check check (bracket_size between 2 and 10000);

-- Guaranteed-prize tournaments are free to enter ($0) and funded by the platform.
update public.tournaments set entry_fee = 0 where prize_pool_mode = 'guaranteed' and entry_fee <> 0;
alter table public.tournaments drop constraint if exists tournaments_guaranteed_pool_check;
alter table public.tournaments
  add constraint tournaments_guaranteed_pool_check
  check (
    (prize_pool_mode = 'dynamic' and guaranteed_prize_pool is null)
    or (
      prize_pool_mode = 'guaranteed'
      and entry_fee = 0
      and guaranteed_prize_pool is not null
      and guaranteed_prize_pool >= 1
      and guaranteed_prize_pool <= 1000000
    )
  );
alter table public.tournaments drop constraint if exists tournaments_bracket_mode_check;
alter table public.tournaments
  add constraint tournaments_bracket_mode_check check (bracket_mode in ('1v1', '2v2'));
alter table public.tournaments drop constraint if exists tournaments_br_2v2_only_check;
alter table public.tournaments
  add constraint tournaments_br_2v2_only_check
  check (bracket_mode = '1v1' or game_id in ('warzone', 'fortnite', 'bf6'));

-- ----------------------------------------------------------------------------
-- 3) Tournament Builder — reusable Win-and-Advance bracket templates.
-- ----------------------------------------------------------------------------
create table if not exists public.tournament_templates (
  id text primary key,
  game_id text not null references public.games_config (id) on delete cascade,
  name text not null check (char_length(name) between 4 and 120),
  bracket_mode text not null default '1v1' check (bracket_mode in ('1v1', '2v2')),
  format_card text not null,
  bracket_size integer not null check (bracket_size between 2 and 10000),
  prize_structure text not null default 'dynamic' check (prize_structure in ('dynamic', 'guaranteed')),
  payout_split jsonb not null default '[50, 30, 20]'::jsonb
    check (jsonb_typeof(payout_split) = 'array' and jsonb_array_length(payout_split) between 1 and 10),
  is_active boolean not null default true,
  updated_at timestamptz not null default now(),
  updated_by text,
  constraint tournament_templates_br_2v2_only_check
    check (bracket_mode = '1v1' or game_id in ('warzone', 'fortnite', 'bf6'))
);

create index if not exists tournament_templates_game_idx on public.tournament_templates (game_id, is_active);

drop trigger if exists tournament_templates_updated_at on public.tournament_templates;
create trigger tournament_templates_updated_at
  before update on public.tournament_templates
  for each row execute function public.set_updated_at();

alter table public.tournament_templates enable row level security;

drop policy if exists tournament_templates_read_all on public.tournament_templates;
create policy tournament_templates_read_all
  on public.tournament_templates for select to anon, authenticated
  using (true);

drop policy if exists tournament_templates_insert_owner on public.tournament_templates;
create policy tournament_templates_insert_owner
  on public.tournament_templates for insert to authenticated
  with check (public.has_permission('settings.edit'));

drop policy if exists tournament_templates_update_owner on public.tournament_templates;
create policy tournament_templates_update_owner
  on public.tournament_templates for update to authenticated
  using (public.has_permission('settings.edit'))
  with check (public.has_permission('settings.edit'));

drop policy if exists tournament_templates_delete_owner on public.tournament_templates;
create policy tournament_templates_delete_owner
  on public.tournament_templates for delete to authenticated
  using (public.has_permission('settings.edit'));

revoke insert, update, delete on public.tournament_templates from anon, authenticated;
grant select on public.tournament_templates to anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4) tournament_finance view: append bracket mode / format card / bracket size.
-- ----------------------------------------------------------------------------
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
  public.calc_tournament_prize_pool(t.id) as prize_pool,
  t.prize_pool_mode,
  t.guaranteed_prize_pool,
  round(
    count(r.user_id)::numeric * t.entry_fee * (1 - s.tournament_fee_pct / 100.0),
    2
  ) as dynamic_pool,
  greatest(
    0,
    round(
      public.calc_tournament_prize_pool(t.id)
        - round(count(r.user_id)::numeric * t.entry_fee * (1 - s.tournament_fee_pct / 100.0), 2),
      2
    )
  ) as platform_top_up,
  t.bracket_mode,
  t.format_card,
  t.bracket_size
from public.tournaments t
cross join public.platform_settings s
left join public.tournament_registrations r on r.tournament_id = t.id
where s.id
group by t.id, t.title, t.status, t.entry_fee, t.capacity, s.tournament_fee_pct,
         t.prize_pool_mode, t.guaranteed_prize_pool, t.bracket_mode, t.format_card, t.bracket_size;
