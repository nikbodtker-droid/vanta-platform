-- ============================================================================
-- VANTA Skill Arena — 20261225000004_live_watch_settlement_schema.sql
-- Part 3a of the AI referee pipeline: Module D live watch projection + Module E
-- blind-submission settlement tables.
--
-- Additive only: existing tables (matches, tournaments, disputes, wallets,
-- player rules, VIP flow) keep their columns and rules. New objects:
--   * match_settlements      — one row per H2H match or bracket match (AI
--                              reading, confidence, status, blind deadline,
--                              tie-breaker kind, winner + resolution rule)
--   * blind_submissions      — hidden player submissions (RLS: own row only)
--   * match_settlement_events — append-only settlement audit trail
--   * watch_match_states     — public /watch projection (no secrets; masked
--                              in BLIND_SUBMISSION / TIEBREAKER_DAMAGE /
--                              DISPUTED), in the supabase_realtime publication
--   * ai_evidence_artifacts  — add purge_after / purged_at for the 7-day purge
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) match_settlements
-- ----------------------------------------------------------------------------
create table if not exists public.match_settlements (
  id uuid primary key default gen_random_uuid(),
  -- 'h2h:<h2h_match_id>' or 'tour:<tournament_id>:<tournament_match_id>'
  scope_key text not null unique
    check (char_length(scope_key) between 8 and 260 and (scope_key like 'h2h:%' or scope_key like 'tour:%')),
  match_type text not null default 'H2H' check (match_type in ('H2H', 'TOURNAMENT')),
  h2h_match_id uuid references public.matches (id) on delete cascade,
  tournament_match_id text check (tournament_match_id is null or char_length(tournament_match_id) between 1 and 120),
  tournament_id text references public.tournaments (id) on delete cascade,
  game_id text not null check (char_length(game_id) between 1 and 80),
  -- Module D status protocol.
  status text not null default 'PRE_MATCH' check (status in (
    'PRE_MATCH', 'LIVE', 'BLIND_SUBMISSION', 'OVERTIME_REPLAY', 'TIEBREAKER_DAMAGE', 'COMPLETED', 'DISPUTED'
  )),
  primary_metric text not null default 'kills' check (char_length(primary_metric) between 1 and 40),
  primary_label text not null default 'KILLS' check (char_length(primary_label) between 1 and 24),
  secondary_label text check (secondary_label is null or char_length(secondary_label) between 1 and 24),
  tie_breaker_kind text not null default 'none' check (tie_breaker_kind in ('none', 'sports', 'battle_damage')),
  -- Player 1 = matches.player_a (H2H) / bracket playerA; player 2 = player_b / playerB.
  player_1_id uuid references public.profiles (id) on delete set null,
  player_2_id uuid references public.profiles (id) on delete set null,
  player_1_gamertag text,
  player_2_gamertag text,
  twitch_login_1 text,
  twitch_login_2 text,
  -- AI Vision Worker verified readings.
  ai_1_primary numeric(12, 2),
  ai_2_primary numeric(12, 2),
  ai_1_damage numeric(12, 2),
  ai_2_damage numeric(12, 2),
  ai_confidence numeric(5, 4) check (ai_confidence is null or ai_confidence between 0 and 1),
  ai_damage_confidence numeric(5, 4) check (ai_damage_confidence is null or ai_damage_confidence between 0 and 1),
  player_1_confidence numeric(5, 4) check (player_1_confidence is null or player_1_confidence between 0 and 1),
  player_2_confidence numeric(5, 4) check (player_2_confidence is null or player_2_confidence between 0 and 1),
  player_1_damage_confidence numeric(5, 4) check (player_1_damage_confidence is null or player_1_damage_confidence between 0 and 1),
  player_2_damage_confidence numeric(5, 4) check (player_2_damage_confidence is null or player_2_damage_confidence between 0 and 1),
  ai_stats jsonb not null default '{}'::jsonb check (jsonb_typeof(ai_stats) = 'object'),
  player_1_finalized boolean not null default false,
  player_2_finalized boolean not null default false,
  -- Live values synced while the match is running (watch projection only).
  player_1_live boolean not null default false,
  player_2_live boolean not null default false,
  player_1_live_primary numeric(12, 2),
  player_2_live_primary numeric(12, 2),
  player_1_live_secondary jsonb not null default '{}'::jsonb check (jsonb_typeof(player_1_live_secondary) = 'object'),
  player_2_live_secondary jsonb not null default '{}'::jsonb check (jsonb_typeof(player_2_live_secondary) = 'object'),
  player_1_live_confidence numeric(5, 4) check (player_1_live_confidence is null or player_1_live_confidence between 0 and 1),
  player_2_live_confidence numeric(5, 4) check (player_2_live_confidence is null or player_2_live_confidence between 0 and 1),
  sync_latency_sec numeric(10, 2) not null default 0 check (sync_latency_sec >= 0),
  -- Round 0 is the first game; each sports overtime replay increments round_no.
  round_no integer not null default 0 check (round_no >= 0),
  overtime_round integer not null default 0 check (overtime_round >= 0),
  blind_deadline timestamptz,
  escrow_locked boolean not null default true,
  winner_slot text check (winner_slot is null or winner_slot in ('player1', 'player2')),
  resolution_rule text check (resolution_rule is null or resolution_rule in (
    'THREE_WAY_MATCH', 'TWO_OF_THREE_AI', 'TIMEOUT_ONE_SUBMITTER', 'TIMEOUT_AI_ONLY', 'STAFF', 'VOID'
  )),
  dispute_case_id uuid references public.dispute_cases (id) on delete set null,
  legacy_dispute_id uuid references public.disputes (id) on delete set null,
  revealed_at timestamptz,
  finalized_at timestamptz,
  armed_at timestamptz,
  replay_note text,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint match_settlements_scope_check check ((h2h_match_id is not null) <> (tournament_match_id is not null)),
  constraint match_settlements_tournament_scope_check check ((tournament_match_id is null) = (tournament_id is null)),
  constraint match_settlements_match_type_scope_check check (
    (match_type = 'H2H' and h2h_match_id is not null)
    or (match_type = 'TOURNAMENT' and tournament_match_id is not null and tournament_id is not null)
  ),
  constraint match_settlements_winner_check check (
    status <> 'COMPLETED'
    or (winner_slot is not null and resolution_rule in ('THREE_WAY_MATCH', 'TWO_OF_THREE_AI', 'TIMEOUT_ONE_SUBMITTER', 'TIMEOUT_AI_ONLY', 'STAFF'))
    or (winner_slot is null and resolution_rule = 'VOID')
  ),
  constraint match_settlements_overtime_check check (
    (status = 'OVERTIME_REPLAY' and tie_breaker_kind = 'sports')
    or (status = 'TIEBREAKER_DAMAGE' and tie_breaker_kind = 'battle_damage')
    or (status not in ('OVERTIME_REPLAY', 'TIEBREAKER_DAMAGE'))
  )
);

create index if not exists match_settlements_h2h_idx on public.match_settlements (h2h_match_id)
  where h2h_match_id is not null;
create index if not exists match_settlements_tournament_idx
  on public.match_settlements (tournament_id, tournament_match_id)
  where tournament_match_id is not null;
create index if not exists match_settlements_status_idx on public.match_settlements (status, blind_deadline);

drop trigger if exists match_settlements_updated_at on public.match_settlements;
create trigger match_settlements_updated_at
  before update on public.match_settlements
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2) blind_submissions — hidden until both submit or the deadline passes
-- ----------------------------------------------------------------------------
create table if not exists public.blind_submissions (
  id uuid primary key default gen_random_uuid(),
  settlement_id uuid not null references public.match_settlements (id) on delete cascade,
  round_no integer not null default 0 check (round_no >= 0),
  phase text not null default 'primary' check (phase in ('primary', 'damage')),
  player_slot text not null check (player_slot in ('player1', 'player2')),
  player_id uuid references public.profiles (id) on delete set null,
  -- Canonical player-1 / player-2 scoreline claim (primary phase).
  claim_1 integer check (claim_1 is null or claim_1 between 0 and 99999),
  claim_2 integer check (claim_2 is null or claim_2 between 0 and 99999),
  -- Own Total Match Damage claim (damage tie-breaker phase).
  claim_damage integer check (claim_damage is null or claim_damage between 0 and 1000000),
  submitted_at timestamptz not null default now(),
  constraint blind_submissions_phase_claims_check check (
    (phase = 'primary' and claim_1 is not null and claim_2 is not null and claim_damage is null)
    or (phase = 'damage' and claim_damage is not null and claim_1 is null and claim_2 is null)
  ),
  constraint blind_submissions_key unique (settlement_id, round_no, phase, player_slot)
);

create index if not exists blind_submissions_settlement_idx on public.blind_submissions (settlement_id, round_no);

-- ----------------------------------------------------------------------------
-- 3) match_settlement_events — append-only audit trail
-- ----------------------------------------------------------------------------
create table if not exists public.match_settlement_events (
  id uuid primary key default gen_random_uuid(),
  settlement_id uuid not null references public.match_settlements (id) on delete cascade,
  event_type text not null check (char_length(event_type) between 2 and 60),
  actor text,
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),
  created_at timestamptz not null default now()
);

create index if not exists match_settlement_events_settlement_idx
  on public.match_settlement_events (settlement_id, created_at);

-- ----------------------------------------------------------------------------
-- 4) watch_match_states — public realtime /watch projection (Module D)
-- ----------------------------------------------------------------------------
create table if not exists public.watch_match_states (
  scope_key text primary key references public.match_settlements (scope_key) on delete cascade,
  settlement_id uuid not null references public.match_settlements (id) on delete cascade,
  match_id text not null,
  match_type text not null check (match_type in ('H2H', 'TOURNAMENT')),
  status text not null check (status in (
    'PRE_MATCH', 'LIVE', 'BLIND_SUBMISSION', 'OVERTIME_REPLAY', 'TIEBREAKER_DAMAGE', 'COMPLETED', 'DISPUTED'
  )),
  sync_latency_sec numeric(10, 2) not null default 0,
  player_1 jsonb not null default '{}'::jsonb check (jsonb_typeof(player_1) = 'object'),
  player_2 jsonb not null default '{}'::jsonb check (jsonb_typeof(player_2) = 'object'),
  masked boolean not null default false,
  winner_slot text check (winner_slot is null or winner_slot in ('player1', 'player2')),
  resolution_rule text,
  round_no integer not null default 0,
  overtime_round integer not null default 0,
  game_id text,
  game_title text,
  game_icon text,
  game_accent text,
  primary_label text,
  secondary_label text,
  tie_breaker_kind text,
  blind_deadline timestamptz,
  escrow_locked boolean not null default true,
  tournament_id text,
  updated_at timestamptz not null default now()
);

create index if not exists watch_match_states_match_idx on public.watch_match_states (match_id);
create index if not exists watch_match_states_status_idx on public.watch_match_states (status, updated_at desc);

-- ----------------------------------------------------------------------------
-- 5) Evidence locker: 7-day purge markers on Part 1 ai_evidence_artifacts
-- ----------------------------------------------------------------------------
alter table public.ai_evidence_artifacts
  add column if not exists purge_after timestamptz,
  add column if not exists purged_at timestamptz;

create index if not exists ai_evidence_artifacts_purge_idx
  on public.ai_evidence_artifacts (purge_after)
  where purge_after is not null and purged_at is null;

-- ----------------------------------------------------------------------------
-- 6) Watch projection trigger: match_settlements -> watch_match_states
--    Masks numbers while status is BLIND_SUBMISSION, TIEBREAKER_DAMAGE or DISPUTED.
-- ----------------------------------------------------------------------------
create or replace function public._sync_watch_state_from_settlement()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_masked boolean;
  v_live boolean;
  v_game public.games_config;
  v_p1 jsonb;
  v_p2 jsonb;
  v_p1_primary numeric;
  v_p2_primary numeric;
  v_p1_secondary jsonb;
  v_p2_secondary jsonb;
begin
  v_masked := new.status in ('BLIND_SUBMISSION', 'TIEBREAKER_DAMAGE', 'DISPUTED');
  v_live := new.status in ('PRE_MATCH', 'LIVE', 'OVERTIME_REPLAY');

  v_p1_primary := case
    when v_live then coalesce(new.player_1_live_primary, new.ai_1_primary)
    else coalesce(new.ai_1_primary, new.player_1_live_primary)
  end;
  v_p2_primary := case
    when v_live then coalesce(new.player_2_live_primary, new.ai_2_primary)
    else coalesce(new.ai_2_primary, new.player_2_live_primary)
  end;
  v_p1_secondary := case
    when v_live then coalesce(new.player_1_live_secondary, '{}'::jsonb)
    else coalesce(new.ai_stats -> 'player1' -> 'secondary_stats', new.player_1_live_secondary, '{}'::jsonb)
  end;
  v_p2_secondary := case
    when v_live then coalesce(new.player_2_live_secondary, '{}'::jsonb)
    else coalesce(new.ai_stats -> 'player2' -> 'secondary_stats', new.player_2_live_secondary, '{}'::jsonb)
  end;

  v_p1 := jsonb_build_object(
    'gamertag', coalesce(new.player_1_gamertag, 'Player 1'),
    'twitch_login', new.twitch_login_1,
    'is_live', (new.player_1_live and v_live and not v_masked),
    'primary_stat', case when v_masked then null else v_p1_primary end,
    'points_calculated', case when v_masked then null else v_p1_primary end,
    'stat_label', new.primary_label,
    'secondary_stats', case when v_masked then '{}'::jsonb else coalesce(v_p1_secondary, '{}'::jsonb) end,
    'ocr_confidence', case
      when v_masked then null
      when v_live then coalesce(new.player_1_live_confidence, new.ai_confidence)
      else coalesce(new.player_1_confidence, new.ai_confidence)
    end
  );
  v_p2 := jsonb_build_object(
    'gamertag', coalesce(new.player_2_gamertag, 'Player 2'),
    'twitch_login', new.twitch_login_2,
    'is_live', (new.player_2_live and v_live and not v_masked),
    'primary_stat', case when v_masked then null else v_p2_primary end,
    'points_calculated', case when v_masked then null else v_p2_primary end,
    'stat_label', new.primary_label,
    'secondary_stats', case when v_masked then '{}'::jsonb else coalesce(v_p2_secondary, '{}'::jsonb) end,
    'ocr_confidence', case
      when v_masked then null
      when v_live then coalesce(new.player_2_live_confidence, new.ai_confidence)
      else coalesce(new.player_2_confidence, new.ai_confidence)
    end
  );

  select * into v_game from public.games_config where id = new.game_id;

  insert into public.watch_match_states (
    scope_key, settlement_id, match_id, match_type, status, sync_latency_sec, player_1, player_2,
    masked, winner_slot, resolution_rule, round_no, overtime_round, game_id, game_title, game_icon, game_accent,
    primary_label, secondary_label, tie_breaker_kind, blind_deadline, escrow_locked, tournament_id, updated_at
  ) values (
    new.scope_key, new.id, coalesce(new.h2h_match_id::text, new.tournament_match_id), new.match_type, new.status,
    new.sync_latency_sec, v_p1, v_p2, v_masked,
    case when new.status = 'COMPLETED' then new.winner_slot else null end,
    case when new.status in ('COMPLETED', 'DISPUTED') then new.resolution_rule else null end,
    new.round_no, new.overtime_round, new.game_id, coalesce(v_game.name, new.game_id), v_game.icon, v_game.accent,
    new.primary_label, new.secondary_label, new.tie_breaker_kind, new.blind_deadline, new.escrow_locked,
    new.tournament_id, now()
  )
  on conflict (scope_key) do update set
    settlement_id = excluded.settlement_id,
    match_id = excluded.match_id,
    match_type = excluded.match_type,
    status = excluded.status,
    sync_latency_sec = excluded.sync_latency_sec,
    player_1 = excluded.player_1,
    player_2 = excluded.player_2,
    masked = excluded.masked,
    winner_slot = excluded.winner_slot,
    resolution_rule = excluded.resolution_rule,
    round_no = excluded.round_no,
    overtime_round = excluded.overtime_round,
    game_id = excluded.game_id,
    game_title = excluded.game_title,
    game_icon = excluded.game_icon,
    game_accent = excluded.game_accent,
    primary_label = excluded.primary_label,
    secondary_label = excluded.secondary_label,
    tie_breaker_kind = excluded.tie_breaker_kind,
    blind_deadline = excluded.blind_deadline,
    escrow_locked = excluded.escrow_locked,
    tournament_id = excluded.tournament_id,
    updated_at = now();

  return new;
end;
$$;

drop trigger if exists match_settlements_watch_sync on public.match_settlements;
create trigger match_settlements_watch_sync
  after insert or update on public.match_settlements
  for each row execute function public._sync_watch_state_from_settlement();

-- ----------------------------------------------------------------------------
-- 7) Internal helpers
-- ----------------------------------------------------------------------------
create or replace function public._settlement_event(
  p_settlement_id uuid,
  p_event_type text,
  p_actor text default null,
  p_payload jsonb default '{}'::jsonb
) returns void
language sql
security definer
set search_path = public
as $$
  insert into public.match_settlement_events (settlement_id, event_type, actor, payload)
  values (p_settlement_id, p_event_type, p_actor, coalesce(p_payload, '{}'::jsonb));
$$;

create or replace function public._settlement_has_disconnect(p_s public.match_settlements)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.anti_cheat_signals s
    where s.signal_type = 'stream_interrupted'
      and ((p_s.h2h_match_id is not null and s.h2h_match_id = p_s.h2h_match_id)
       or (p_s.tournament_match_id is not null and s.tournament_id = p_s.tournament_id and s.tournament_match_id = p_s.tournament_match_id))
  ) or exists (
    select 1 from public.match_integrity_states m
    where (p_s.h2h_match_id is not null and m.h2h_match_id = p_s.h2h_match_id and m.review_state = 'INTERRUPTED_REVIEW')
       or (p_s.tournament_match_id is not null and m.tournament_id = p_s.tournament_id and m.tournament_match_id = p_s.tournament_match_id and m.review_state = 'INTERRUPTED_REVIEW')
  );
$$;

create or replace function public._settlement_evidence_packet(p_s public.match_settlements)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with submissions as (
    select coalesce(jsonb_agg(jsonb_build_object(
      'player_slot', b.player_slot,
      'round_no', b.round_no,
      'phase', b.phase,
      'claim_1', b.claim_1,
      'claim_2', b.claim_2,
      'claim_damage', b.claim_damage,
      'submitted_at', b.submitted_at
    ) order by b.round_no, b.phase, b.player_slot), '[]'::jsonb) as items
    from public.blind_submissions b where b.settlement_id = p_s.id
  ), artifacts as (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', a.id,
      'artifact_type', a.artifact_type,
      'source', a.source,
      'storage_bucket', a.storage_bucket,
      'storage_path', a.storage_path,
      'url', a.url,
      'twitch_clip_id', a.twitch_clip_id,
      'twitch_video_id', a.twitch_video_id,
      'video_seconds', a.video_seconds,
      'label', a.label,
      'metadata', a.metadata,
      'created_at', a.created_at
    ) order by a.created_at), '[]'::jsonb) as items
    from public.ai_evidence_artifacts a
    where (p_s.h2h_match_id is not null and a.h2h_match_id = p_s.h2h_match_id)
       or (p_s.tournament_match_id is not null and a.tournament_id = p_s.tournament_id and a.tournament_match_id = p_s.tournament_match_id)
  ), signals as (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id,
      'signal_type', s.signal_type,
      'severity', s.severity,
      'source', s.source,
      'detail', s.detail,
      'evidence', s.evidence,
      'observed_at', s.observed_at
    ) order by s.created_at), '[]'::jsonb) as items
    from public.anti_cheat_signals s
    where (p_s.h2h_match_id is not null and s.h2h_match_id = p_s.h2h_match_id)
       or (p_s.tournament_match_id is not null and s.tournament_id = p_s.tournament_id and s.tournament_match_id = p_s.tournament_match_id)
  )
  select jsonb_build_object(
    'settlement_id', p_s.id,
    'scope_key', p_s.scope_key,
    'match_type', p_s.match_type,
    'h2h_match_id', p_s.h2h_match_id,
    'tournament_id', p_s.tournament_id,
    'tournament_match_id', p_s.tournament_match_id,
    'game_id', p_s.game_id,
    'round_no', p_s.round_no,
    'submissions', (select items from submissions),
    'ai_reading', jsonb_build_object(
      'player1', jsonb_build_object('primary', p_s.ai_1_primary, 'damage', p_s.ai_1_damage, 'confidence', p_s.player_1_confidence),
      'player2', jsonb_build_object('primary', p_s.ai_2_primary, 'damage', p_s.ai_2_damage, 'confidence', p_s.player_2_confidence),
      'confidence', p_s.ai_confidence,
      'damage_confidence', p_s.ai_damage_confidence
    ),
    'evidence_artifacts', (select items from artifacts),
    'anti_cheat_signals', (select items from signals),
    'stream_disconnect', public._settlement_has_disconnect(p_s),
    'player_1_id', p_s.player_1_id,
    'player_2_id', p_s.player_2_id
  );
$$;

-- Advance a bracket match winner in tournaments.bracket (same JSON shape as the
-- Win-and-Advance frontend bracket: id, playerA, playerB, feederA, feederB,
-- status, winner, completedAt epoch ms, ...). Pauses are handled by DISPUTED
-- settlements, which never call this helper.
create or replace function public._advance_tournament_bracket(
  p_tournament_id text,
  p_match_id text,
  p_winner_slot text,
  p_score_1 numeric default null,
  p_score_2 numeric default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_t public.tournaments;
  v_bracket jsonb;
  v_count integer;
  v_i integer;
  v_j integer;
  v_src_idx integer := -1;
  v_found boolean := false;
  v_m jsonb;
  v_winner text;
  v_loser text;
  v_dest_idx integer := -1;
  v_dest jsonb;
  v_ready boolean;
  v_feeder jsonb;
  v_src jsonb;
  v_now_ms bigint := (extract(epoch from now()) * 1000)::bigint;
  v_take text;
begin
  select * into v_t from public.tournaments where id = p_tournament_id for update;
  if not found then
    return jsonb_build_object('advanced', false, 'reason', 'tournament_not_found');
  end if;
  v_bracket := coalesce(v_t.bracket, '[]'::jsonb);
  v_count := jsonb_array_length(v_bracket);
  for v_i in 0 .. v_count - 1 loop
    if v_bracket -> v_i ->> 'id' = p_match_id then
      v_m := v_bracket -> v_i;
      v_src_idx := v_i;
      v_found := true;
      exit;
    end if;
  end loop;
  if not v_found then
    return jsonb_build_object('advanced', false, 'reason', 'bracket_match_not_found');
  end if;

  if p_winner_slot = 'player1' then
    v_winner := v_m ->> 'playerA';
    v_loser := v_m ->> 'playerB';
  elsif p_winner_slot = 'player2' then
    v_winner := v_m ->> 'playerB';
    v_loser := v_m ->> 'playerA';
  else
    return jsonb_build_object('advanced', false, 'reason', 'invalid_winner_slot');
  end if;
  if v_winner is null or btrim(v_winner) = '' or upper(v_winner) in ('TBD', 'BYE') then
    return jsonb_build_object('advanced', false, 'reason', 'winner_slot_empty');
  end if;

  v_m := v_m || jsonb_build_object(
    'status', 'completed',
    'winner', v_winner,
    'completedAt', v_now_ms,
    'confirmationDeadline', null,
    'disputedAt', null,
    'disputeReason', null,
    'settledBy', 'auto',
    'placeholder', false,
    'simAt', null
  );
  if p_score_1 is not null then
    v_m := jsonb_set(v_m, '{playerAScore}', to_jsonb(p_score_1), true);
  end if;
  if p_score_2 is not null then
    v_m := jsonb_set(v_m, '{playerBScore}', to_jsonb(p_score_2), true);
  end if;
  v_bracket := jsonb_set(v_bracket, array[v_src_idx::text], v_m, false);

  for v_j in 0 .. v_count - 1 loop
    if v_j <> v_src_idx then
      v_dest := v_bracket -> v_j;
      if (v_dest -> 'feederA' ->> 'matchId' = p_match_id and coalesce(v_dest -> 'feederA' ->> 'take', 'winner') = 'winner')
         or (v_dest -> 'feederB' ->> 'matchId' = p_match_id and coalesce(v_dest -> 'feederB' ->> 'take', 'winner') = 'winner') then
        v_dest_idx := v_j;
        exit;
      end if;
    end if;
  end loop;

  if v_dest_idx < 0 then
    update public.tournaments
    set bracket = v_bracket,
        status = 'completed',
        bracket_locked_at = coalesce(bracket_locked_at, now()),
        finalized_at = coalesce(finalized_at, now()),
        champion = v_winner,
        runner_up = case when v_loser is null or upper(v_loser) in ('TBD', 'BYE') then runner_up else v_loser end,
        updated_at = now()
    where id = p_tournament_id;
    return jsonb_build_object('advanced', true, 'winner', v_winner, 'terminal', true, 'tournament_completed', true);
  end if;

  v_dest := v_bracket -> v_dest_idx;
  if v_dest -> 'feederA' ->> 'matchId' = p_match_id and coalesce(v_dest -> 'feederA' ->> 'take', 'winner') = 'winner' then
    v_dest := jsonb_set(v_dest, '{playerA}', to_jsonb(v_winner), true);
  end if;
  if v_dest -> 'feederB' ->> 'matchId' = p_match_id and coalesce(v_dest -> 'feederB' ->> 'take', 'winner') = 'winner' then
    v_dest := jsonb_set(v_dest, '{playerB}', to_jsonb(v_winner), true);
  end if;

  v_ready := true;
  -- Slot A resolved?
  v_feeder := v_dest -> 'feederA';
  if v_feeder is not null and jsonb_typeof(v_feeder) = 'object' and coalesce(v_feeder ->> 'matchId', '') <> '' then
    select b into v_src from jsonb_array_elements(v_bracket) b where b ->> 'id' = v_feeder ->> 'matchId' limit 1;
    if v_src is null or v_src ->> 'status' <> 'completed' then
      v_ready := false;
    else
      v_take := coalesce(v_feeder ->> 'take', 'winner');
      if coalesce(v_dest ->> 'playerA', '') in ('', 'TBD', 'BYE') then
        if v_take = 'loser' then
          v_dest := jsonb_set(v_dest, '{playerA}', to_jsonb(case when v_src ->> 'winner' = v_src ->> 'playerA' then v_src ->> 'playerB' else v_src ->> 'playerA' end), true);
        else
          v_dest := jsonb_set(v_dest, '{playerA}', to_jsonb(v_src ->> 'winner'), true);
        end if;
      end if;
    end if;
  elsif coalesce(v_dest ->> 'playerA', 'TBD') in ('', 'TBD', 'BYE') then
    v_ready := false;
  end if;
  -- Slot B resolved?
  v_feeder := v_dest -> 'feederB';
  if v_ready then
    if v_feeder is not null and jsonb_typeof(v_feeder) = 'object' and coalesce(v_feeder ->> 'matchId', '') <> '' then
      select b into v_src from jsonb_array_elements(v_bracket) b where b ->> 'id' = v_feeder ->> 'matchId' limit 1;
      if v_src is null or v_src ->> 'status' <> 'completed' then
        v_ready := false;
      else
        v_take := coalesce(v_feeder ->> 'take', 'winner');
        if coalesce(v_dest ->> 'playerB', '') in ('', 'TBD', 'BYE') then
          if v_take = 'loser' then
            v_dest := jsonb_set(v_dest, '{playerB}', to_jsonb(case when v_src ->> 'winner' = v_src ->> 'playerA' then v_src ->> 'playerB' else v_src ->> 'playerA' end), true);
          else
            v_dest := jsonb_set(v_dest, '{playerB}', to_jsonb(v_src ->> 'winner'), true);
          end if;
        end if;
      end if;
    elsif coalesce(v_dest ->> 'playerB', 'TBD') in ('', 'TBD', 'BYE') then
      v_ready := false;
    end if;
  end if;

  if v_ready and coalesce(v_dest ->> 'status', 'waiting') in ('waiting', 'ready') then
    v_dest := v_dest || jsonb_build_object(
      'status', 'ready',
      'startedAt', v_now_ms,
      'disputedAt', null,
      'disputeReason', null,
      'confirmationDeadline', null
    );
  end if;
  v_bracket := jsonb_set(v_bracket, array[v_dest_idx::text], v_dest, false);

  update public.tournaments
  set bracket = v_bracket, updated_at = now()
  where id = p_tournament_id;

  return jsonb_build_object('advanced', true, 'winner', v_winner, 'next_match_id', v_dest ->> 'id', 'terminal', false);
end;
$$;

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
        'confirmationDeadline', null
      );
      v_bracket := jsonb_set(v_bracket, array[v_i::text], v_m, false);
      update public.tournaments set bracket = v_bracket, updated_at = now() where id = p_tournament_id;
      return;
    end if;
  end loop;
end;
$$;

-- Complete a settlement with a winner: pay the H2H match through the existing
-- _settle_app_match wallet flow, or advance the bracket tournament winner.
create or replace function public._complete_blind_settlement(
  p_settlement_id uuid,
  p_winner_slot text,
  p_rule text,
  p_note text default null,
  p_score_1 numeric default null,
  p_score_2 numeric default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_m public.matches;
  v_winner_id uuid;
  v_adv jsonb;
  v_current text;
begin
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_s.status = 'COMPLETED' then
    return jsonb_build_object('settlement_id', v_s.id, 'status', v_s.status, 'idempotent', true);
  end if;
  if p_winner_slot not in ('player1', 'player2') then
    raise exception 'INVALID_WINNER_SLOT';
  end if;
  v_winner_id := case when p_winner_slot = 'player1' then v_s.player_1_id else v_s.player_2_id end;
  if v_winner_id is null then
    raise exception 'SETTLEMENT_PLAYER_MISSING';
  end if;

  update public.match_settlements
  set status = 'COMPLETED',
      winner_slot = p_winner_slot,
      resolution_rule = p_rule,
      finalized_at = now(),
      revealed_at = now(),
      escrow_locked = false,
      blind_deadline = null
  where id = v_s.id;

  perform public._settlement_event(
    v_s.id, 'completed', 'system',
    jsonb_build_object('winner_slot', p_winner_slot, 'rule', p_rule, 'note', p_note, 'winner_id', v_winner_id)
  );

  if v_s.h2h_match_id is not null then
    select * into v_m from public.matches where id = v_s.h2h_match_id for update;
    if found then
      if v_m.status not in ('completed', 'cancelled', 'voided') then
        if v_winner_id not in (v_m.player_a, v_m.player_b) then
          raise exception 'INVALID_WINNER: winner is not a player in the H2H match';
        end if;
        update public.matches
        set dispute_status = case when dispute_status in ('open', 'flagged_disconnect') then 'resolved' else dispute_status end
        where id = v_m.id;
        perform public._settle_app_match(v_m.id, v_winner_id);
      else
        perform public._settlement_event(
          v_s.id, 'h2h_settlement_skipped', 'system',
          jsonb_build_object('reason', 'match_already_' || v_m.status::text)
        );
      end if;
    end if;
  elsif v_s.tournament_match_id is not null then
    v_adv := public._advance_tournament_bracket(
      v_s.tournament_id, v_s.tournament_match_id, p_winner_slot,
      coalesce(p_score_1, v_s.ai_1_primary), coalesce(p_score_2, v_s.ai_2_primary)
    );
    perform public._settlement_event(v_s.id, 'bracket_advanced', 'system', v_adv);
  end if;

  return jsonb_build_object(
    'settlement_id', v_s.id,
    'status', 'COMPLETED',
    'winner_slot', p_winner_slot,
    'resolution_rule', p_rule,
    'winner_id', v_winner_id
  );
end;
$$;

-- Record an auto-resolved 2-of-3 case (Resolved queue) and, when one player
-- lied, a false_report strike against that player.
create or replace function public._log_auto_resolved(
  p_settlement_id uuid,
  p_liar_slot text,
  p_rule text,
  p_winner_slot text,
  p_note text
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_packet jsonb;
  v_case_id uuid;
  v_legacy_id uuid;
  v_resolution text;
  v_legacy_resolution public.dispute_resolution;
  v_liar_id uuid;
  v_liar_username text;
  v_winner_username text;
  v_reason text;
  v_signals text[];
begin
  select * into v_s from public.match_settlements where id = p_settlement_id;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  v_packet := public._settlement_evidence_packet(v_s);

  if p_winner_slot = 'player1' then
    v_resolution := 'award_player_a';
    v_legacy_resolution := 'award_a';
  elsif p_winner_slot = 'player2' then
    v_resolution := 'award_player_b';
    v_legacy_resolution := 'award_b';
  else
    v_resolution := 'replay';
    v_legacy_resolution := null;
  end if;

  select username into v_liar_username from public.profiles
  where id = case when p_liar_slot = 'player1' then v_s.player_1_id else v_s.player_2_id end;
  select username into v_winner_username from public.profiles
  where id = case when p_winner_slot = 'player1' then v_s.player_1_id else v_s.player_2_id end;

  v_reason := left(
    'AI Vision 2-of-3 consensus (' || coalesce(p_rule, 'TWO_OF_THREE_AI') || '): ' ||
    coalesce(p_note, 'One player''s blind report disagreed with the verified AI reading.') ||
    case when p_liar_slot is not null then ' False report: ' || coalesce(v_liar_username, p_liar_slot) || '.' else '' end,
    500
  );

  select coalesce(array_agg(distinct s.signal_type), '{}'::text[]) into v_signals
  from public.anti_cheat_signals s
  where (v_s.h2h_match_id is not null and s.h2h_match_id = v_s.h2h_match_id)
     or (v_s.tournament_match_id is not null and s.tournament_id = v_s.tournament_id and s.tournament_match_id = v_s.tournament_match_id);

  insert into public.dispute_cases (
    h2h_match_id, tournament_match_id, tournament_id, game_id, player_a, player_b, case_type, status, priority,
    reason, details, claimed_score_a, claimed_score_b, resolution, resolution_note, resolved_at,
    ai_summary, ai_confidence, metadata
  ) values (
    v_s.h2h_match_id, v_s.tournament_match_id, v_s.tournament_id, v_s.game_id, v_s.player_1_id, v_s.player_2_id,
    'score_dispute', 'resolved', coalesce(case when p_winner_slot is null then 'high' else 'normal' end, 'normal'),
    v_reason,
    'Auto-resolved by the 3-way blind settlement fact-check. AI confidence ' || coalesce(v_s.ai_confidence::text, '0') || '.',
    v_s.ai_1_primary::integer, v_s.ai_2_primary::integer,
    v_resolution, left(coalesce(p_note, '2-of-3 AI consensus'), 500), now(),
    left('AI Vision reading P1=' || coalesce(v_s.ai_1_primary::text, '?') || ' P2=' || coalesce(v_s.ai_2_primary::text, '?')
         || ' confidence=' || coalesce(v_s.ai_confidence::text, '?'), 500),
    v_s.ai_confidence,
    v_packet || jsonb_build_object(
      'auto_resolved', true, 'rule', p_rule, 'liar_slot', p_liar_slot, 'winner_slot', p_winner_slot,
      'winner_username', v_winner_username, 'liar_username', v_liar_username
    )
  )
  returning id into v_case_id;

  if v_legacy_resolution is not null then
    insert into public.disputes (
      match_id, tournament_id, bracket_match_id, game_id, format_name, entry_fee, pot, player_a, player_b,
      status, reason, details, evidence_files, flagged_signals, resolution, resolution_note, resolved_at
    ) values (
      v_s.h2h_match_id, v_s.tournament_id, v_s.tournament_match_id, v_s.game_id,
      'AI Vision blind settlement', 0, 0, v_s.player_1_id, v_s.player_2_id,
      'resolved', v_reason,
      'Auto-resolved 2-of-3 AI consensus. Both blind submissions and the AI reading are in the case file.',
      coalesce(v_packet -> 'evidence_artifacts', '[]'::jsonb), coalesce(v_signals, '{}'::text[]),
      v_legacy_resolution, left(coalesce(p_note, '2-of-3 AI consensus'), 500), now()
    )
    returning id into v_legacy_id;

    update public.dispute_cases set legacy_dispute_id = v_legacy_id where id = v_case_id;
    update public.disputes set resolution_note = coalesce(resolution_note, '') || ' · AI case ' || v_case_id::text where id = v_legacy_id;
  end if;

  update public.ai_evidence_artifacts a
  set dispute_case_id = v_case_id
  where a.dispute_case_id is null
    and ((v_s.h2h_match_id is not null and a.h2h_match_id = v_s.h2h_match_id)
      or (v_s.tournament_match_id is not null and a.tournament_id = v_s.tournament_id and a.tournament_match_id = v_s.tournament_match_id));

  update public.anti_cheat_signals s
  set dispute_case_id = v_case_id
  where s.dispute_case_id is null
    and ((v_s.h2h_match_id is not null and s.h2h_match_id = v_s.h2h_match_id)
      or (v_s.tournament_match_id is not null and s.tournament_id = v_s.tournament_id and s.tournament_match_id = v_s.tournament_match_id));

  -- False-report strike against the lying player (only when one player mismatched AI).
  if p_liar_slot is not null then
    v_liar_id := case when p_liar_slot = 'player1' then v_s.player_1_id else v_s.player_2_id end;
    if v_liar_id is not null then
      if not exists (
        select 1 from public.player_dispute_strikes
        where dispute_case_id = v_case_id and player_id = v_liar_id and strike_type = 'false_report' and status = 'active'
      ) then
        insert into public.player_dispute_strikes (
          player_id, dispute_case_id, h2h_match_id, tournament_match_id, tournament_id,
          strike_type, points, reason, status, metadata
        ) values (
          v_liar_id, v_case_id, v_s.h2h_match_id, v_s.tournament_match_id, v_s.tournament_id,
          'false_report', 1,
          left('False score report in blind submission: submitted value did not match the AI Vision reading (2-of-3 consensus).', 500),
          'active',
          jsonb_build_object(
            'settlement_id', v_s.id, 'rule', p_rule, 'liar_slot', p_liar_slot,
            'ai_confidence', v_s.ai_confidence, 'ai_reading', v_packet -> 'ai_reading',
            'submissions', v_packet -> 'submissions'
          )
        );
      end if;
    end if;
  end if;

  insert into public.match_settlement_events (settlement_id, event_type, actor, payload)
  values (
    v_s.id, 'auto_resolved_case', 'system',
    jsonb_build_object('case_id', v_case_id, 'legacy_dispute_id', v_legacy_id, 'resolution', v_resolution,
                       'rule', p_rule, 'liar_slot', p_liar_slot, 'winner_slot', p_winner_slot)
  );

  return v_case_id;
end;
$$;

-- Escalate to staff (Rule 4): freeze escrow / pause bracket advancement, push
-- an open case into the legacy Disputes queue and the Part 1 dispute_cases
-- queue with both submissions, AI reading + confidence, scoreboard PNGs, 10 s
-- clips, Twitch VOD/clip links and linked anti-cheat flags.
create or replace function public._escalate_blind_settlement(
  p_settlement_id uuid,
  p_reason_code text,
  p_reason_text text,
  p_opened_by uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_packet jsonb;
  v_m public.matches;
  v_t public.tournaments;
  v_legacy_id uuid;
  v_case_id uuid;
  v_existing_case uuid;
  v_details text;
  v_reason text;
  v_entry_fee numeric := 0;
  v_pot numeric := 0;
  v_format text := 'AI Vision blind settlement';
  v_case_type text;
  v_disconnect boolean;
  v_vod_url text;
  v_vod_ts text;
  v_signals text[];
  v_messages jsonb;
  v_claim_a integer;
  v_claim_b integer;
begin
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_s.status in ('COMPLETED', 'DISPUTED') then
    return jsonb_build_object('settlement_id', v_s.id, 'status', v_s.status, 'idempotent', true,
                              'dispute_case_id', v_s.dispute_case_id, 'legacy_dispute_id', v_s.legacy_dispute_id);
  end if;

  v_packet := public._settlement_evidence_packet(v_s);
  v_disconnect := coalesce(v_packet ->> 'stream_disconnect', 'false')::boolean;
  v_reason := left(coalesce(nullif(btrim(p_reason_text), ''), 'AI Vision blind settlement requires staff review.'), 500);
  if char_length(v_reason) < 3 then
    v_reason := 'AI Vision blind settlement requires staff review.';
  end if;
  v_case_type := case when v_disconnect then 'disconnect' else 'score_dispute' end;

  select coalesce(array_agg(distinct s.signal_type), '{}'::text[]) into v_signals
  from public.anti_cheat_signals s
  where (v_s.h2h_match_id is not null and s.h2h_match_id = v_s.h2h_match_id)
     or (v_s.tournament_match_id is not null and s.tournament_id = v_s.tournament_id and s.tournament_match_id = v_s.tournament_match_id);

  -- Legacy dispute fields (entry fee/pot from the H2H match when present).
  if v_s.h2h_match_id is not null then
    select * into v_m from public.matches where id = v_s.h2h_match_id for update;
    if found then
      v_entry_fee := coalesce(v_m.entry_fee, 0);
      v_pot := coalesce(nullif(v_m.prize_pool, 0), coalesce(v_m.entry_fee, 0) * 2);
      v_format := coalesce(v_m.format_name, v_format);
    end if;
  else
    select * into v_t from public.tournaments where id = v_s.tournament_id;
    if found then
      v_entry_fee := coalesce(v_t.entry_fee, 0);
      v_format := coalesce(v_t.title, v_format);
    end if;
  end if;

  -- Pull the best VOD / clip link from the evidence packet.
  select a ->> 'url', coalesce(a ->> 'twitch_video_id', a ->> 'twitch_clip_id')
    into v_vod_url, v_vod_ts
  from jsonb_array_elements(coalesce(v_packet -> 'evidence_artifacts', '[]'::jsonb)) a
  where coalesce(a ->> 'url', a ->> 'twitch_video_id', a ->> 'twitch_clip_id', '') <> ''
  order by case when a ->> 'artifact_type' = 'clip' then 0 else 1 end, a ->> 'created_at'
  limit 1;

  v_details := 'Reason code: ' || coalesce(p_reason_code, 'staff_review') || '. AI confidence '
    || coalesce(v_s.ai_confidence::text, 'n/a') || '. AI reading P1=' || coalesce(v_s.ai_1_primary::text, '?')
    || ' P2=' || coalesce(v_s.ai_2_primary::text, '?')
    || case when v_s.tie_breaker_kind <> 'none' then '. Tie-break: ' || v_s.tie_breaker_kind else '' end
    || '. Evidence: ' || jsonb_array_length(coalesce(v_packet -> 'evidence_artifacts', '[]'::jsonb)) || ' artifact(s), '
    || jsonb_array_length(coalesce(v_packet -> 'anti_cheat_signals', '[]'::jsonb)) || ' linked signal(s).';

  -- Latest primary claims for quick summary columns.
  select b.claim_1, b.claim_2 into v_claim_a, v_claim_b
  from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary'
  order by b.submitted_at desc limit 1;

  -- Open / reuse the legacy staff queue row.
  select d.id into v_legacy_id from public.disputes d
  where d.status in ('open', 'escalated')
    and ((v_s.h2h_match_id is not null and d.match_id = v_s.h2h_match_id)
      or (v_s.tournament_match_id is not null and d.tournament_id = v_s.tournament_id and d.bracket_match_id = v_s.tournament_match_id))
  order by d.created_at desc limit 1;

  if v_legacy_id is null then
    insert into public.disputes (
      match_id, tournament_id, bracket_match_id, opened_by, game_id, format_name, entry_fee, pot,
      player_a, player_b, status, reason, details, vod_url, vod_timestamp, evidence_files, flagged_signals
    ) values (
      v_s.h2h_match_id, v_s.tournament_id, v_s.tournament_match_id, p_opened_by, v_s.game_id, v_format,
      v_entry_fee, v_pot, v_s.player_1_id, v_s.player_2_id, 'open', v_reason, v_details, v_vod_url, v_vod_ts,
      coalesce(v_packet -> 'evidence_artifacts', '[]'::jsonb), coalesce(v_signals, '{}'::text[])
    ) returning id into v_legacy_id;
  else
    update public.disputes
    set reason = v_reason, details = v_details, vod_url = coalesce(v_vod_url, vod_url),
        vod_timestamp = coalesce(v_vod_ts, vod_timestamp),
        evidence_files = coalesce(v_packet -> 'evidence_artifacts', '[]'::jsonb),
        flagged_signals = coalesce(v_signals, '{}'::text[]),
        player_a = coalesce(player_a, v_s.player_1_id), player_b = coalesce(player_b, v_s.player_2_id)
    where id = v_legacy_id;
  end if;

  -- Open / reuse the Part 1 dispute case (Active Queue).
  select c.id into v_existing_case from public.dispute_cases c
  where c.status in ('open', 'under_review', 'escalated')
    and ((v_s.h2h_match_id is not null and c.h2h_match_id = v_s.h2h_match_id)
      or (v_s.tournament_match_id is not null and c.tournament_id = v_s.tournament_id and c.tournament_match_id = v_s.tournament_match_id))
  order by c.created_at desc limit 1;

  v_messages := jsonb_build_array(jsonb_build_object(
    'sender', 'system', 'senderName', 'AI Vision Referee',
    'body', 'Escalated to staff: ' || v_reason,
    'at', (extract(epoch from now()) * 1000)::bigint
  ));

  if v_existing_case is null then
    insert into public.dispute_cases (
      h2h_match_id, tournament_match_id, tournament_id, legacy_dispute_id, game_id, opened_by,
      player_a, player_b, case_type, status, priority, reason, details,
      claimed_score_a, claimed_score_b, ai_summary, ai_confidence, metadata
    ) values (
      v_s.h2h_match_id, v_s.tournament_match_id, v_s.tournament_id, v_legacy_id, v_s.game_id, p_opened_by,
      v_s.player_1_id, v_s.player_2_id, v_case_type, 'open', 'high', v_reason, v_details,
      coalesce(v_claim_a, v_s.ai_1_primary::integer), coalesce(v_claim_b, v_s.ai_2_primary::integer),
      left('AI Vision reading P1=' || coalesce(v_s.ai_1_primary::text, '?') || ' P2=' || coalesce(v_s.ai_2_primary::text, '?')
           || ' confidence=' || coalesce(v_s.ai_confidence::text, '?') || '. Pending staff ruling.', 500),
      v_s.ai_confidence,
      v_packet || jsonb_build_object(
        'reason_code', p_reason_code, 'escalated_by', p_opened_by,
        'legacy_dispute_id', v_legacy_id, 'evidence', v_packet -> 'evidence_artifacts',
        'linked_flags', v_packet -> 'anti_cheat_signals'
      )
    ) returning id into v_case_id;
  else
    v_case_id := v_existing_case;
    update public.dispute_cases
    set legacy_dispute_id = coalesce(legacy_dispute_id, v_legacy_id),
        reason = v_reason, details = v_details,
        claimed_score_a = coalesce(v_claim_a, claimed_score_a),
        claimed_score_b = coalesce(v_claim_b, claimed_score_b),
        ai_confidence = coalesce(v_s.ai_confidence, ai_confidence),
        metadata = coalesce(metadata, '{}'::jsonb) || v_packet || jsonb_build_object(
          'reason_code', p_reason_code, 'escalated_by', p_opened_by,
          'legacy_dispute_id', v_legacy_id, 'evidence', v_packet -> 'evidence_artifacts',
          'linked_flags', v_packet -> 'anti_cheat_signals'
        )
    where id = v_case_id;
  end if;

  -- Link evidence + signals to the case, freeze escrow, pause bracket advancement.
  update public.ai_evidence_artifacts a
  set dispute_case_id = v_case_id
  where a.dispute_case_id is null
    and ((v_s.h2h_match_id is not null and a.h2h_match_id = v_s.h2h_match_id)
      or (v_s.tournament_match_id is not null and a.tournament_id = v_s.tournament_id and a.tournament_match_id = v_s.tournament_match_id));

  update public.anti_cheat_signals s
  set dispute_case_id = v_case_id
  where s.dispute_case_id is null
    and ((v_s.h2h_match_id is not null and s.h2h_match_id = v_s.h2h_match_id)
      or (v_s.tournament_match_id is not null and s.tournament_id = v_s.tournament_id and s.tournament_match_id = v_s.tournament_match_id));

  update public.match_settlements
  set status = 'DISPUTED',
      escrow_locked = true,
      dispute_case_id = v_case_id,
      legacy_dispute_id = v_legacy_id,
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('dispute_reason_code', p_reason_code)
  where id = v_s.id;

  if v_s.h2h_match_id is not null and v_m.id is not null then
    update public.matches
    set status = 'disputed',
        dispute_status = case when dispute_status = 'flagged_disconnect' then 'flagged_disconnect' else 'open' end,
        dispute_reason = v_reason,
        disputed_at = now(),
        confirmation_deadline = null
    where id = v_m.id and status not in ('completed', 'cancelled', 'voided');
  elsif v_s.tournament_match_id is not null then
    perform public._mark_tournament_bracket_disputed(v_s.tournament_id, v_s.tournament_match_id, v_reason);
  end if;

  insert into public.match_settlement_events (settlement_id, event_type, actor, payload)
  values (
    v_s.id, 'escalated', coalesce(p_opened_by::text, 'system'),
    jsonb_build_object('reason_code', p_reason_code, 'dispute_case_id', v_case_id,
                       'legacy_dispute_id', v_legacy_id, 'disconnect', v_disconnect)
  );

  return jsonb_build_object(
    'settlement_id', v_s.id,
    'status', 'DISPUTED',
    'dispute_case_id', v_case_id,
    'legacy_dispute_id', v_legacy_id,
    'escrow_locked', true,
    'reason_code', p_reason_code
  );
end;
$$;
