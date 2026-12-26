-- ============================================================================
-- VANTA Skill Arena — 20261225000009_player_profile_inspector.sql
-- Player Profile Page + Staff / HR / Manager / Owner Player Inspector.
--
-- Additive only:
--   * profiles.in_game_gamertag + profiles.gamertag_history (editable through
--     update_my_in_game_gamertag only; locked during active commitments)
--   * player_compliance_profiles — staff-only device fingerprint / multi-account
--     flags (never readable by players)
--   * player_discipline_actions — append-only staff-only manual warning / strike
--     / suspension / ban log (never readable by players)
--   * public profile RPC returns public identity, career stats, per-game stats
--     and match history with 7-day highlight clips. It NEVER returns discipline
--     counters, strike history, staff notes, email, wallet or device data.
--   * staff_search_players / staff_get_player_inspector /
--     staff_issue_player_discipline — SECURITY DEFINER RPCs gated by the
--     existing has_permission() role helper (overview.view / enforcement.manage)
--     and logged to staff_audit_logs.
--
-- Existing withdrawal math is NOT modified. The staff withdrawal breakdown calls
-- the existing free_withdrawal_allowance(), tax_year_net_winnings(),
-- tax_year_affiliate_commissions(), w9_required_for_payout(), is_vip_active()
-- and platform_settings/treasury_settings values with the exact quote_withdrawal
-- formula so staff see the same figures the player receives.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) profiles: in-game gamertag + history
-- ----------------------------------------------------------------------------
alter table public.profiles
  add column if not exists in_game_gamertag text,
  add column if not exists gamertag_history jsonb not null default '[]'::jsonb;

do $$ begin
  if not exists (
    select 1 from pg_constraint where conname = 'profiles_in_game_gamertag_check'
  ) then
    alter table public.profiles add constraint profiles_in_game_gamertag_check
      check (in_game_gamertag is null or in_game_gamertag ~ '^[A-Za-z0-9_.\-#\[\] ]{2,32}$');
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'profiles_gamertag_history_array_check'
  ) then
    alter table public.profiles add constraint profiles_gamertag_history_array_check
      check (jsonb_typeof(gamertag_history) = 'array');
  end if;
end $$;

create index if not exists profiles_in_game_gamertag_idx
  on public.profiles (lower(in_game_gamertag)) where in_game_gamertag is not null;
create index if not exists profiles_twitch_username_idx
  on public.profiles (lower(twitch_username)) where twitch_username is not null;

-- Backfill current gamertag from the legacy linked_gamertags map (first valid tag).
with first_tag as (
  select distinct on (p.id) p.id, left(btrim(e.value), 32) as tag
  from public.profiles p
  cross join lateral jsonb_each_text(
    case when jsonb_typeof(p.linked_gamertags) = 'object' then p.linked_gamertags else '{}'::jsonb end
  ) e
  where p.in_game_gamertag is null
    and btrim(coalesce(e.value, '')) ~ '^[A-Za-z0-9_.\-#\[\] ]{2,32}$'
  order by p.id, e.key
)
update public.profiles p
set in_game_gamertag = f.tag
from first_tag f
where p.id = f.id and p.in_game_gamertag is null;

-- ----------------------------------------------------------------------------
-- 2) player_compliance_profiles (staff-only; no player access)
-- ----------------------------------------------------------------------------
create table if not exists public.player_compliance_profiles (
  player_id uuid primary key references public.profiles (id) on delete cascade,
  device_fingerprint text check (device_fingerprint is null or char_length(device_fingerprint) <= 200),
  multi_account_flags jsonb not null default '[]'::jsonb
    check (jsonb_typeof(multi_account_flags) = 'array'),
  updated_at timestamptz not null default now()
);

drop trigger if exists player_compliance_profiles_updated_at on public.player_compliance_profiles;
create trigger player_compliance_profiles_updated_at
  before update on public.player_compliance_profiles
  for each row execute function public.set_updated_at();

alter table public.player_compliance_profiles enable row level security;
revoke all on public.player_compliance_profiles from anon, authenticated;
grant select on public.player_compliance_profiles to authenticated;
grant all on public.player_compliance_profiles to service_role;

drop policy if exists player_compliance_profiles_staff_read on public.player_compliance_profiles;
create policy player_compliance_profiles_staff_read
  on public.player_compliance_profiles for select to authenticated
  using (public.has_permission('overview.view'));

-- ----------------------------------------------------------------------------
-- 3) player_discipline_actions (staff-only manual warning / strike / status)
-- ----------------------------------------------------------------------------
create table if not exists public.player_discipline_actions (
  id uuid primary key default gen_random_uuid(),
  player_id uuid not null references public.profiles (id) on delete cascade,
  action_type text not null check (action_type in ('warning', 'strike', 'suspend', 'ban', 'reinstate')),
  reason text not null check (char_length(btrim(reason)) between 3 and 500),
  notes text check (notes is null or char_length(notes) <= 1000),
  linked_match_id uuid references public.matches (id) on delete set null,
  linked_tournament_match_id text check (linked_tournament_match_id is null or char_length(linked_tournament_match_id) <= 120),
  linked_case_id uuid references public.dispute_cases (id) on delete set null,
  suspended_until timestamptz,
  issued_by uuid references public.profiles (id) on delete set null,
  issued_by_name text,
  issued_by_role public.app_role not null,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now()
);

create index if not exists player_discipline_actions_player_idx
  on public.player_discipline_actions (player_id, created_at desc);

alter table public.player_discipline_actions enable row level security;
revoke all on public.player_discipline_actions from anon, authenticated;
grant select on public.player_discipline_actions to authenticated;
grant all on public.player_discipline_actions to service_role;

drop policy if exists player_discipline_actions_staff_read on public.player_discipline_actions;
create policy player_discipline_actions_staff_read
  on public.player_discipline_actions for select to authenticated
  using (public.has_permission('overview.view'));

-- ----------------------------------------------------------------------------
-- 4) Internal helpers (never callable by browser roles)
-- ----------------------------------------------------------------------------

create or replace function public._jsonb_stat_number(p_obj jsonb, p_key text)
returns numeric
language sql
immutable
as $$
  select case
    when p_obj is null or jsonb_typeof(p_obj) <> 'object' then null
    when jsonb_typeof(p_obj -> p_key) = 'number' then (p_obj ->> p_key)::numeric
    when jsonb_typeof(p_obj -> p_key) = 'string'
      and (p_obj ->> p_key) ~ '^-?[0-9]+(\.[0-9]+)?$' then (p_obj ->> p_key)::numeric
    else null
  end;
$$;

create or replace function public._match_side_for_player(p_match_id uuid, p_user uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when m.player_a = p_user then 'player1'
    when m.player_b = p_user then 'player2'
    when exists (
      select 1 from public.match_team_members tm
      where tm.match_id = m.id and tm.user_id = p_user and tm.team_side = 'A'
    ) then 'player1'
    when exists (
      select 1 from public.match_team_members tm
      where tm.match_id = m.id and tm.user_id = p_user and tm.team_side = 'B'
    ) then 'player2'
    when jsonb_typeof(coalesce(m.team_roster, '{}'::jsonb)) = 'object' and exists (
      select 1 from jsonb_array_elements(coalesce(m.team_roster -> 'player1', '[]'::jsonb)) e
      where e ->> 'user_id' = p_user::text
    ) then 'player1'
    when jsonb_typeof(coalesce(m.team_roster, '{}'::jsonb)) = 'object' and exists (
      select 1 from jsonb_array_elements(coalesce(m.team_roster -> 'player2', '[]'::jsonb)) e
      where e ->> 'user_id' = p_user::text
    ) then 'player2'
    when p_user in (m.teammate1_id, m.teammate3_id) then 'player1'
    when p_user = m.teammate2_id then 'player2'
    else null
  end
  from public.matches m
  where m.id = p_match_id;
$$;

create or replace function public._player_side_in_settlement(p_settlement_id uuid, p_user uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when s.player_1_id = p_user then 'player1'
    when s.player_2_id = p_user then 'player2'
    when jsonb_typeof(coalesce(s.team_roster, '{}'::jsonb)) = 'object' and exists (
      select 1 from jsonb_array_elements(coalesce(s.team_roster -> 'player1', '[]'::jsonb)) e
      where e ->> 'user_id' = p_user::text
    ) then 'player1'
    when jsonb_typeof(coalesce(s.team_roster, '{}'::jsonb)) = 'object' and exists (
      select 1 from jsonb_array_elements(coalesce(s.team_roster -> 'player2', '[]'::jsonb)) e
      where e ->> 'user_id' = p_user::text
    ) then 'player2'
    else null
  end
  from public.match_settlements s
  where s.id = p_settlement_id;
$$;

create or replace function public._display_match_status(
  p_raw text,
  p_settlement_status text,
  p_resolution_rule text,
  p_has_dispute boolean,
  p_has_no_show boolean
) returns text
language plpgsql
immutable
as $$
begin
  if lower(coalesce(p_resolution_rule, '')) = 'void'
     or lower(coalesce(p_raw, '')) in ('voided', 'cancelled', 'void') then
    return 'VOIDED';
  end if;
  if lower(coalesce(p_raw, '')) = 'disputed'
     or upper(coalesce(p_settlement_status, '')) = 'DISPUTED'
     or coalesce(p_has_dispute, false) then
    return 'DISPUTED';
  end if;
  if coalesce(p_has_no_show, false)
     or lower(coalesce(p_resolution_rule, '')) = 'no_show_forfeit'
     or lower(coalesce(p_raw, '')) in ('expired', 'forfeit') then
    return 'FORFEIT';
  end if;
  if lower(coalesce(p_raw, '')) = 'completed'
     or upper(coalesce(p_settlement_status, '')) = 'COMPLETED' then
    return 'COMPLETED';
  end if;
  return upper(coalesce(nullif(p_raw, ''), 'UNKNOWN'));
end;
$$;

-- 10-second AI highlight clips, strictly inside the 7-day retention window.
create or replace function public._match_clips_json(
  p_h2h_id uuid,
  p_tournament_id text,
  p_tournament_match_id text,
  p_side text
) returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id,
    'artifact_type', a.artifact_type,
    'label', a.label,
    'url', a.url,
    'playable_url', coalesce(
      nullif(a.url, ''),
      case when a.twitch_clip_id is not null then 'https://clips.twitch.tv/' || a.twitch_clip_id end,
      case when a.twitch_video_id is not null then 'https://www.twitch.tv/videos/' || a.twitch_video_id end
    ),
    'twitch_clip_id', a.twitch_clip_id,
    'twitch_video_id', a.twitch_video_id,
    'storage_bucket', a.storage_bucket,
    'storage_path', a.storage_path,
    'video_seconds', a.video_seconds,
    'metadata', a.metadata,
    'created_at', a.created_at,
    'expires_at', coalesce(a.purge_after, a.created_at + interval '7 days')
  ) order by a.created_at desc), '[]'::jsonb)
  from public.ai_evidence_artifacts a
  where a.artifact_type = 'clip'
    and a.created_at >= now() - interval '7 days'
    and a.purged_at is null
    and (a.purge_after is null or a.purge_after > now())
    and (p_side is null or a.player_slot is null or a.player_slot = p_side)
    and (
      (p_h2h_id is not null and a.h2h_match_id = p_h2h_id)
      or (p_tournament_id is not null and a.tournament_id = p_tournament_id
          and a.tournament_match_id = p_tournament_match_id)
    );
$$;

create or replace function public._match_dispute_cases_json(
  p_h2h_id uuid,
  p_tournament_id text,
  p_tournament_match_id text,
  p_case_id uuid
) returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with combined as (
    select c.id, 'ai_dispute'::text as source, c.case_type::text as case_type,
      c.status, c.reason, c.resolution, c.created_at
    from public.dispute_cases c
    where (p_h2h_id is not null and c.h2h_match_id = p_h2h_id)
       or (p_tournament_id is not null and c.tournament_id = p_tournament_id
           and c.tournament_match_id = p_tournament_match_id)
       or (p_case_id is not null and c.id = p_case_id)
    union all
    select d.id, 'legacy_dispute'::text, 'legacy_dispute'::text,
      d.status::text, d.reason, d.resolution::text, d.created_at
    from public.disputes d
    where (p_h2h_id is not null and d.match_id = p_h2h_id)
       or (p_tournament_id is not null and d.tournament_id = p_tournament_id
           and d.bracket_match_id = p_tournament_match_id)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id,
    'source', c.source,
    'case_type', c.case_type,
    'status', c.status,
    'reason', c.reason,
    'resolution', c.resolution,
    'created_at', c.created_at
  ) order by c.created_at desc), '[]'::jsonb)
  from combined c;
$$;

create or replace function public._match_ledger_json(
  p_user uuid,
  p_h2h_id uuid,
  p_tournament_id text
) returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', lt.id,
    'type', lt.type::text,
    'amount', lt.amount,
    'status', lt.status::text,
    'reference', lt.reference,
    'title', lt.title,
    'detail', lt.detail,
    'metadata', lt.metadata,
    'created_at', lt.created_at
  ) order by lt.created_at desc), '[]'::jsonb)
  from public.ledger_transactions lt
  where lt.user_id = p_user
    and (
      (p_h2h_id is not null and (
        lt.metadata ->> 'match_id' = p_h2h_id::text
        or lt.reference = 'h2h-payout:' || p_h2h_id::text
        or lt.reference like 'h2h-payout:' || p_h2h_id::text || ':%'
        or lt.reference like 'h2h:' || p_h2h_id::text || ':%'
      ))
      or (p_tournament_id is not null and lt.metadata ->> 'tournament_id' = p_tournament_id)
    );
$$;

-- Active commitment lock: matches in progress (plus paid open wagers) and live
-- tournaments. p_paid_only=true locks gamertag edits only for paid wagers.
create or replace function public._profile_active_commitment(p_user uuid, p_paid_only boolean default false)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_username text;
begin
  if p_user is null then return null; end if;
  select p.username into v_username from public.profiles p where p.id = p_user;

  if exists (
    select 1 from public.matches m
    where (
        m.player_a = p_user or m.player_b = p_user
        or m.teammate1_id = p_user or m.teammate2_id = p_user or m.teammate3_id = p_user
        or exists (select 1 from public.match_team_members tm where tm.match_id = m.id and tm.user_id = p_user)
      )
      and (
        m.status in ('locked', 'ready_check', 'live', 'score_reported', 'disputed')
        or (m.status = 'open' and (coalesce(m.entry_fee, 0) > 0 or coalesce(m.prize_pool, 0) > 0))
      )
      and (not p_paid_only or coalesce(m.entry_fee, 0) > 0 or coalesce(m.prize_pool, 0) > 0)
  ) then
    return 'An active match is in progress';
  end if;

  if exists (
    select 1 from public.tournaments t
    where t.status = 'live'
      and (not p_paid_only or coalesce(t.entry_fee, 0) > 0 or coalesce(t.guaranteed_prize_pool, 0) > 0)
      and (
        exists (
          select 1 from public.tournament_entries_base e
          where e.tournament_id = t.id
            and (e.captain_id = p_user or e.teammate_id = p_user)
            and e.status = 'locked'
        )
        or exists (
          select 1 from public.tournament_registrations tr
          where tr.tournament_id = t.id and tr.user_id = p_user
        )
        or (v_username is not null and exists (
          select 1 from jsonb_array_elements(coalesce(t.bracket, '[]'::jsonb)) b
          where b ->> 'playerA' = v_username or b ->> 'playerB' = v_username
        ))
      )
  ) then
    return 'An active tournament is in progress';
  end if;

  return null;
end;
$$;

-- ----------------------------------------------------------------------------
-- 5) Player self-service: lock state + in-game gamertag update
-- ----------------------------------------------------------------------------

create or replace function public.get_my_profile_lock()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_gamertag_reason text;
  v_twitch_reason text;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  v_gamertag_reason := public._profile_active_commitment(v_uid, true);
  v_twitch_reason := public._profile_active_commitment(v_uid, false);
  return jsonb_build_object(
    'gamertag_locked', v_gamertag_reason is not null,
    'gamertag_reason', v_gamertag_reason,
    'twitch_locked', v_twitch_reason is not null,
    'twitch_reason', v_twitch_reason,
    'reason', coalesce(v_twitch_reason, v_gamertag_reason)
  );
end;
$$;

create or replace function public.update_my_in_game_gamertag(p_gamertag text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_clean text;
  v_lock text;
  v_p public.profiles;
  v_history jsonb;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  v_lock := public._profile_active_commitment(v_uid, true);
  if v_lock is not null then
    raise exception 'GAMERTAG_LOCKED: % — gamertag changes are locked until the match or tournament ends.', v_lock;
  end if;
  v_clean := btrim(coalesce(p_gamertag, ''));
  if v_clean !~ '^[A-Za-z0-9_.\-#\[\] ]{2,32}$' then
    raise exception 'INVALID_GAMERTAG: Use 2–32 letters, numbers, spaces, or _ . - # [ ] characters.';
  end if;
  select * into v_p from public.profiles where id = v_uid for update;
  if not found then raise exception 'PROFILE_NOT_FOUND'; end if;
  v_history := coalesce(v_p.gamertag_history, '[]'::jsonb);
  if v_p.in_game_gamertag is distinct from v_clean then
    if coalesce(btrim(v_p.in_game_gamertag), '') <> '' then
      v_history := v_history || jsonb_build_array(jsonb_build_object(
        'gamertag', v_p.in_game_gamertag,
        'replaced_at', now(),
        'replaced_by', v_uid
      ));
    end if;
    update public.profiles
    set in_game_gamertag = v_clean, gamertag_history = v_history
    where id = v_uid;
  end if;
  return jsonb_build_object(
    'ok', true,
    'in_game_gamertag', v_clean,
    'gamertag_history', v_history
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 6) Per-game career stats (settled AI stats + match_telemetry fallback)
-- ----------------------------------------------------------------------------

create or replace function public._player_game_stats(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_by_game jsonb := '{}'::jsonb;
  r record;
  v_side text;
  v_stats jsonb;
  v_sec jsonb;
  v_comb jsonb;
  v_tel jsonb;
  v_telcomb jsonb;
  v_primary numeric;
  v_damage_ai numeric;
  v_kills numeric;
  v_damage numeric;
  v_assists numeric;
  v_contracts numeric;
  v_points numeric;
  v_key text;
  v_cur jsonb;
begin
  for r in
    select s.id, s.ai_stats, s.primary_metric,
      public._player_side_in_settlement(s.id, p_user) as side,
      s.ai_1_primary, s.ai_2_primary, s.ai_1_damage, s.ai_2_damage,
      coalesce(m.game_id, t.game_id, s.game_id) as game_id,
      coalesce(g.name, nullif(btrim(m.game_title), ''), t.title, s.game_id) as game_title,
      m.id as h2h_match_id, s.tournament_id, s.tournament_match_id
    from public.match_settlements s
    left join public.matches m on m.id = s.h2h_match_id
    left join public.tournaments t on t.id = s.tournament_id
    left join public.games_config g on g.id = coalesce(m.game_id, t.game_id, s.game_id)
    where s.status = 'COMPLETED'
      and public._player_side_in_settlement(s.id, p_user) is not null
  loop
    v_side := r.side;
    v_stats := coalesce(r.ai_stats -> v_side, '{}'::jsonb);
    v_sec := coalesce(v_stats -> 'secondary_stats', '{}'::jsonb);
    v_comb := case when jsonb_typeof(v_stats) = 'object' then v_sec || v_stats else v_sec end;

    select p.payload into v_tel
    from public.match_telemetry p
    where p.player_slot = v_side
      and p.kind in ('ocr', 'scoreboard', 'other')
      and (
        (r.h2h_match_id is not null and p.h2h_match_id = r.h2h_match_id)
        or (r.tournament_id is not null and p.tournament_id = r.tournament_id
            and p.tournament_match_id = r.tournament_match_id)
      )
    order by p.recorded_at desc
    limit 1;

    v_telcomb := coalesce(v_tel -> 'secondary_stats', '{}'::jsonb)
      || coalesce(v_tel -> 'stats', '{}'::jsonb)
      || case when jsonb_typeof(v_tel) = 'object' then v_tel else '{}'::jsonb end;

    if v_side = 'player1' then
      v_primary := r.ai_1_primary;
      v_damage_ai := r.ai_1_damage;
    else
      v_primary := r.ai_2_primary;
      v_damage_ai := r.ai_2_damage;
    end if;

    v_kills := coalesce(
      public._jsonb_stat_number(v_comb, 'kills'),
      case when lower(coalesce(r.primary_metric, '')) = 'kills' then v_primary end,
      public._jsonb_stat_number(v_telcomb, 'kills'),
      0
    );
    v_damage := coalesce(
      public._jsonb_stat_number(v_comb, 'damage'),
      v_damage_ai,
      case when lower(coalesce(r.primary_metric, '')) = 'damage' then v_primary end,
      public._jsonb_stat_number(v_telcomb, 'damage'),
      0
    );
    v_assists := coalesce(
      public._jsonb_stat_number(v_comb, 'assists'),
      case when lower(coalesce(r.primary_metric, '')) = 'assists' then v_primary end,
      public._jsonb_stat_number(v_telcomb, 'assists'),
      0
    );
    v_contracts := coalesce(
      public._jsonb_stat_number(v_comb, 'contracts'),
      case when lower(coalesce(r.primary_metric, '')) = 'contracts' then v_primary end,
      public._jsonb_stat_number(v_telcomb, 'contracts'),
      0
    );
    v_points := coalesce(
      public._jsonb_stat_number(v_comb, 'points'),
      case when lower(coalesce(r.primary_metric, '')) = 'points' then v_primary end,
      public._jsonb_stat_number(v_telcomb, 'points'),
      0
    );

    v_key := coalesce(r.game_id, 'unknown');
    v_cur := coalesce(v_by_game -> v_key, jsonb_build_object(
      'game_id', v_key, 'game_title', coalesce(r.game_title, v_key), 'matches', 0,
      'kills', 0, 'damage', 0, 'assists', 0, 'contracts', 0, 'points', 0
    ));
    v_by_game := jsonb_set(v_by_game, array[v_key], jsonb_build_object(
      'game_id', v_key,
      'game_title', coalesce(nullif(v_cur ->> 'game_title', ''), r.game_title, v_key),
      'matches', coalesce((v_cur ->> 'matches')::int, 0) + 1,
      'kills', round(coalesce((v_cur ->> 'kills')::numeric, 0) + v_kills, 2),
      'damage', round(coalesce((v_cur ->> 'damage')::numeric, 0) + v_damage, 2),
      'assists', round(coalesce((v_cur ->> 'assists')::numeric, 0) + v_assists, 2),
      'contracts', round(coalesce((v_cur ->> 'contracts')::numeric, 0) + v_contracts, 2),
      'points', round(coalesce((v_cur ->> 'points')::numeric, 0) + v_points, 2)
    ));
  end loop;

  return (
    select coalesce(jsonb_agg(x.value order by x.value ->> 'game_title'), '[]'::jsonb)
    from jsonb_each(v_by_game) x
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 7) Public player profile builder (NEVER includes discipline / private data)
-- ----------------------------------------------------------------------------

create or replace function public._build_public_player_profile(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_p public.profiles;
  v_vip boolean := false;
  v_vip_plan text;
  v_twitch_login text;
  v_wins integer := 0;
  v_losses integer := 0;
  v_total_results integer := 0;
  v_streak_open boolean := true;
  v_streak integer := 0;
  v_win_rate numeric := 0;
  v_earnings numeric := 0;
  v_game_stats jsonb := '[]'::jsonb;
  v_history jsonb := '[]'::jsonb;
  r record;
  v_side text;
  v_won boolean;
  v_result text;
  v_status text;
  v_opponent text;
  v_score_own numeric;
  v_score_opp numeric;
  v_payout numeric;
  v_clips jsonb;
  v_ai_verified boolean;
  v_bracket_winner text;
  v_bracket_a numeric;
  v_bracket_b numeric;
  v_bracket_status text;
begin
  select * into v_p from public.profiles where id = p_user;
  if not found then return null; end if;

  v_vip := public.is_vip_active(p_user);
  select vm.plan_name into v_vip_plan
  from public.vip_memberships vm where vm.user_id = p_user limit 1;

  v_twitch_login := null;
  select t.login into v_twitch_login
  from public.twitch_oauth_tokens t
  where (v_p.twitch_user_id is not null and t.twitch_user_id = v_p.twitch_user_id)
     or (v_p.twitch_username is not null and lower(t.login) = lower(v_p.twitch_username))
  order by t.updated_at desc
  limit 1;
  v_twitch_login := coalesce(v_twitch_login, v_p.twitch_username);

  v_game_stats := public._player_game_stats(p_user);

  -- Career win/loss + current win streak from settled H2H + bracket settlements.
  for r in
    select m.id::text as match_id, coalesce(m.completed_at, m.updated_at, m.created_at) as occurred_at,
      public._match_side_for_player(m.id, p_user) as side,
      m.player_a, m.player_b, m.winner_id,
      null::text as winner_slot, null::uuid as team_winner_id
    from public.matches m
    where m.status = 'completed' and coalesce(m.format, '') <> 'tournament'
      and m.winner_id is not null
      and public._match_side_for_player(m.id, p_user) is not null
    union all
    select s.tournament_id || ':' || s.tournament_match_id,
      coalesce(s.finalized_at, s.updated_at, s.created_at),
      public._player_side_in_settlement(s.id, p_user),
      null::uuid, null::uuid, null::uuid, s.winner_slot, s.team_winner_id
    from public.match_settlements s
    where s.match_type = 'TOURNAMENT' and s.status = 'COMPLETED' and s.winner_slot is not null
      and public._player_side_in_settlement(s.id, p_user) is not null
    order by 2 desc
  loop
    v_side := r.side;
    if r.winner_slot is not null then
      v_won := (r.winner_slot = v_side);
    elsif r.team_winner_id is not null and r.team_winner_id = p_user then
      v_won := true;
    elsif r.winner_id is not null then
      v_won := (v_side = 'player1' and r.winner_id = r.player_a)
        or (v_side = 'player2' and r.winner_id = r.player_b);
    else
      v_won := null;
    end if;
    if v_won is true then
      v_wins := v_wins + 1;
      v_total_results := v_total_results + 1;
      if v_streak_open then v_streak := v_streak + 1; end if;
    elsif v_won is false then
      v_losses := v_losses + 1;
      v_total_results := v_total_results + 1;
      v_streak_open := false;
    end if;
  end loop;
  if v_total_results = 0 then
    v_wins := coalesce(v_p.wins, 0);
    v_losses := coalesce(v_p.losses, 0);
  end if;
  v_win_rate := round(100.0 * v_wins / greatest(v_wins + v_losses, 1), 1);

  select coalesce(sum(lt.amount), 0) into v_earnings
  from public.ledger_transactions lt
  where lt.user_id = p_user and lt.type = 'prize_payout' and lt.status = 'posted';

  -- H2H match history (terminal matches only).
  for r in
    select m.id, m.player_a, m.player_b, m.winner_id, m.player_a_score, m.player_b_score,
      m.status::text as raw_status, m.dispute_status, m.entry_fee,
      coalesce(nullif(btrim(m.game_title), ''), g.name, m.game_id) as game_title, m.game_id,
      coalesce(nullif(btrim(m.format_name), ''), m.format, 'Match') as format_label,
      coalesce(m.completed_at, m.updated_at, m.created_at) as occurred_at, m.completed_at,
      public._match_side_for_player(m.id, p_user) as side,
      p1.username as p1_name, p2.username as p2_name,
      s.id as settlement_id, s.status as settlement_status, s.resolution_rule, s.ai_confidence,
      s.primary_label, s.secondary_label, s.ai_1_primary, s.ai_2_primary,
      (select count(*) > 0 from public.strikes st where st.kind = 'no_show' and st.match_id = m.id) as has_no_show,
      exists (
        select 1 from public.dispute_cases c
        where c.h2h_match_id = m.id and c.status in ('open', 'under_review', 'escalated')
      ) as has_dispute
    from public.matches m
    left join public.games_config g on g.id = m.game_id
    left join public.profiles p1 on p1.id = m.player_a
    left join public.profiles p2 on p2.id = m.player_b
    left join public.match_settlements s on s.h2h_match_id = m.id
    where public._match_side_for_player(m.id, p_user) is not null
      and coalesce(m.format, '') <> 'tournament'
      and (m.status in ('completed', 'voided', 'cancelled', 'expired', 'disputed')
           or s.status in ('COMPLETED', 'DISPUTED'))
  loop
    v_side := r.side;
    v_status := public._display_match_status(
      r.raw_status, r.settlement_status, r.resolution_rule, r.has_dispute, r.has_no_show
    );
    if r.winner_id is not null then
      v_won := (v_side = 'player1' and r.winner_id = r.player_a)
        or (v_side = 'player2' and r.winner_id = r.player_b);
    else
      v_won := null;
    end if;
    v_result := case
      when v_status = 'VOIDED' then 'VOID'
      when v_won is true then 'WIN'
      when v_won is false then 'LOSS'
      else 'DRAW'
    end;
    if v_side = 'player1' then
      v_score_own := coalesce(r.player_a_score::numeric, r.ai_1_primary);
      v_score_opp := coalesce(r.player_b_score::numeric, r.ai_2_primary);
      v_opponent := coalesce(nullif(r.p2_name, ''), 'Opponent');
    else
      v_score_own := coalesce(r.player_b_score::numeric, r.ai_2_primary);
      v_score_opp := coalesce(r.player_a_score::numeric, r.ai_1_primary);
      v_opponent := coalesce(nullif(r.p1_name, ''), 'Opponent');
    end if;
    select coalesce(sum(lt.amount), 0) into v_payout
    from public.ledger_transactions lt
    where lt.user_id = p_user and lt.type = 'prize_payout' and lt.status = 'posted'
      and (
        lt.metadata ->> 'match_id' = r.id::text
        or lt.reference = 'h2h-payout:' || r.id::text
        or lt.reference like 'h2h-payout:' || r.id::text || ':%'
      );
    v_clips := public._match_clips_json(r.id, null, null, v_side);
    v_ai_verified := r.settlement_id is not null
      and upper(coalesce(r.settlement_status, '')) = 'COMPLETED'
      and coalesce(r.resolution_rule, '') in (
        'THREE_WAY_MATCH', 'TWO_OF_THREE_AI', 'TIMEOUT_ONE_SUBMITTER', 'TIMEOUT_AI_ONLY'
      );
    v_history := v_history || jsonb_build_array(jsonb_build_object(
      'id', r.id::text,
      'match_id', r.id::text,
      'match_type', 'H2H',
      'tournament_id', null,
      'tournament_match_id', null,
      'tournament_title', null,
      'opponent_username', v_opponent,
      'game_id', r.game_id,
      'game_title', r.game_title,
      'format', r.format_label,
      'entry_fee', r.entry_fee,
      'payout', v_payout,
      'score_own', v_score_own,
      'score_opponent', v_score_opp,
      'primary_label', r.primary_label,
      'secondary_label', r.secondary_label,
      'result', v_result,
      'status', v_status,
      'ai_verified', v_ai_verified,
      'resolution_rule', r.resolution_rule,
      'ai_confidence', r.ai_confidence,
      'occurred_at', r.occurred_at,
      'completed_at', r.completed_at,
      'clips', v_clips
    ));
  end loop;

  -- Bracket tournament match history (settled matches).
  for r in
    select s.id as settlement_id, s.tournament_id, s.tournament_match_id, s.status as settlement_status,
      s.resolution_rule, s.ai_confidence, s.primary_label, s.secondary_label,
      s.ai_1_primary, s.ai_2_primary, s.winner_slot, s.team_winner_id, s.dispute_case_id,
      coalesce(s.finalized_at, s.updated_at, s.created_at) as occurred_at, s.finalized_at,
      public._player_side_in_settlement(s.id, p_user) as side,
      t.title as tournament_title, t.game_id, coalesce(g.name, t.game_id) as game_title,
      t.entry_fee, p1.username as p1_name, p2.username as p2_name,
      tb.bm as bracket_match,
      (select b.claim_1 from public.blind_submissions b
        where b.settlement_id = s.id and b.player_slot = 'player1' and b.phase = 'primary'
        order by b.round_no desc, b.submitted_at desc limit 1) as claim_p1,
      (select b.claim_1 from public.blind_submissions b
        where b.settlement_id = s.id and b.player_slot = 'player2' and b.phase = 'primary'
        order by b.round_no desc, b.submitted_at desc limit 1) as claim_p2,
      exists (
        select 1 from public.dispute_cases c
        where c.tournament_id = s.tournament_id and c.tournament_match_id = s.tournament_match_id
          and c.status in ('open', 'under_review', 'escalated')
      ) as has_dispute
    from public.match_settlements s
    join public.tournaments t on t.id = s.tournament_id
    left join public.games_config g on g.id = t.game_id
    left join public.profiles p1 on p1.id = s.player_1_id
    left join public.profiles p2 on p2.id = s.player_2_id
    left join lateral (
      select b as bm from jsonb_array_elements(coalesce(t.bracket, '[]'::jsonb)) b
      where b ->> 'id' = s.tournament_match_id limit 1
    ) tb on true
    where s.match_type = 'TOURNAMENT'
      and s.status in ('COMPLETED', 'DISPUTED')
      and public._player_side_in_settlement(s.id, p_user) is not null
  loop
    v_side := r.side;
    v_status := public._display_match_status(
      r.settlement_status, r.settlement_status, r.resolution_rule, r.has_dispute, false
    );
    if r.resolution_rule = 'VOID' then
      v_result := 'VOID';
    elsif r.winner_slot is not null then
      v_result := case when r.winner_slot = v_side then 'WIN' else 'LOSS' end;
    elsif r.team_winner_id = p_user then
      v_result := 'WIN';
    else
      v_result := 'DRAW';
    end if;
    if v_side = 'player1' then
      v_opponent := coalesce(nullif(r.bracket_match ->> 'playerB', ''), nullif(r.p2_name, ''), 'Opponent');
      v_score_own := coalesce(r.ai_1_primary, r.claim_p1);
      v_score_opp := coalesce(r.ai_2_primary, r.claim_p2);
    else
      v_opponent := coalesce(nullif(r.bracket_match ->> 'playerA', ''), nullif(r.p1_name, ''), 'Opponent');
      v_score_own := coalesce(r.ai_2_primary, r.claim_p2);
      v_score_opp := coalesce(r.ai_1_primary, r.claim_p1);
    end if;
    select coalesce(sum(lt.amount), 0) into v_payout
    from public.ledger_transactions lt
    where lt.user_id = p_user and lt.type = 'prize_payout' and lt.status = 'posted'
      and lt.metadata ->> 'tournament_id' = r.tournament_id;
    v_clips := public._match_clips_json(null, r.tournament_id, r.tournament_match_id, v_side);
    v_ai_verified := upper(coalesce(r.settlement_status, '')) = 'COMPLETED'
      and coalesce(r.resolution_rule, '') in (
        'THREE_WAY_MATCH', 'TWO_OF_THREE_AI', 'TIMEOUT_ONE_SUBMITTER', 'TIMEOUT_AI_ONLY'
      );
    v_history := v_history || jsonb_build_array(jsonb_build_object(
      'id', r.tournament_id || ':' || r.tournament_match_id,
      'match_id', r.tournament_match_id,
      'match_type', 'TOURNAMENT',
      'tournament_id', r.tournament_id,
      'tournament_match_id', r.tournament_match_id,
      'tournament_title', r.tournament_title,
      'opponent_username', v_opponent,
      'game_id', r.game_id,
      'game_title', r.game_title,
      'format', 'Bracket Tournament',
      'entry_fee', r.entry_fee,
      'payout', v_payout,
      'score_own', v_score_own,
      'score_opponent', v_score_opp,
      'primary_label', r.primary_label,
      'secondary_label', r.secondary_label,
      'result', v_result,
      'status', v_status,
      'ai_verified', v_ai_verified,
      'resolution_rule', r.resolution_rule,
      'ai_confidence', r.ai_confidence,
      'occurred_at', r.occurred_at,
      'completed_at', r.finalized_at,
      'clips', v_clips
    ));
  end loop;

  -- Completed bracket matches without an AI settlement row still count as history.
  for r in
    select t.id as tournament_id, t.title as tournament_title, b ->> 'id' as tournament_match_id,
      b ->> 'playerA' as player_a_name, b ->> 'playerB' as player_b_name,
      b ->> 'winner' as bracket_winner, b ->> 'playerAScore' as bracket_a_score,
      b ->> 'playerBScore' as bracket_b_score, b ->> 'status' as bracket_status,
      t.game_id, coalesce(g.name, t.game_id) as game_title, t.entry_fee,
      coalesce(t.starts_at, t.created_at) as occurred_at
    from public.tournaments t
    cross join lateral jsonb_array_elements(coalesce(t.bracket, '[]'::jsonb)) b
    left join public.games_config g on g.id = t.game_id
    where t.status = 'completed'
      and (b ->> 'playerA' = v_p.username or b ->> 'playerB' = v_p.username)
      and not exists (
        select 1 from public.match_settlements s
        where s.tournament_id = t.id and s.tournament_match_id = b ->> 'id' and s.match_type = 'TOURNAMENT'
      )
  loop
    v_side := case when r.player_a_name = v_p.username then 'player1' else 'player2' end;
    v_opponent := case when v_side = 'player1' then coalesce(nullif(r.player_b_name, ''), 'Opponent')
      else coalesce(nullif(r.player_a_name, ''), 'Opponent') end;
    v_bracket_winner := nullif(btrim(coalesce(r.bracket_winner, '')), '');
    v_bracket_a := nullif(btrim(coalesce(r.bracket_a_score, '')), '')::numeric;
    v_bracket_b := nullif(btrim(coalesce(r.bracket_b_score, '')), '')::numeric;
    v_bracket_status := lower(btrim(coalesce(r.bracket_status, '')));
    v_status := case when v_bracket_status = 'disputed' then 'DISPUTED' else 'COMPLETED' end;
    if v_bracket_winner is not null then
      if v_side = 'player1' then
        v_result := case when v_bracket_winner in (r.player_a_name, 'playerA', 'A', 'player1') then 'WIN' else 'LOSS' end;
      else
        v_result := case when v_bracket_winner in (r.player_b_name, 'playerB', 'B', 'player2') then 'WIN' else 'LOSS' end;
      end if;
    elsif v_bracket_a is not null and v_bracket_b is not null and v_bracket_a <> v_bracket_b then
      if v_side = 'player1' then
        v_result := case when v_bracket_a > v_bracket_b then 'WIN' else 'LOSS' end;
      else
        v_result := case when v_bracket_b > v_bracket_a then 'WIN' else 'LOSS' end;
      end if;
    else
      v_result := 'DRAW';
    end if;
    if v_side = 'player1' then
      v_score_own := v_bracket_a;
      v_score_opp := v_bracket_b;
    else
      v_score_own := v_bracket_b;
      v_score_opp := v_bracket_a;
    end if;
    select coalesce(sum(lt.amount), 0) into v_payout
    from public.ledger_transactions lt
    where lt.user_id = p_user and lt.type = 'prize_payout' and lt.status = 'posted'
      and lt.metadata ->> 'tournament_id' = r.tournament_id;
    v_clips := public._match_clips_json(null, r.tournament_id, r.tournament_match_id, v_side);
    v_history := v_history || jsonb_build_array(jsonb_build_object(
      'id', r.tournament_id || ':' || r.tournament_match_id,
      'match_id', r.tournament_match_id,
      'match_type', 'TOURNAMENT',
      'tournament_id', r.tournament_id,
      'tournament_match_id', r.tournament_match_id,
      'tournament_title', r.tournament_title,
      'opponent_username', v_opponent,
      'game_id', r.game_id,
      'game_title', r.game_title,
      'format', 'Bracket Tournament',
      'entry_fee', r.entry_fee,
      'payout', v_payout,
      'score_own', v_score_own,
      'score_opponent', v_score_opp,
      'primary_label', null,
      'secondary_label', null,
      'result', v_result,
      'status', v_status,
      'ai_verified', false,
      'resolution_rule', null,
      'ai_confidence', null,
      'occurred_at', r.occurred_at,
      'completed_at', r.occurred_at,
      'clips', v_clips
    ));
  end loop;

  if jsonb_array_length(v_history) > 1 then
    select coalesce(jsonb_agg(x order by (x ->> 'occurred_at')::timestamptz desc), '[]'::jsonb)
    into v_history
    from jsonb_array_elements(v_history) x;
  end if;

  return jsonb_build_object(
    'id', v_p.id,
    'username', v_p.username,
    'display_name', v_p.display_name,
    'avatar_url', v_p.avatar_url,
    'created_at', v_p.created_at,
    'skill_rating', v_p.skill_rating,
    'mmr_rating', v_p.mmr_rating,
    'account_level', v_p.account_level,
    'in_game_gamertag', v_p.in_game_gamertag,
    'twitch_login', v_twitch_login,
    'twitch_username', v_twitch_login,
    'twitch_user_id', v_p.twitch_user_id,
    'twitch_connected', v_p.twitch_user_id is not null,
    'twitch_avatar_url', v_p.twitch_avatar_url,
    'twitch_broadcaster_type', v_p.twitch_broadcaster_type,
    'twitch_account_created_at', v_p.twitch_account_created_at,
    'vip_active', v_vip,
    'vip_plan', v_vip_plan,
    'wins', v_wins,
    'losses', v_losses,
    'win_rate', v_win_rate,
    'win_streak', v_streak,
    'total_earnings', v_earnings,
    'per_game_stats', v_game_stats,
    'match_history', v_history
  );
end;
$$;

create or replace function public.get_player_profile(p_username text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  if coalesce(btrim(p_username), '') = '' then return null; end if;
  select p.id into v_id
  from public.profiles p
  where lower(p.username) = lower(btrim(p_username))
  limit 1;
  if v_id is null then return null; end if;
  return public._build_public_player_profile(v_id);
end;
$$;

-- ----------------------------------------------------------------------------
-- 8) Staff-only withdrawal breakdown (exact quote_withdrawal formula)
-- ----------------------------------------------------------------------------

create or replace function public._player_withdrawal_breakdown(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_settings public.platform_settings;
  v_w public.wallets;
  v_month text := to_char(now(), 'YYYY-MM');
  v_used integer := 0;
  v_allowance integer;
  v_free_remaining integer;
  v_fee numeric := 0;
  v_amount numeric := 0;
  v_net numeric := 0;
  v_year integer := extract(year from now())::integer;
  v_threshold numeric := 600.00;
  v_net_winnings numeric := 0;
  v_affiliate numeric := 0;
  v_has_w9 boolean := false;
  v_w9_required boolean := false;
  v_is_vip boolean := false;
  v_legal_name text;
  v_eligible boolean := false;
  v_block_reason text;
  v_geo_eligible boolean := true;
  v_geo_state text;
  v_geo_block_reason text;
  v_geo_receipt public.geo_verification_receipts;
  v_perm public.state_mode_permissions;
begin
  select * into v_settings from public.platform_settings where id;
  select * into v_w from public.wallets where user_id = p_user;
  if not found then
    return jsonb_build_object('eligible_for_request', false, 'block_reason', 'Wallet not found');
  end if;

  if v_w.withdrawal_month_key = v_month then
    v_used := v_w.withdrawals_this_month;
  end if;

  v_amount := round(greatest(0, coalesce(v_w.available_balance, 0)), 2);
  v_allowance := public.free_withdrawal_allowance(p_user); -- NULL = unlimited
  if v_allowance is not null and v_used >= v_allowance then
    v_fee := v_settings.extra_withdrawal_fee;
  end if;
  v_net := round(v_amount - v_fee, 2);
  if v_allowance is null then
    v_free_remaining := null;
  else
    v_free_remaining := greatest(v_allowance - v_used, 0);
  end if;

  select coalesce(max(w9_threshold), 600.00) into v_threshold from public.treasury_settings;
  v_net_winnings := public.tax_year_net_winnings(p_user, v_year);
  v_affiliate := public.tax_year_affiliate_commissions(p_user, v_year);
  select exists (
    select 1 from public.w9_records w
    where w.user_id = p_user
      and w.tax_year = v_year
      and w.tin_last4 ~ '^[0-9]{4}$'
      and char_length(trim(w.legal_name)) >= 2
      and char_length(trim(w.address)) >= 5
  ) into v_has_w9;
  v_w9_required := public.w9_required_for_payout(p_user);
  select w.legal_name into v_legal_name
  from public.w9_records w
  where w.user_id = p_user
    and w.tax_year = v_year
    and w.tin_last4 ~ '^[0-9]{4}$'
    and char_length(trim(w.legal_name)) >= 2
    and char_length(trim(w.address)) >= 5
  limit 1;
  if v_legal_name is null then
    select coalesce(nullif(btrim(p.display_name), ''), p.username)
    into v_legal_name
    from public.profiles p where p.id = p_user;
  end if;
  v_is_vip := public.is_vip_active(p_user);

  v_eligible := not v_w9_required
    and v_amount >= v_settings.min_withdrawal
    and v_net > 0
    and v_w.available_balance >= v_amount;
  if v_w9_required then
    v_block_reason := 'W-9 required before this withdrawal can be approved.';
  elsif v_amount < v_settings.min_withdrawal then
    v_block_reason := format('Below the minimum withdrawal of $%s.', to_char(v_settings.min_withdrawal, 'FM999999990.00'));
  elsif v_net <= 0 then
    v_block_reason := 'Amount is too low after the withdrawal fee.';
  elsif not v_eligible then
    v_block_reason := 'Insufficient Available Cash.';
  else
    v_block_reason := null;
  end if;

  -- Read-only mirror of request_withdrawal's geo gate (no compliance log side effects).
  -- Kept separate from eligible_for_request so the quote_withdrawal fee/tax quote stays exact.
  select * into v_geo_receipt
  from public.geo_verification_receipts r
  where r.user_id = p_user and r.expires_at > now()
  order by r.verified_at desc, r.created_at desc
  limit 1;
  if not found then
    v_geo_eligible := false;
    v_geo_block_reason := 'GEO_CHECK_REQUIRED: Player needs a valid 24-hour state eligibility verification before a withdrawal request.';
  elsif not public.verify_geo_verification_receipt(v_geo_receipt.receipt_id) then
    v_geo_eligible := false;
    v_geo_block_reason := 'GEO_CHECK_REQUIRED: Location receipt could not be verified. Run location verification again.';
  else
    v_geo_state := upper(v_geo_receipt.detected_state);
    if v_geo_state in ('OUTSIDE_US', 'UNKNOWN') or v_geo_state !~ '^[A-Z]{2}$' then
      v_geo_eligible := false;
      v_geo_block_reason := 'REGION_RESTRICTED: Paid competitions are only available within eligible US states.';
    else
      select * into v_perm from public.state_mode_permissions where state_code = v_geo_state;
      if not found then
        v_geo_eligible := false;
        v_geo_block_reason := 'REGION_RESTRICTED: VANTA Skill Arena is not currently available in the verified state.';
      elsif not v_perm.site_access
         or not (v_perm.paid_h2h or v_perm.dynamic_paid_tournaments or v_perm.guaranteed_paid_tournaments) then
        v_geo_eligible := false;
        v_geo_block_reason := format('REGION_RESTRICTED: Paid withdrawal mode is disabled for state %s.', v_geo_state);
      end if;
    end if;
  end if;

  return jsonb_build_object(
    'amount', v_amount,
    'legal_name', v_legal_name,
    'fee', v_fee,
    'net', v_net,
    'min_withdrawal', v_settings.min_withdrawal,
    'extra_withdrawal_fee', v_settings.extra_withdrawal_fee,
    'free_monthly_withdrawals', v_settings.free_monthly_withdrawals,
    'allowance', v_allowance,
    'free_remaining', v_free_remaining,
    'used_this_month', v_used,
    'available_balance', v_w.available_balance,
    'play_credits_balance', v_w.play_credits_balance,
    'is_vip', v_is_vip,
    'tax_year', v_year,
    'w9_threshold', v_threshold,
    'net_winnings', v_net_winnings,
    'affiliate_commissions', v_affiliate,
    'w9_on_file', v_has_w9,
    'w9_required', v_w9_required,
    'eligible_for_request', v_eligible,
    'block_reason', v_block_reason,
    'geo_eligible', v_geo_eligible,
    'geo_state', v_geo_state,
    'geo_block_reason', v_geo_block_reason
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 9) Staff-only discipline aggregation (automated + manual)
-- ----------------------------------------------------------------------------

create or replace function public._player_discipline(p_user uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with entries as (
    -- AI / staff dispute strikes (false score submissions, false reports, cheating, ...)
    select 'dispute:' || st.id::text as id,
      st.created_at,
      case
        when st.strike_type = 'false_report' and st.reason ilike '%false score%' then 'False score submission'
        when st.strike_type = 'false_report' then 'False report strike'
        else initcap(replace(st.strike_type, '_', ' '))
      end as infraction_type,
      'strike'::text as category,
      coalesce(st.h2h_match_id::text, st.tournament_match_id, st.dispute_case_id::text) as match_ref,
      st.h2h_match_id,
      st.tournament_id,
      st.tournament_match_id,
      st.dispute_case_id as case_id,
      st.issued_by as issued_by_id,
      coalesce(up.username, case when st.issued_by is null then 'AI Auto-Strike' else 'Staff' end) as issued_by,
      st.reason as notes,
      st.status as status,
      true as counts_toward_total,
      coalesce(st.metadata, '{}'::jsonb) || jsonb_build_object('points', st.points, 'strike_type', st.strike_type) as metadata
    from public.player_dispute_strikes st
    left join public.profiles up on up.id = st.issued_by
    where st.player_id = p_user and st.status <> 'overturned'

    union all

    -- Legacy strike ledger (false-report strikes and no-show forfeits)
    select 'strike:' || s.id::text,
      s.created_at,
      case s.kind when 'no_show' then 'No-show forfeit' else 'False report strike' end,
      'strike'::text,
      coalesce(s.match_id::text, s.dispute_id::text, s.tournament_id),
      s.match_id,
      s.tournament_id,
      null::text,
      null::uuid,
      s.issued_by,
      coalesce(up.username, 'System'),
      s.reason,
      'active'::text,
      true,
      jsonb_build_object(
        'legacy_kind', s.kind, 'action', s.action, 'tier_label', s.tier_label,
        'fine_charged', s.fine_charged, 'sr_deduction', s.sr_deduction,
        'legacy_dispute_id', s.dispute_id
      )
    from public.strikes s
    left join public.profiles up on up.id = s.issued_by
    where s.user_id = p_user

    union all

    -- Legacy Twitch / anti-cheat flags (stream.offline, Deleted VOD 404, ...)
    select 'flag:' || f.id::text,
      f.created_at,
      case f.type::text
        when 'stream_offline' then 'Mid-match stream offline disconnect'
        when 'deleted_vod' then 'Deleted VOD (404) flag'
        when 'clip_missing' then 'Clip missing flag'
        when 'duplicate_device' then 'Duplicate device / multi-account flag'
        when 'new_account' then 'New account flag'
        else initcap(replace(f.type::text, '_', ' '))
      end,
      'flag'::text,
      coalesce(f.match_id::text, f.dispute_id::text),
      f.match_id,
      null::text,
      null::text,
      null::uuid,
      null::uuid,
      'AI Auto-Flag'::text,
      f.detail,
      case when f.resolved then 'resolved' else 'active' end,
      true,
      jsonb_build_object(
        'source', f.source::text, 'flag_type', f.type::text, 'url', f.url,
        'legacy_dispute_id', f.dispute_id
      )
    from public.anti_cheat_flags f
    where f.user_id = p_user and f.type::text <> 'clip_created'

    union all

    -- AI referee anti-cheat signals (non-dismissed relevant infractions)
    select 'signal:' || s.id::text,
      s.created_at,
      case s.signal_type
        when 'stream_offline' then 'Mid-match stream offline disconnect'
        when 'vod_disabled' then 'Deleted VOD (404) / VOD disabled'
        when 'no_show_forfeit' then 'No-show forfeit (AI Watch)'
        when 'score_mismatch' then 'Score mismatch flag'
        when 'impossible_score' then 'Impossible score flag'
        when 'account_sharing' then 'Account sharing flag'
        when 'pre_recorded_feed' then 'Pre-recorded feed flag'
        when 'gamertag_mismatch' then 'Gamertag mismatch flag'
        else initcap(replace(s.signal_type, '_', ' '))
      end,
      'flag'::text,
      coalesce(s.h2h_match_id::text, s.tournament_match_id, s.dispute_case_id::text),
      s.h2h_match_id,
      s.tournament_id,
      s.tournament_match_id,
      s.dispute_case_id,
      null::uuid,
      case when s.source::text in ('ai_referee', 'gatekeeper', 'system', 'twitch_helix')
        then 'AI Auto-Flag' else 'Staff' end,
      s.detail,
      s.status,
      (s.status <> 'dismissed'),
      jsonb_build_object('signal_type', s.signal_type, 'severity', s.severity, 'source', s.source::text)
    from public.anti_cheat_signals s
    where s.player_id = p_user
      and s.status <> 'dismissed'
      and s.signal_type in (
        'stream_offline', 'vod_disabled', 'no_show_forfeit', 'score_mismatch', 'impossible_score',
        'account_sharing', 'pre_recorded_feed', 'gamertag_mismatch'
      )

    union all

    -- Manual staff warnings / strikes / suspensions / bans / reinstatements
    select 'manual:' || a.id::text,
      a.created_at,
      case a.action_type
        when 'warning' then 'Manual staff warning'
        when 'strike' then 'Manual staff strike'
        when 'suspend' then 'Account suspended'
        when 'ban' then 'Account banned'
        when 'reinstate' then 'Account reinstated'
        else initcap(a.action_type)
      end,
      'manual'::text,
      coalesce(a.linked_match_id::text, a.linked_tournament_match_id, a.linked_case_id::text),
      a.linked_match_id,
      null::text,
      a.linked_tournament_match_id,
      a.linked_case_id,
      a.issued_by,
      coalesce(a.issued_by_name, up.username, 'Staff'),
      coalesce(nullif(a.notes, ''), a.reason),
      a.action_type,
      (a.action_type <> 'reinstate'),
      jsonb_build_object(
        'reason', a.reason, 'notes', a.notes, 'issued_by_role', a.issued_by_role::text,
        'suspended_until', a.suspended_until
      )
    from public.player_discipline_actions a
    left join public.profiles up on up.id = a.issued_by
    where a.player_id = p_user
  ),
  summary as (
    select coalesce(sum(case when counts_toward_total then 1 else 0 end), 0)::int as total_count
    from entries
  ),
  log as (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', e.id,
      'created_at', e.created_at,
      'infraction_type', e.infraction_type,
      'category', e.category,
      'match_id', e.match_ref,
      'h2h_match_id', e.h2h_match_id,
      'tournament_id', e.tournament_id,
      'tournament_match_id', e.tournament_match_id,
      'case_id', e.case_id,
      'issued_by_id', e.issued_by_id,
      'issued_by', e.issued_by,
      'notes', e.notes,
      'status', e.status,
      'counts_toward_total', e.counts_toward_total,
      'metadata', e.metadata
    ) order by e.created_at desc), '[]'::jsonb) as items
    from entries e
  )
  select jsonb_build_object(
    'total_count', s.total_count,
    'ban_risk', case
      when s.total_count <= 1 then 'Clean'
      when s.total_count = 2 then 'Warning Threshold'
      else 'Ban Review Recommended'
    end,
    'ban_risk_level', case
      when s.total_count <= 1 then 'clean'
      when s.total_count = 2 then 'warning'
      else 'ban_review'
    end,
    'log', l.items
  )
  from summary s cross join log l;
$$;

-- ----------------------------------------------------------------------------
-- 10) Staff-only complete match audit trail
-- ----------------------------------------------------------------------------

create or replace function public._player_match_audit(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_p public.profiles;
  v_items jsonb := '[]'::jsonb;
  r record;
  v_side text;
  v_status text;
  v_opponent text;
  v_score_own numeric;
  v_score_opp numeric;
  v_payout numeric;
  v_won boolean;
  v_result text;
  v_blind jsonb;
  v_ai jsonb;
  v_clips jsonb;
  v_ledger jsonb;
  v_cases jsonb;
  v_bracket_winner text;
  v_bracket_a numeric;
  v_bracket_b numeric;
  v_bracket_status text;
begin
  select * into v_p from public.profiles where id = p_user;
  if not found then return '[]'::jsonb; end if;

  -- H2H matches (all statuses, with blind submissions vs AI OCR readings)
  for r in
    select m.id, m.player_a, m.player_b, m.winner_id, m.player_a_score, m.player_b_score,
      m.status::text as raw_status, m.dispute_status, m.entry_fee,
      m.created_at, m.completed_at, m.updated_at,
      coalesce(nullif(btrim(m.game_title), ''), g.name, m.game_id) as game_title, m.game_id,
      coalesce(nullif(btrim(m.format_name), ''), m.format, 'Match') as format_label,
      public._match_side_for_player(m.id, p_user) as side,
      p1.username as p1_name, p2.username as p2_name,
      s.id as settlement_id, s.status as settlement_status, s.resolution_rule, s.ai_confidence,
      s.primary_label, s.secondary_label, s.primary_metric,
      s.ai_1_primary, s.ai_2_primary, s.ai_1_damage, s.ai_2_damage, s.ai_stats,
      s.dispute_case_id,
      (select b.claim_1 from public.blind_submissions b
        where b.settlement_id = s.id and b.player_slot = 'player1' and b.phase = 'primary'
        order by b.round_no desc, b.submitted_at desc limit 1) as claim_p1,
      (select b.claim_1 from public.blind_submissions b
        where b.settlement_id = s.id and b.player_slot = 'player2' and b.phase = 'primary'
        order by b.round_no desc, b.submitted_at desc limit 1) as claim_p2,
      (select count(*) > 0 from public.strikes st where st.kind = 'no_show' and st.match_id = m.id) as has_no_show,
      exists (
        select 1 from public.dispute_cases c
        where c.h2h_match_id = m.id and c.status in ('open', 'under_review', 'escalated')
      ) as has_dispute
    from public.matches m
    left join public.games_config g on g.id = m.game_id
    left join public.profiles p1 on p1.id = m.player_a
    left join public.profiles p2 on p2.id = m.player_b
    left join public.match_settlements s on s.h2h_match_id = m.id
    where public._match_side_for_player(m.id, p_user) is not null
      and coalesce(m.format, '') <> 'tournament'
  loop
    v_side := r.side;
    v_status := public._display_match_status(
      r.raw_status, r.settlement_status, r.resolution_rule, r.has_dispute, r.has_no_show
    );
    if r.winner_id is not null then
      v_won := (v_side = 'player1' and r.winner_id = r.player_a)
        or (v_side = 'player2' and r.winner_id = r.player_b);
    else
      v_won := null;
    end if;
    v_result := case
      when v_status = 'VOIDED' then 'VOID'
      when v_won is true then 'WIN'
      when v_won is false then 'LOSS'
      else 'DRAW'
    end;
    if v_side = 'player1' then
      v_opponent := coalesce(nullif(r.p2_name, ''), 'Opponent');
      v_score_own := coalesce(r.player_a_score::numeric, r.ai_1_primary, r.claim_p1);
      v_score_opp := coalesce(r.player_b_score::numeric, r.ai_2_primary, r.claim_p2);
    else
      v_opponent := coalesce(nullif(r.p1_name, ''), 'Opponent');
      v_score_own := coalesce(r.player_b_score::numeric, r.ai_2_primary, r.claim_p2);
      v_score_opp := coalesce(r.player_a_score::numeric, r.ai_1_primary, r.claim_p1);
    end if;

    select coalesce(jsonb_agg(jsonb_build_object(
      'player_slot', b.player_slot, 'round_no', b.round_no, 'phase', b.phase,
      'claim_1', b.claim_1, 'claim_2', b.claim_2, 'claim_damage', b.claim_damage,
      'submitted_at', b.submitted_at
    ) order by b.round_no, b.phase, b.player_slot, b.submitted_at), '[]'::jsonb)
    into v_blind
    from public.blind_submissions b
    where b.settlement_id = r.settlement_id;

    v_ai := jsonb_build_object(
      'settlement_id', r.settlement_id,
      'settlement_status', r.settlement_status,
      'resolution_rule', r.resolution_rule,
      'ai_confidence', r.ai_confidence,
      'primary_label', r.primary_label,
      'secondary_label', r.secondary_label,
      'player1_primary', r.ai_1_primary,
      'player2_primary', r.ai_2_primary,
      'player1_damage', r.ai_1_damage,
      'player2_damage', r.ai_2_damage,
      'stats', coalesce(r.ai_stats, '{}'::jsonb)
    );
    v_clips := public._match_clips_json(r.id, null, null, v_side);
    v_ledger := public._match_ledger_json(p_user, r.id, null);
    v_cases := public._match_dispute_cases_json(r.id, null, null, r.dispute_case_id);
    select coalesce(sum(lt.amount), 0) into v_payout
    from public.ledger_transactions lt
    where lt.user_id = p_user and lt.type = 'prize_payout' and lt.status = 'posted'
      and (
        lt.metadata ->> 'match_id' = r.id::text
        or lt.reference = 'h2h-payout:' || r.id::text
        or lt.reference like 'h2h-payout:' || r.id::text || ':%'
      );

    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'id', r.id::text,
      'match_id', r.id::text,
      'match_type', 'H2H',
      'tournament_id', null,
      'tournament_match_id', null,
      'tournament_title', null,
      'opponent_username', v_opponent,
      'player1_username', r.p1_name,
      'player2_username', r.p2_name,
      'game_id', r.game_id,
      'game_title', r.game_title,
      'format', r.format_label,
      'status', v_status,
      'raw_status', r.raw_status,
      'result', v_result,
      'entry_fee', r.entry_fee,
      'payout', v_payout,
      'score_own', v_score_own,
      'score_opponent', v_score_opp,
      'primary_label', r.primary_label,
      'ai_verified', r.settlement_id is not null
        and upper(coalesce(r.settlement_status, '')) = 'COMPLETED'
        and coalesce(r.resolution_rule, '') in (
          'THREE_WAY_MATCH', 'TWO_OF_THREE_AI', 'TIMEOUT_ONE_SUBMITTER', 'TIMEOUT_AI_ONLY'
        ),
      'ai_readings', v_ai,
      'blind_submissions', v_blind,
      'clips', v_clips,
      'ledger_entries', v_ledger,
      'dispute_cases', v_cases,
      'created_at', r.created_at,
      'occurred_at', coalesce(r.completed_at, r.updated_at, r.created_at)
    ));
  end loop;

  -- Bracket tournament matches (settled and unsettled bracket rows)
  for r in
    select t.id as tournament_id, t.title as tournament_title, t.game_id,
      coalesce(g.name, t.game_id) as game_title, t.entry_fee, t.status::text as tournament_status,
      t.bracket, t.created_at as tournament_created_at,
      b ->> 'id' as tournament_match_id,
      b ->> 'playerA' as player_a_name, b ->> 'playerB' as player_b_name,
      b ->> 'winner' as bracket_winner, b ->> 'playerAScore' as bracket_a_score,
      b ->> 'playerBScore' as bracket_b_score, b ->> 'status' as bracket_status,
      s.id as settlement_id, s.status as settlement_status, s.resolution_rule, s.ai_confidence,
      s.primary_label, s.secondary_label, s.primary_metric,
      s.ai_1_primary, s.ai_2_primary, s.ai_1_damage, s.ai_2_damage, s.ai_stats,
      s.winner_slot, s.dispute_case_id, s.finalized_at, s.updated_at as settlement_updated_at,
      s.created_at as settlement_created_at,
      public._player_side_in_settlement(s.id, p_user) as settlement_side,
      p1.username as p1_name, p2.username as p2_name,
      (select b2.claim_1 from public.blind_submissions b2
        where b2.settlement_id = s.id and b2.player_slot = 'player1' and b2.phase = 'primary'
        order by b2.round_no desc, b2.submitted_at desc limit 1) as claim_p1,
      (select b2.claim_1 from public.blind_submissions b2
        where b2.settlement_id = s.id and b2.player_slot = 'player2' and b2.phase = 'primary'
        order by b2.round_no desc, b2.submitted_at desc limit 1) as claim_p2,
      exists (
        select 1 from public.dispute_cases c
        where c.tournament_id = t.id and c.tournament_match_id = b ->> 'id'
          and c.status in ('open', 'under_review', 'escalated')
      ) as has_dispute
    from public.tournaments t
    cross join lateral jsonb_array_elements(coalesce(t.bracket, '[]'::jsonb)) b
    left join public.games_config g on g.id = t.game_id
    left join public.match_settlements s
      on s.tournament_id = t.id and s.tournament_match_id = b ->> 'id' and s.match_type = 'TOURNAMENT'
    left join public.profiles p1 on p1.id = s.player_1_id
    left join public.profiles p2 on p2.id = s.player_2_id
    where public._player_side_in_settlement(s.id, p_user) is not null
       or b ->> 'playerA' = v_p.username or b ->> 'playerB' = v_p.username
  loop
    v_side := coalesce(
      r.settlement_side,
      case when r.player_a_name = v_p.username then 'player1'
           when r.player_b_name = v_p.username then 'player2' else null end
    );
    v_bracket_winner := nullif(btrim(coalesce(r.bracket_winner, '')), '');
    v_bracket_a := nullif(btrim(coalesce(r.bracket_a_score, '')), '')::numeric;
    v_bracket_b := nullif(btrim(coalesce(r.bracket_b_score, '')), '')::numeric;
    v_bracket_status := lower(btrim(coalesce(r.bracket_status, '')));
    v_status := public._display_match_status(
      case
        when r.settlement_id is null and v_bracket_status in ('completed', 'disputed') then v_bracket_status
        when r.settlement_id is null then
          case r.tournament_status when 'completed' then 'completed' when 'cancelled' then 'cancelled'
            else r.tournament_status end
        else r.settlement_status
      end,
      r.settlement_status, r.resolution_rule, r.has_dispute, false
    );
    if r.resolution_rule = 'VOID' then
      v_result := 'VOID';
    elsif r.winner_slot is not null then
      v_result := case when r.winner_slot = v_side then 'WIN' else 'LOSS' end;
    elsif v_bracket_winner is not null then
      if v_bracket_winner in (
        case when v_side = 'player1' then coalesce(nullif(r.player_a_name, ''), r.p1_name)
             else coalesce(nullif(r.player_b_name, ''), r.p2_name) end,
        case when v_side = 'player1' then 'playerA' else 'playerB' end,
        case when v_side = 'player1' then 'A' else 'B' end,
        v_side
      ) then
        v_result := 'WIN';
      else
        v_result := 'LOSS';
      end if;
    elsif v_status = 'COMPLETED' and v_bracket_a is not null and v_bracket_b is not null and v_bracket_a <> v_bracket_b then
      if v_side = 'player1' then
        v_result := case when v_bracket_a > v_bracket_b then 'WIN' else 'LOSS' end;
      else
        v_result := case when v_bracket_b > v_bracket_a then 'WIN' else 'LOSS' end;
      end if;
    elsif v_status = 'COMPLETED' then
      v_result := 'DRAW';
    else
      v_result := 'PENDING';
    end if;
    if v_side = 'player1' then
      v_opponent := coalesce(nullif(r.player_b_name, ''), nullif(r.p2_name, ''), 'Opponent');
      v_score_own := coalesce(r.ai_1_primary, r.claim_p1, v_bracket_a);
      v_score_opp := coalesce(r.ai_2_primary, r.claim_p2, v_bracket_b);
    else
      v_opponent := coalesce(nullif(r.player_a_name, ''), nullif(r.p1_name, ''), 'Opponent');
      v_score_own := coalesce(r.ai_2_primary, r.claim_p2, v_bracket_b);
      v_score_opp := coalesce(r.ai_1_primary, r.claim_p1, v_bracket_a);
    end if;

    select coalesce(jsonb_agg(jsonb_build_object(
      'player_slot', b2.player_slot, 'round_no', b2.round_no, 'phase', b2.phase,
      'claim_1', b2.claim_1, 'claim_2', b2.claim_2, 'claim_damage', b2.claim_damage,
      'submitted_at', b2.submitted_at
    ) order by b2.round_no, b2.phase, b2.player_slot, b2.submitted_at), '[]'::jsonb)
    into v_blind
    from public.blind_submissions b2
    where b2.settlement_id = r.settlement_id;

    v_ai := jsonb_build_object(
      'settlement_id', r.settlement_id,
      'settlement_status', r.settlement_status,
      'resolution_rule', r.resolution_rule,
      'ai_confidence', r.ai_confidence,
      'primary_label', r.primary_label,
      'secondary_label', r.secondary_label,
      'player1_primary', r.ai_1_primary,
      'player2_primary', r.ai_2_primary,
      'player1_damage', r.ai_1_damage,
      'player2_damage', r.ai_2_damage,
      'stats', coalesce(r.ai_stats, '{}'::jsonb)
    );
    v_clips := public._match_clips_json(null, r.tournament_id, r.tournament_match_id, v_side);
    v_ledger := public._match_ledger_json(p_user, null, r.tournament_id);
    v_cases := public._match_dispute_cases_json(null, r.tournament_id, r.tournament_match_id, r.dispute_case_id);
    select coalesce(sum(lt.amount), 0) into v_payout
    from public.ledger_transactions lt
    where lt.user_id = p_user and lt.type = 'prize_payout' and lt.status = 'posted'
      and lt.metadata ->> 'tournament_id' = r.tournament_id;

    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'id', r.tournament_id || ':' || r.tournament_match_id,
      'match_id', r.tournament_match_id,
      'match_type', 'TOURNAMENT',
      'tournament_id', r.tournament_id,
      'tournament_match_id', r.tournament_match_id,
      'tournament_title', r.tournament_title,
      'opponent_username', v_opponent,
      'player1_username', r.player_a_name,
      'player2_username', r.player_b_name,
      'game_id', r.game_id,
      'game_title', r.game_title,
      'format', 'Bracket Tournament',
      'status', v_status,
      'raw_status', coalesce(r.settlement_status, r.bracket_status, r.tournament_status),
      'result', v_result,
      'entry_fee', r.entry_fee,
      'payout', v_payout,
      'score_own', v_score_own,
      'score_opponent', v_score_opp,
      'primary_label', r.primary_label,
      'ai_verified', r.settlement_id is not null
        and upper(coalesce(r.settlement_status, '')) = 'COMPLETED'
        and coalesce(r.resolution_rule, '') in (
          'THREE_WAY_MATCH', 'TWO_OF_THREE_AI', 'TIMEOUT_ONE_SUBMITTER', 'TIMEOUT_AI_ONLY'
        ),
      'ai_readings', v_ai,
      'blind_submissions', v_blind,
      'clips', v_clips,
      'ledger_entries', v_ledger,
      'dispute_cases', v_cases,
      'created_at', coalesce(r.settlement_created_at, r.tournament_created_at),
      'occurred_at', coalesce(r.finalized_at, r.settlement_updated_at, r.settlement_created_at, r.tournament_created_at)
    ));
  end loop;

  if jsonb_array_length(v_items) > 1 then
    select coalesce(jsonb_agg(x order by (x ->> 'occurred_at')::timestamptz desc), '[]'::jsonb)
    into v_items
    from jsonb_array_elements(v_items) x;
  end if;

  return v_items;
end;
$$;

-- ----------------------------------------------------------------------------
-- 11) Staff RPCs: directory search, sensitive inspector, discipline actions
-- ----------------------------------------------------------------------------

create or replace function public.staff_search_players(
  p_query text default '',
  p_limit integer default 25
) returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role';
  v_q text := lower(btrim(coalesce(p_query, '')));
  v_pattern text;
  v_limit integer := greatest(1, least(coalesce(p_limit, 25), 50));
  v_result jsonb;
begin
  if not v_is_service and not public.has_permission('overview.view') then
    raise exception 'FORBIDDEN: Staff overview.view permission is required for the player directory.';
  end if;
  v_pattern := '%' || v_q || '%';

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', x.id,
    'username', x.username,
    'display_name', x.display_name,
    'avatar_url', x.avatar_url,
    'in_game_gamertag', x.in_game_gamertag,
    'twitch_login', coalesce(x.twitch_username, x.twitch_login),
    'twitch_user_id', x.twitch_user_id,
    -- Directory results mask email; the full address is only shown in the logged inspector view.
    'email', case
      when x.email is null then null
      when position('@' in x.email) > 1 then left(x.email, 2) || '***@' || split_part(x.email, '@', 2)
      else '***'
    end,
    'created_at', x.created_at,
    'role', x.role::text,
    'account_status', x.account_status,
    'skill_rating', x.skill_rating,
    'wins', x.wins,
    'losses', x.losses,
    'vip_active', public.is_vip_active(x.id)
  ) order by x.created_at desc), '[]'::jsonb)
  into v_result
  from (
    select p.id, p.username, p.display_name, p.avatar_url, p.in_game_gamertag,
      p.twitch_username, t.login as twitch_login, p.twitch_user_id,
      u.email, p.created_at, p.role, p.account_status, p.skill_rating, p.wins, p.losses
    from public.profiles p
    left join auth.users u on u.id = p.id
    left join lateral (
      select t.login from public.twitch_oauth_tokens t
      where (p.twitch_user_id is not null and t.twitch_user_id = p.twitch_user_id)
         or (p.twitch_username is not null and lower(t.login) = lower(p.twitch_username))
      order by t.updated_at desc
      limit 1
    ) t on true
    where v_q = ''
       or lower(p.username) like v_pattern
       or lower(coalesce(p.display_name, '')) like v_pattern
       or lower(coalesce(p.in_game_gamertag, '')) like v_pattern
       or lower(coalesce(p.twitch_username, '')) like v_pattern
       or lower(coalesce(t.login, '')) like v_pattern
       or lower(coalesce(p.twitch_user_id, '')) like v_pattern
       or lower(coalesce(u.email, '')) like v_pattern
       or p.id::text like v_pattern
    order by p.created_at desc
    limit v_limit
  ) x;

  return coalesce(v_result, '[]'::jsonb);
end;
$$;

create or replace function public.staff_get_player_inspector(p_player_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role';
  v_uid uuid := auth.uid();
  v_role public.app_role;
  v_actor_name text;
  v_p public.profiles;
  v_email text;
  v_public jsonb;
  v_compliance public.player_compliance_profiles;
  v_device text;
  v_flags jsonb := '[]'::jsonb;
  v_legacy_flags jsonb := '[]'::jsonb;
  v_related jsonb := '[]'::jsonb;
  v_scopes text[] := '{}'::text[];
  v_token_updated_at timestamptz;
  v_vip_renews_at timestamptz;
  v_plan_name text;
  v_w public.wallets;
  v_withdrawal jsonb;
  v_discipline jsonb;
  v_audit jsonb;
  v_totals record;
  v_pending_withdrawals numeric := 0;
  v_profile jsonb;
  v_audit_id bigint;
  v_audit_role public.app_role;
begin
  if not v_is_service then
    if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
    if not public.has_permission('overview.view') then
      raise exception 'FORBIDDEN: Staff overview.view permission is required for the player inspector.';
    end if;
    v_role := public.current_app_role();
  else
    v_role := 'owner'::public.app_role;
  end if;
  if p_player_id is null then raise exception 'PLAYER_REQUIRED'; end if;

  select * into v_p from public.profiles where id = p_player_id;
  if not found then raise exception 'PLAYER_NOT_FOUND'; end if;

  select u.email into v_email from auth.users u where u.id = p_player_id;
  select * into v_compliance from public.player_compliance_profiles where player_id = p_player_id;
  v_device := v_compliance.device_fingerprint;
  v_flags := coalesce(v_compliance.multi_account_flags, '[]'::jsonb);

  -- Existing anti-cheat flags (duplicate_device / new_account) also feed the staff
  -- multi-account section so live compliance works without a second write path.
  select coalesce(jsonb_agg(jsonb_build_object(
    'type', f.type::text,
    'note', f.detail,
    'source', f.source::text,
    'flag_id', f.id,
    'created_at', f.created_at
  ) order by f.created_at desc), '[]'::jsonb)
  into v_legacy_flags
  from public.anti_cheat_flags f
  where f.user_id = p_player_id
    and f.type::text in ('duplicate_device', 'new_account')
    and not f.resolved;
  v_flags := v_flags || coalesce(v_legacy_flags, '[]'::jsonb);

  if v_device is not null then
    select coalesce(jsonb_agg(jsonb_build_object(
      'player_id', p2.id, 'username', p2.username, 'user_id', p2.id
    )), '[]'::jsonb)
    into v_related
    from public.player_compliance_profiles c2
    join public.profiles p2 on p2.id = c2.player_id
    where c2.device_fingerprint = v_device and c2.player_id <> p_player_id;
  end if;

  select t.scopes, t.updated_at into v_scopes, v_token_updated_at
  from public.twitch_oauth_tokens t
  where (v_p.twitch_user_id is not null and t.twitch_user_id = v_p.twitch_user_id)
     or (v_p.twitch_username is not null and lower(t.login) = lower(v_p.twitch_username))
  order by t.updated_at desc
  limit 1;

  select vm.plan_name, vm.renews_at into v_plan_name, v_vip_renews_at
  from public.vip_memberships vm where vm.user_id = p_player_id limit 1;

  v_public := public._build_public_player_profile(p_player_id);
  v_profile := coalesce(v_public, '{}'::jsonb) || jsonb_build_object(
    'email', v_email,
    'role', v_p.role::text,
    'staff_status', v_p.staff_status::text,
    'account_status', v_p.account_status,
    'suspended_until', v_p.suspended_until,
    'banned_at', v_p.banned_at,
    'false_report_strikes', v_p.false_report_strikes,
    'fair_play_score', v_p.fair_play_score,
    'kyc_status', v_p.kyc_status::text,
    'state_code', v_p.state_code,
    'gamertag_history', coalesce(v_p.gamertag_history, '[]'::jsonb),
    'device_fingerprint', v_device,
    'multi_account_flags', v_flags,
    'linked_accounts_on_device', v_related,
    'twitch_scopes', to_jsonb(coalesce(v_scopes, '{}'::text[])),
    'twitch_token_updated_at', v_token_updated_at,
    'vip_plan', v_plan_name,
    'vip_renews_at', v_vip_renews_at
  );

  select * into v_w from public.wallets where user_id = p_player_id;
  select
    coalesce(sum(case when type = 'entry_lock' and status = 'posted' then abs(amount) else 0 end), 0) as total_wagered,
    coalesce(sum(case when type = 'prize_payout' and status = 'posted' then amount else 0 end), 0) as total_won,
    coalesce(sum(case when type = 'refund' and status = 'posted' then amount else 0 end), 0) as total_refunded
  into v_totals
  from public.ledger_transactions where user_id = p_player_id;
  select coalesce(sum(amount), 0) into v_pending_withdrawals
  from public.withdrawals
  where user_id = p_player_id and status in ('pending_review', 'pending_owner_approval', 'approved');

  v_withdrawal := public._player_withdrawal_breakdown(p_player_id);
  v_discipline := public._player_discipline(p_player_id);
  v_audit := public._player_match_audit(p_player_id);

  if not v_is_service then
    select coalesce(nullif(btrim(p.display_name), ''), p.username) into v_actor_name
    from public.profiles p where p.id = v_uid;
    v_audit_role := v_role;
  else
    v_actor_name := 'service_role';
    v_audit_role := 'owner'::public.app_role;
  end if;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    case when v_is_service then null else v_uid end,
    coalesce(v_actor_name, 'Staff'),
    v_audit_role,
    'PLAYER_INSPECTOR_VIEWED',
    'profiles',
    p_player_id::text,
    left(format('Viewed sensitive player inspector for @%s.', v_p.username), 500),
    'Sensitive player details viewed in Staff Console player inspector.',
    null,
    jsonb_build_object(
      'player_id', p_player_id,
      'sections', jsonb_build_array('account', 'twitch', 'discipline', 'wallet', 'withdrawal', 'matches'),
      'discipline_count', coalesce((v_discipline ->> 'total_count')::int, 0)
    )
  ) returning id into v_audit_id;

  return jsonb_build_object(
    'profile', v_profile,
    'wallet', jsonb_build_object(
      'available_balance', coalesce(v_w.available_balance, 0),
      'play_credits_balance', coalesce(v_w.play_credits_balance, 0),
      'pending_ach_balance', coalesce(v_w.pending_ach_balance, 0),
      'locked_escrow_balance', coalesce(v_w.locked_escrow_balance, 0),
      'currency', coalesce(v_w.currency, 'USD'),
      'withdrawals_this_month', coalesce(v_w.withdrawals_this_month, 0),
      'withdrawal_month_key', coalesce(v_w.withdrawal_month_key, to_char(now(), 'YYYY-MM')),
      'pending_withdrawals', v_pending_withdrawals
    ),
    'totals', jsonb_build_object(
      'total_wagered', round(v_totals.total_wagered, 2),
      'total_won', round(v_totals.total_won, 2),
      'total_refunded', round(v_totals.total_refunded, 2),
      'total_lost', round(greatest(v_totals.total_wagered - v_totals.total_refunded, 0), 2),
      'pending_escrow', coalesce(v_w.locked_escrow_balance, 0),
      'available_withdrawable', coalesce(v_w.available_balance, 0)
    ),
    'withdrawal', v_withdrawal,
    'discipline', v_discipline,
    'match_audit', v_audit,
    'audit_log_id', v_audit_id
  );
end;
$$;

create or replace function public.staff_issue_player_discipline(
  p_player_id uuid,
  p_action text,
  p_reason text,
  p_notes text default null,
  p_linked_match_id uuid default null,
  p_linked_tournament_match_id text default null,
  p_linked_case_id uuid default null,
  p_suspend_days integer default 7
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role';
  v_uid uuid := auth.uid();
  v_role public.app_role;
  v_actor_name text;
  v_action text := lower(btrim(coalesce(p_action, '')));
  v_reason text := btrim(coalesce(p_reason, ''));
  v_notes text := nullif(btrim(coalesce(p_notes, '')), '');
  v_p public.profiles;
  v_before jsonb;
  v_after jsonb;
  v_days integer;
  v_suspended_until timestamptz;
  v_action_id uuid;
  v_audit_id bigint;
  v_audit_action text;
  v_discipline jsonb;
  v_new_status text;
begin
  if not v_is_service then
    if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
    v_role := public.current_app_role();
    if v_role is null or not public.has_permission('overview.view') then
      raise exception 'FORBIDDEN: Staff overview.view permission is required.';
    end if;
  else
    v_role := 'owner'::public.app_role;
  end if;

  if p_player_id is null then raise exception 'PLAYER_REQUIRED'; end if;
  if v_action not in ('warning', 'strike', 'suspend', 'ban', 'reinstate') then
    raise exception 'INVALID_DISCIPLINE_ACTION';
  end if;
  if char_length(v_reason) < 3 then
    raise exception 'REASON_REQUIRED: Add a short reason (3+ characters).';
  end if;
  if char_length(v_reason) > 500 then
    raise exception 'REASON_TOO_LONG: Keep the reason to 500 characters or fewer.';
  end if;

  if not v_is_service then
    if v_action in ('warning', 'strike') then
      if not (
        public.has_permission('disputes.resolve')
        or public.has_permission('enforcement.manage')
        or public.has_permission('staff.manage')
      ) then
        raise exception 'FORBIDDEN: Your role cannot issue player discipline.';
      end if;
    elsif not public.has_permission('enforcement.manage') then
      raise exception 'FORBIDDEN: Only a Manager or Owner can suspend, ban or reinstate an account.';
    end if;
  end if;

  select * into v_p from public.profiles where id = p_player_id for update;
  if not found then raise exception 'PLAYER_NOT_FOUND'; end if;
  if p_linked_match_id is not null and not exists (select 1 from public.matches where id = p_linked_match_id) then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if p_linked_case_id is not null and not exists (select 1 from public.dispute_cases where id = p_linked_case_id) then
    raise exception 'CASE_NOT_FOUND';
  end if;

  v_days := case
    when v_action = 'suspend' then greatest(1, least(coalesce(p_suspend_days, 7), 365))
    else null
  end;
  if v_action = 'suspend' then
    v_suspended_until := now() + make_interval(days => v_days);
  elsif v_action = 'ban' then
    v_suspended_until := null;
  elsif v_action = 'reinstate' then
    v_suspended_until := null;
  else
    v_suspended_until := null;
  end if;

  if not v_is_service then
    select coalesce(nullif(btrim(p.display_name), ''), p.username) into v_actor_name
    from public.profiles p where p.id = v_uid;
  else
    v_actor_name := 'service_role';
  end if;

  insert into public.player_discipline_actions (
    player_id, action_type, reason, notes, linked_match_id, linked_tournament_match_id,
    linked_case_id, suspended_until, issued_by, issued_by_name, issued_by_role, metadata
  ) values (
    p_player_id, v_action, v_reason, v_notes, p_linked_match_id, left(nullif(btrim(coalesce(p_linked_tournament_match_id, '')), ''), 120),
    p_linked_case_id, v_suspended_until, case when v_is_service then null else v_uid end,
    coalesce(v_actor_name, 'Staff'), v_role,
    jsonb_build_object('suspend_days', v_days, 'source', 'staff_console_inspector')
  ) returning id into v_action_id;

  v_before := jsonb_build_object(
    'account_status', v_p.account_status,
    'suspended_until', v_p.suspended_until,
    'banned_at', v_p.banned_at
  );
  if v_action = 'suspend' then
    update public.profiles
    set account_status = 'suspended', suspended_until = v_suspended_until
    where id = p_player_id;
    v_audit_action := 'PLAYER_ACCOUNT_STATUS_UPDATED';
  elsif v_action = 'ban' then
    update public.profiles
    set account_status = 'banned', banned_at = coalesce(banned_at, now()), suspended_until = null
    where id = p_player_id;
    v_audit_action := 'PLAYER_ACCOUNT_STATUS_UPDATED';
  elsif v_action = 'reinstate' then
    update public.profiles
    set account_status = 'active', suspended_until = null, banned_at = null
    where id = p_player_id;
    v_audit_action := 'PLAYER_ACCOUNT_STATUS_UPDATED';
  else
    v_audit_action := 'PLAYER_DISCIPLINE_ISSUED';
  end if;

  select * into v_p from public.profiles where id = p_player_id;
  v_new_status := v_p.account_status;
  v_after := jsonb_build_object(
    'account_status', v_p.account_status,
    'suspended_until', v_p.suspended_until,
    'banned_at', v_p.banned_at,
    'action', v_action,
    'action_id', v_action_id
  );

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    case when v_is_service then null else v_uid end,
    coalesce(v_actor_name, 'Staff'),
    v_role,
    v_audit_action,
    'player_discipline_actions',
    v_action_id::text,
    left(format(
      '%s for @%s%s: %s',
      initcap(v_action),
      v_p.username,
      case when v_action = 'suspend' then format(' (%s days)', v_days) else '' end,
      v_reason
    ), 500),
    v_reason,
    v_before,
    v_after
  ) returning id into v_audit_id;

  v_discipline := public._player_discipline(p_player_id);
  return jsonb_build_object(
    'ok', true,
    'action_id', v_action_id,
    'audit_log_id', v_audit_id,
    'player_id', p_player_id,
    'action', v_action,
    'account_status', v_new_status,
    'discipline', v_discipline
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 12) Explicit privileges (browser roles never execute internal helpers)
-- ----------------------------------------------------------------------------

revoke all on function public._jsonb_stat_number(jsonb, text) from public, anon, authenticated;
revoke all on function public._match_side_for_player(uuid, uuid) from public, anon, authenticated;
revoke all on function public._player_side_in_settlement(uuid, uuid) from public, anon, authenticated;
revoke all on function public._display_match_status(text, text, text, boolean, boolean) from public, anon, authenticated;
revoke all on function public._match_clips_json(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public._match_dispute_cases_json(uuid, text, text, uuid) from public, anon, authenticated;
revoke all on function public._match_ledger_json(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public._profile_active_commitment(uuid, boolean) from public, anon, authenticated;
revoke all on function public._player_game_stats(uuid) from public, anon, authenticated;
revoke all on function public._build_public_player_profile(uuid) from public, anon, authenticated;
revoke all on function public._player_withdrawal_breakdown(uuid) from public, anon, authenticated;
revoke all on function public._player_discipline(uuid) from public, anon, authenticated;
revoke all on function public._player_match_audit(uuid) from public, anon, authenticated;

grant execute on function public._jsonb_stat_number(jsonb, text) to service_role;
grant execute on function public._match_side_for_player(uuid, uuid) to service_role;
grant execute on function public._player_side_in_settlement(uuid, uuid) to service_role;
grant execute on function public._display_match_status(text, text, text, boolean, boolean) to service_role;
grant execute on function public._match_clips_json(uuid, text, text, text) to service_role;
grant execute on function public._match_dispute_cases_json(uuid, text, text, uuid) to service_role;
grant execute on function public._match_ledger_json(uuid, uuid, text) to service_role;
grant execute on function public._profile_active_commitment(uuid, boolean) to service_role;
grant execute on function public._player_game_stats(uuid) to service_role;
grant execute on function public._build_public_player_profile(uuid) to service_role;
grant execute on function public._player_withdrawal_breakdown(uuid) to service_role;
grant execute on function public._player_discipline(uuid) to service_role;
grant execute on function public._player_match_audit(uuid) to service_role;

revoke all on function public.get_player_profile(text) from public, anon, authenticated;
grant execute on function public.get_player_profile(text) to anon, authenticated, service_role;

revoke all on function public.get_my_profile_lock() from public, anon, authenticated;
grant execute on function public.get_my_profile_lock() to authenticated, service_role;

revoke all on function public.update_my_in_game_gamertag(text) from public, anon, authenticated;
grant execute on function public.update_my_in_game_gamertag(text) to authenticated, service_role;

revoke all on function public.staff_search_players(text, integer) from public, anon, authenticated;
grant execute on function public.staff_search_players(text, integer) to authenticated, service_role;

revoke all on function public.staff_get_player_inspector(uuid) from public, anon, authenticated;
grant execute on function public.staff_get_player_inspector(uuid) to authenticated, service_role;

revoke all on function public.staff_issue_player_discipline(uuid, text, text, text, uuid, text, uuid, integer) from public, anon, authenticated;
grant execute on function public.staff_issue_player_discipline(uuid, text, text, text, uuid, text, uuid, integer) to authenticated, service_role;

comment on table public.player_compliance_profiles is
  'Staff-only device fingerprint and multi-account flags. Never exposed to player-facing APIs.';
comment on table public.player_discipline_actions is
  'Staff-only manual warning, strike, suspension, ban and reinstatement log. Players cannot read this table.';
