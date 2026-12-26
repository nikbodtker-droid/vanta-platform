-- ============================================================================
-- VANTA Skill Arena — 20261225000007_final_polish.sql
-- Final operational polish add-on (Part 5):
--   1) Staff dispute case locking: claimed_by / claimed_at / claim_expires_at,
--      claim / heartbeat / release / Manager-Owner takeover (audit logged).
--   2) Staff notification center: per-recipient staff_notifications rows emitted
--      for DISPUTED / INTERRUPTED_REVIEW / HOST_STALL_REVIEW transitions.
--   3) Smart 10-minute no-show timer + 5-minute host-stall flag
--      (match_start_watches + vision_report_match_presence +
--       vision_evaluate_start_watches). Same-lobby vs separate-lobby rules.
--   4) Isolated tournament bracket hold (WAITING_FOR_DISPUTE on the disputed
--      feeder slot only; the rest of the bracket keeps running).
--   5) Player opt-in match lifecycle alerts (player_match_alerts, hidden
--      score numbers, 10-minute blind submission deadline, realtime).
--   6) Twitch OAuth refresh-token storage table (service-role only).
-- Additive only: no existing VIP submission logic, player rule, backend role,
-- game or format is changed.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Constraint extensions (new signal / case / resolution values only)
-- ----------------------------------------------------------------------------
alter table public.anti_cheat_signals drop constraint if exists anti_cheat_signals_signal_type_check;
alter table public.anti_cheat_signals
  add constraint anti_cheat_signals_signal_type_check check (signal_type in (
    'stream_offline', 'vod_disabled', 'clips_disabled', 'low_bitrate', 'low_resolution', 'wrong_fps',
    'hud_blocked', 'gamertag_mismatch', 'hud_mismatch', 'pre_recorded_feed', 'no_frame_heartbeat',
    'audio_blocked', 'viewer_brigading', 'account_sharing', 'impossible_score', 'score_mismatch',
    'early_forfeit', 'stream_interrupted', 'host_stall_review', 'no_show_forfeit', 'other'
  ));

alter table public.dispute_cases drop constraint if exists dispute_cases_case_type_check;
alter table public.dispute_cases
  add constraint dispute_cases_case_type_check check (case_type in (
    'score_dispute', 'stream_issue', 'cheating', 'disconnect', 'vod_missing', 'hud_mismatch',
    'host_stall_review', 'interrupted_review', 'no_show_forfeit', 'other'
  ));

alter table public.match_settlements drop constraint if exists match_settlements_resolution_rule_check;
alter table public.match_settlements
  add constraint match_settlements_resolution_rule_check check (
    resolution_rule is null or resolution_rule in (
      'THREE_WAY_MATCH', 'TWO_OF_THREE_AI', 'TIMEOUT_ONE_SUBMITTER', 'TIMEOUT_AI_ONLY',
      'STAFF', 'VOID', 'NO_SHOW_FORFEIT'
    )
  );
alter table public.match_settlements drop constraint if exists match_settlements_winner_check;
alter table public.match_settlements
  add constraint match_settlements_winner_check check (
    status <> 'COMPLETED'
    or (winner_slot is not null and resolution_rule in (
      'THREE_WAY_MATCH', 'TWO_OF_THREE_AI', 'TIMEOUT_ONE_SUBMITTER', 'TIMEOUT_AI_ONLY',
      'STAFF', 'NO_SHOW_FORFEIT'
    ))
    or (winner_slot is null and resolution_rule = 'VOID')
  );

-- ----------------------------------------------------------------------------
-- 2) Staff dispute case locking columns
-- ----------------------------------------------------------------------------
alter table public.dispute_cases
  add column if not exists claimed_by uuid references public.profiles (id) on delete set null,
  add column if not exists claimed_at timestamptz,
  add column if not exists claim_expires_at timestamptz;

create index if not exists dispute_cases_claimed_idx
  on public.dispute_cases (claimed_by, claim_expires_at)
  where claimed_by is not null;

-- ----------------------------------------------------------------------------
-- 3) Staff notification center + player lifecycle alerts tables
-- ----------------------------------------------------------------------------
create table if not exists public.staff_notifications (
  id uuid primary key default gen_random_uuid(),
  staff_user_id uuid not null references public.profiles (id) on delete cascade,
  case_id uuid not null references public.dispute_cases (id) on delete cascade,
  kind text not null check (kind in ('DISPUTED', 'INTERRUPTED_REVIEW', 'HOST_STALL_REVIEW')),
  title text not null,
  body text not null,
  case_label text not null,
  case_type text,
  game_label text,
  format_label text,
  match_type text,
  player_1_name text,
  player_2_name text,
  ai_confidence numeric(5, 4),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  read_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index if not exists staff_notifications_unique_idx
  on public.staff_notifications (staff_user_id, case_id, kind);
create index if not exists staff_notifications_inbox_idx
  on public.staff_notifications (staff_user_id, read_at, created_at desc);

alter table public.staff_notifications enable row level security;
revoke all on public.staff_notifications from anon, authenticated;
grant select on public.staff_notifications to authenticated;
grant all on public.staff_notifications to service_role;
drop policy if exists staff_notifications_own_read on public.staff_notifications;
create policy staff_notifications_own_read on public.staff_notifications
  for select to authenticated using (staff_user_id = auth.uid());

create table if not exists public.player_match_alerts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  settlement_id uuid not null references public.match_settlements (id) on delete cascade,
  milestone text not null check (milestone in (
    'MATCH_READY', 'LIVE', 'BLIND_SUBMISSION', 'OPPONENT_SUBMITTED', 'TIEBREAKER', 'SETTLED', 'ESCALATED'
  )),
  title text not null,
  body text not null,
  match_type text,
  game_id text,
  game_label text,
  opponent_name text,
  deadline timestamptz,
  case_id uuid references public.dispute_cases (id) on delete set null,
  round_no integer not null default 0,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  read_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index if not exists player_match_alerts_unique_idx
  on public.player_match_alerts (user_id, settlement_id, milestone, round_no);
create index if not exists player_match_alerts_user_idx
  on public.player_match_alerts (user_id, created_at desc);

alter table public.player_match_alerts enable row level security;
revoke all on public.player_match_alerts from anon, authenticated;
grant select on public.player_match_alerts to authenticated;
grant update (read_at) on public.player_match_alerts to authenticated;
grant all on public.player_match_alerts to service_role;
drop policy if exists player_match_alerts_own_read on public.player_match_alerts;
create policy player_match_alerts_own_read on public.player_match_alerts
  for select to authenticated using (user_id = auth.uid());
drop policy if exists player_match_alerts_own_update on public.player_match_alerts;
create policy player_match_alerts_own_update on public.player_match_alerts
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ----------------------------------------------------------------------------
-- 4) Twitch OAuth token storage (service-role only; no client read/write)
-- ----------------------------------------------------------------------------
create table if not exists public.twitch_oauth_tokens (
  login text primary key check (login ~ '^[a-z0-9_]{1,25}$'),
  twitch_user_id text,
  access_token text not null,
  refresh_token text,
  expires_at timestamptz,
  scopes text[] not null default '{}'::text[],
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists twitch_oauth_tokens_updated_at on public.twitch_oauth_tokens;
create trigger twitch_oauth_tokens_updated_at
  before update on public.twitch_oauth_tokens
  for each row execute function public.set_updated_at();

alter table public.twitch_oauth_tokens enable row level security;
revoke all on public.twitch_oauth_tokens from anon, authenticated;
grant all on public.twitch_oauth_tokens to service_role;

create or replace function public.service_upsert_twitch_oauth_token(
  p_login text,
  p_twitch_user_id text,
  p_access_token text,
  p_refresh_token text,
  p_expires_at timestamptz default null,
  p_scopes text[] default '{}'::text[]
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_login text := lower(btrim(coalesce(p_login, '')));
  v_row public.twitch_oauth_tokens;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN: service_upsert_twitch_oauth_token requires service_role';
  end if;
  if v_login !~ '^[a-z0-9_]{1,25}$' then
    raise exception 'INVALID_TWITCH_LOGIN';
  end if;
  if coalesce(btrim(p_access_token), '') = '' then
    raise exception 'ACCESS_TOKEN_REQUIRED';
  end if;
  insert into public.twitch_oauth_tokens (login, twitch_user_id, access_token, refresh_token, expires_at, scopes)
  values (v_login, p_twitch_user_id, p_access_token, nullif(btrim(p_refresh_token), ''), p_expires_at, coalesce(p_scopes, '{}'::text[]))
  on conflict (login) do update set
    twitch_user_id = coalesce(excluded.twitch_user_id, twitch_oauth_tokens.twitch_user_id),
    access_token = excluded.access_token,
    refresh_token = coalesce(excluded.refresh_token, twitch_oauth_tokens.refresh_token),
    expires_at = coalesce(excluded.expires_at, twitch_oauth_tokens.expires_at),
    scopes = case when cardinality(excluded.scopes) > 0 then excluded.scopes else twitch_oauth_tokens.scopes end,
    updated_at = now()
  returning * into v_row;
  return jsonb_build_object(
    'login', v_row.login, 'twitch_user_id', v_row.twitch_user_id,
    'expires_at', v_row.expires_at, 'has_refresh_token', v_row.refresh_token is not null
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 5) Isolated tournament bracket hold: only the feeder slot is held
-- ----------------------------------------------------------------------------
create or replace function public._mark_tournament_bracket_disputed(
  p_tournament_id text,
  p_match_id text,
  p_reason text
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_bracket jsonb;
  v_count integer;
  v_i integer;
  v_m jsonb;
  v_now_ms bigint := (extract(epoch from now()) * 1000)::bigint;
begin
  select bracket into v_bracket from public.tournaments where id = p_tournament_id for update;
  if v_bracket is null then return; end if;
  v_count := jsonb_array_length(v_bracket);
  for v_i in 0 .. v_count - 1 loop
    v_m := v_bracket -> v_i;
    if v_m ->> 'id' = p_match_id then
      v_m := v_m || jsonb_build_object(
        'status', 'disputed',
        'disputedAt', v_now_ms,
        'disputeReason', left(coalesce(p_reason, 'Under review'), 500),
        'confirmationDeadline', null,
        -- Isolated hold marker for the disputed feeder slot only. No other
        -- bracket match is touched, so parallel matches keep advancing.
        'holdStatus', 'WAITING_FOR_DISPUTE',
        'heldAt', v_now_ms
      );
      v_bracket := jsonb_set(v_bracket, array[v_i::text], v_m, false);
      update public.tournaments set bracket = v_bracket, updated_at = now() where id = p_tournament_id;
      return;
    end if;
  end loop;
end;
$$;

-- ----------------------------------------------------------------------------
-- 6) Match start watch table (no-show / host stall timers)
-- ----------------------------------------------------------------------------
create table if not exists public.match_start_watches (
  id uuid primary key default gen_random_uuid(),
  scope_key text not null unique
    check (char_length(scope_key) between 8 and 260 and (scope_key like 'h2h:%' or scope_key like 'tour:%')),
  h2h_match_id uuid references public.matches (id) on delete cascade,
  tournament_id text references public.tournaments (id) on delete cascade,
  tournament_match_id text check (tournament_match_id is null or char_length(tournament_match_id) between 1 and 120),
  game_id text,
  format_kind text not null default 'separate_lobby' check (format_kind in ('separate_lobby', 'same_lobby')),
  player_1_state text not null default 'IDLE' check (player_1_state in ('IDLE', 'OFFLINE', 'IN_LOBBY', 'LIVE_MATCH', 'LIVE_WRONG_GAME', 'ACTIVE')),
  player_2_state text not null default 'IDLE' check (player_2_state in ('IDLE', 'OFFLINE', 'IN_LOBBY', 'LIVE_MATCH', 'LIVE_WRONG_GAME', 'ACTIVE')),
  player_1_live_correct_game boolean not null default true,
  player_2_live_correct_game boolean not null default true,
  player_1_state_since timestamptz,
  player_2_state_since timestamptz,
  first_ready_at timestamptz,
  no_show_deadline timestamptz,
  both_in_lobby_since timestamptz,
  host_stall_flagged_at timestamptz,
  status text not null default 'MONITORING' check (status in ('MONITORING', 'NO_SHOW_AWARDED', 'HOST_STALL_REVIEW', 'CANCELLED')),
  winner_slot text check (winner_slot is null or winner_slot in ('player1', 'player2')),
  resolution_rule text,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint match_start_watches_scope_check check ((h2h_match_id is not null) <> (tournament_match_id is not null)),
  constraint match_start_watches_tournament_scope_check check ((tournament_match_id is null) = (tournament_id is null))
);

create index if not exists match_start_watches_due_idx
  on public.match_start_watches (status, no_show_deadline, both_in_lobby_since);
drop trigger if exists match_start_watches_updated_at on public.match_start_watches;
create trigger match_start_watches_updated_at
  before update on public.match_start_watches
  for each row execute function public.set_updated_at();

alter table public.match_start_watches enable row level security;
revoke all on public.match_start_watches from anon, authenticated;
grant select on public.match_start_watches to authenticated;
grant all on public.match_start_watches to service_role;
drop policy if exists match_start_watches_staff_read on public.match_start_watches;
create policy match_start_watches_staff_read on public.match_start_watches
  for select to authenticated using (public.has_permission('disputes.view'));

-- ----------------------------------------------------------------------------
-- 7) Staff notifications: trigger helpers + host stall case trigger
-- ----------------------------------------------------------------------------
create or replace function public._notify_staff_case(
  p_case_id uuid,
  p_kind text
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_case public.dispute_cases;
  v_settlement public.match_settlements;
  v_game_label text;
  v_format_label text;
  v_match_type text;
  v_p1 text;
  v_p2 text;
  v_conf numeric;
  v_label text;
  v_title text;
  v_body text;
  v_inserted integer := 0;
begin
  select * into v_case from public.dispute_cases where id = p_case_id;
  if not found then return 0; end if;

  select s.* into v_settlement from public.match_settlements s
  where (v_case.h2h_match_id is not null and s.h2h_match_id = v_case.h2h_match_id)
     or (v_case.tournament_match_id is not null and s.tournament_id = v_case.tournament_id and s.tournament_match_id = v_case.tournament_match_id)
  order by s.created_at desc limit 1;

  select coalesce(nullif(name, ''), nullif(id, ''), 'Unknown game') into v_game_label
  from public.games_config where id = coalesce(v_case.game_id, v_settlement.game_id) limit 1;
  if v_game_label is null then
    v_game_label := coalesce(v_case.game_id, v_settlement.game_id, 'Unknown game');
  end if;

  if v_case.h2h_match_id is not null then
    v_match_type := 'H2H';
    select coalesce(nullif(format_name, ''), 'H2H Match') into v_format_label from public.matches where id = v_case.h2h_match_id;
  else
    v_match_type := 'TOURNAMENT';
    select coalesce(nullif(title, ''), 'Bracket Tournament') into v_format_label from public.tournaments where id = v_case.tournament_id;
  end if;
  v_format_label := coalesce(v_format_label, case when v_match_type = 'TOURNAMENT' then 'Bracket Tournament' else 'H2H Match' end);

  select username into v_p1 from public.profiles where id = coalesce(v_case.player_a, v_settlement.player_1_id);
  select username into v_p2 from public.profiles where id = coalesce(v_case.player_b, v_settlement.player_2_id);
  v_p1 := coalesce(v_p1, v_settlement.player_1_gamertag, 'Player 1');
  v_p2 := coalesce(v_p2, v_settlement.player_2_gamertag, 'Player 2');
  v_conf := coalesce(v_case.ai_confidence, v_settlement.ai_confidence);
  v_label := '#' || upper(substr(v_case.id::text, 1, 8));

  v_title := case p_kind
    when 'INTERRUPTED_REVIEW' then 'Stream interrupted — match frozen for review'
    when 'HOST_STALL_REVIEW' then 'Host stall review — both players idle in lobby'
    else 'Match disputed — staff review required'
  end;
  v_body := v_label || ' · ' || coalesce(v_game_label, 'Unknown game') || ' · ' || coalesce(v_format_label, 'Match')
    || ' · ' || v_p1 || ' vs ' || v_p2
    || ' · AI confidence ' || case when v_conf is null then 'n/a' else round(v_conf * 100)::text || '%' end;

  insert into public.staff_notifications (
    staff_user_id, case_id, kind, title, body, case_label, case_type,
    game_label, format_label, match_type, player_1_name, player_2_name, ai_confidence, metadata
  )
  select p.id, v_case.id, p_kind, v_title, v_body, v_label, v_case.case_type,
         v_game_label, v_format_label, v_match_type, v_p1, v_p2, v_conf,
         jsonb_build_object(
           'reason_code', p_kind, 'h2h_match_id', v_case.h2h_match_id,
           'tournament_id', v_case.tournament_id, 'tournament_match_id', v_case.tournament_match_id
         )
  from public.profiles p
  where p.role in ('owner', 'manager', 'support')
    and p.staff_status = 'active'
  on conflict (staff_user_id, case_id, kind) do nothing;
  get diagnostics v_inserted = row_count;
  return v_inserted;
end;
$$;

create or replace function public._trg_dispute_cases_notify_staff()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_kind text;
begin
  if new.status not in ('open', 'under_review', 'escalated') then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.status in ('open', 'under_review', 'escalated')
     and old.case_type = new.case_type then
    return new;
  end if;
  v_kind := case
    when new.case_type = 'host_stall_review' then 'HOST_STALL_REVIEW'
    when new.case_type in ('disconnect', 'interrupted_review') then 'INTERRUPTED_REVIEW'
    else 'DISPUTED'
  end;
  perform public._notify_staff_case(new.id, v_kind);
  return new;
end;
$$;

drop trigger if exists dispute_cases_notify_staff on public.dispute_cases;
create trigger dispute_cases_notify_staff
  after insert or update of status, case_type on public.dispute_cases
  for each row execute function public._trg_dispute_cases_notify_staff();

create or replace function public._trg_host_stall_create_case()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_settlement public.match_settlements;
  v_case_id uuid;
  v_p1 uuid;
  v_p2 uuid;
  v_game text;
  v_game_fk text;
  v_bracket_match jsonb;
  v_g1 text;
  v_g2 text;
begin
  if coalesce(new.signal_type, '') <> 'host_stall_review' then
    return new;
  end if;
  if new.h2h_match_id is null and (new.tournament_id is null or new.tournament_match_id is null) then
    return new;
  end if;

  select c.id into v_case_id from public.dispute_cases c
  where c.status in ('open', 'under_review', 'escalated')
    and ((new.h2h_match_id is not null and c.h2h_match_id = new.h2h_match_id)
      or (new.tournament_match_id is not null and c.tournament_id = new.tournament_id and c.tournament_match_id = new.tournament_match_id))
  order by c.created_at desc limit 1;

  if v_case_id is null then
    select s.* into v_settlement from public.match_settlements s
    where (new.h2h_match_id is not null and s.h2h_match_id = new.h2h_match_id)
       or (new.tournament_match_id is not null and s.tournament_id = new.tournament_id and s.tournament_match_id = new.tournament_match_id)
    order by s.created_at desc limit 1;
    v_p1 := coalesce(v_settlement.player_1_id, new.player_id);
    v_p2 := v_settlement.player_2_id;
    v_game := coalesce(v_settlement.game_id, new.evidence ->> 'game_id');
    if new.h2h_match_id is not null then
      select coalesce(v_p1, m.player_a), coalesce(v_p2, m.player_b), coalesce(v_game, m.game_id)
        into v_p1, v_p2, v_game
      from public.matches m where m.id = new.h2h_match_id;
    elsif new.tournament_id is not null then
      select b into v_bracket_match
      from public.tournaments t,
           jsonb_array_elements(coalesce(t.bracket, '[]'::jsonb)) b
      where t.id = new.tournament_id and b ->> 'id' = new.tournament_match_id limit 1;
      v_g1 := v_bracket_match ->> 'playerA';
      v_g2 := v_bracket_match ->> 'playerB';
      if v_p1 is null and v_g1 is not null and upper(v_g1) not in ('TBD', 'BYE') then
        select id into v_p1 from public.profiles where lower(username) = lower(v_g1) limit 1;
      end if;
      if v_p2 is null and v_g2 is not null and upper(v_g2) not in ('TBD', 'BYE') then
        select id into v_p2 from public.profiles where lower(username) = lower(v_g2) limit 1;
      end if;
      select coalesce(v_game, t.game_id) into v_game from public.tournaments t where t.id = new.tournament_id;
    end if;
    if v_p1 is not null and v_p1 = v_p2 then v_p2 := null; end if;
    select g.id into v_game_fk from public.games_config g where g.id = v_game limit 1;
    insert into public.dispute_cases (
      h2h_match_id, tournament_match_id, tournament_id, game_id, player_a, player_b,
      case_type, status, priority, reason, details, ai_summary, ai_confidence, metadata
    ) values (
      new.h2h_match_id, new.tournament_match_id, new.tournament_id, v_game_fk,
      v_p1, v_p2, 'host_stall_review', 'open', 'high',
      'HOST_STALL_REVIEW: both gamertags appeared in the same game lobby for more than 5 minutes without starting.',
      'Both players are in the same custom lobby. The match has not started. Review host settings, ready state and stream health.',
      left('Host stall review. Both lobby gamertags visible for 5+ minutes without gameplay.', 500),
      coalesce(v_settlement.ai_confidence, nullif(new.evidence ->> 'ai_confidence', '')::numeric),
      jsonb_build_object(
        'reason_code', 'host_stall_review', 'signal_id', new.id,
        'h2h_match_id', new.h2h_match_id, 'tournament_id', new.tournament_id,
        'tournament_match_id', new.tournament_match_id,
        'evidence', coalesce(new.evidence, '{}'::jsonb)
      )
    ) returning id into v_case_id;
  end if;

  update public.anti_cheat_signals set dispute_case_id = v_case_id where id = new.id and dispute_case_id is null;
  -- Also notify when an existing open case is reused for this host-stall signal.
  perform public._notify_staff_case(v_case_id, 'HOST_STALL_REVIEW');
  return new;
end;
$$;

drop trigger if exists anti_cheat_signals_host_stall_case on public.anti_cheat_signals;
create trigger anti_cheat_signals_host_stall_case
  after insert on public.anti_cheat_signals
  for each row execute function public._trg_host_stall_create_case();

-- ----------------------------------------------------------------------------
-- 8) No-show evaluation helpers + RPCs
-- ----------------------------------------------------------------------------
create or replace function public._award_no_show_for_watch(
  p_watch public.match_start_watches,
  p_winner_slot text,
  p_now timestamptz,
  p_detail text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_result jsonb;
  v_sig_id uuid;
  v_loser_slot text;
begin
  if p_winner_slot not in ('player1', 'player2') then
    raise exception 'INVALID_WINNER_SLOT';
  end if;
  select s.* into v_s from public.match_settlements s
  where (p_watch.h2h_match_id is not null and s.h2h_match_id = p_watch.h2h_match_id)
     or (p_watch.tournament_match_id is not null and s.tournament_id = p_watch.tournament_id and s.tournament_match_id = p_watch.tournament_match_id)
  order by s.created_at desc limit 1
  for update;
  if v_s.id is null then
    return jsonb_build_object('awarded', false, 'reason', 'settlement_missing');
  end if;
  if v_s.status in ('COMPLETED', 'DISPUTED') then
    return jsonb_build_object('awarded', false, 'reason', 'settlement_' || lower(v_s.status), 'settlement_id', v_s.id);
  end if;

  v_result := public._complete_blind_settlement(v_s.id, p_winner_slot, 'NO_SHOW_FORFEIT', left(p_detail, 500), null, null);
  v_loser_slot := case when p_winner_slot = 'player1' then 'player2' else 'player1' end;

  insert into public.anti_cheat_signals (
    h2h_match_id, tournament_match_id, tournament_id, player_id, player_slot,
    signal_type, severity, status, source, detail, evidence, observed_at
  ) values (
    v_s.h2h_match_id, v_s.tournament_match_id, v_s.tournament_id,
    case when v_loser_slot = 'player1' then v_s.player_1_id else v_s.player_2_id end,
    v_loser_slot, 'no_show_forfeit', 'medium', 'open', 'system',
    left(p_detail, 500),
    jsonb_build_object(
      'settlement_id', v_s.id, 'winner_slot', p_winner_slot, 'format_kind', p_watch.format_kind,
      'no_show_deadline', p_watch.no_show_deadline, 'evaluated_at', public.iso_utc_safe(p_now),
      'h2h_match_id', v_s.h2h_match_id, 'tournament_id', v_s.tournament_id,
      'tournament_match_id', v_s.tournament_match_id
    ),
    p_now
  ) returning id into v_sig_id;

  insert into public.match_settlement_events (settlement_id, event_type, actor, payload)
  values (
    v_s.id, 'no_show_forfeit', 'system',
    jsonb_build_object('winner_slot', p_winner_slot, 'resolution_rule', 'NO_SHOW_FORFEIT',
                       'format_kind', p_watch.format_kind, 'signal_id', v_sig_id, 'detail', left(p_detail, 500))
  );

  return jsonb_build_object(
    'awarded', true, 'settlement_id', v_s.id, 'winner_slot', p_winner_slot,
    'resolution_rule', 'NO_SHOW_FORFEIT', 'signal_id', v_sig_id, 'result', v_result
  );
end;
$$;

-- Lightweight ISO helper used only inside evidence payloads.
create or replace function public.iso_utc_safe(p_ts timestamptz)
returns text
language sql
immutable
as $$ select to_char(p_ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') $$;

create or replace function public._evaluate_start_watch(
  p_watch_id uuid,
  p_now timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_w public.match_start_watches;
  v_p1_ready boolean;
  v_p2_ready boolean;
  v_started boolean;
  v_winner text;
  v_deadline timestamptz;
  v_award jsonb;
  v_sig uuid;
  v_elapsed numeric;
  v_detail text;
  v_event jsonb;
begin
  select * into v_w from public.match_start_watches where id = p_watch_id for update;
  if not found then
    return jsonb_build_object('watched', false, 'reason', 'watch_not_found');
  end if;

  v_event := jsonb_build_object(
    'watch_id', v_w.id, 'scope_key', v_w.scope_key, 'format_kind', v_w.format_kind,
    'player_1_state', v_w.player_1_state, 'player_2_state', v_w.player_2_state,
    'no_show_deadline', v_w.no_show_deadline, 'server_now', p_now
  );

  if v_w.status = 'NO_SHOW_AWARDED' then
    return v_event || jsonb_build_object('status', 'NO_SHOW_AWARDED', 'ignored', true);
  end if;

  if v_w.status = 'CANCELLED' then
    return v_event || jsonb_build_object('status', 'CANCELLED', 'ignored', true);
  end if;

  if v_w.format_kind = 'same_lobby' then
    -- A player live in the wrong game does not start the match.
    v_started := (v_w.player_1_state in ('LIVE_MATCH', 'ACTIVE') and coalesce(v_w.player_1_live_correct_game, true))
      or (v_w.player_2_state in ('LIVE_MATCH', 'ACTIVE') and coalesce(v_w.player_2_live_correct_game, true));
    if v_started then
      update public.match_start_watches
      set status = 'CANCELLED', first_ready_at = null, no_show_deadline = null, both_in_lobby_since = null,
          metadata = metadata || jsonb_build_object('started_at', p_now)
      where id = v_w.id;
      return v_event || jsonb_build_object('status', 'CANCELLED', 'reason', 'match_started');
    end if;
    v_p1_ready := v_w.player_1_state = 'IN_LOBBY' and coalesce(v_w.player_1_live_correct_game, true);
    v_p2_ready := v_w.player_2_state = 'IN_LOBBY' and coalesce(v_w.player_2_live_correct_game, true);

    if v_p1_ready and v_p2_ready then
      v_deadline := coalesce(v_w.both_in_lobby_since, p_now);
      if v_w.both_in_lobby_since is null then
        update public.match_start_watches
        set both_in_lobby_since = p_now, first_ready_at = null, no_show_deadline = null
        where id = v_w.id;
        v_w.both_in_lobby_since := p_now;
      end if;
      if v_w.host_stall_flagged_at is null and p_now >= v_deadline + interval '5 minutes' then
        v_elapsed := extract(epoch from (p_now - v_deadline));
        v_detail := 'HOST_STALL_REVIEW: both gamertags are visible in the same game lobby for '
          || round(v_elapsed / 60.0, 1)::text || ' minutes without the match starting (limit 5 minutes).';
        insert into public.anti_cheat_signals (
          h2h_match_id, tournament_match_id, tournament_id, player_slot,
          signal_type, severity, status, source, detail, evidence, observed_at
        ) values (
          v_w.h2h_match_id, v_w.tournament_match_id, v_w.tournament_id, null,
          'host_stall_review', 'high', 'open', 'ai_referee', v_detail,
          jsonb_build_object(
            'reason_code', 'HOST_STALL_REVIEW', 'scope_key', v_w.scope_key, 'game_id', v_w.game_id,
            'both_in_lobby_since', public.iso_utc_safe(v_deadline), 'guest_seconds', round(v_elapsed, 1),
            'elapsed_seconds', round(v_elapsed, 1), 'h2h_match_id', v_w.h2h_match_id,
            'tournament_id', v_w.tournament_id, 'tournament_match_id', v_w.tournament_match_id
          ),
          p_now
        ) returning id into v_sig;
        update public.match_start_watches
        set host_stall_flagged_at = p_now, status = 'HOST_STALL_REVIEW',
            metadata = metadata || jsonb_build_object('host_stall_signal_id', v_sig, 'host_stall_at', p_now)
        where id = v_w.id;
        return v_event || jsonb_build_object('status', 'HOST_STALL_REVIEW', 'host_stall', true, 'signal_id', v_sig,
          'elapsed_seconds', round(v_elapsed, 1));
      end if;
      return v_event || jsonb_build_object('status', v_w.status, 'both_in_lobby_since', v_w.both_in_lobby_since);
    elsif v_p1_ready or v_p2_ready then
      v_winner := case when v_p1_ready then 'player1' else 'player2' end;
      v_deadline := coalesce(v_w.first_ready_at, p_now) + interval '10 minutes';
      update public.match_start_watches
      set first_ready_at = coalesce(first_ready_at, p_now), no_show_deadline = v_deadline,
          both_in_lobby_since = null, status = 'MONITORING'
      where id = v_w.id;
      if p_now >= v_deadline then
        v_detail := 'NO_SHOW_FORFEIT: ' || case when v_winner = 'player1' then 'Player 1' else 'Player 2' end
          || ' waited in the game lobby for 10 minutes; the opponent did not go live in the correct game and join the lobby.';
        v_award := public._award_no_show_for_watch(v_w, v_winner, p_now, v_detail);
        if coalesce((v_award ->> 'awarded')::boolean, false) then
          update public.match_start_watches
          set status = 'NO_SHOW_AWARDED', winner_slot = v_winner, resolution_rule = 'NO_SHOW_FORFEIT',
              metadata = metadata || jsonb_build_object('no_show_awarded_at', p_now, 'award', v_award)
          where id = v_w.id;
          return v_event || jsonb_build_object('status', 'NO_SHOW_AWARDED', 'winner_slot', v_winner,
            'resolution_rule', 'NO_SHOW_FORFEIT', 'award', v_award);
        end if;
        return v_event || jsonb_build_object('status', 'MONITORING', 'award', v_award);
      end if;
      return v_event || jsonb_build_object('status', 'MONITORING', 'first_ready_at', coalesce(v_w.first_ready_at, p_now),
        'no_show_deadline', v_deadline, 'ready_slot', v_winner);
    else
      update public.match_start_watches
      set first_ready_at = null, no_show_deadline = null, both_in_lobby_since = null
      where id = v_w.id;
      return v_event || jsonb_build_object('status', v_w.status, 'timers_cleared', true);
    end if;
  else
    -- Separate-lobby Kill Races: LIVE_MATCH vs idle / offline / wrong game.
    v_started := (v_w.player_1_state in ('LIVE_MATCH', 'ACTIVE') and coalesce(v_w.player_1_live_correct_game, true))
      and (v_w.player_2_state in ('LIVE_MATCH', 'ACTIVE') and coalesce(v_w.player_2_live_correct_game, true));
    if v_started then
      update public.match_start_watches
      set status = 'CANCELLED', first_ready_at = null, no_show_deadline = null, both_in_lobby_since = null,
          metadata = metadata || jsonb_build_object('started_at', p_now)
      where id = v_w.id;
      return v_event || jsonb_build_object('status', 'CANCELLED', 'reason', 'both_players_live');
    end if;
    v_p1_ready := v_w.player_1_state in ('LIVE_MATCH', 'ACTIVE') and coalesce(v_w.player_1_live_correct_game, true);
    v_p2_ready := v_w.player_2_state in ('LIVE_MATCH', 'ACTIVE') and coalesce(v_w.player_2_live_correct_game, true);
    if v_p1_ready and not v_p2_ready then
      v_winner := 'player1';
    elsif v_p2_ready and not v_p1_ready then
      v_winner := 'player2';
    else
      v_winner := null;
    end if;

    if v_winner is not null then
      v_deadline := coalesce(v_w.first_ready_at, p_now) + interval '10 minutes';
      update public.match_start_watches
      set first_ready_at = coalesce(first_ready_at, p_now), no_show_deadline = v_deadline,
          both_in_lobby_since = null
      where id = v_w.id;
      if p_now >= v_deadline then
        v_detail := 'NO_SHOW_FORFEIT: ' || case when v_winner = 'player1' then 'Player 1' else 'Player 2' end
          || ' entered LIVE_MATCH; the opponent stayed idle/offline past the 10-minute start limit.';
        v_award := public._award_no_show_for_watch(v_w, v_winner, p_now, v_detail);
        if coalesce((v_award ->> 'awarded')::boolean, false) then
          update public.match_start_watches
          set status = 'NO_SHOW_AWARDED', winner_slot = v_winner, resolution_rule = 'NO_SHOW_FORFEIT',
              metadata = metadata || jsonb_build_object('no_show_awarded_at', p_now, 'award', v_award)
          where id = v_w.id;
          return v_event || jsonb_build_object('status', 'NO_SHOW_AWARDED', 'winner_slot', v_winner,
            'resolution_rule', 'NO_SHOW_FORFEIT', 'award', v_award);
        end if;
        return v_event || jsonb_build_object('status', 'MONITORING', 'award', v_award);
      end if;
      return v_event || jsonb_build_object('status', 'MONITORING', 'first_ready_at', coalesce(v_w.first_ready_at, p_now),
        'no_show_deadline', v_deadline, 'ready_slot', v_winner);
    end if;

    update public.match_start_watches
    set first_ready_at = null, no_show_deadline = null, both_in_lobby_since = null
    where id = v_w.id;
    return v_event || jsonb_build_object('status', v_w.status, 'timers_cleared', true);
  end if;
end;
$$;

create or replace function public.vision_report_match_presence(
  p_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_h2h uuid := nullif(p_payload ->> 'h2h_match_id', '')::uuid;
  v_tid text := nullif(p_payload ->> 'tournament_id', '');
  v_tmid text := nullif(p_payload ->> 'tournament_match_id', '');
  v_scope text;
  v_slot text := coalesce(nullif(p_payload ->> 'player_slot', ''), 'player1');
  v_state text := upper(coalesce(nullif(p_payload ->> 'state', ''), 'IDLE'));
  v_game text := nullif(p_payload ->> 'game_id', '');
  v_format text := nullif(p_payload ->> 'format_kind', '');
  v_live boolean;
  v_now timestamptz := coalesce(nullif(p_payload ->> 'now', '')::timestamptz, now());
  v_watch public.match_start_watches;
  v_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN: vision_report_match_presence requires service_role';
  end if;
  if v_h2h is null and (v_tid is null or v_tmid is null) then
    raise exception 'MATCH_SCOPE_REQUIRED: provide h2h_match_id or tournament_id + tournament_match_id';
  end if;
  if v_h2h is not null and v_tmid is not null then
    raise exception 'INVALID_MATCH_SCOPE: provide either H2H or tournament match, not both';
  end if;
  if v_slot not in ('player1', 'player2') then
    raise exception 'INVALID_PLAYER_SLOT';
  end if;
  if v_state not in ('IDLE', 'OFFLINE', 'IN_LOBBY', 'LIVE_MATCH', 'LIVE_WRONG_GAME', 'ACTIVE') then
    raise exception 'INVALID_PRESENCE_STATE: %', v_state;
  end if;
  if v_format is not null and v_format not in ('separate_lobby', 'same_lobby') then
    raise exception 'INVALID_FORMAT_KIND';
  end if;

  v_scope := case when v_h2h is not null then 'h2h:' || v_h2h::text else 'tour:' || v_tid || ':' || v_tmid end;
  if p_payload ? 'live_correct_game' then
    v_live := lower(coalesce(p_payload ->> 'live_correct_game', 'true')) in ('true', 't', '1', 'yes');
  else
    v_live := null;
  end if;

  insert into public.match_start_watches (scope_key, h2h_match_id, tournament_id, tournament_match_id, game_id, format_kind)
  values (v_scope, v_h2h, case when v_h2h is null then v_tid end, v_tmid, v_game, coalesce(v_format, 'separate_lobby'))
  on conflict (scope_key) do update set
    game_id = coalesce(excluded.game_id, match_start_watches.game_id),
    format_kind = case when v_format is not null then excluded.format_kind else match_start_watches.format_kind end,
    updated_at = now()
  returning id into v_id;

  select * into v_watch from public.match_start_watches where id = v_id for update;
  if v_watch.status in ('NO_SHOW_AWARDED', 'CANCELLED') then
    return jsonb_build_object('watch_id', v_id, 'scope_key', v_scope, 'status', v_watch.status, 'ignored', true,
      'winner_slot', v_watch.winner_slot, 'resolution_rule', v_watch.resolution_rule);
  end if;

  if v_slot = 'player1' then
    update public.match_start_watches
    set player_1_state = v_state,
        player_1_live_correct_game = coalesce(v_live, player_1_live_correct_game, true),
        player_1_state_since = case when player_1_state is distinct from v_state then v_now else coalesce(player_1_state_since, v_now) end
    where id = v_id;
  else
    update public.match_start_watches
    set player_2_state = v_state,
        player_2_live_correct_game = coalesce(v_live, player_2_live_correct_game, true),
        player_2_state_since = case when player_2_state is distinct from v_state then v_now else coalesce(player_2_state_since, v_now) end
    where id = v_id;
  end if;

  return public._evaluate_start_watch(v_id, v_now);
end;
$$;

create or replace function public.vision_evaluate_start_watches(
  p_now timestamptz default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := coalesce(p_now, now());
  r record;
  v_res jsonb;
  v_processed integer := 0;
  v_no_show integer := 0;
  v_host_stall integer := 0;
  v_results jsonb := '[]'::jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN: vision_evaluate_start_watches requires service_role';
  end if;
  for r in
    select id from public.match_start_watches
    where status in ('MONITORING', 'HOST_STALL_REVIEW')
      and (
        no_show_deadline is not null
        or (both_in_lobby_since is not null and host_stall_flagged_at is null)
      )
    order by coalesce(no_show_deadline, both_in_lobby_since)
    for update skip locked
  loop
    v_res := public._evaluate_start_watch(r.id, v_now);
    v_processed := v_processed + 1;
    if v_res ->> 'status' = 'NO_SHOW_AWARDED' then v_no_show := v_no_show + 1; end if;
    if v_res ->> 'status' = 'HOST_STALL_REVIEW' then v_host_stall := v_host_stall + 1; end if;
    if v_processed <= 25 then
      v_results := v_results || jsonb_build_array(v_res);
    end if;
  end loop;
  return jsonb_build_object(
    'processed', v_processed, 'no_show_awarded', v_no_show, 'host_stall_review', v_host_stall,
    'evaluated_at', v_now, 'results', v_results
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 9) Staff case locking RPCs + resolution guard
-- ----------------------------------------------------------------------------
create or replace function public._dispute_lock_info(p_case public.dispute_cases)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_active boolean;
  v_username text;
begin
  v_active := p_case.claimed_by is not null
    and p_case.claim_expires_at is not null
    and p_case.claim_expires_at > now();
  select username into v_username from public.profiles where id = p_case.claimed_by;
  return jsonb_build_object(
    'case_id', p_case.id,
    'status', p_case.status,
    'claimed_by', case when v_active then p_case.claimed_by else null end,
    'claimed_by_username', case when v_active then coalesce(v_username, 'Staff') else null end,
    'claimed_at', case when v_active then p_case.claimed_at else null end,
    'claim_expires_at', case when v_active then p_case.claim_expires_at else null end,
    'lock_active', v_active,
    'locked_by_me', v_active and p_case.claimed_by = auth.uid(),
    'lock_seconds_remaining', case when v_active
      then greatest(0, floor(extract(epoch from (p_case.claim_expires_at - now()))))::integer else 0 end
  );
end;
$$;

create or replace function public.staff_claim_dispute_case(
  p_case_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_case public.dispute_cases;
  v_info jsonb;
begin
  if v_actor is null and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'AUTH_REQUIRED';
  end if;
  if coalesce(auth.role(), '') <> 'service_role' and not public.has_permission('disputes.view') then
    raise exception 'FORBIDDEN: disputes.view permission required to claim a case';
  end if;
  select * into v_case from public.dispute_cases where id = p_case_id for update;
  if not found then
    raise exception 'CASE_NOT_FOUND';
  end if;
  if v_case.status not in ('open', 'under_review', 'escalated') then
    return public._dispute_lock_info(v_case) || jsonb_build_object('acquired', false, 'reason', 'case_closed');
  end if;
  if v_case.claimed_by is null or v_case.claim_expires_at is null or v_case.claim_expires_at <= now()
     or v_case.claimed_by = v_actor then
    update public.dispute_cases
    set claimed_by = v_actor, claimed_at = now(), claim_expires_at = now() + interval '10 minutes'
    where id = v_case.id
    returning * into v_case;
    v_info := public._dispute_lock_info(v_case) || jsonb_build_object('acquired', true);
  else
    v_info := public._dispute_lock_info(v_case) || jsonb_build_object('acquired', false, 'reason', 'locked_by_other');
  end if;
  return v_info;
end;
$$;

create or replace function public.staff_heartbeat_dispute_case(
  p_case_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_case public.dispute_cases;
  v_extended boolean := false;
begin
  if v_actor is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_case from public.dispute_cases where id = p_case_id for update;
  if not found then
    raise exception 'CASE_NOT_FOUND';
  end if;
  if v_case.status in ('open', 'under_review', 'escalated')
     and v_case.claimed_by = v_actor
     and v_case.claim_expires_at is not null
     and v_case.claim_expires_at > now() then
    update public.dispute_cases
    set claim_expires_at = now() + interval '10 minutes'
    where id = v_case.id
    returning * into v_case;
    v_extended := true;
  end if;
  return public._dispute_lock_info(v_case) || jsonb_build_object('heartbeat', true, 'extended', v_extended);
end;
$$;

create or replace function public.staff_release_dispute_case(
  p_case_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_case public.dispute_cases;
  v_released boolean := false;
begin
  if v_actor is null and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_case from public.dispute_cases where id = p_case_id for update;
  if not found then
    raise exception 'CASE_NOT_FOUND';
  end if;
  if coalesce(auth.role(), '') = 'service_role' or v_case.claimed_by = v_actor then
    update public.dispute_cases
    set claimed_by = null, claimed_at = null, claim_expires_at = null
    where id = v_case.id
    returning * into v_case;
    v_released := true;
  end if;
  return public._dispute_lock_info(v_case) || jsonb_build_object('released', v_released);
end;
$$;

create or replace function public.staff_takeover_dispute_case(
  p_case_id uuid,
  p_reason text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_role public.app_role;
  v_status public.staff_status;
  v_actor_name text;
  v_case public.dispute_cases;
  v_before jsonb;
  v_reason text;
  v_audit_id bigint;
  v_info jsonb;
begin
  if v_actor is null and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'AUTH_REQUIRED';
  end if;
  select role, staff_status, coalesce(nullif(display_name, ''), username, 'Staff')
    into v_role, v_status, v_actor_name
  from public.profiles where id = v_actor;
  if coalesce(auth.role(), '') <> 'service_role' then
    if v_actor is null or v_status is distinct from 'active'::public.staff_status
       or v_role not in ('owner'::public.app_role, 'manager'::public.app_role) then
      raise exception 'FORBIDDEN: only active Manager or Owner staff can take over a case';
    end if;
  else
    v_role := 'owner'::public.app_role;
    v_actor_name := 'service_role';
  end if;

  select * into v_case from public.dispute_cases where id = p_case_id for update;
  if not found then
    raise exception 'CASE_NOT_FOUND';
  end if;
  if v_case.status not in ('open', 'under_review', 'escalated') then
    raise exception 'INVALID_STATE: only active cases can be taken over';
  end if;

  v_before := public._dispute_lock_info(v_case);
  v_reason := left(coalesce(nullif(btrim(p_reason), ''), 'Manager/Owner case takeover override'), 500);
  if char_length(v_reason) < 3 then v_reason := 'Manager/Owner case takeover override'; end if;

  update public.dispute_cases
  set claimed_by = v_actor, claimed_at = now(), claim_expires_at = now() + interval '10 minutes'
  where id = v_case.id
  returning * into v_case;
  v_info := public._dispute_lock_info(v_case);

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason, before_state, after_state
  ) values (
    v_actor, v_actor_name, v_role, 'DISPUTE_CASE_TAKEOVER', 'dispute_cases', v_case.id::text,
    left('Case takeover by ' || v_actor_name || ' on case #' || upper(substr(v_case.id::text, 1, 8)), 500),
    v_reason, v_before, v_info
  ) returning id into v_audit_id;

  return v_info || jsonb_build_object('taken_over', true, 'taken_over_by_username', v_actor_name, 'audit_log_id', v_audit_id);
end;
$$;

-- Resolution guard: while another staff member holds a live lock, closing the
-- case is blocked. Manager/Owner use the takeover RPC first (audit logged).
create or replace function public._trg_dispute_cases_claim_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status in ('resolved', 'voided')
     and old.status in ('open', 'under_review', 'escalated')
     and old.claimed_by is not null
     and old.claim_expires_at is not null
     and old.claim_expires_at > now()
     and coalesce(auth.role(), '') <> 'service_role'
     and auth.uid() is distinct from old.claimed_by then
    raise exception 'CASE_LOCKED: this case is in review by another staff member';
  end if;
  return new;
end;
$$;

drop trigger if exists dispute_cases_claim_guard on public.dispute_cases;
create trigger dispute_cases_claim_guard
  before update of status, resolution on public.dispute_cases
  for each row execute function public._trg_dispute_cases_claim_guard();

-- Notification read RPCs (own rows only).
create or replace function public.staff_mark_notification_read(p_notification_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.staff_notifications;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  update public.staff_notifications
  set read_at = coalesce(read_at, now())
  where id = p_notification_id and staff_user_id = v_uid
  returning * into v_row;
  if not found then
    raise exception 'NOTIFICATION_NOT_FOUND';
  end if;
  return jsonb_build_object('id', v_row.id, 'read_at', v_row.read_at, 'unread', v_row.read_at is null);
end;
$$;

create or replace function public.staff_mark_all_notifications_read()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_count integer := 0;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  update public.staff_notifications
  set read_at = now()
  where staff_user_id = v_uid and read_at is null;
  get diagnostics v_count = row_count;
  return jsonb_build_object('marked_read', v_count);
end;
$$;

-- ----------------------------------------------------------------------------
-- 10) Player match lifecycle alerts (hidden numbers; own rows only)
-- ----------------------------------------------------------------------------
create or replace function public._insert_player_alert(
  p_s public.match_settlements,
  p_milestone text,
  p_title text,
  p_body text,
  p_deadline timestamptz default null,
  p_case_id uuid default null

) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_game_label text;
begin
  select coalesce(nullif(name, ''), nullif(id, ''), 'Match') into v_game_label
  from public.games_config where id = p_s.game_id limit 1;
  v_game_label := coalesce(v_game_label, p_s.game_id, 'Match');

  if p_s.player_1_id is not null then
    insert into public.player_match_alerts (
      user_id, settlement_id, milestone, title, body, match_type, game_id, game_label,
      opponent_name, deadline, case_id, round_no, metadata
    ) values (
      p_s.player_1_id, p_s.id, p_milestone, p_title, p_body, p_s.match_type, p_s.game_id, v_game_label,
      coalesce(p_s.player_2_gamertag, 'Opponent'), p_deadline, p_case_id, p_s.round_no,
      jsonb_build_object('status', p_s.status, 'tie_breaker_kind', p_s.tie_breaker_kind,
        'round_no', p_s.round_no, 'winner_slot', case when p_milestone = 'SETTLED' then p_s.winner_slot else null end)
    ) on conflict (user_id, settlement_id, milestone, round_no) do nothing;
  end if;
  if p_s.player_2_id is not null then
    insert into public.player_match_alerts (
      user_id, settlement_id, milestone, title, body, match_type, game_id, game_label,
      opponent_name, deadline, case_id, round_no, metadata
    ) values (
      p_s.player_2_id, p_s.id, p_milestone, p_title, p_body, p_s.match_type, p_s.game_id, v_game_label,
      coalesce(p_s.player_1_gamertag, 'Opponent'), p_deadline, p_case_id, p_s.round_no,
      jsonb_build_object('status', p_s.status, 'tie_breaker_kind', p_s.tie_breaker_kind,
        'round_no', p_s.round_no, 'winner_slot', case when p_milestone = 'SETTLED' then p_s.winner_slot else null end)
    ) on conflict (user_id, settlement_id, milestone, round_no) do nothing;
  end if;
end;
$$;

create or replace function public._trg_match_settlement_player_alerts()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    perform public._insert_player_alert(new, 'MATCH_READY', 'Opponent Found — Match Ready',
      'Your opponent is locked in. Pre-match Twitch checks are starting — keep your stream live in the correct game.');
  elsif new.status is not distinct from old.status and new.round_no is not distinct from old.round_no then
    return new;
  end if;

  if new.status = 'PRE_MATCH' then
    perform public._insert_player_alert(new, 'MATCH_READY', 'Opponent Found — Match Ready',
      'Your opponent is locked in. Pre-match Twitch checks are starting — keep your stream live in the correct game.');
  elsif new.status = 'LIVE' then
    perform public._insert_player_alert(new, 'LIVE', 'Match Started — LIVE',
      'Both streams are verified and the AI watcher is active. Play your match and do not leave the game.');
  elsif new.status = 'BLIND_SUBMISSION' then
    perform public._insert_player_alert(new, 'BLIND_SUBMISSION', 'Match Ended — Submit Your Score',
      'The match ended and the blind submission window is open for 10:00. Scores stay hidden until both players lock in.',
      new.blind_deadline);
  elsif new.status = 'OVERTIME_REPLAY' then
    perform public._insert_player_alert(new, 'TIEBREAKER', 'Tie-Breaker Triggered — Overtime Replay',
      'The score is tied. Overtime replay is armed for the tie-breaker. Stay live in the correct game.',
      new.blind_deadline);
  elsif new.status = 'TIEBREAKER_DAMAGE' then
    perform public._insert_player_alert(new, 'TIEBREAKER', 'Tie-Breaker Triggered — Total Damage',
      'The scores are tied. Submit your Total Match Damage before the countdown ends.',
      new.blind_deadline);
  elsif new.status = 'DISPUTED' then
    perform public._insert_player_alert(new, 'ESCALATED', 'Escalated to Staff Dispute',
      'This match was escalated to the Disputes & Anti-Cheat team for review. Escrow stays frozen until staff rule.',
      null, new.dispute_case_id);
  elsif new.status = 'COMPLETED' then
    perform public._insert_player_alert(new, 'SETTLED', 'Match Settled — Payout Sent',
      'The match is settled. The winner payout was sent to Available Cash, or the tournament bracket advanced.');
  end if;
  return new;
end;
$$;

drop trigger if exists match_settlements_player_alerts on public.match_settlements;
create trigger match_settlements_player_alerts
  after insert or update of status, round_no, blind_deadline, player_1_id, player_2_id on public.match_settlements
  for each row execute function public._trg_match_settlement_player_alerts();

create or replace function public._trg_blind_submission_opponent_alert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_other_slot text;
  v_other_id uuid;
  v_other_name text;
  v_game_label text;
begin
  if new.phase <> 'primary' then
    return new;
  end if;
  select * into v_s from public.match_settlements where id = new.settlement_id;
  if not found then return new; end if;
  v_other_slot := case when new.player_slot = 'player1' then 'player2' else 'player1' end;
  -- If the opponent already submitted for this round, nobody is waiting anymore.
  -- Clear the submitter's own "Opponent Submitted — Waiting on You" card.
  if exists (
    select 1 from public.blind_submissions b
    where b.settlement_id = new.settlement_id and b.round_no = new.round_no
      and b.phase = 'primary' and b.player_slot = v_other_slot
  ) then
    update public.player_match_alerts
    set read_at = coalesce(read_at, now())
    where settlement_id = new.settlement_id and round_no = new.round_no
      and milestone = 'OPPONENT_SUBMITTED' and read_at is null
      and user_id = case when new.player_slot = 'player1' then v_s.player_1_id else v_s.player_2_id end;
    return new;
  end if;
  v_other_id := case when v_other_slot = 'player1' then v_s.player_1_id else v_s.player_2_id end;
  if v_other_id is null then return new; end if;
  v_other_name := case when v_other_slot = 'player1' then v_s.player_1_gamertag else v_s.player_2_gamertag end;
  select coalesce(nullif(name, ''), nullif(id, ''), 'Match') into v_game_label
  from public.games_config where id = v_s.game_id limit 1;
  v_game_label := coalesce(v_game_label, v_s.game_id, 'Match');

  insert into public.player_match_alerts (
    user_id, settlement_id, milestone, title, body, match_type, game_id, game_label,
    opponent_name, deadline, round_no, metadata
  ) values (
    v_other_id, v_s.id, 'OPPONENT_SUBMITTED', 'Opponent Submitted — Waiting on You',
    'Your opponent locked in their report. Submit your own score before the countdown ends. Submitted numbers stay hidden until both players lock in.',
    v_s.match_type, v_s.game_id, v_game_label,
    coalesce(case when new.player_slot = 'player1' then v_s.player_1_gamertag else v_s.player_2_gamertag end, 'Opponent'),
    v_s.blind_deadline, new.round_no,
    jsonb_build_object('status', v_s.status, 'round_no', new.round_no, 'submitted_by_slot', new.player_slot)
  ) on conflict (user_id, settlement_id, milestone, round_no) do nothing;
  return new;
end;
$$;

drop trigger if exists blind_submissions_opponent_alert on public.blind_submissions;
create trigger blind_submissions_opponent_alert
  after insert on public.blind_submissions
  for each row execute function public._trg_blind_submission_opponent_alert();

-- ----------------------------------------------------------------------------
-- 10b) Reused-case notifications, lock/bracket cleanup and host-stall resolution
-- Notify staff when a settlement transitions to DISPUTED while a case already
-- exists (the case row itself may only be updated/linked, not inserted).
create or replace function public._trg_settlement_transition_notify_staff()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_case_id uuid;
  v_case_type text;
  v_kind text;
begin
  if new.status = 'DISPUTED' and old.status is distinct from 'DISPUTED' then
    v_case_id := new.dispute_case_id;
    if v_case_id is null then
      select c.id into v_case_id from public.dispute_cases c
      where c.status in ('open', 'under_review', 'escalated')
        and ((new.h2h_match_id is not null and c.h2h_match_id = new.h2h_match_id)
          or (new.tournament_match_id is not null and c.tournament_id = new.tournament_id and c.tournament_match_id = new.tournament_match_id))
      order by c.created_at desc limit 1;
    end if;
    if v_case_id is not null then
      select case_type into v_case_type from public.dispute_cases where id = v_case_id;
      v_kind := case when v_case_type in ('disconnect', 'interrupted_review') then 'INTERRUPTED_REVIEW' else 'DISPUTED' end;
      perform public._notify_staff_case(v_case_id, v_kind);
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists match_settlements_notify_staff on public.match_settlements;
create trigger match_settlements_notify_staff
  after update of status on public.match_settlements
  for each row execute function public._trg_settlement_transition_notify_staff();

-- A resolved/voided/closed case releases its review lock at once.
create or replace function public._trg_dispute_cases_clear_lock()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.status in ('resolved', 'voided', 'closed') then
    new.claimed_by := null;
    new.claimed_at := null;
    new.claim_expires_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists dispute_cases_clear_lock on public.dispute_cases;
create trigger dispute_cases_clear_lock
  before update on public.dispute_cases
  for each row execute function public._trg_dispute_cases_clear_lock();

-- Completed bracket slots drop the isolated WAITING_FOR_DISPUTE hold marker.
create or replace function public._trg_tournaments_clear_bracket_hold()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_clean jsonb;
begin
  if new.bracket is null or jsonb_typeof(new.bracket) <> 'array' then
    return new;
  end if;
  select coalesce(jsonb_agg(
    case when e ->> 'status' = 'completed' and (e ? 'holdStatus' or e ? 'heldAt')
         then e - 'holdStatus' - 'heldAt' else e end order by ord
  ), '[]'::jsonb)
  into v_clean
  from jsonb_array_elements(new.bracket) with ordinality as t(e, ord);
  if v_clean is distinct from new.bracket then
    new.bracket := v_clean;
  end if;
  return new;
end;
$$;

drop trigger if exists tournaments_clear_bracket_hold on public.tournaments;
create trigger tournaments_clear_bracket_hold
  before update of bracket on public.tournaments
  for each row execute function public._trg_tournaments_clear_bracket_hold();

-- Resolve a host-stall review case: move its linked settlement into DISPUTED
-- (when it was not already) and reuse the staff resolution flow so H2H escrow
-- settles or the bracket advances, the case closes and the Audit Log is written.
create or replace function public.staff_resolve_host_stall_case(
  p_case_id uuid,
  p_winner_slot text,
  p_reason text default 'Resolved by staff'
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_case public.dispute_cases;
  v_s public.match_settlements;
  v_reason text;
  v_result jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not public.has_permission('disputes.resolve') then
    raise exception 'FORBIDDEN: staff disputes.resolve permission or service_role required';
  end if;
  if p_winner_slot not in ('player1', 'player2') then
    raise exception 'INVALID_WINNER_SLOT: winner must be player1 or player2';
  end if;
  v_reason := left(coalesce(nullif(btrim(p_reason), ''), 'Host stall review resolved by staff'), 500);
  if char_length(v_reason) < 3 then
    v_reason := 'Host stall review resolved by staff';
  end if;
  select * into v_case from public.dispute_cases where id = p_case_id for update;
  if not found then
    raise exception 'CASE_NOT_FOUND';
  end if;
  if v_case.case_type <> 'host_stall_review' then
    raise exception 'INVALID_CASE_TYPE: only host_stall_review cases can be resolved with staff_resolve_host_stall_case';
  end if;
  if v_case.status not in ('open', 'under_review', 'escalated') then
    raise exception 'CASE_ALREADY_CLOSED';
  end if;
  if coalesce(auth.role(), '') <> 'service_role'
     and v_case.claimed_by is not null and v_case.claim_expires_at is not null
     and v_case.claim_expires_at > now() and v_case.claimed_by <> v_actor then
    raise exception 'CASE_LOCKED: case is In Review by another staff member';
  end if;
  select s.* into v_s from public.match_settlements s
  where (v_case.h2h_match_id is not null and s.h2h_match_id = v_case.h2h_match_id)
     or (v_case.tournament_match_id is not null and s.tournament_id = v_case.tournament_id and s.tournament_match_id = v_case.tournament_match_id)
  order by s.created_at desc limit 1
  for update;
  if v_s.id is null then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_s.status = 'COMPLETED' then
    raise exception 'SETTLEMENT_ALREADY_COMPLETED';
  end if;
  if v_s.status <> 'DISPUTED' then
    update public.match_settlements
    set status = 'DISPUTED', escrow_locked = true, dispute_case_id = coalesce(dispute_case_id, p_case_id)
    where id = v_s.id;
  else
    update public.match_settlements
    set dispute_case_id = coalesce(dispute_case_id, p_case_id)
    where id = v_s.id;
  end if;
  v_result := public.staff_resolve_blind_settlement(v_s.id, p_winner_slot, v_reason);
  update public.dispute_cases
  set status = 'resolved',
      resolution = case when p_winner_slot = 'player1' then 'award_player_a' else 'award_player_b' end,
      resolution_note = v_reason,
      resolved_at = coalesce(resolved_at, now()),
      resolved_by = coalesce(v_actor, resolved_by)
  where id = p_case_id and status in ('open', 'under_review', 'escalated');
  return coalesce(v_result, '{}'::jsonb) || jsonb_build_object('case_id', p_case_id, 'case_resolved', true);
end;
$$;

-- ----------------------------------------------------------------------------
-- 11) Grants
-- ----------------------------------------------------------------------------
revoke all on function public.staff_resolve_host_stall_case(uuid, text, text) from public, anon, authenticated;
grant execute on function public.staff_resolve_host_stall_case(uuid, text, text) to authenticated, service_role;
revoke all on function public._trg_settlement_transition_notify_staff() from public, anon, authenticated;
revoke all on function public._trg_dispute_cases_clear_lock() from public, anon, authenticated;
revoke all on function public._trg_tournaments_clear_bracket_hold() from public, anon, authenticated;
revoke all on function public.service_upsert_twitch_oauth_token(text, text, text, text, timestamptz, text[]) from public, anon, authenticated;
grant execute on function public.service_upsert_twitch_oauth_token(text, text, text, text, timestamptz, text[]) to service_role;

revoke all on function public.staff_claim_dispute_case(uuid) from public, anon, authenticated;
grant execute on function public.staff_claim_dispute_case(uuid) to authenticated, service_role;
revoke all on function public.staff_heartbeat_dispute_case(uuid) from public, anon, authenticated;
grant execute on function public.staff_heartbeat_dispute_case(uuid) to authenticated, service_role;
revoke all on function public.staff_release_dispute_case(uuid) from public, anon, authenticated;
grant execute on function public.staff_release_dispute_case(uuid) to authenticated, service_role;
revoke all on function public.staff_takeover_dispute_case(uuid, text) from public, anon, authenticated;
grant execute on function public.staff_takeover_dispute_case(uuid, text) to authenticated, service_role;
revoke all on function public.staff_mark_notification_read(uuid) from public, anon;
grant execute on function public.staff_mark_notification_read(uuid) to authenticated, service_role;
revoke all on function public.staff_mark_all_notifications_read() from public, anon;
grant execute on function public.staff_mark_all_notifications_read() to authenticated, service_role;

revoke all on function public.vision_report_match_presence(jsonb) from public, anon, authenticated;
grant execute on function public.vision_report_match_presence(jsonb) to service_role;
revoke all on function public.vision_evaluate_start_watches(timestamptz) from public, anon, authenticated;
grant execute on function public.vision_evaluate_start_watches(timestamptz) to service_role;

-- Internal helpers: locked down, service_role only where needed.
revoke all on function public._notify_staff_case(uuid, text) from public, anon, authenticated;
grant execute on function public._notify_staff_case(uuid, text) to service_role;
revoke all on function public._trg_dispute_cases_notify_staff() from public, anon, authenticated;
revoke all on function public._trg_host_stall_create_case() from public, anon, authenticated;
revoke all on function public._award_no_show_for_watch(public.match_start_watches, text, timestamptz, text) from public, anon, authenticated;
revoke all on function public.iso_utc_safe(timestamptz) from public, anon, authenticated;
revoke all on function public._evaluate_start_watch(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public._evaluate_start_watch(uuid, timestamptz) to service_role;
revoke all on function public._dispute_lock_info(public.dispute_cases) from public, anon, authenticated;
revoke all on function public._trg_dispute_cases_claim_guard() from public, anon, authenticated;
revoke all on function public._insert_player_alert(public.match_settlements, text, text, text, timestamptz, uuid) from public, anon, authenticated;
revoke all on function public._trg_match_settlement_player_alerts() from public, anon, authenticated;
revoke all on function public._trg_blind_submission_opponent_alert() from public, anon, authenticated;
revoke all on function public._mark_tournament_bracket_disputed(text, text, text) from public, anon, authenticated;
grant execute on function public._mark_tournament_bracket_disputed(text, text, text) to service_role;

-- ----------------------------------------------------------------------------
-- 12) Realtime publication
-- ----------------------------------------------------------------------------
do $$
begin
  alter publication supabase_realtime add table public.staff_notifications;
exception when duplicate_object then null; when undefined_object then null;
end $$;
do $$
begin
  alter publication supabase_realtime add table public.player_match_alerts;
exception when duplicate_object then null; when undefined_object then null;
end $$;
do $$
begin
  alter publication supabase_realtime add table public.dispute_cases;
exception when duplicate_object then null; when undefined_object then null;
end $$;
