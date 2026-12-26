-- ============================================================================
-- VANTA Skill Arena — 20261225000013_match_room_timers.sql
-- Three-stage AI match room timers:
--   1) LIVE active gameplay (no 10-minute cutoff). The instant the AI detects
--      the end-of-match Victory / Defeat / Squad Summary screen it opens
--      BLIND_SUBMISSION and starts the 10:00 timer.
--   2) BLIND_SUBMISSION (10:00): both submit -> instant 2-of-3 consensus;
--      one submits + AI >= 0.92 at 00:00 -> instant payout; nobody submits +
--      AI >= 0.92 at 00:00 -> AI auto-submits and enters Timer #3.
--   3) AI_AUTO_SETTLED_GRACE (10:00): escrow held. No dispute before 00:00 ->
--      auto-finalize and pay. Player clicks Dispute AI Score -> freeze escrow,
--      DISPUTED + Active Queue case + evidence + Staff-Only Dispute Link Card.
--
-- Additive only: VIP logic, fee/split math, player rules and backend roles are
-- untouched. Completion reuses _complete_blind_settlement (team payout safe).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Status constraints: add AI_AUTO_SETTLED_GRACE
-- ----------------------------------------------------------------------------
alter table public.match_settlements drop constraint if exists match_settlements_status_check;
alter table public.match_settlements
  add constraint match_settlements_status_check check (status in (
    'PRE_MATCH', 'LIVE', 'BLIND_SUBMISSION', 'AI_AUTO_SETTLED_GRACE',
    'OVERTIME_REPLAY', 'TIEBREAKER_DAMAGE', 'COMPLETED', 'DISPUTED'
  ));

alter table public.watch_match_states drop constraint if exists watch_match_states_status_check;
alter table public.watch_match_states
  add constraint watch_match_states_status_check check (status in (
    'PRE_MATCH', 'LIVE', 'BLIND_SUBMISSION', 'AI_AUTO_SETTLED_GRACE',
    'OVERTIME_REPLAY', 'TIEBREAKER_DAMAGE', 'COMPLETED', 'DISPUTED'
  ));

alter table public.player_match_alerts drop constraint if exists player_match_alerts_milestone_check;
alter table public.player_match_alerts
  add constraint player_match_alerts_milestone_check check (milestone in (
    'MATCH_READY', 'LIVE', 'BLIND_SUBMISSION', 'OPPONENT_SUBMITTED',
    'AI_AUTO_SUBMITTED', 'TIEBREAKER', 'SETTLED', 'ESCALATED'
  ));

-- ----------------------------------------------------------------------------
-- 2) Timer #1 -> Timer #2: open BLIND_SUBMISSION on end-screen detection
--    Called by the Vision Worker the instant Victory / Defeat / Squad Summary
--    is detected, without waiting for summary confirmation or the opponent.
-- ----------------------------------------------------------------------------
create or replace function public.vision_open_blind_submission(
  p_settlement_id uuid,
  p_player_slot text default null,
  p_trigger text default 'end_of_match_screen'
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_deadline timestamptz;
  v_trigger text := left(coalesce(nullif(btrim(p_trigger), ''), 'end_of_match_screen'), 80);
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN: vision_open_blind_submission requires service_role';
  end if;
  if p_player_slot is not null and p_player_slot not in ('player1', 'player2') then
    raise exception 'INVALID_PLAYER_SLOT';
  end if;
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_s.status = 'BLIND_SUBMISSION' then
    return jsonb_build_object(
      'settlement_id', v_s.id, 'status', v_s.status, 'player_1_finalized', v_s.player_1_finalized,
      'player_2_finalized', v_s.player_2_finalized, 'ai_confidence', v_s.ai_confidence, 'blind_deadline', v_s.blind_deadline, 'opened', false
    );
  end if;
  if v_s.status not in ('PRE_MATCH', 'LIVE', 'OVERTIME_REPLAY') then
    return jsonb_build_object(
      'settlement_id', v_s.id, 'status', v_s.status, 'opened', false, 'ignored', true,
      'blind_deadline', v_s.blind_deadline
    );
  end if;

  v_deadline := now() + interval '10 minutes';
  update public.match_settlements
  set status = 'BLIND_SUBMISSION',
      blind_deadline = v_deadline,
      revealed_at = null,
      escrow_locked = true,
      winner_slot = null,
      resolution_rule = null,
      metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
        'blind_opened_at', now(),
        'blind_opened_trigger', v_trigger,
        'blind_opened_by_slot', p_player_slot
      )
  where id = v_s.id;

  perform public._settlement_event(
    v_s.id, 'blind_submission_open', 'system',
    jsonb_build_object(
      'round_no', v_s.round_no, 'deadline', v_deadline, 'trigger', v_trigger,
      'detected_player_slot', p_player_slot, 'ai_confidence', v_s.ai_confidence
    )
  );

  select * into v_s from public.match_settlements where id = p_settlement_id;
  return jsonb_build_object(
    'settlement_id', v_s.id, 'status', v_s.status, 'player_1_finalized', v_s.player_1_finalized,
    'player_2_finalized', v_s.player_2_finalized, 'ai_confidence', v_s.ai_confidence,
    'blind_deadline', v_s.blind_deadline, 'opened', true
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 3) vision_finalize_player: opening the window is handled above on the
--    first end-screen detection; finalize now always opens BLIND_SUBMISSION
--    if it was not opened yet, and accepts late AI readings during the window
--    without resetting the 10:00 deadline.
-- ----------------------------------------------------------------------------
create or replace function public.vision_finalize_player(
  p_settlement_id uuid,
  p_player_slot text,
  p_primary numeric default null,
  p_damage numeric default null,
  p_confidence numeric default null,
  p_damage_confidence numeric default null,
  p_stats jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_conf numeric;
  v_dconf numeric;
  v_deadline timestamptz;
  v_both_submitted boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN: vision_finalize_player requires service_role';
  end if;
  if p_player_slot not in ('player1', 'player2') then
    raise exception 'INVALID_PLAYER_SLOT';
  end if;
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_s.status in ('TIEBREAKER_DAMAGE', 'AI_AUTO_SETTLED_GRACE', 'COMPLETED', 'DISPUTED') then
    return jsonb_build_object(
      'settlement_id', v_s.id, 'status', v_s.status, 'ignored', true,
      'player_1_finalized', v_s.player_1_finalized, 'player_2_finalized', v_s.player_2_finalized
    );
  end if;
  if v_s.status not in ('PRE_MATCH', 'LIVE', 'OVERTIME_REPLAY', 'BLIND_SUBMISSION') then
    raise exception 'INVALID_STATE: cannot finalize a reading while settlement is %', v_s.status;
  end if;

  v_conf := case when p_confidence is null then null else least(greatest(p_confidence, 0), 1) end;
  v_dconf := case when p_damage_confidence is null then v_conf else least(greatest(p_damage_confidence, 0), 1) end;

  if p_player_slot = 'player1' then
    update public.match_settlements
    set ai_1_primary = coalesce(p_primary, ai_1_primary),
        ai_1_damage = coalesce(p_damage, ai_1_damage),
        player_1_confidence = coalesce(v_conf, player_1_confidence),
        player_1_damage_confidence = coalesce(v_dconf, player_1_damage_confidence),
        player_1_finalized = true,
        player_1_live = false,
        player_1_live_primary = coalesce(p_primary, player_1_live_primary),
        player_1_live_confidence = coalesce(v_conf, player_1_live_confidence),
        ai_stats = jsonb_set(coalesce(ai_stats, '{}'::jsonb), '{player1}', coalesce(p_stats, '{}'::jsonb), true)
    where id = v_s.id;
  else
    update public.match_settlements
    set ai_2_primary = coalesce(p_primary, ai_2_primary),
        ai_2_damage = coalesce(p_damage, ai_2_damage),
        player_2_confidence = coalesce(v_conf, player_2_confidence),
        player_2_damage_confidence = coalesce(v_dconf, player_2_damage_confidence),
        player_2_finalized = true,
        player_2_live = false,
        player_2_live_primary = coalesce(p_primary, player_2_live_primary),
        player_2_live_confidence = coalesce(v_conf, player_2_live_confidence),
        ai_stats = jsonb_set(coalesce(ai_stats, '{}'::jsonb), '{player2}', coalesce(p_stats, '{}'::jsonb), true)
    where id = v_s.id;
  end if;

  select * into v_s from public.match_settlements where id = p_settlement_id;

  -- Recompute the consensus confidence when both AI readings are present.
  if v_s.player_1_finalized and v_s.player_2_finalized then
    v_conf := least(coalesce(v_s.player_1_confidence, 0), coalesce(v_s.player_2_confidence, 0));
    v_dconf := least(
      coalesce(v_s.player_1_damage_confidence, v_s.player_1_confidence, 0),
      coalesce(v_s.player_2_damage_confidence, v_s.player_2_confidence, 0)
    );
    update public.match_settlements
    set ai_confidence = v_conf,
        ai_damage_confidence = case when ai_1_damage is not null and ai_2_damage is not null
          then v_dconf else ai_damage_confidence end
    where id = v_s.id;
  end if;

  -- First end-screen / finalize detection opens the 10:00 blind window at once.
  if v_s.status in ('PRE_MATCH', 'LIVE', 'OVERTIME_REPLAY') then
    v_deadline := now() + interval '10 minutes';
    update public.match_settlements
    set status = 'BLIND_SUBMISSION',
        blind_deadline = v_deadline,
        revealed_at = null,
        escrow_locked = true,
        winner_slot = null,
        resolution_rule = null,
        metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
          'blind_opened_at', now(), 'blind_opened_trigger', 'vision_finalize_player',
          'blind_opened_by_slot', p_player_slot
        )
    where id = v_s.id;
    perform public._settlement_event(
      v_s.id, 'blind_submission_open', 'system',
      jsonb_build_object('round_no', v_s.round_no, 'deadline', v_deadline, 'trigger', 'vision_finalize_player',
        'detected_player_slot', p_player_slot, 'ai_confidence', v_s.ai_confidence)
    );
    select * into v_s from public.match_settlements where id = p_settlement_id;
  elsif v_s.status = 'BLIND_SUBMISSION' then
    -- Late AI reading arrived inside an already-running blind window: keep the
    -- original deadline and settle early if both players already submitted.
    select exists (
      select 1 from public.blind_submissions b
      where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary' and b.player_slot = 'player1'
    ) and exists (
      select 1 from public.blind_submissions b
      where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary' and b.player_slot = 'player2'
    ) into v_both_submitted;

    if v_s.blind_deadline is not null and v_s.blind_deadline <= now() then
      perform public._evaluate_blind_primary(v_s.id, true, now());
      select * into v_s from public.match_settlements where id = p_settlement_id;
    elsif v_both_submitted then
      perform public._evaluate_blind_primary(v_s.id, false, now());
      select * into v_s from public.match_settlements where id = p_settlement_id;
    end if;
  end if;

  return jsonb_build_object(
    'settlement_id', v_s.id, 'status', v_s.status, 'round_no', v_s.round_no,
    'player_1_finalized', v_s.player_1_finalized, 'player_2_finalized', v_s.player_2_finalized,
    'ai_confidence', v_s.ai_confidence, 'blind_deadline', v_s.blind_deadline
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 4) Rule evaluation with the new three-stage timer flow
-- ----------------------------------------------------------------------------
create or replace function public._evaluate_blind_primary(
  p_settlement_id uuid,
  p_timeout boolean default false,
  p_now timestamptz default now()
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_1 public.blind_submissions;
  v_2 public.blind_submissions;
  v_ai_known boolean;
  v_conf numeric;
  v_match1 boolean;
  v_match2 boolean;
  v_same boolean;
  v_grace_deadline timestamptz;
begin
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    return jsonb_build_object('status', 'NOT_FOUND');
  end if;
  if v_s.status <> 'BLIND_SUBMISSION' then
    return jsonb_build_object('settlement_id', v_s.id, 'status', v_s.status, 'skipped', true);
  end if;
  if p_timeout and (v_s.blind_deadline is null or v_s.blind_deadline > p_now) then
    return jsonb_build_object('settlement_id', v_s.id, 'status', 'WAITING', 'blind_deadline', v_s.blind_deadline);
  end if;

  select * into v_1 from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary' and b.player_slot = 'player1';
  select * into v_2 from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary' and b.player_slot = 'player2';

  if v_1.id is null and v_2.id is null and not p_timeout then
    return jsonb_build_object('settlement_id', v_s.id, 'status', 'WAITING');
  end if;

  v_ai_known := v_s.ai_1_primary is not null and v_s.ai_2_primary is not null;
  v_conf := coalesce(v_s.ai_confidence, 0);

  -- Rule 4 pre-check: a stream.offline disconnect always sends the case to staff.
  if (v_1.id is not null and v_2.id is not null) or p_timeout then
    if public._settlement_has_disconnect(v_s) then
      return public._escalate_blind_settlement(
        v_s.id, 'stream_disconnect',
        'A Twitch stream.offline disconnect occurred during this match; staff review is required.', null
      );
    end if;
  end if;

  if v_1.id is not null and v_2.id is not null then
    if not v_ai_known then
      -- Early Timer #2 opening can race the late AI summary reading. While the
      -- 10:00 window is still running, wait for the reading and settle the
      -- instant it arrives (vision_finalize_player re-evaluates). Only escalate
      -- when the full window expires without a complete AI reading.
      if not p_timeout then
        return jsonb_build_object('settlement_id', v_s.id, 'status', 'WAITING', 'reason', 'ai_reading_pending');
      end if;
      return public._escalate_blind_settlement(
        v_s.id, 'ai_reading_missing',
        'Both players submitted but the AI scoreboard reading is missing; staff review is required.', null
      );
    end if;
    v_match1 := (v_1.claim_1::numeric = v_s.ai_1_primary and v_1.claim_2::numeric = v_s.ai_2_primary);
    v_match2 := (v_2.claim_1::numeric = v_s.ai_1_primary and v_2.claim_2::numeric = v_s.ai_2_primary);
    v_same := (v_1.claim_1 = v_2.claim_1 and v_1.claim_2 = v_2.claim_2);

    -- Rule 1: Player A == Player B == AI (instant settle + payout, timer stops).
    if v_same and v_match1 then
      return public._resolve_primary_result(
        v_s.id, v_s.ai_1_primary, v_s.ai_2_primary, 'THREE_WAY_MATCH', null,
        'All three sources agree on the scoreline.', p_now
      );
    end if;

    -- Rule 2: players disagree, exactly one matches the AI at >= 0.92 confidence.
    if v_match1 and not v_match2 then
      if v_conf >= 0.92 then
        return public._resolve_primary_result(
          v_s.id, v_s.ai_1_primary, v_s.ai_2_primary, 'TWO_OF_THREE_AI', 'player2',
          'Player 1 matched the verified AI reading; Player 2 submitted a different scoreline.', p_now
        );
      end if;
      return public._escalate_blind_settlement(
        v_s.id, 'ai_confidence_low',
        'Players disagree and AI confidence ' || v_conf::text || ' is below the 0.92 consensus threshold.', null
      );
    end if;
    if v_match2 and not v_match1 then
      if v_conf >= 0.92 then
        return public._resolve_primary_result(
          v_s.id, v_s.ai_1_primary, v_s.ai_2_primary, 'TWO_OF_THREE_AI', 'player1',
          'Player 2 matched the verified AI reading; Player 1 submitted a different scoreline.', p_now
        );
      end if;
      return public._escalate_blind_settlement(
        v_s.id, 'ai_confidence_low',
        'Players disagree and AI confidence ' || v_conf::text || ' is below the 0.92 consensus threshold.', null
      );
    end if;

    if v_same then
      return public._escalate_blind_settlement(
        v_s.id, 'players_agree_ai_differs',
        'Both players agree with each other but disagree with the AI reading; staff review is required.', null
      );
    end if;
    return public._escalate_blind_settlement(
      v_s.id, case when v_conf < 0.92 then 'ai_confidence_low' else 'players_disagree_ai_inconclusive' end,
      'Blind submissions disagree and do not form a verified 2-of-3 consensus (AI confidence ' || v_conf::text || ').', null
    );
  end if;

  -- Rule 3: 10-minute timeout (wait the full 10:00).
  if not p_timeout then
    return jsonb_build_object('settlement_id', v_s.id, 'status', 'WAITING');
  end if;

  if v_1.id is null and v_2.id is null then
    if v_ai_known and v_conf >= 0.92 then
      -- Tied AI score cannot be auto-submitted as a winner: keep the existing
      -- tie-breaker / staff escalation path.
      if v_s.ai_1_primary = v_s.ai_2_primary then
        return public._resolve_primary_result(
          v_s.id, v_s.ai_1_primary, v_s.ai_2_primary, 'TIMEOUT_AI_ONLY', null,
          '10-minute blind window expired with no submissions; the AI reading is tied.', p_now
        );
      end if;

      -- Timer #3: AI auto-submits the official result and escrow stays held
      -- for 10 additional minutes (AI SCORE DISPUTE WINDOW).
      v_grace_deadline := p_now + interval '10 minutes';
      update public.match_settlements
      set status = 'AI_AUTO_SETTLED_GRACE',
          blind_deadline = v_grace_deadline,
          escrow_locked = true,
          winner_slot = null,
          resolution_rule = null,
          revealed_at = null,
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
            'ai_auto_submitted_at', p_now,
            'ai_auto_grace_deadline', v_grace_deadline,
            'ai_auto_confidence', v_conf,
            'ai_auto_rule', 'TIMEOUT_AI_ONLY'
          )
      where id = v_s.id;
      perform public._settlement_event(
        v_s.id, 'ai_auto_submitted_grace', 'system',
        jsonb_build_object(
          'round_no', v_s.round_no, 'deadline', v_grace_deadline,
          'ai_1_primary', v_s.ai_1_primary, 'ai_2_primary', v_s.ai_2_primary,
          'ai_confidence', v_conf, 'rule', 'TIMEOUT_AI_ONLY'
        )
      );
      return jsonb_build_object(
        'settlement_id', v_s.id, 'status', 'AI_AUTO_SETTLED_GRACE',
        'blind_deadline', v_grace_deadline, 'escrow_locked', true,
        'ai_1_primary', v_s.ai_1_primary, 'ai_2_primary', v_s.ai_2_primary, 'ai_confidence', v_conf
      );
    end if;
    return public._escalate_blind_settlement(
      v_s.id, 'timeout_no_submissions',
      '10-minute blind window expired with no submissions and no AI reading at >= 0.92 confidence.', null
    );
  end if;

  if v_1.id is not null then
    if v_ai_known and v_conf >= 0.92
       and v_1.claim_1::numeric = v_s.ai_1_primary and v_1.claim_2::numeric = v_s.ai_2_primary then
      return public._resolve_primary_result(
        v_s.id, v_s.ai_1_primary, v_s.ai_2_primary, 'TIMEOUT_ONE_SUBMITTER', null,
        'Only Player 1 submitted before the 10-minute deadline and matched the AI reading.', p_now
      );
    end if;
    return public._escalate_blind_settlement(
      v_s.id, case when not v_ai_known then 'ai_reading_missing' else 'timeout_one_submitter_unverified' end,
      '10-minute blind window expired with only Player 1 submitting; the submission did not match a >= 0.92 AI reading.', null
    );
  end if;

  if v_ai_known and v_conf >= 0.92
     and v_2.claim_1::numeric = v_s.ai_1_primary and v_2.claim_2::numeric = v_s.ai_2_primary then
    return public._resolve_primary_result(
      v_s.id, v_s.ai_1_primary, v_s.ai_2_primary, 'TIMEOUT_ONE_SUBMITTER', null,
      'Only Player 2 submitted before the 10-minute deadline and matched the AI reading.', p_now
    );
  end if;
  return public._escalate_blind_settlement(
    v_s.id, case when not v_ai_known then 'ai_reading_missing' else 'timeout_one_submitter_unverified' end,
    '10-minute blind window expired with only Player 2 submitting; the submission did not match a >= 0.92 AI reading.', null
  );
end;
$$;

-- Finalize an AI_AUTO_SETTLED_GRACE settlement when its 10:00 dispute window
-- expires with no player dispute. Releases escrow through the existing payout
-- flow (_complete_blind_settlement keeps team/VIP/fee math intact).
create or replace function public._finalize_ai_auto_grace(
  p_settlement_id uuid,
  p_now timestamptz default now()
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_winner text;
  v_result jsonb;
begin
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    return jsonb_build_object('status', 'NOT_FOUND');
  end if;
  if v_s.status <> 'AI_AUTO_SETTLED_GRACE' then
    return jsonb_build_object('settlement_id', v_s.id, 'status', v_s.status, 'skipped', true);
  end if;
  if v_s.blind_deadline is null or v_s.blind_deadline > p_now then
    return jsonb_build_object('settlement_id', v_s.id, 'status', 'WAITING', 'blind_deadline', v_s.blind_deadline);
  end if;
  if v_s.ai_1_primary is null or v_s.ai_2_primary is null then
    return public._escalate_blind_settlement(
      v_s.id, 'ai_reading_missing',
      'AI auto-submitted score is incomplete at the end of the dispute window; staff review is required.', null
    );
  end if;
  if v_s.ai_1_primary = v_s.ai_2_primary then
    return public._escalate_blind_settlement(
      v_s.id, 'ai_score_tied',
      'AI auto-submitted score is tied at the end of the dispute window; staff review is required.', null
    );
  end if;

  v_winner := case when v_s.ai_1_primary > v_s.ai_2_primary then 'player1' else 'player2' end;
  v_result := public._complete_blind_settlement(
    v_s.id, v_winner, 'TIMEOUT_AI_ONLY',
    'AI auto-submitted result stood after the 10-minute dispute window; payout released.',
    v_s.ai_1_primary, v_s.ai_2_primary
  );
  perform public._settlement_event(
    v_s.id, 'ai_auto_grace_finalized', 'system',
    jsonb_build_object(
      'winner_slot', v_winner, 'ai_1_primary', v_s.ai_1_primary, 'ai_2_primary', v_s.ai_2_primary,
      'rule', 'TIMEOUT_AI_ONLY'
    )
  );
  return v_result;
end;
$$;

-- ----------------------------------------------------------------------------
-- 5) Dispute AI Score (Timer #3) + player dispute compatibility
-- ----------------------------------------------------------------------------
create or replace function public.dispute_ai_score(
  p_settlement_id uuid,
  p_reason text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_s public.match_settlements;
  v_reason text;
  v_result jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  v_reason := left(coalesce(nullif(btrim(p_reason), ''), 'Player disputed the AI auto-submitted score.'), 500);
  if char_length(v_reason) < 3 then
    v_reason := 'Player disputed the AI auto-submitted score.';
  end if;

  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_uid <> coalesce(v_s.player_1_id, '00000000-0000-0000-0000-000000000000'::uuid)
     and v_uid <> coalesce(v_s.player_2_id, '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'NOT_PARTICIPANT: only the two players can dispute the AI score';
  end if;

  -- A dispute after 00:00 is rejected. The sweeper/lazy read finalizes the
  -- grace window outside this call (raising here would roll a finalize back).
  if v_s.status = 'AI_AUTO_SETTLED_GRACE' and v_s.blind_deadline is not null and v_s.blind_deadline <= now() then
    raise exception 'DISPUTE_WINDOW_CLOSED: the 10-minute AI score dispute window has ended';
  end if;

  if v_s.status <> 'AI_AUTO_SETTLED_GRACE' then
    if v_s.status = 'COMPLETED' then
      raise exception 'DISPUTE_WINDOW_CLOSED: the 10-minute AI score dispute window has ended';
    end if;
    raise exception 'INVALID_STATE: AI score dispute is only available during AI_AUTO_SETTLED_GRACE (status %)', v_s.status;
  end if;

  v_result := public._escalate_blind_settlement(v_s.id, 'ai_score_dispute', v_reason, v_uid);
  perform public._settlement_event(
    v_s.id, 'ai_score_disputed', v_uid::text,
    jsonb_build_object('reason', v_reason, 'dispute_case_id', v_result ->> 'dispute_case_id')
  );
  return v_result;
end;
$$;

create or replace function public.dispute_blind_settlement(
  p_settlement_id uuid,
  p_reason text default 'Score dispute'
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_s public.match_settlements;
  v_reason text;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  v_reason := left(coalesce(nullif(btrim(p_reason), ''), 'Player disputed the blind settlement.'), 500);
  if char_length(v_reason) < 3 then
    v_reason := 'Player disputed the blind settlement.';
  end if;
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_uid <> coalesce(v_s.player_1_id, '00000000-0000-0000-0000-000000000000'::uuid)
     and v_uid <> coalesce(v_s.player_2_id, '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'NOT_PARTICIPANT: only the two players can dispute this match';
  end if;

  if v_s.status = 'AI_AUTO_SETTLED_GRACE' then
    return public.dispute_ai_score(p_settlement_id, p_reason);
  end if;
  if v_s.status not in ('BLIND_SUBMISSION', 'TIEBREAKER_DAMAGE', 'OVERTIME_REPLAY') then
    raise exception 'INVALID_STATE: this match cannot be disputed while %', v_s.status;
  end if;
  return public._escalate_blind_settlement(v_s.id, 'player_dispute', v_reason, v_uid);
end;
$$;

-- ----------------------------------------------------------------------------
-- 6) Player-scoped settlement view with Timer #3 support
-- ----------------------------------------------------------------------------
create or replace function public.get_my_blind_settlement(
  p_settlement_id uuid default null,
  p_h2h_match_id uuid default null,
  p_tournament_id text default null,
  p_tournament_match_id text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role text := coalesce(auth.role(), '');
  v_s public.match_settlements;
  v_my_slot text;
  v_p1_pub public.blind_submissions;
  v_p2_pub public.blind_submissions;
  v_my_pub public.blind_submissions;
  v_opp_pub public.blind_submissions;
  v_my_dmg public.blind_submissions;
  v_opp_dmg public.blind_submissions;
  v_both_primary boolean;
  v_both_damage boolean;
  v_deadline_passed boolean;
  v_reveal boolean;
  v_damage_reveal boolean;
  v_now timestamptz := now();
  v_ai_reading jsonb := null;
  v_my_primary jsonb := null;
  v_opp_primary jsonb := null;
  v_my_damage jsonb := null;
  v_opp_damage jsonb := null;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if p_settlement_id is not null then
    select s.* into v_s from public.match_settlements s where s.id = p_settlement_id;
  elsif p_h2h_match_id is not null then
    select s.* into v_s from public.match_settlements s where s.h2h_match_id = p_h2h_match_id
    order by s.created_at desc limit 1;
  elsif p_tournament_id is not null and p_tournament_match_id is not null then
    select s.* into v_s from public.match_settlements s
    where s.tournament_id = p_tournament_id and s.tournament_match_id = p_tournament_match_id;
  else
    raise exception 'SETTLEMENT_REF_REQUIRED: provide a settlement, H2H match or tournament match reference';
  end if;
  if v_s.id is null then
    return null;
  end if;

  if v_role <> 'service_role'
     and v_uid <> coalesce(v_s.player_1_id, '00000000-0000-0000-0000-000000000000'::uuid)
     and v_uid <> coalesce(v_s.player_2_id, '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'NOT_PARTICIPANT: only the two players can view the blind submission state';
  end if;

  -- Lazy timeout enforcement (Rule 3 / Timer #3) so a late reader always sees
  -- the finalized state.
  if v_s.status = 'AI_AUTO_SETTLED_GRACE' and v_s.blind_deadline is not null and v_s.blind_deadline <= v_now then
    perform public._finalize_ai_auto_grace(v_s.id, v_now);
    select s.* into v_s from public.match_settlements s where s.id = v_s.id;
  elsif v_s.status = 'BLIND_SUBMISSION' and v_s.blind_deadline is not null and v_s.blind_deadline <= v_now then
    perform public._evaluate_blind_primary(v_s.id, true, v_now);
    select s.* into v_s from public.match_settlements s where s.id = v_s.id;
  elsif v_s.status = 'TIEBREAKER_DAMAGE' and v_s.blind_deadline is not null and v_s.blind_deadline <= v_now then
    perform public._evaluate_blind_damage(v_s.id, true, v_now);
    select s.* into v_s from public.match_settlements s where s.id = v_s.id;
  end if;

  v_my_slot := case when v_role <> 'service_role' and v_uid = v_s.player_2_id and v_uid <> v_s.player_1_id then 'player2' else 'player1' end;
  if v_role = 'service_role' and v_uid = v_s.player_2_id and v_uid <> v_s.player_1_id then
    v_my_slot := 'player2';
  end if;

  select b.* into v_p1_pub from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary' and b.player_slot = 'player1';
  select b.* into v_p2_pub from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary' and b.player_slot = 'player2';

  if v_my_slot = 'player1' then
    v_my_pub := v_p1_pub;
    v_opp_pub := v_p2_pub;
  else
    v_my_pub := v_p2_pub;
    v_opp_pub := v_p1_pub;
  end if;

  select b.* into v_my_dmg from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'damage' and b.player_slot = v_my_slot;
  select b.* into v_opp_dmg from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'damage'
    and b.player_slot = case when v_my_slot = 'player1' then 'player2' else 'player1' end;

  v_both_primary := v_p1_pub.id is not null and v_p2_pub.id is not null;
  v_both_damage := exists (
    select 1 from public.blind_submissions b
    where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'damage' and b.player_slot = 'player1'
  ) and exists (
    select 1 from public.blind_submissions b
    where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'damage' and b.player_slot = 'player2'
  );
  v_deadline_passed := v_s.blind_deadline is not null and v_now >= v_s.blind_deadline;
  v_reveal := v_both_primary or v_deadline_passed
    or v_s.status in ('OVERTIME_REPLAY', 'TIEBREAKER_DAMAGE', 'COMPLETED', 'AI_AUTO_SETTLED_GRACE');
  v_damage_reveal := v_both_damage
    or (v_s.status = 'TIEBREAKER_DAMAGE' and v_deadline_passed)
    or v_s.status = 'COMPLETED';

  if v_my_pub.id is not null then
    v_my_primary := jsonb_build_object(
      'my_score', case when v_my_slot = 'player1' then v_my_pub.claim_1 else v_my_pub.claim_2 end,
      'opp_score', case when v_my_slot = 'player1' then v_my_pub.claim_2 else v_my_pub.claim_1 end,
      'player_1_score', v_my_pub.claim_1,
      'player_2_score', v_my_pub.claim_2,
      'submitted_at', v_my_pub.submitted_at
    );
  end if;
  if v_reveal and v_opp_pub.id is not null then
    v_opp_primary := jsonb_build_object(
      'my_score', case when v_my_slot = 'player1' then v_opp_pub.claim_2 else v_opp_pub.claim_1 end,
      'opp_score', case when v_my_slot = 'player1' then v_opp_pub.claim_1 else v_opp_pub.claim_2 end,
      'player_1_score', v_opp_pub.claim_1,
      'player_2_score', v_opp_pub.claim_2,
      'submitted_at', v_opp_pub.submitted_at
    );
  end if;
  if v_my_dmg.id is not null then
    v_my_damage := jsonb_build_object('damage', v_my_dmg.claim_damage, 'submitted_at', v_my_dmg.submitted_at);
  end if;
  if v_damage_reveal and v_opp_dmg.id is not null then
    v_opp_damage := jsonb_build_object('damage', v_opp_dmg.claim_damage, 'submitted_at', v_opp_dmg.submitted_at);
  end if;

  if v_reveal and not (v_s.status = 'OVERTIME_REPLAY' and v_s.ai_1_primary is null and v_s.ai_2_primary is null) then
    v_ai_reading := jsonb_build_object(
      'player_1', jsonb_build_object(
        'primary', v_s.ai_1_primary, 'damage', v_s.ai_1_damage, 'confidence', v_s.player_1_confidence
      ),
      'player_2', jsonb_build_object(
        'primary', v_s.ai_2_primary, 'damage', v_s.ai_2_damage, 'confidence', v_s.player_2_confidence
      ),
      'confidence', v_s.ai_confidence,
      'damage_confidence', v_s.ai_damage_confidence
    );
  end if;
  -- Damage readings become visible during the damage tie-breaker only when revealed.
  if v_damage_reveal and v_ai_reading is not null then
    v_ai_reading := jsonb_set(v_ai_reading, '{player_1,damage}', coalesce(to_jsonb(v_s.ai_1_damage), 'null'::jsonb), true);
    v_ai_reading := jsonb_set(v_ai_reading, '{player_2,damage}', coalesce(to_jsonb(v_s.ai_2_damage), 'null'::jsonb), true);
    v_ai_reading := jsonb_set(v_ai_reading, '{damage_confidence}', coalesce(to_jsonb(v_s.ai_damage_confidence), 'null'::jsonb), true);
  elsif v_ai_reading is not null then
    v_ai_reading := jsonb_set(v_ai_reading, '{player_1,damage}', 'null'::jsonb, true);
    v_ai_reading := jsonb_set(v_ai_reading, '{player_2,damage}', 'null'::jsonb, true);
    v_ai_reading := jsonb_set(v_ai_reading, '{damage_confidence}', 'null'::jsonb, true);
  end if;

  return jsonb_build_object(
    'settlement_id', v_s.id,
    'scope_key', v_s.scope_key,
    'match_id', coalesce(v_s.h2h_match_id::text, v_s.tournament_match_id),
    'match_type', v_s.match_type,
    'status', v_s.status,
    'game_id', v_s.game_id,
    'primary_label', v_s.primary_label,
    'secondary_label', v_s.secondary_label,
    'primary_metric', v_s.primary_metric,
    'tie_breaker_kind', v_s.tie_breaker_kind,
    'round_no', v_s.round_no,
    'overtime_round', v_s.overtime_round,
    'escrow_locked', v_s.escrow_locked,
    'blind_deadline', v_s.blind_deadline,
    'grace_deadline', case when v_s.status = 'AI_AUTO_SETTLED_GRACE' then v_s.blind_deadline else null end,
    'server_now', v_now,
    'my_slot', v_my_slot,
    'my_primary_submission', v_my_primary,
    'opponent_primary_submission', v_opp_primary,
    'opponent_submitted', v_opp_pub.id is not null,
    'my_damage_submission', v_my_damage,
    'opponent_damage_submission', v_opp_damage,
    'opponent_damage_submitted', v_opp_dmg.id is not null,
    'ai_reading', v_ai_reading,
    'ai_auto_submitted', (v_s.metadata ? 'ai_auto_submitted_at'),
    'winner_slot', case when v_s.status = 'COMPLETED' then v_s.winner_slot else null end,
    'resolution_rule', case when v_s.status in ('COMPLETED', 'DISPUTED') then v_s.resolution_rule else null end,
    'dispute_case_id', case when v_s.status = 'DISPUTED' then v_s.dispute_case_id else null end,
    'can_submit_primary', v_s.status = 'BLIND_SUBMISSION' and (v_s.blind_deadline is null or v_s.blind_deadline > v_now),
    'can_submit_damage', v_s.status = 'TIEBREAKER_DAMAGE' and (v_s.blind_deadline is null or v_s.blind_deadline > v_now),
    'can_dispute', (
      v_s.status in ('BLIND_SUBMISSION', 'TIEBREAKER_DAMAGE', 'OVERTIME_REPLAY')
      or (v_s.status = 'AI_AUTO_SETTLED_GRACE' and (v_s.blind_deadline is null or v_s.blind_deadline > v_now))
    ) and v_role <> 'service_role',
    'can_dispute_ai_score', v_s.status = 'AI_AUTO_SETTLED_GRACE'
      and (v_s.blind_deadline is null or v_s.blind_deadline > v_now) and v_role <> 'service_role',
    'replay_armed', v_s.armed_at is not null,
    'armed_at', v_s.armed_at,
    'previous_round', case when v_s.status in ('OVERTIME_REPLAY', 'BLIND_SUBMISSION', 'TIEBREAKER_DAMAGE', 'COMPLETED', 'DISPUTED', 'AI_AUTO_SETTLED_GRACE')
      then coalesce(v_s.metadata -> 'last_round', v_s.metadata -> 'damage_tiebreak') else null end,
    'my_player_id', case when v_my_slot = 'player1' then v_s.player_1_id else v_s.player_2_id end
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 7) Timeout sweeper: Timer #2 + Timer #3
-- ----------------------------------------------------------------------------
create or replace function public.expire_blind_settlements()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  v_processed integer := 0;
  v_status_before text;
  v_status_after text;
  v_completed integer := 0;
  v_disputed integer := 0;
  v_advanced integer := 0;
  v_grace integer := 0;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN: expire_blind_settlements requires service_role';
  end if;
  for r in
    select s.id, s.status from public.match_settlements s
    where s.status in ('BLIND_SUBMISSION', 'TIEBREAKER_DAMAGE', 'AI_AUTO_SETTLED_GRACE')
      and s.blind_deadline is not null and s.blind_deadline <= now()
    order by s.blind_deadline
    for update skip locked
  loop
    v_status_before := r.status;
    if r.status = 'BLIND_SUBMISSION' then
      perform public._evaluate_blind_primary(r.id, true, now());
    elsif r.status = 'AI_AUTO_SETTLED_GRACE' then
      perform public._finalize_ai_auto_grace(r.id, now());
    else
      perform public._evaluate_blind_damage(r.id, true, now());
    end if;
    select s.status into v_status_after from public.match_settlements s where s.id = r.id;
    v_processed := v_processed + 1;
    if v_status_before = 'BLIND_SUBMISSION' and v_status_after = 'AI_AUTO_SETTLED_GRACE' then
      v_grace := v_grace + 1;
    elsif v_status_after = 'COMPLETED' then v_completed := v_completed + 1;
    elsif v_status_after = 'DISPUTED' then v_disputed := v_disputed + 1;
    elsif v_status_after = 'OVERTIME_REPLAY' or v_status_after = 'TIEBREAKER_DAMAGE' then v_advanced := v_advanced + 1;
    end if;
  end loop;
  return jsonb_build_object(
    'processed', v_processed, 'completed', v_completed, 'disputed', v_disputed,
    'advanced', v_advanced, 'grace', v_grace
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 8) Player alerts: add the AI auto-submission / dispute-window alert
-- ----------------------------------------------------------------------------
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
  elsif new.status = 'AI_AUTO_SETTLED_GRACE' then
    perform public._insert_player_alert(new, 'AI_AUTO_SUBMITTED', 'AI Auto-Submitted Score — Dispute Window Open',
      'Neither player submitted in the 10:00 blind window. The AI score is posted for 10:00. Dispute AI Score before the window ends or the match finalizes automatically.',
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

-- ----------------------------------------------------------------------------
-- 9) Privileges
-- ----------------------------------------------------------------------------
revoke all on function public.vision_open_blind_submission(uuid, text, text) from public, anon, authenticated;
grant execute on function public.vision_open_blind_submission(uuid, text, text) to service_role;
revoke all on function public.dispute_ai_score(uuid, text) from public, anon, authenticated;
grant execute on function public.dispute_ai_score(uuid, text) to authenticated, service_role;
revoke all on function public.dispute_blind_settlement(uuid, text) from public, anon, authenticated;
grant execute on function public.dispute_blind_settlement(uuid, text) to authenticated, service_role;
revoke all on function public._finalize_ai_auto_grace(uuid, timestamptz) from public, anon, authenticated;
revoke all on function public._evaluate_blind_primary(uuid, boolean, timestamptz) from public, anon, authenticated;
