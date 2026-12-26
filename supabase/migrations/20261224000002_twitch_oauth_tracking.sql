-- ============================================================================
-- VANTA Skill Arena — 20261224000002_twitch_oauth_tracking.sql
-- Twitch OAuth account linking, live stream verification, EventSub disconnect
-- tracking and VOD timestamping for head-to-head matches.
--
-- Adds:
--   * profiles: verified Twitch OAuth identity fields (written only by the
--     service-role Edge Functions; clients lose UPDATE on these columns)
--   * matches: match timing, per-player stream metadata, VOD jump timestamps,
--     EventSub subscription ids, disconnect timestamps and dispute review state
--   * triggers: lifecycle sync (match_ended_at / dispute_status) and
--     dispute resolution -> match review state
--   * start_h2h_match guard: a match can no longer start without both players
--     passing the Twitch live check (verify-live-ready Edge Function)
--   * confirm_match_score guard: automatic prize release is frozen while a match is
--     flagged for a mid-match stream disconnect or an open dispute
--   * app_matches view: appended public-safe columns for the match room
--   * match_twitch_review view: staff-only (disputes.view) side-by-side review
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) profiles — verified Twitch identity
-- ----------------------------------------------------------------------------
alter table public.profiles
  add column if not exists twitch_avatar_url text,
  add column if not exists twitch_broadcaster_type text,
  add column if not exists twitch_account_created_at timestamptz;

-- Keep the legacy column and the new account-creation column in sync.
update public.profiles
set twitch_account_created_at = twitch_created_at
where twitch_account_created_at is null
  and twitch_created_at is not null;

alter table public.profiles drop constraint if exists profiles_twitch_broadcaster_type_check;
alter table public.profiles
  add constraint profiles_twitch_broadcaster_type_check
  check (twitch_broadcaster_type is null or twitch_broadcaster_type in ('', 'affiliate', 'partner'));

alter table public.profiles drop constraint if exists profiles_twitch_user_id_format;
alter table public.profiles
  add constraint profiles_twitch_user_id_format
  check (twitch_user_id is null or twitch_user_id ~ '^[0-9]{1,20}$');

-- One Twitch account can prove ownership of one VANTA account only.
create unique index if not exists profiles_twitch_user_id_key
  on public.profiles (twitch_user_id)
  where twitch_user_id is not null;

-- Players must never spoof Twitch ownership. Twitch columns are writable only
-- by the service-role Edge Functions (sync-twitch-oauth-profile). Self-service
-- edits stay limited to public-facing profile fields.
revoke update (
  linked_gamertags, twitch_user_id, twitch_created_at, twitch_username,
  twitch_avatar_url, twitch_broadcaster_type, twitch_account_created_at
) on public.profiles from anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2) matches — timing, stream metadata, VOD links, disconnect flags
-- ----------------------------------------------------------------------------
alter table public.matches
  add column if not exists match_started_at timestamptz,
  add column if not exists match_ended_at timestamptz,
  add column if not exists p1_twitch_user_id text,
  add column if not exists p2_twitch_user_id text,
  add column if not exists p1_stream_id text,
  add column if not exists p1_stream_started_at timestamptz,
  add column if not exists p1_game_name text,
  add column if not exists p1_stream_title text,
  add column if not exists p1_vod_url text,
  add column if not exists p1_vod_start_timestamp text,
  add column if not exists p1_vod_end_timestamp text,
  add column if not exists p1_vod_duration text,
  add column if not exists p1_has_muted_audio boolean,
  add column if not exists p1_eventsub_id text,
  add column if not exists p1_disconnected_at timestamptz,
  add column if not exists p2_stream_id text,
  add column if not exists p2_stream_started_at timestamptz,
  add column if not exists p2_game_name text,
  add column if not exists p2_stream_title text,
  add column if not exists p2_vod_url text,
  add column if not exists p2_vod_start_timestamp text,
  add column if not exists p2_vod_end_timestamp text,
  add column if not exists p2_vod_duration text,
  add column if not exists p2_has_muted_audio boolean,
  add column if not exists p2_eventsub_id text,
  add column if not exists p2_disconnected_at timestamptz,
  add column if not exists dispute_status text not null default 'none',
  add column if not exists dispute_reason text,
  add column if not exists admin_notes text;

alter table public.matches drop constraint if exists matches_dispute_status_check;
alter table public.matches
  add constraint matches_dispute_status_check
  check (dispute_status in ('none', 'open', 'flagged_disconnect', 'resolved'));

create index if not exists matches_p1_twitch_active_idx
  on public.matches (p1_twitch_user_id) where match_ended_at is null;
create index if not exists matches_p2_twitch_active_idx
  on public.matches (p2_twitch_user_id) where match_ended_at is null;
create index if not exists matches_dispute_status_idx
  on public.matches (dispute_status) where dispute_status <> 'none';

-- Players get realtime updates for their own matches in every status
-- (ready_check, score_reported, disputed, completed) in addition to the
-- public open/locked/live rows.
drop policy if exists matches_select_participant on public.matches;
create policy matches_select_participant
  on public.matches for select to authenticated
  using (
    player_a = auth.uid()
    or player_b = auth.uid()
    or teammate1_id = auth.uid()
    or teammate2_id = auth.uid()
  );

-- ----------------------------------------------------------------------------
-- 3) Lifecycle triggers
-- ----------------------------------------------------------------------------

-- Match timing + dispute defaults, whichever server path changes the status
-- (player score confirmation, player dispute, admin dispute resolution, webhook).
create or replace function public.matches_twitch_lifecycle()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'completed' and old.status is distinct from 'completed' and new.match_ended_at is null then
    new.match_ended_at := now();
  end if;

  if new.status = 'disputed' and old.status is distinct from 'disputed'
     and coalesce(new.dispute_status, 'none') = 'none' then
    new.dispute_status := 'open';
  end if;

  return new;
end;
$$;

drop trigger if exists matches_twitch_lifecycle on public.matches;
create trigger matches_twitch_lifecycle
  before update on public.matches
  for each row execute function public.matches_twitch_lifecycle();

-- Keep matches.dispute_status / admin_notes in sync when staff resolves or voids
-- the linked dispute case (resolve_dispute RPC updates public.disputes).
create or replace function public.disputes_sync_match_resolution()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_note text;
begin
  if new.match_id is not null
     and new.status in ('resolved', 'voided')
     and old.status is distinct from new.status then
    v_note := 'Dispute ' || new.status::text
      || case when coalesce(new.resolution_note, '') <> '' then ': ' || new.resolution_note else '' end;

    update public.matches
    set dispute_status = 'resolved',
        admin_notes = left(concat_ws(E'\n', nullif(admin_notes, ''), v_note), 4000),
        match_ended_at = coalesce(match_ended_at, new.resolved_at, now())
    where id = new.match_id;
  end if;
  return new;
end;
$$;

drop trigger if exists disputes_sync_match_resolution on public.disputes;
create trigger disputes_sync_match_resolution
  after update of status on public.disputes
  for each row execute function public.disputes_sync_match_resolution();

-- ----------------------------------------------------------------------------
-- 4) Match lifecycle RPC guards
-- ----------------------------------------------------------------------------

-- Starting a match now requires the Twitch live check: verify-live-ready (Edge
-- Function) stores both stream snapshots, sets match_started_at and status='live'.
-- The legacy RPC can no longer bypass the live guard.
create or replace function public.start_h2h_match(p_match_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid is distinct from v_match.player_a and v_uid is distinct from v_match.player_b then
    raise exception 'NOT_CAPTAIN: Only the two captains can start the match.';
  end if;
  if v_match.status = 'live' and v_match.match_started_at is not null then
    return jsonb_build_object('match_id', v_match.id, 'status', 'live');
  end if;
  raise exception 'LIVE_CHECK_REQUIRED: Both players must pass the Twitch live check before the match can start. Press Ready in the match room.';
end;
$$;

-- Reporting a score also requires the live check: a locked match that never
-- passed verify-live-ready cannot jump to score_reported and settlement.
create or replace function public.submit_match_score(
  p_match_id uuid,
  p_my_score integer,
  p_opp_score integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_rules public.match_rules_settings;
  v_a_score integer;
  v_b_score integer;
  v_deadline timestamptz;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if p_my_score is null or p_opp_score is null
     or p_my_score < 0 or p_opp_score < 0 or p_my_score > 9999 or p_opp_score > 9999 then
    raise exception 'INVALID_SCORE: Enter scores between 0 and 9999.';
  end if;

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid is distinct from v_match.player_a and v_uid is distinct from v_match.player_b then
    raise exception 'NOT_PARTICIPANT: Only the two captains can report the score.';
  end if;

  if v_match.status = 'score_reported' then
    if v_match.score_reported_by = v_uid then
      raise exception 'SCORE_ALREADY_REPORTED: Score already reported. Waiting for your opponent to confirm.';
    end if;
    raise exception 'AWAITING_YOUR_CONFIRMATION: Your opponent reported a score. Confirm it or open a dispute.';
  end if;
  if v_match.status = 'locked' or v_match.match_started_at is null then
    raise exception 'LIVE_CHECK_REQUIRED: Both players must pass the Twitch live check before scores can be reported. Press Ready in the match room.';
  end if;
  if v_match.status <> 'live' then
    raise exception 'INVALID_STATE: Scores can only be reported while the match is live.';
  end if;

  if v_uid = v_match.player_a then
    v_a_score := p_my_score;
    v_b_score := p_opp_score;
  else
    v_a_score := p_opp_score;
    v_b_score := p_my_score;
  end if;

  select * into v_rules from public.match_rules_settings where id;
  v_deadline := now() + make_interval(mins => coalesce(v_rules.score_confirm_mins, 10));

  update public.matches
  set player_a_score = v_a_score,
      player_b_score = v_b_score,
      score_reported_by = v_uid,
      status = 'score_reported',
      confirmation_deadline = v_deadline
  where id = v_match.id;

  return jsonb_build_object(
    'match_id', v_match.id,
    'status', 'score_reported',
    'player1_score', v_a_score,
    'player2_score', v_b_score,
    'confirmation_deadline', v_deadline
  );
end;
$$;

-- Opponent confirms the reported score -> settlement + prize payment.
-- Automatic prize release is frozen while the match is flagged for a mid-match stream
-- disconnect or has an open dispute pending admin review.
create or replace function public.confirm_match_score(p_match_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_a_score integer;
  v_b_score integer;
  v_winner uuid;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid is distinct from v_match.player_a and v_uid is distinct from v_match.player_b then
    raise exception 'NOT_PARTICIPANT: Only the two captains can confirm the score.';
  end if;
  if v_match.dispute_status in ('flagged_disconnect', 'open') then
    raise exception 'PAYOUT_FROZEN: Automatic prize release is frozen. This match is held for admin review.';
  end if;
  if v_match.status <> 'score_reported' then
    raise exception 'INVALID_STATE: No reported score is waiting for confirmation.';
  end if;
  if v_match.score_reported_by = v_uid then
    raise exception 'CANNOT_CONFIRM_OWN_SCORE: Your opponent must confirm the score.';
  end if;

  v_a_score := coalesce(v_match.player_a_score, 0);
  v_b_score := coalesce(v_match.player_b_score, 0);
  if v_a_score = v_b_score then
    raise exception 'TIE_SCORE: Scores are tied. Agree on a winner or open a dispute.';
  end if;

  v_winner := case when v_a_score > v_b_score then v_match.player_a else v_match.player_b end;
  return public._settle_app_match(v_match.id, v_winner);
end;
$$;

-- Open a dispute (participant only) while the match is live or awaiting confirmation.
create or replace function public.dispute_match(p_match_id uuid, p_reason text default 'Score dispute')
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_reason text := left(btrim(coalesce(nullif(p_reason, ''), 'Score dispute')), 500);
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid is distinct from v_match.player_a
     and v_uid is distinct from v_match.player_b
     and v_uid is distinct from v_match.teammate1_id
     and v_uid is distinct from v_match.teammate2_id then
    raise exception 'NOT_PARTICIPANT: Only match players can open a dispute.';
  end if;
  if v_match.status not in ('live', 'score_reported') then
    raise exception 'INVALID_STATE: Disputes can only be opened while a match is live or waiting for score confirmation.';
  end if;
  if char_length(v_reason) < 3 then
    raise exception 'INVALID_REASON: Describe the problem in a few words.';
  end if;

  update public.matches
  set status = 'disputed',
      dispute_status = case
        when v_match.dispute_status = 'flagged_disconnect' then 'flagged_disconnect'
        else 'open'
      end,
      dispute_reason = v_reason,
      disputed_at = now(),
      confirmation_deadline = null
  where id = v_match.id;

  -- Also push the case into the existing staff dispute queue (best effort).
  begin
    insert into public.disputes (match_id, opened_by, game_id, format_name, entry_fee, pot, player_a, player_b, status, reason)
    values (v_match.id, v_uid, v_match.game_id, v_match.format_name, v_match.entry_fee, coalesce(v_match.prize_pool, 0), v_match.player_a, v_match.player_b, 'open', v_reason);
  exception when others then null;
  end;

  return jsonb_build_object('match_id', v_match.id, 'status', 'disputed', 'reason', v_reason);
end;
$$;

-- ----------------------------------------------------------------------------
-- 5) app_matches — append public match-room fields (existing columns unchanged)
-- Not exposed here: VOD links, EventSub ids, admin_notes, dispute_reason (player
-- written dispute text) and Twitch user ids. Staff read those from match_twitch_review.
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
  m.completed_at,
  m.match_started_at,
  m.match_ended_at,
  m.dispute_status,
  m.p1_stream_id,
  m.p1_stream_started_at,
  m.p1_game_name,
  m.p1_stream_title,
  m.p1_disconnected_at,
  m.p2_stream_id,
  m.p2_stream_started_at,
  m.p2_game_name,
  m.p2_stream_title,
  m.p2_disconnected_at,
  p1.twitch_username as p1_twitch_username,
  p2.twitch_username as p2_twitch_username,
  (p1.twitch_user_id is not null) as p1_twitch_verified,
  (p2.twitch_user_id is not null) as p2_twitch_verified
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
-- 6) match_twitch_review — staff-only (disputes.view) dispute & disconnect card
-- ----------------------------------------------------------------------------
create or replace view public.match_twitch_review
with (security_barrier = true) as
select
  m.id,
  m.game_id,
  coalesce(nullif(btrim(m.game_title), ''), g.name, m.game_id) as game_title,
  m.format,
  m.format_name,
  m.status,
  m.entry_fee,
  m.prize_pool,
  m.platform_fee_pct,
  m.player_a,
  m.player_b,
  p1.username as player1_username,
  p2.username as player2_username,
  p1.linked_gamertags as player1_gamertags,
  p2.linked_gamertags as player2_gamertags,
  p1.twitch_username as p1_twitch_username,
  p2.twitch_username as p2_twitch_username,
  p1.twitch_user_id as p1_twitch_user_id,
  p2.twitch_user_id as p2_twitch_user_id,
  p1.twitch_broadcaster_type as p1_twitch_broadcaster_type,
  p2.twitch_broadcaster_type as p2_twitch_broadcaster_type,
  p1.twitch_account_created_at as p1_twitch_account_created_at,
  p2.twitch_account_created_at as p2_twitch_account_created_at,
  m.player_a_score,
  m.player_b_score,
  m.winner_id,
  m.rules_json,
  m.match_started_at,
  m.match_ended_at,
  m.match_deadline,
  m.dispute_status,
  m.dispute_reason,
  m.admin_notes,
  m.disputed_at,
  m.p1_stream_id,
  m.p1_stream_started_at,
  m.p1_game_name,
  m.p1_stream_title,
  m.p1_vod_url,
  m.p1_vod_start_timestamp,
  m.p1_vod_end_timestamp,
  m.p1_vod_duration,
  m.p1_has_muted_audio,
  m.p1_eventsub_id,
  m.p1_disconnected_at,
  m.p2_stream_id,
  m.p2_stream_started_at,
  m.p2_game_name,
  m.p2_stream_title,
  m.p2_vod_url,
  m.p2_vod_start_timestamp,
  m.p2_vod_end_timestamp,
  m.p2_vod_duration,
  m.p2_has_muted_audio,
  m.p2_eventsub_id,
  m.p2_disconnected_at,
  d.id as dispute_id,
  d.status::text as dispute_state,
  d.resolution::text as dispute_resolution,
  d.resolution_note as dispute_resolution_note,
  d.created_at as dispute_opened_at,
  m.created_at,
  m.updated_at
from public.matches m
left join public.games_config g on g.id = m.game_id
left join public.profiles p1 on p1.id = m.player_a
left join public.profiles p2 on p2.id = m.player_b
left join lateral (
  select d.id, d.status, d.resolution, d.resolution_note, d.created_at
  from public.disputes d
  where d.match_id = m.id
  order by (d.status in ('open', 'escalated')) desc, d.created_at desc
  limit 1
) d on true
where public.has_permission('disputes.view')
  and (
    m.dispute_status in ('flagged_disconnect', 'open')
    or m.status = 'disputed'
    or m.p1_stream_id is not null
    or m.p2_stream_id is not null
    or m.p1_vod_url is not null
    or m.p2_vod_url is not null
  );

revoke all on public.match_twitch_review from anon, authenticated;
grant select on public.match_twitch_review to authenticated;

-- ============================================================================
-- End of 20261224000002_twitch_oauth_tracking.sql
-- ============================================================================
