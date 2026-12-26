-- ============================================================================
-- 20261221000011_h2h_game_format_catalog_cashback.sql
--
-- 1) Pre-loads the 13 H2H titles (Battlefield 6, Fortnite, CoD: Black Ops 7,
--    COD: Warzone, COD: Modern Warfare 4, Madden NFL 27, EA Sports College
--    Football 27, NBA 2K27, NBA 2K26, EA FC 27, EA FC 26, MLB The Show 26,
--    MLB The Show 25) with their 38 format cards, badge pills, rule pills,
--    Restricted Teams lists (Oklahoma City Thunder + San Antonio Spurs), and
--    one active point system per game.
-- 2) Extends games_config (platforms + gamertag labels, restricted_teams,
--    restricted_teams_enabled) and h2h_formats (badge, rule_pills,
--    supports_restricted_teams, sort_order) so the Owner Game & H2H Format
--    Builder edits everything without code changes.
-- 3) Adds matches.format_badge / format_rules / restricted_teams /
--    approval_required and the match_join_requests table for the
--    Matchmaking vs. Challenge open-approval workflow.
-- 4) Fixes VIP Play-Through Cashback for H2H: cashback = 2% x the player's
--    own entry fee, capped at the 10% H2H cut on that entry (entry x
--    h2h_fee_pct), so the platform always retains 8% net. The prize pool is no
--    longer used as the base.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) games_config — platforms, gamertag labels, Restricted Teams
-- ----------------------------------------------------------------------------
alter table public.games_config drop constraint if exists games_config_platforms_check;
alter table public.games_config
  add constraint games_config_platforms_check
  check (
    cardinality(platforms) > 0
    and platforms <@ array[
      'PC', 'PlayStation', 'Xbox', 'Crossplay',
      'PlayStation 5', 'PlayStation 4', 'Xbox Series X/S', 'PS/Xbox Controller'
    ]
  );

alter table public.games_config drop constraint if exists games_config_gamertag_label_check;
alter table public.games_config
  add constraint games_config_gamertag_label_check
  check (
    gamertag_label in (
      -- Legacy labels kept so existing rows remain valid.
      'Activision ID', 'Epic Games', 'EA Account', 'PlayStation Network', 'Xbox Gamertag',
      -- Current catalog labels.
      'Epic Games Display Name', 'EA ID',
      '2K Account / PSN / Xbox Gamertag', 'PSN / Xbox Gamertag / MLB The Show ID'
    )
  );

alter table public.games_config
  add column if not exists restricted_teams text[] not null default '{}'::text[],
  add column if not exists restricted_teams_enabled boolean not null default false;

alter table public.games_config drop constraint if exists games_config_restricted_teams_check;
alter table public.games_config
  add constraint games_config_restricted_teams_check
  check (cardinality(restricted_teams) <= 20);

comment on column public.games_config.restricted_teams is
  'Banned team names shown under Additional Rules -> Restricted Teams (for example Oklahoma City Thunder and San Antonio Spurs).';
comment on column public.games_config.restricted_teams_enabled is
  'Owner toggle: makes the Restricted Teams checkbox available for formats that support it.';

-- ----------------------------------------------------------------------------
-- 2) h2h_formats — format card badge, rule pills, Restricted Teams option
-- ----------------------------------------------------------------------------
alter table public.h2h_formats
  add column if not exists badge text not null default '',
  add column if not exists rule_pills text[] not null default '{}'::text[],
  add column if not exists supports_restricted_teams boolean not null default false,
  add column if not exists sort_order integer not null default 0;

alter table public.h2h_formats drop constraint if exists h2h_formats_badge_check;
alter table public.h2h_formats
  add constraint h2h_formats_badge_check
  check (char_length(badge) <= 24);

alter table public.h2h_formats drop constraint if exists h2h_formats_rule_pills_check;
alter table public.h2h_formats
  add constraint h2h_formats_rule_pills_check
  check (cardinality(rule_pills) <= 8);

comment on column public.h2h_formats.badge is
  'Short badge pill shown on the selectable format radio card (for example REDSEC BR, GUNFIGHT, 6 INNINGS).';
comment on column public.h2h_formats.rule_pills is
  'Rule pills shown under the format name and on Challenge cards / Live Match Room (for example Most kills wins, First to 6 wins, 5 min quarters).';
comment on column public.h2h_formats.supports_restricted_teams is
  'True for formats that can show Additional Rules -> Restricted Teams (NBA 2K Regular teams).';
comment on column public.h2h_formats.sort_order is
  'Card display order within the game.';

-- ----------------------------------------------------------------------------
-- 3) matches — format card snapshot + Restricted Teams + approval flag
-- ----------------------------------------------------------------------------
alter table public.matches
  add column if not exists format_badge text,
  add column if not exists format_rules text[] not null default '{}'::text[],
  add column if not exists restricted_teams text[] not null default '{}'::text[],
  add column if not exists approval_required boolean not null default false;

comment on column public.matches.restricted_teams is
  'Non-empty when the creator checked Additional Rules -> Restricted Teams; those teams are banned for the match.';

-- ----------------------------------------------------------------------------
-- 4) match_join_requests — open challenge approval workflow
--    Creator publishes an open challenge (approval_required = true); the joiner
--    submits a pending request (no entry fee locked); the creator inspects the
--    joiner Scouting Card and approves (locks both entries, starts match) or
--    declines (keeps the challenge open). Writes run through trusted backend
--    code / RPCs with the service role.
-- ----------------------------------------------------------------------------
create table if not exists public.match_join_requests (
  id uuid primary key default gen_random_uuid(),
  match_id uuid references public.matches (id) on delete cascade,
  challenge_id text,
  requester_id uuid not null references public.profiles (id) on delete cascade,
  creator_id uuid not null references public.profiles (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'approved', 'declined')),
  reason text check (reason is null or char_length(reason) <= 280),
  decided_at timestamptz,
  decided_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint match_join_requests_not_self check (requester_id <> creator_id)
);

create index if not exists match_join_requests_match_idx
  on public.match_join_requests (match_id);
create index if not exists match_join_requests_creator_status_idx
  on public.match_join_requests (creator_id, status);
create unique index if not exists match_join_requests_one_pending_challenge_idx
  on public.match_join_requests (challenge_id, requester_id)
  where status = 'pending' and challenge_id is not null;
create unique index if not exists match_join_requests_one_pending_match_idx
  on public.match_join_requests (match_id, requester_id)
  where status = 'pending' and match_id is not null;

drop trigger if exists match_join_requests_updated_at on public.match_join_requests;
create trigger match_join_requests_updated_at
  before update on public.match_join_requests
  for each row execute function public.set_updated_at();

alter table public.match_join_requests enable row level security;

drop policy if exists match_join_requests_select_parties_or_staff on public.match_join_requests;
create policy match_join_requests_select_parties_or_staff
  on public.match_join_requests for select to authenticated
  using (
    requester_id = auth.uid()
    or creator_id = auth.uid()
    or public.has_permission('disputes.view')
    or public.has_permission('overview.view')
  );

-- No direct PostgREST writes: join requests are created / approved / declined server-side.
grant select on public.match_join_requests to authenticated;
revoke all on public.match_join_requests from anon;
revoke insert, update, delete on public.match_join_requests from authenticated;

-- ----------------------------------------------------------------------------
-- 5) VIP Play-Through Cashback fix
--    H2H:        base = player's own entry fee (NOT the prize pool)
--                cut  = entry fee x h2h_fee_pct (the player's share of the cut)
--                cashback = min(entry x cashback_pct, cut) -> 2% of entry at 10% cut
--                platform retains 8% net on that entry's share of the H2H cut.
--    Tournament: base = entry fee, cut = entry x tournament_fee_pct (unchanged).
--    p_pot is kept for signature compatibility and is unused for H2H.
-- ----------------------------------------------------------------------------
create or replace function public.grant_vip_cashback(
  p_user uuid,
  p_source text,
  p_reference text,
  p_entry_fee numeric,
  p_pot numeric
)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_m public.monetization_settings;
  v_settings public.platform_settings;
  v_fee_pct numeric;
  v_base numeric;
  v_cut numeric;
  v_amount numeric;
  v_bucket public.payout_bucket;
  v_ref text;
begin
  if not public.is_vip_active(p_user) or coalesce(p_entry_fee, 0) <= 0 then
    return 0;
  end if;
  if p_source not in ('h2h', 'tournament') then
    raise exception 'INVALID_SOURCE';
  end if;

  select * into v_m from public.monetization_settings where id;
  select * into v_settings from public.platform_settings where id;

  if p_source = 'h2h' then
    v_fee_pct := v_settings.h2h_fee_pct;
    -- Fixed formula: cashback is 2% of the player's own entry fee, never the prize pool.
    v_base := p_entry_fee;
  else
    v_fee_pct := v_settings.tournament_fee_pct;
    v_base := p_entry_fee;
  end if;
  if v_base <= 0 then
    return 0;
  end if;

  v_cut := round(v_base * v_fee_pct / 100.0, 2);
  v_amount := round(least(v_cut, v_base * v_m.cashback_pct / 100.0), 2);
  if v_amount <= 0 then
    return 0;
  end if;

  v_bucket := v_m.cashback_bucket;
  v_ref := 'cashback:' || p_source || ':' || p_reference;
  if exists (select 1 from public.ledger_transactions where type = 'vip_cashback' and reference = v_ref) then
    return 0;
  end if;

  if v_bucket = 'play_credits' then
    update public.wallets set play_credits_balance = play_credits_balance + v_amount where user_id = p_user;
  else
    update public.wallets set available_balance = available_balance + v_amount where user_id = p_user;
  end if;

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
  values (
    p_user, 'vip_cashback', v_amount, 'posted', v_ref,
    'VIP cashback · ' || v_m.tier_name,
    case when v_bucket = 'play_credits'
      then 'Play Credits — used first, non-withdrawable'
      else 'Available Cash — withdrawable' end,
    jsonb_build_object('source', p_source, 'entry_fee', p_entry_fee, 'pot', p_pot, 'base', v_base, 'bucket', v_bucket, 'pct', v_m.cashback_pct),
    now()
  );

  update public.vip_memberships
  set cashback_earned = cashback_earned + v_amount
  where user_id = p_user;

  return v_amount;
end;
$$;

revoke all on function public.grant_vip_cashback(uuid, text, text, numeric, numeric) from public, anon, authenticated;
grant execute on function public.grant_vip_cashback(uuid, text, text, numeric, numeric) to service_role;

-- ----------------------------------------------------------------------------
-- 6) Pre-load the 13-title catalog (games, format cards + rule pills, Restricted
--    Teams list, point systems) — generated from src/data/gameCatalog.ts.
-- ----------------------------------------------------------------------------
-- Remove superseded reference formats / retired titles from the old seed.
delete from public.h2h_formats
where id in (
  'fmt_warzone_1v1', 'fmt_warzone_2v2', 'fmt_fortnite_1v1', 'fmt_fortnite_2v2',
  'fmt_apex_1v1', 'fmt_apex_2v2', 'fmt_fc_1v1', 'fmt_madden_1v1', 'fmt_nba2k_1v1'
);

delete from public.games_config g
where g.id in ('apex', 'fc', 'madden', 'nba2k')
  and not exists (select 1 from public.tournaments t where t.game_id = g.id)
  and not exists (select 1 from public.matches m where m.game_id = g.id);

update public.games_config set is_active = false where id in ('apex', 'fc', 'madden', 'nba2k');

insert into public.games_config
  (id, name, slug, genre, icon, accent, platforms, gamertag_label, twitch_category_id, is_active, queue_base, sort_order, restricted_teams, restricted_teams_enabled)
values
  ('bf6', 'Battlefield 6', 'battlefield-6', 'Shooter', '💥', '#ff8a3d', array['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S']::text[], 'EA ID', '1023124806', true, 512, 1, '{}'::text[], false),
  ('fortnite', 'Fortnite', 'fortnite', 'Battle Royale', '🌪️', '#a78bfa', array['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S']::text[], 'Epic Games Display Name', '33214', true, 648, 2, '{}'::text[], false),
  ('bo7', 'CoD: Black Ops 7', 'cod-black-ops-7', 'Shooter', '🔫', '#38bdf8', array['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S']::text[], 'Activision ID', '1023124807', true, 421, 3, '{}'::text[], false),
  ('warzone', 'COD: Warzone', 'warzone', 'Battle Royale', '🪖', '#ffb020', array['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S']::text[], 'Activision ID', '509658', true, 562, 4, '{}'::text[], false),
  ('mw4', 'COD: Modern Warfare 4', 'cod-modern-warfare-4', 'Shooter', '🎖️', '#84cc16', array['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S']::text[], 'Activision ID', '1023124805', true, 397, 5, '{}'::text[], false),
  ('madden27', 'Madden NFL 27', 'madden-nfl-27', 'Sports', '🏈', '#22d3ee', array['PlayStation 5', 'Xbox Series X/S', 'PC', 'Crossplay']::text[], 'EA ID', '50831709', true, 274, 6, '{}'::text[], false),
  ('cfb27', 'EA Sports College Football 27', 'ea-sports-college-football-27', 'Sports', '🏟️', '#f59e0b', array['PlayStation 5', 'Xbox Series X/S', 'PC', 'Crossplay']::text[], 'EA ID', '50831710', true, 238, 7, '{}'::text[], false),
  ('nba2k27', 'NBA 2K27', 'nba-2k27', 'Sports', '🏀', '#ff5ea8', array['PlayStation 5', 'Xbox Series X/S', 'PC', 'Crossplay']::text[], '2K Account / PSN / Xbox Gamertag', '513113', true, 318, 8, array['Oklahoma City Thunder', 'San Antonio Spurs']::text[], true),
  ('nba2k26', 'NBA 2K26', 'nba-2k26', 'Sports', '🏀', '#f472b6', array['PlayStation 5', 'Xbox Series X/S', 'PC', 'Crossplay']::text[], '2K Account / PSN / Xbox Gamertag', '513114', true, 356, 9, array['Oklahoma City Thunder', 'San Antonio Spurs']::text[], true),
  ('fc27', 'EA FC 27', 'ea-fc-27', 'Sports', '⚽', '#b8ff3d', array['PlayStation 5', 'PlayStation 4', 'Xbox Series X/S', 'PC', 'Crossplay']::text[], 'EA ID', '1745202732', true, 389, 10, '{}'::text[], false),
  ('fc26', 'EA FC 26', 'ea-fc-26', 'Sports', '⚽', '#a3e635', array['PlayStation 5', 'PlayStation 4', 'Xbox Series X/S', 'PC', 'Crossplay']::text[], 'EA ID', '1745202733', true, 341, 11, '{}'::text[], false),
  ('mlb26', 'MLB The Show 26', 'mlb-the-show-26', 'Sports', '⚾', '#38bdf8', array['PS/Xbox Controller', 'PlayStation 5', 'Xbox Series X/S', 'Crossplay']::text[], 'PSN / Xbox Gamertag / MLB The Show ID', '1023124808', true, 263, 12, '{}'::text[], false),
  ('mlb25', 'MLB The Show 25', 'mlb-the-show-25', 'Sports', '⚾', '#60a5fa', array['PS/Xbox Controller', 'PlayStation 5', 'Xbox Series X/S', 'Crossplay']::text[], 'PSN / Xbox Gamertag / MLB The Show ID', '1023124809', true, 229, 13, '{}'::text[], false)
on conflict (id) do update set
  name = excluded.name,
  slug = excluded.slug,
  genre = excluded.genre,
  icon = excluded.icon,
  accent = excluded.accent,
  platforms = excluded.platforms,
  gamertag_label = excluded.gamertag_label,
  twitch_category_id = excluded.twitch_category_id,
  is_active = excluded.is_active,
  queue_base = excluded.queue_base,
  sort_order = excluded.sort_order,
  restricted_teams = excluded.restricted_teams,
  restricted_teams_enabled = excluded.restricted_teams_enabled;

insert into public.h2h_formats
  (id, game_id, name, badge, rule_pills, supports_restricted_teams, sort_order, team_size, score_type, description, tiebreaker, tiebreakers, entry_fee_tiers, match_timer_mins, confirm_timer_mins, dispute_window_mins, party_up_instructions, is_active)
values
  ('bf6__1v1-redsec-battle-royale-kill-race', 'bf6', '1v1 Redsec Battle Royale Kill Race', 'REDSEC BR', array['Redsec Battle Royale', 'Duos', 'Most kills wins']::text[], false, 0, 1, 'kill_race', 'Drop into Redsec Battle Royale in Duos. Most kills when the match ends wins.', 'Highest Damage', array['Highest Damage', 'Rematch', 'Total Score', 'Best K/D']::text[], array[5, 10, 25, 50, 100], 120, 30, 10, 'Set up the lobby with: Redsec Battle Royale · Duos · Most kills wins. Add your opponent using their EA ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('bf6__1v1-team-deathmatch-kill-race', 'bf6', '1v1 Team Deathmatch Kill Race', 'TDM', array['Team Deathmatch', 'Most Kills Wins']::text[], false, 1, 1, 'kill_race', 'Private Team Deathmatch lobby. Most kills when the match ends wins.', 'Highest Damage', array['Highest Damage', 'Rematch', 'Total Score', 'Best K/D']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: Team Deathmatch · Most Kills Wins. Add your opponent using their EA ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('fortnite__1v1-br-kill-race-build', 'fortnite', '1v1 BR Kill Race, Build', 'BR · BUILD', array['Duos BR: Build']::text[], false, 0, 1, 'kill_race', 'Duos BR with building enabled. Most eliminations wins.', 'Highest Damage', array['Highest Damage', 'Rematch', 'Total Score', 'Best K/D']::text[], array[5, 10, 25, 50, 100], 120, 30, 10, 'Set up the lobby with: Duos BR: Build. Add your opponent using their Epic Games Display Name, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('fortnite__1v1-br-kill-race-zero-build', 'fortnite', '1v1 BR Kill Race, Zero Build', 'BR · ZERO BUILD', array['Duos BR: Zero Build']::text[], false, 1, 1, 'kill_race', 'Duos BR with Zero Build. Most eliminations wins.', 'Highest Damage', array['Highest Damage', 'Rematch', 'Total Score', 'Best K/D']::text[], array[5, 10, 25, 50, 100], 120, 30, 10, 'Set up the lobby with: Duos BR: Zero Build. Add your opponent using their Epic Games Display Name, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('fortnite__1v1-og-kill-race-build', 'fortnite', '1v1 OG Kill Race, Build', 'OG · BUILD', array['Duos OG: Build']::text[], false, 2, 1, 'kill_race', 'Duos OG with building enabled. Most eliminations wins.', 'Highest Damage', array['Highest Damage', 'Rematch', 'Total Score', 'Best K/D']::text[], array[5, 10, 25, 50, 100], 120, 30, 10, 'Set up the lobby with: Duos OG: Build. Add your opponent using their Epic Games Display Name, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('fortnite__1v1-og-kill-race-zero-build', 'fortnite', '1v1 OG Kill Race, Zero Build', 'OG · ZERO BUILD', array['Duos OG: Zero Build']::text[], false, 3, 1, 'kill_race', 'Duos OG with Zero Build. Most eliminations wins.', 'Highest Damage', array['Highest Damage', 'Rematch', 'Total Score', 'Best K/D']::text[], array[5, 10, 25, 50, 100], 120, 30, 10, 'Set up the lobby with: Duos OG: Zero Build. Add your opponent using their Epic Games Display Name, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('fortnite__1v1-reload-kill-race-build', 'fortnite', '1v1 Reload Kill Race, Build', 'Reload · BUILD', array['Duos Reload: Build']::text[], false, 4, 1, 'kill_race', 'Duos Reload with building enabled. Most eliminations wins.', 'Highest Damage', array['Highest Damage', 'Rematch', 'Total Score', 'Best K/D']::text[], array[5, 10, 25, 50, 100], 120, 30, 10, 'Set up the lobby with: Duos Reload: Build. Add your opponent using their Epic Games Display Name, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('fortnite__1v1-reload-kill-race-zero-build', 'fortnite', '1v1 Reload Kill Race, Zero Build', 'Reload · ZERO BUILD', array['Duos Reload: Zero Build']::text[], false, 5, 1, 'kill_race', 'Duos Reload with Zero Build. Most eliminations wins.', 'Highest Damage', array['Highest Damage', 'Rematch', 'Total Score', 'Best K/D']::text[], array[5, 10, 25, 50, 100], 120, 30, 10, 'Set up the lobby with: Duos Reload: Zero Build. Add your opponent using their Epic Games Display Name, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('bo7__1v1-gunfight', 'bo7', '1v1 Gunfight', 'GUNFIGHT', array['Private match', 'Gunfight', 'First to 6 wins']::text[], false, 0, 1, 'direct', 'Private Gunfight lobby. First to 6 round wins takes the match.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: Private match · Gunfight · First to 6 wins. Add your opponent using their Activision ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('warzone__1v1-battle-royale-kill-race', 'warzone', '1v1 Battle Royale Kill Race', 'BATTLE ROYALE', array['Battle Royale', 'No fill', 'Most kills wins']::text[], false, 0, 1, 'kill_race', 'Battle Royale with No fill. Most kills when the match ends wins.', 'Highest Damage', array['Highest Damage', 'Rematch', 'Total Score', 'Best K/D']::text[], array[5, 10, 25, 50, 100], 120, 30, 10, 'Set up the lobby with: Battle Royale · No fill · Most kills wins. Add your opponent using their Activision ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('warzone__1v1-resurgence-kill-race', 'warzone', '1v1 Resurgence Kill Race', 'RESURGENCE', array['Resurgence', 'No fill', 'Most kills wins']::text[], false, 1, 1, 'kill_race', 'Resurgence with No fill. Most kills when the match ends wins.', 'Highest Damage', array['Highest Damage', 'Rematch', 'Total Score', 'Best K/D']::text[], array[5, 10, 25, 50, 100], 120, 30, 10, 'Set up the lobby with: Resurgence · No fill · Most kills wins. Add your opponent using their Activision ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mw4__1v1-gunfight', 'mw4', '1v1 Gunfight', 'GUNFIGHT', array['Private match', 'Gunfight', 'First to 6 wins']::text[], false, 0, 1, 'direct', 'Private Gunfight lobby. First to 6 round wins takes the match.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: Private match · Gunfight · First to 6 wins. Add your opponent using their Activision ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('madden27__regular-teams', 'madden27', 'Regular teams', 'REGULAR', array['NFL Teams', '4 min quarters', 'All Madden difficulty']::text[], false, 0, 1, 'direct', 'Standard NFL teams. 4-minute quarters on All Madden difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: NFL Teams · 4 min quarters · All Madden difficulty. Add your opponent using their EA ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('madden27__mut', 'madden27', 'MUT', 'MUT', array['Ultimate Team', '4 min quarters', 'All Madden difficulty']::text[], false, 1, 1, 'direct', 'Madden Ultimate Team. 4-minute quarters on All Madden difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: Ultimate Team · 4 min quarters · All Madden difficulty. Add your opponent using their EA ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('cfb27__regular-teams', 'cfb27', 'Regular teams', 'REGULAR', array['College Teams', '4 min quarters', 'Heisman difficulty']::text[], false, 0, 1, 'direct', 'College teams. 4-minute quarters on Heisman difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: College Teams · 4 min quarters · Heisman difficulty. Add your opponent using their EA ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('cfb27__cut', 'cfb27', 'CUT', 'CUT', array['Ultimate Team', '4 min quarters', 'Heisman difficulty']::text[], false, 1, 1, 'direct', 'College Ultimate Team. 4-minute quarters on Heisman difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: Ultimate Team · 4 min quarters · Heisman difficulty. Add your opponent using their EA ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('nba2k27__regular-teams', 'nba2k27', 'Regular teams', 'REGULAR', array['Current NBA Teams', '5 min quarters']::text[], true, 0, 1, 'direct', 'Current NBA teams. 5-minute quarters. Optional Restricted Teams ban list available.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: Current NBA Teams · 5 min quarters. Add your opponent using their 2K Account / PSN / Xbox Gamertag, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('nba2k27__myteam', 'nba2k27', 'MyTEAM', 'MYTEAM', array['MyTEAM', '5 min quarters', 'Hall of fame difficulty']::text[], false, 1, 1, 'direct', 'NBA 2K MyTEAM. 5-minute quarters on Hall of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: MyTEAM · 5 min quarters · Hall of fame difficulty. Add your opponent using their 2K Account / PSN / Xbox Gamertag, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('nba2k27__park', 'nba2k27', 'Park', 'PARK', array['MyCAREER', 'Park, MyCourt, or Pro-Am', '1v1, 2v2, or 3v3']::text[], false, 2, 1, 'direct', 'MyCAREER Park, MyCourt, or Pro-Am. 1v1, 2v2, or 3v3 run.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: MyCAREER · Park, MyCourt, or Pro-Am · 1v1, 2v2, or 3v3. Add your opponent using their 2K Account / PSN / Xbox Gamertag, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('nba2k26__regular-teams', 'nba2k26', 'Regular teams', 'REGULAR', array['Current NBA Teams', '5 min quarters']::text[], true, 0, 1, 'direct', 'Current NBA teams. 5-minute quarters. Optional Restricted Teams ban list available.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: Current NBA Teams · 5 min quarters. Add your opponent using their 2K Account / PSN / Xbox Gamertag, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('nba2k26__myteam', 'nba2k26', 'MyTEAM', 'MYTEAM', array['MyTEAM', '5 min quarters', 'Hall of fame difficulty']::text[], false, 1, 1, 'direct', 'NBA 2K MyTEAM. 5-minute quarters on Hall of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: MyTEAM · 5 min quarters · Hall of fame difficulty. Add your opponent using their 2K Account / PSN / Xbox Gamertag, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('nba2k26__park', 'nba2k26', 'Park', 'PARK', array['MyCAREER', 'Park, MyCourt, or Pro-Am', '1v1, 2v2, or 3v3']::text[], false, 2, 1, 'direct', 'MyCAREER Park, MyCourt, or Pro-Am. 1v1, 2v2, or 3v3 run.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: MyCAREER · Park, MyCourt, or Pro-Am · 1v1, 2v2, or 3v3. Add your opponent using their 2K Account / PSN / Xbox Gamertag, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('fc27__regular-teams', 'fc27', 'Regular teams', 'REGULAR', array['Any teams', '5 min halves', 'No legacy defending']::text[], false, 0, 1, 'direct', 'Any teams. 5-minute halves, no legacy defending.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: Any teams · 5 min halves · No legacy defending. Add your opponent using their EA ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('fc27__ultimate-team', 'fc27', 'Ultimate Team', 'ULTIMATE TEAM', array['Ultimate Team']::text[], false, 1, 1, 'direct', 'EA FC Ultimate Team. Standard match rules.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: Ultimate Team. Add your opponent using their EA ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('fc26__regular-teams', 'fc26', 'Regular teams', 'REGULAR', array['Any teams', '5 min halves', 'No legacy defending']::text[], false, 0, 1, 'direct', 'Any teams. 5-minute halves, no legacy defending.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: Any teams · 5 min halves · No legacy defending. Add your opponent using their EA ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('fc26__ultimate-team', 'fc26', 'Ultimate Team', 'ULTIMATE TEAM', array['Ultimate Team']::text[], false, 1, 1, 'direct', 'EA FC Ultimate Team. Standard match rules.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 60, 30, 10, 'Set up the lobby with: Ultimate Team. Add your opponent using their EA ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mlb26__regular-teams-3-innings', 'mlb26', 'Regular teams (3 Innings)', '3 INNINGS', array['3 Innings', 'MLB Teams', 'Hall Of Fame']::text[], false, 0, 1, 'direct', 'Regular MLB teams. 3-inning game on Hall Of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: 3 Innings · MLB Teams · Hall Of Fame. Add your opponent using their PSN / Xbox Gamertag / MLB The Show ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mlb26__regular-teams-6-innings', 'mlb26', 'Regular teams (6 Innings)', '6 INNINGS', array['6 Innings', 'MLB Teams', 'Hall Of Fame']::text[], false, 1, 1, 'direct', 'Regular MLB teams. 6-inning game on Hall Of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: 6 Innings · MLB Teams · Hall Of Fame. Add your opponent using their PSN / Xbox Gamertag / MLB The Show ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mlb26__regular-teams-9-innings', 'mlb26', 'Regular teams (9 Innings)', '9 INNINGS', array['9 Innings', 'MLB Teams', 'Hall Of Fame']::text[], false, 2, 1, 'direct', 'Regular MLB teams. 9-inning game on Hall Of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: 9 Innings · MLB Teams · Hall Of Fame. Add your opponent using their PSN / Xbox Gamertag / MLB The Show ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mlb26__diamond-dynasty-3-innings', 'mlb26', 'Diamond Dynasty (3 Innings)', '3 INNINGS', array['3 Innings', 'DD Teams', 'Hall Of Fame']::text[], false, 3, 1, 'direct', 'Diamond Dynasty (DD Teams). 3-inning game on Hall Of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: 3 Innings · DD Teams · Hall Of Fame. Add your opponent using their PSN / Xbox Gamertag / MLB The Show ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mlb26__diamond-dynasty-6-innings', 'mlb26', 'Diamond Dynasty (6 Innings)', '6 INNINGS', array['6 Innings', 'DD Teams', 'Hall Of Fame']::text[], false, 4, 1, 'direct', 'Diamond Dynasty (DD Teams). 6-inning game on Hall Of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: 6 Innings · DD Teams · Hall Of Fame. Add your opponent using their PSN / Xbox Gamertag / MLB The Show ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mlb26__diamond-dynasty-9-innings', 'mlb26', 'Diamond Dynasty (9 Innings)', '9 INNINGS', array['9 Innings', 'DD Teams', 'Hall Of Fame']::text[], false, 5, 1, 'direct', 'Diamond Dynasty (DD Teams). 9-inning game on Hall Of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: 9 Innings · DD Teams · Hall Of Fame. Add your opponent using their PSN / Xbox Gamertag / MLB The Show ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mlb25__regular-teams-3-innings', 'mlb25', 'Regular teams (3 Innings)', '3 INNINGS', array['3 Innings', 'MLB Teams', 'Hall Of Fame']::text[], false, 0, 1, 'direct', 'Regular MLB teams. 3-inning game on Hall Of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: 3 Innings · MLB Teams · Hall Of Fame. Add your opponent using their PSN / Xbox Gamertag / MLB The Show ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mlb25__regular-teams-6-innings', 'mlb25', 'Regular teams (6 Innings)', '6 INNINGS', array['6 Innings', 'MLB Teams', 'Hall Of Fame']::text[], false, 1, 1, 'direct', 'Regular MLB teams. 6-inning game on Hall Of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: 6 Innings · MLB Teams · Hall Of Fame. Add your opponent using their PSN / Xbox Gamertag / MLB The Show ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mlb25__regular-teams-9-innings', 'mlb25', 'Regular teams (9 Innings)', '9 INNINGS', array['9 Innings', 'MLB Teams', 'Hall Of Fame']::text[], false, 2, 1, 'direct', 'Regular MLB teams. 9-inning game on Hall Of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: 9 Innings · MLB Teams · Hall Of Fame. Add your opponent using their PSN / Xbox Gamertag / MLB The Show ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mlb25__diamond-dynasty-3-innings', 'mlb25', 'Diamond Dynasty (3 Innings)', '3 INNINGS', array['3 Innings', 'DD Teams', 'Hall Of Fame']::text[], false, 3, 1, 'direct', 'Diamond Dynasty (DD Teams). 3-inning game on Hall Of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: 3 Innings · DD Teams · Hall Of Fame. Add your opponent using their PSN / Xbox Gamertag / MLB The Show ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mlb25__diamond-dynasty-6-innings', 'mlb25', 'Diamond Dynasty (6 Innings)', '6 INNINGS', array['6 Innings', 'DD Teams', 'Hall Of Fame']::text[], false, 4, 1, 'direct', 'Diamond Dynasty (DD Teams). 6-inning game on Hall Of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: 6 Innings · DD Teams · Hall Of Fame. Add your opponent using their PSN / Xbox Gamertag / MLB The Show ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),
  ('mlb25__diamond-dynasty-9-innings', 'mlb25', 'Diamond Dynasty (9 Innings)', '9 INNINGS', array['9 Innings', 'DD Teams', 'Hall Of Fame']::text[], false, 5, 1, 'direct', 'Diamond Dynasty (DD Teams). 9-inning game on Hall Of Fame difficulty.', 'Total Score', array['Total Score', 'Rematch', 'Replay Review', 'Sudden Death']::text[], array[5, 10, 25, 50, 100], 45, 30, 10, 'Set up the lobby with: 9 Innings · DD Teams · Hall Of Fame. Add your opponent using their PSN / Xbox Gamertag / MLB The Show ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true)
on conflict (id) do update set
  game_id = excluded.game_id,
  name = excluded.name,
  badge = excluded.badge,
  rule_pills = excluded.rule_pills,
  supports_restricted_teams = excluded.supports_restricted_teams,
  sort_order = excluded.sort_order,
  team_size = excluded.team_size,
  score_type = excluded.score_type,
  description = excluded.description,
  tiebreaker = excluded.tiebreaker,
  tiebreakers = excluded.tiebreakers,
  entry_fee_tiers = excluded.entry_fee_tiers,
  match_timer_mins = excluded.match_timer_mins,
  confirm_timer_mins = excluded.confirm_timer_mins,
  dispute_window_mins = excluded.dispute_window_mins,
  party_up_instructions = excluded.party_up_instructions,
  is_active = excluded.is_active;
update public.point_systems set is_active = false where game_id = 'bf6' and id <> 'ps_bf6' and is_active;
update public.point_systems set is_active = false where game_id = 'fortnite' and id <> 'ps_fortnite' and is_active;
update public.point_systems set is_active = false where game_id = 'bo7' and id <> 'ps_bo7' and is_active;
update public.point_systems set is_active = false where game_id = 'warzone' and id <> 'ps_warzone' and is_active;
update public.point_systems set is_active = false where game_id = 'mw4' and id <> 'ps_mw4' and is_active;
update public.point_systems set is_active = false where game_id = 'madden27' and id <> 'ps_madden27' and is_active;
update public.point_systems set is_active = false where game_id = 'cfb27' and id <> 'ps_cfb27' and is_active;
update public.point_systems set is_active = false where game_id = 'nba2k27' and id <> 'ps_nba2k27' and is_active;
update public.point_systems set is_active = false where game_id = 'nba2k26' and id <> 'ps_nba2k26' and is_active;
update public.point_systems set is_active = false where game_id = 'fc27' and id <> 'ps_fc27' and is_active;
update public.point_systems set is_active = false where game_id = 'fc26' and id <> 'ps_fc26' and is_active;
update public.point_systems set is_active = false where game_id = 'mlb26' and id <> 'ps_mlb26' and is_active;
update public.point_systems set is_active = false where game_id = 'mlb25' and id <> 'ps_mlb25' and is_active;
insert into public.point_systems
  (id, game_id, name, points_per_kill, kill_cap, best_of_games, window_minutes, placement_tiers, is_active)
values
  ('ps_bf6', 'bf6', 'Battlefield 6 Kill Race Scoring', 1, 10, 3, 120, '[{"rankFrom":1,"rankTo":1,"points":15},{"rankFrom":2,"rankTo":2,"points":10},{"rankFrom":3,"rankTo":3,"points":7},{"rankFrom":4,"rankTo":6,"points":4}]'::jsonb, true),
  ('ps_fortnite', 'fortnite', 'Fortnite Kill Race Scoring', 1, 10, 5, 180, '[{"rankFrom":1,"rankTo":1,"points":15},{"rankFrom":2,"rankTo":2,"points":10},{"rankFrom":3,"rankTo":3,"points":7},{"rankFrom":4,"rankTo":5,"points":4},{"rankFrom":6,"rankTo":10,"points":2}]'::jsonb, true),
  ('ps_bo7', 'bo7', 'Black Ops 7 Gunfight Points', 0, null, 3, 60, '[{"rankFrom":1,"rankTo":1,"points":15},{"rankFrom":2,"rankTo":2,"points":10},{"rankFrom":3,"rankTo":3,"points":7},{"rankFrom":4,"rankTo":6,"points":4}]'::jsonb, true),
  ('ps_warzone', 'warzone', 'Warzone Kill Race Scoring', 1, 12, 3, 120, '[{"rankFrom":1,"rankTo":1,"points":15},{"rankFrom":2,"rankTo":2,"points":10},{"rankFrom":3,"rankTo":3,"points":7},{"rankFrom":4,"rankTo":5,"points":4},{"rankFrom":6,"rankTo":10,"points":2}]'::jsonb, true),
  ('ps_mw4', 'mw4', 'Modern Warfare 4 Gunfight Points', 0, null, 3, 60, '[{"rankFrom":1,"rankTo":1,"points":15},{"rankFrom":2,"rankTo":2,"points":10},{"rankFrom":3,"rankTo":3,"points":7},{"rankFrom":4,"rankTo":6,"points":4}]'::jsonb, true),
  ('ps_madden27', 'madden27', 'Madden 27 Match Points', 0, null, 2, 90, '[{"rankFrom":1,"rankTo":1,"points":10},{"rankFrom":2,"rankTo":2,"points":6},{"rankFrom":3,"rankTo":3,"points":3},{"rankFrom":4,"rankTo":8,"points":1}]'::jsonb, true),
  ('ps_cfb27', 'cfb27', 'College Football 27 Match Points', 0, null, 2, 90, '[{"rankFrom":1,"rankTo":1,"points":10},{"rankFrom":2,"rankTo":2,"points":6},{"rankFrom":3,"rankTo":3,"points":3},{"rankFrom":4,"rankTo":8,"points":1}]'::jsonb, true),
  ('ps_nba2k27', 'nba2k27', 'NBA 2K27 Match Points', 0, null, 3, 90, '[{"rankFrom":1,"rankTo":1,"points":12},{"rankFrom":2,"rankTo":2,"points":8},{"rankFrom":3,"rankTo":3,"points":5},{"rankFrom":4,"rankTo":8,"points":2}]'::jsonb, true),
  ('ps_nba2k26', 'nba2k26', 'NBA 2K26 Match Points', 0, null, 3, 90, '[{"rankFrom":1,"rankTo":1,"points":12},{"rankFrom":2,"rankTo":2,"points":8},{"rankFrom":3,"rankTo":3,"points":5},{"rankFrom":4,"rankTo":8,"points":2}]'::jsonb, true),
  ('ps_fc27', 'fc27', 'EA FC 27 Match Points', 0, null, 2, 60, '[{"rankFrom":1,"rankTo":1,"points":10},{"rankFrom":2,"rankTo":2,"points":6},{"rankFrom":3,"rankTo":3,"points":3},{"rankFrom":4,"rankTo":8,"points":1}]'::jsonb, true),
  ('ps_fc26', 'fc26', 'EA FC 26 Match Points', 0, null, 2, 60, '[{"rankFrom":1,"rankTo":1,"points":10},{"rankFrom":2,"rankTo":2,"points":6},{"rankFrom":3,"rankTo":3,"points":3},{"rankFrom":4,"rankTo":8,"points":1}]'::jsonb, true),
  ('ps_mlb26', 'mlb26', 'MLB The Show 26 Series Points', 0, null, 3, 90, '[{"rankFrom":1,"rankTo":1,"points":10},{"rankFrom":2,"rankTo":2,"points":6},{"rankFrom":3,"rankTo":3,"points":3},{"rankFrom":4,"rankTo":8,"points":1}]'::jsonb, true),
  ('ps_mlb25', 'mlb25', 'MLB The Show 25 Series Points', 0, null, 3, 90, '[{"rankFrom":1,"rankTo":1,"points":10},{"rankFrom":2,"rankTo":2,"points":6},{"rankFrom":3,"rankTo":3,"points":3},{"rankFrom":4,"rankTo":8,"points":1}]'::jsonb, true)
on conflict (id) do update set
  game_id = excluded.game_id,
  name = excluded.name,
  points_per_kill = excluded.points_per_kill,
  kill_cap = excluded.kill_cap,
  best_of_games = excluded.best_of_games,
  window_minutes = excluded.window_minutes,
  placement_tiers = excluded.placement_tiers,
  is_active = excluded.is_active;
