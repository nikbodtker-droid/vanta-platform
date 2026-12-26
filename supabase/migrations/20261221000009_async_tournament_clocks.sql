-- ============================================================================
-- VANTA Skill Arena — 0009 Async brackets, 10-minute auto-confirm & clocks
-- PostgreSQL 15+ / Supabase. Run after 0008.
--
-- Backend parity for the "Keep Moving" tournament update:
--   * 10-minute Score Auto-Confirm Window (H2H + bracket rounds) — new default.
--   * Asynchronous Bracket Advancement toggle (single & double elimination).
--   * Universal two-phase clock for paid & free point-system tournaments:
--     Phase 1 Active Play Window (default 120 min) → Phase 2 Submission Grace
--     Buffer (default 35 min, leaderboard locks at 00:00) → Phase 3 Final
--     Leaderboard Audit Window (default 15 min, rewards auto-release at 00:00
--     when no disputes are open).
--   * Fast submission verification: clean Twitch VOD submissions auto-verify;
--     stream.offline / deleted VOD / stat outliers are flagged for the audit.
--   * Free-tournament reward fields on profiles (RP + badges) and tournament
--     prize / clock / bracket state columns.
--
-- NOTE: 'double_elimination' is added to tournament_format here and only
-- referenced at runtime (a freshly added enum value cannot be used in the
-- same transaction).
-- ============================================================================

alter type public.tournament_format add value if not exists 'double_elimination';

-- ----------------------------------------------------------------------------
-- 1) Owner Settings: 10-minute auto-confirm default + new tournament controls
-- ----------------------------------------------------------------------------
alter table public.match_rules_settings
  alter column score_confirm_mins set default 10;

do $$ begin
  alter table public.match_rules_settings drop constraint if exists match_rules_settings_score_confirm_mins_check;
  alter table public.match_rules_settings
    add constraint match_rules_settings_score_confirm_mins_check
    check (score_confirm_mins between 1 and 60);
exception when others then null; end $$;

alter table public.match_rules_settings
  add column if not exists async_bracket_advancement boolean not null default true,
  add column if not exists tournament_play_window_mins integer not null default 120
    check (tournament_play_window_mins between 5 and 720),
  add column if not exists tournament_grace_mins integer not null default 35
    check (tournament_grace_mins between 1 and 180),
  add column if not exists tournament_audit_mins integer not null default 15
    check (tournament_audit_mins between 1 and 120);

-- Migrate the seeded default row from the old 30-minute value to 10 minutes.
update public.match_rules_settings
   set score_confirm_mins = 10
 where score_confirm_mins = 30;

-- ----------------------------------------------------------------------------
-- 2) Free-tournament rewards: profile RP + badge case
-- ----------------------------------------------------------------------------
alter table public.profiles
  add column if not exists rp integer not null default 0 check (rp >= 0),
  add column if not exists badges text[] not null default '{}';

-- ----------------------------------------------------------------------------
-- 3) Tournaments: clock snapshots, async bracket state, awards & prizes
-- ----------------------------------------------------------------------------
alter table public.tournaments
  add column if not exists bracket jsonb not null default '[]'::jsonb,
  add column if not exists bracket_locked_at timestamptz,
  add column if not exists awards jsonb,
  add column if not exists payouts jsonb not null default '[]'::jsonb,
  add column if not exists play_window_mins integer
    check (play_window_mins is null or play_window_mins between 5 and 720),
  add column if not exists grace_mins integer
    check (grace_mins is null or grace_mins between 1 and 180),
  add column if not exists audit_mins integer
    check (audit_mins is null or audit_mins between 1 and 120),
  add column if not exists play_ends_at timestamptz,
  add column if not exists grace_ends_at timestamptz,
  add column if not exists audit_ends_at timestamptz,
  add column if not exists grace_notified_at timestamptz,
  add column if not exists leaderboard_locked_at timestamptz,
  add column if not exists finalized_at timestamptz,
  add column if not exists rewards_released_at timestamptz,
  add column if not exists champion text,
  add column if not exists runner_up text,
  add column if not exists third_place text;

do $$ begin
  alter table public.tournaments add constraint tournaments_bracket_array
    check (jsonb_typeof(bracket) = 'array');
exception when duplicate_object then null; end $$;

do $$ begin
  alter table public.tournaments add constraint tournaments_payouts_array
    check (jsonb_typeof(payouts) = 'array');
exception when duplicate_object then null; end $$;

-- ----------------------------------------------------------------------------
-- 4) Submissions: fast automated verification + Twitch VOD link
-- ----------------------------------------------------------------------------
alter table public.tournament_submissions
  add column if not exists video_url text,
  add column if not exists verification text not null default 'auto_verified'
    check (verification in ('auto_verified', 'flagged')),
  add column if not exists verified_at timestamptz,
  add column if not exists flag_reason text;

-- ----------------------------------------------------------------------------
-- 5) Disputes: link bracket score disputes to a tournament + bracket match
-- ----------------------------------------------------------------------------
alter table public.disputes
  add column if not exists tournament_id text references public.tournaments (id) on delete set null,
  add column if not exists bracket_match_id text;

create unique index if not exists disputes_one_active_per_bracket_match_idx
  on public.disputes (tournament_id, bracket_match_id)
  where tournament_id is not null and bracket_match_id is not null and status in ('open', 'escalated');

-- ----------------------------------------------------------------------------
-- 6) Leaderboard: exclude submissions after the 00:00 grace-buffer lock and
--    keep excluding disqualified games (parity with 0008 + src/lib/tournamentEngine.ts).
-- ----------------------------------------------------------------------------
create or replace function public.get_tournament_leaderboard(p_tournament_id text)
returns table (
  rank bigint,
  user_id uuid,
  username text,
  games_played bigint,
  counted_kills bigint,
  placement_points numeric,
  points numeric
)
language sql
stable
security definer
set search_path = public
as $$
  with ps as (
    -- Same resolution order as submit_tournament_result(): pinned system, else the game's active one.
    select p.*
    from public.point_systems p
    where p.id = coalesce(
      (select t.point_system_id from public.tournaments t where t.id = p_tournament_id),
      (select p2.id
         from public.point_systems p2
         join public.tournaments t2 on t2.game_id = p2.game_id
        where t2.id = p_tournament_id and p2.is_active
        limit 1)
    )
  ),
  scored as (
    select
      s.user_id,
      s.kills,
      s.placement,
      s.created_at,
      public.calc_game_points(ps.points_per_kill, ps.kill_cap, ps.placement_tiers, s.kills, s.placement) as game_points,
      ps.kill_cap,
      ps.placement_tiers,
      ps.best_of_games,
      row_number() over (
        partition by s.user_id
        order by public.calc_game_points(ps.points_per_kill, ps.kill_cap, ps.placement_tiers, s.kills, s.placement) desc,
                 s.created_at asc
      ) as rn
    from public.tournament_submissions s
    join public.tournaments t on t.id = s.tournament_id
    cross join ps
    where s.tournament_id = p_tournament_id
      and s.disqualified = false
      and (t.grace_ends_at is null or s.created_at <= t.grace_ends_at)
  ),
  kept as (
    select * from scored
    where best_of_games is null or rn <= best_of_games
  ),
  agg as (
    select
      k.user_id,
      count(*)::bigint as games_played,
      sum(least(k.kills, coalesce(k.kill_cap, k.kills)))::bigint as counted_kills,
      round(sum(public.calc_placement_bonus(k.placement_tiers, k.placement)), 2) as placement_points,
      round(sum(k.game_points), 2) as points
    from kept k
    group by k.user_id
  )
  select
    row_number() over (
      order by a.points desc, a.counted_kills desc, pr.skill_rating desc, pr.username
    )::bigint as rank,
    a.user_id,
    pr.username,
    a.games_played,
    a.counted_kills,
    a.placement_points,
    a.points
  from agg a
  join public.profiles pr on pr.id = a.user_id;
$$;

-- ----------------------------------------------------------------------------
-- 7) submit_tournament_result: enforce the grace-buffer lock and auto-verify
--    clean Twitch VOD submissions; flag stream.offline / deleted VOD / device
--    flags and stat outliers for the Final Leaderboard Audit Window.
-- ----------------------------------------------------------------------------
create or replace function public.submit_tournament_result(
  p_tournament_id text,
  p_kills integer,
  p_placement integer,
  p_video_id text,
  p_video_timestamp text default '00:00:00'
)
returns public.tournament_submissions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_t public.tournaments;
  v_ps public.point_systems;
  v_points numeric;
  v_count integer;
  v_row public.tournament_submissions;
  v_ts text := coalesce(nullif(trim(p_video_timestamp), ''), '00:00:00');
  v_flagged boolean := false;
  v_flag_reason text := null;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_t from public.tournaments where id = p_tournament_id for share;
  if not found then
    raise exception 'TOURNAMENT_NOT_FOUND';
  end if;
  if v_t.status in ('cancelled', 'completed') then
    raise exception 'TOURNAMENT_CLOSED';
  end if;
  if v_t.status <> 'live' then
    raise exception 'TOURNAMENT_NOT_LIVE: results open when the event goes live';
  end if;
  if v_t.format <> 'kill_race_leaderboard' then
    raise exception 'NOT_KILL_RACE';
  end if;
  -- Phase 2 → 3: once the Submission Grace Buffer hits 00:00 the leaderboard locks.
  if v_t.grace_ends_at is not null and (v_t.leaderboard_locked_at is not null or now() >= v_t.grace_ends_at) then
    raise exception 'LEADERBOARD_LOCKED: late or unsubmitted scores are excluded';
  end if;
  if not exists (
    select 1 from public.tournament_registrations
    where tournament_id = p_tournament_id and user_id = v_uid
  ) then
    raise exception 'NOT_REGISTERED';
  end if;
  if p_kills is null or p_kills < 0 or p_kills > 99 then
    raise exception 'INVALID_KILLS';
  end if;
  if p_placement is null or p_placement < 1 or p_placement > 100 then
    raise exception 'INVALID_PLACEMENT';
  end if;
  if p_video_id is null or p_video_id !~ '^[0-9]{6,32}$' then
    raise exception 'INVALID_VIDEO_ID';
  end if;
  select count(*) into v_count
  from public.tournament_submissions
  where tournament_id = p_tournament_id and user_id = v_uid;
  if v_count >= 12 then
    raise exception 'SUBMISSION_LIMIT';
  end if;
  select * into v_ps from public.point_systems
  where id = coalesce(
    v_t.point_system_id,
    (select id from public.point_systems where game_id = v_t.game_id and is_active limit 1)
  );
  if not found then
    raise exception 'NO_POINT_SYSTEM';
  end if;

  v_points := public.calc_game_points(v_ps.points_per_kill, v_ps.kill_cap, v_ps.placement_tiers, p_kills, p_placement);

  -- Fast automated verification. Clean submissions with a Twitch VOD verify immediately;
  -- unresolved stream.offline / deleted_vod / duplicate_device flags or stat outliers are flagged.
  if exists (
    select 1 from public.anti_cheat_flags f
    where f.user_id = v_uid
      and f.resolved = false
      and f.type in ('stream_offline', 'deleted_vod', 'duplicate_device')
  ) then
    v_flagged := true;
    v_flag_reason := 'Twitch stream / VOD flag on file (stream.offline or deleted VOD)';
  end if;
  if p_kills > coalesce(v_ps.kill_cap * 2, 35) then
    v_flagged := true;
    v_flag_reason := coalesce(v_flag_reason || ' · ', '') ||
      'Stat outlier: ' || p_kills || ' kills exceeds ' || coalesce(v_ps.kill_cap * 2, 35);
  end if;

  insert into public.tournament_submissions (
    tournament_id, user_id, kills, placement, calculated_points, video_id, video_url,
    video_timestamp, breakdown, verification, verified_at, flag_reason
  ) values (
    p_tournament_id, v_uid, p_kills, p_placement, v_points, p_video_id,
    'https://twitch.tv/videos/' || p_video_id,
    v_ts,
    jsonb_build_object(
      'point_system_id', v_ps.id,
      'point_system_name', v_ps.name,
      'points_per_kill', v_ps.points_per_kill,
      'kill_cap', v_ps.kill_cap,
      'counted_kills', least(p_kills, coalesce(v_ps.kill_cap, p_kills)),
      'placement_points', public.calc_placement_bonus(v_ps.placement_tiers, p_placement)
    ),
    case when v_flagged then 'flagged' else 'auto_verified' end,
    case when v_flagged then null else now() end,
    v_flag_reason
  )
  returning * into v_row;

  return v_row;
end;
$$;

-- ----------------------------------------------------------------------------
-- 8) Service-role helper: lock the leaderboard once the grace buffer ends.
--    (Call from cron / the tournament tick worker. Returns the tournament row;
--    if the grace buffer has not ended or the event is not live, it is unchanged.)
-- ----------------------------------------------------------------------------
create or replace function public.lock_tournament_leaderboard(p_tournament_id text)
returns public.tournaments
language plpgsql
security definer
set search_path = public
as $$
declare
  v_t public.tournaments;
begin
  select * into v_t from public.tournaments where id = p_tournament_id for update;
  if not found then
    raise exception 'TOURNAMENT_NOT_FOUND';
  end if;
  if v_t.status <> 'live' or v_t.grace_ends_at is null or now() < v_t.grace_ends_at then
    return v_t;
  end if;
  update public.tournaments
     set grace_notified_at = coalesce(grace_notified_at, grace_ends_at),
         leaderboard_locked_at = coalesce(leaderboard_locked_at, grace_ends_at)
   where id = p_tournament_id
   returning * into v_t;
  return v_t;
end;
$$;

revoke all on function public.lock_tournament_leaderboard(text) from public, anon, authenticated;
grant execute on function public.lock_tournament_leaderboard(text) to service_role;
