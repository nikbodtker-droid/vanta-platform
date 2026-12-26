-- ============================================================================
-- VANTA Skill Arena — 20261225000005_blind_settlement_rpcs.sql
-- Part 3b of the AI referee pipeline: 3-way blind settlement, Tie-Breaker
-- state transitions, service-role Vision Worker RPCs, player RPCs, staff
-- resolution, RLS and the supabase_realtime publication for Module D.
--
-- Trusted thresholds: AI consensus >= 0.92 for 2-of-3; >= 0.95 for the
-- no-submission timeout (Rule 3). Blind window: 10 minutes.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Internal rule evaluation
-- ----------------------------------------------------------------------------

-- Resolve the primary scoreline once a trusted player-1 / player-2 result exists.
-- Ties never complete: sports -> OVERTIME_REPLAY, battle_damage -> TIEBREAKER_DAMAGE,
-- otherwise escalate to staff. Non-tied scores complete + pay/advance.
create or replace function public._resolve_primary_result(
  p_settlement_id uuid,
  p_trusted_1 numeric,
  p_trusted_2 numeric,
  p_rule text,
  p_liar_slot text,
  p_note text,
  p_now timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_winner text;
  v_deadline timestamptz;
  v_result jsonb;
begin
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_s.status <> 'BLIND_SUBMISSION' then
    return jsonb_build_object('settlement_id', v_s.id, 'status', v_s.status, 'idempotent', true);
  end if;

  if p_trusted_1 = p_trusted_2 then
    if v_s.tie_breaker_kind = 'sports' then
      update public.match_settlements
      set status = 'OVERTIME_REPLAY',
          round_no = round_no + 1,
          overtime_round = overtime_round + 1,
          blind_deadline = null,
          revealed_at = p_now,
          escrow_locked = true,
          winner_slot = null,
          resolution_rule = null,
          player_1_finalized = false,
          player_2_finalized = false,
          player_1_live = false,
          player_2_live = false,
          player_1_live_primary = null,
          player_2_live_primary = null,
          player_1_live_secondary = '{}'::jsonb,
          player_2_live_secondary = '{}'::jsonb,
          player_1_live_confidence = null,
          player_2_live_confidence = null,
          player_1_confidence = null,
          player_2_confidence = null,
          player_1_damage_confidence = null,
          player_2_damage_confidence = null,
          ai_confidence = null,
          ai_damage_confidence = null,
          ai_1_primary = null,
          ai_2_primary = null,
          ai_1_damage = null,
          ai_2_damage = null,
          armed_at = null,
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
            'last_round', jsonb_build_object(
              'round_no', round_no,
              'player_1_primary', p_trusted_1,
              'player_2_primary', p_trusted_2,
              'rule', p_rule,
              'liar_slot', p_liar_slot,
              'closed_at', p_now
            ),
            'replay_required', true
          )
      where id = v_s.id;

      perform public._settlement_event(
        v_s.id, 'overtime_replay_required', 'system',
        jsonb_build_object('round_no', v_s.round_no + 1, 'tied_score', p_trusted_1, 'rule', p_rule)
      );

      if p_rule = 'TWO_OF_THREE_AI' and p_liar_slot is not null then
        perform public._log_auto_resolved(v_s.id, p_liar_slot, p_rule, null, p_note);
      end if;

      return jsonb_build_object(
        'settlement_id', v_s.id, 'status', 'OVERTIME_REPLAY', 'round_no', v_s.round_no + 1,
        'overtime_round', v_s.overtime_round + 1, 'tied_score', p_trusted_1, 'escrow_locked', true
      );
    end if;

    if v_s.tie_breaker_kind = 'battle_damage' then
      v_deadline := p_now + interval '10 minutes';
      update public.match_settlements
      set status = 'TIEBREAKER_DAMAGE',
          blind_deadline = v_deadline,
          revealed_at = p_now,
          escrow_locked = true,
          winner_slot = null,
          resolution_rule = null,
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
            'damage_tiebreak', jsonb_build_object(
              'round_no', round_no,
              'player_1_primary', p_trusted_1,
              'player_2_primary', p_trusted_2,
              'rule', p_rule,
              'opened_at', p_now
            )
          )
      where id = v_s.id;

      perform public._settlement_event(
        v_s.id, 'tiebreaker_damage_required', 'system',
        jsonb_build_object('round_no', v_s.round_no, 'tied_primary', p_trusted_1, 'rule', p_rule, 'deadline', v_deadline)
      );

      if p_rule = 'TWO_OF_THREE_AI' and p_liar_slot is not null then
        perform public._log_auto_resolved(v_s.id, p_liar_slot, p_rule, null, p_note);
      end if;

      return jsonb_build_object(
        'settlement_id', v_s.id, 'status', 'TIEBREAKER_DAMAGE', 'blind_deadline', v_deadline,
        'tied_primary', p_trusted_1, 'escrow_locked', true
      );
    end if;

    -- No tie-breaker configured for this game: a tied result needs staff review.
    return public._escalate_blind_settlement(
      v_s.id, 'tied_score_no_tiebreaker',
      'Tied verified score with no configured tie-breaker; staff review is required.', null
    );
  end if;

  v_winner := case when p_trusted_1 > p_trusted_2 then 'player1' else 'player2' end;
  v_result := public._complete_blind_settlement(v_s.id, v_winner, p_rule, p_note, p_trusted_1, p_trusted_2);

  if p_rule = 'TWO_OF_THREE_AI' and p_liar_slot is not null then
    perform public._log_auto_resolved(v_s.id, p_liar_slot, p_rule, v_winner, p_note);
  end if;

  return v_result;
end;
$$;

-- Primary blind submission evaluation (Rule 1, Rule 2, Rule 3, Rule 4).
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
      return public._escalate_blind_settlement(
        v_s.id, 'ai_reading_missing',
        'Both players submitted but the AI scoreboard reading is missing; staff review is required.', null
      );
    end if;
    v_match1 := (v_1.claim_1::numeric = v_s.ai_1_primary and v_1.claim_2::numeric = v_s.ai_2_primary);
    v_match2 := (v_2.claim_1::numeric = v_s.ai_1_primary and v_2.claim_2::numeric = v_s.ai_2_primary);
    v_same := (v_1.claim_1 = v_2.claim_1 and v_1.claim_2 = v_2.claim_2);

    -- Rule 1: Player A == Player B == AI.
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

  -- Rule 3: 10-minute timeout.
  if not p_timeout then
    return jsonb_build_object('settlement_id', v_s.id, 'status', 'WAITING');
  end if;

  if v_1.id is null and v_2.id is null then
    if v_ai_known and v_conf >= 0.95 then
      return public._resolve_primary_result(
        v_s.id, v_s.ai_1_primary, v_s.ai_2_primary, 'TIMEOUT_AI_ONLY', null,
        '10-minute blind window expired with no submissions; settled from the AI reading at confidence >= 0.95.', p_now
      );
    end if;
    return public._escalate_blind_settlement(
      v_s.id, 'timeout_no_submissions',
      '10-minute blind window expired with no submissions and no AI reading at >= 0.95 confidence.', null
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

-- Damage tie-breaker evaluation: each player's blind Total Damage is checked
-- against their own AI damage reading; the higher verified damage wins.
create or replace function public._evaluate_blind_damage(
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
  v_winner text;
  v_result jsonb;
  v_note text;
  v_reason text;
begin
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    return jsonb_build_object('status', 'NOT_FOUND');
  end if;
  if v_s.status <> 'TIEBREAKER_DAMAGE' then
    return jsonb_build_object('settlement_id', v_s.id, 'status', v_s.status, 'skipped', true);
  end if;
  if p_timeout and (v_s.blind_deadline is null or v_s.blind_deadline > p_now) then
    return jsonb_build_object('settlement_id', v_s.id, 'status', 'WAITING', 'blind_deadline', v_s.blind_deadline);
  end if;

  select * into v_1 from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'damage' and b.player_slot = 'player1';
  select * into v_2 from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'damage' and b.player_slot = 'player2';

  if v_1.id is null and v_2.id is null and not p_timeout then
    return jsonb_build_object('settlement_id', v_s.id, 'status', 'WAITING');
  end if;

  v_ai_known := v_s.ai_1_damage is not null and v_s.ai_2_damage is not null;
  v_conf := coalesce(v_s.ai_damage_confidence, v_s.ai_confidence, 0);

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
      return public._escalate_blind_settlement(
        v_s.id, 'ai_reading_missing',
        'Both players submitted Total Damage but the AI damage reading is missing; staff review is required.', null
      );
    end if;
    v_match1 := (v_1.claim_damage::numeric = v_s.ai_1_damage);
    v_match2 := (v_2.claim_damage::numeric = v_s.ai_2_damage);

    if v_match1 and v_match2 then
      if v_s.ai_1_damage = v_s.ai_2_damage then
        return public._escalate_blind_settlement(
          v_s.id, 'damage_tie', 'Verified Total Damage is tied; staff review is required to break the tie.', null
        );
      end if;
      v_winner := case when v_s.ai_1_damage > v_s.ai_2_damage then 'player1' else 'player2' end;
      return public._complete_blind_settlement(
        v_s.id, v_winner, 'THREE_WAY_MATCH',
        'All three sources agree on Total Match Damage; higher verified damage wins.', null, null
      );
    end if;

    if v_match1 <> v_match2 then
      if v_conf >= 0.92 then
        if v_s.ai_1_damage = v_s.ai_2_damage then
          return public._escalate_blind_settlement(
            v_s.id, 'damage_tie', 'Verified Total Damage is tied; staff review is required to break the tie.', null
          );
        end if;
        v_winner := case when v_s.ai_1_damage > v_s.ai_2_damage then 'player1' else 'player2' end;
        v_note := case when v_match1
          then 'Player 1 matched the verified AI Total Damage; Player 2 submitted a different damage value.'
          else 'Player 2 matched the verified AI Total Damage; Player 1 submitted a different damage value.' end;
        v_result := public._complete_blind_settlement(v_s.id, v_winner, 'TWO_OF_THREE_AI', v_note, null, null);
        perform public._log_auto_resolved(
          v_s.id, case when v_match1 then 'player2' else 'player1' end, 'TWO_OF_THREE_AI', v_winner, v_note
        );
        return v_result;
      end if;
      return public._escalate_blind_settlement(
        v_s.id, 'ai_confidence_low',
        'Damage submissions disagree and AI damage confidence ' || v_conf::text || ' is below 0.92.', null
      );
    end if;

    return public._escalate_blind_settlement(
      v_s.id, case when v_conf < 0.92 then 'ai_confidence_low' else 'damage_submissions_disagree_ai_inconclusive' end,
      'Blind Total Damage entries disagree with the AI damage reading (confidence ' || v_conf::text || ').', null
    );
  end if;

  if not p_timeout then
    return jsonb_build_object('settlement_id', v_s.id, 'status', 'WAITING');
  end if;

  v_reason := case when not v_ai_known then 'ai_reading_missing'
    when v_conf < 0.92 then 'ai_confidence_low'
    else 'timeout_damage_unverified' end;

  if v_1.id is null and v_2.id is null then
    if v_ai_known and v_conf >= 0.95 then
      if v_s.ai_1_damage = v_s.ai_2_damage then
        return public._escalate_blind_settlement(
          v_s.id, 'damage_tie', 'Verified Total Damage is tied; staff review is required to break the tie.', null
        );
      end if;
      v_winner := case when v_s.ai_1_damage > v_s.ai_2_damage then 'player1' else 'player2' end;
      return public._complete_blind_settlement(
        v_s.id, v_winner, 'TIMEOUT_AI_ONLY',
        '10-minute damage window expired with no submissions; settled from AI Total Damage at confidence >= 0.95.', null, null
      );
    end if;
    return public._escalate_blind_settlement(
      v_s.id, case when v_ai_known and v_conf >= 0.92 then 'timeout_no_damage_submissions' else v_reason end,
      '10-minute damage window expired with no submissions and no AI damage reading at >= 0.95 confidence.', null
    );
  end if;

  if v_1.id is not null then
    if v_ai_known and v_conf >= 0.92 and v_1.claim_damage::numeric = v_s.ai_1_damage then
      if v_s.ai_1_damage = v_s.ai_2_damage then
        return public._escalate_blind_settlement(
          v_s.id, 'damage_tie', 'Verified Total Damage is tied; staff review is required to break the tie.', null
        );
      end if;
      v_winner := case when v_s.ai_1_damage > v_s.ai_2_damage then 'player1' else 'player2' end;
      return public._complete_blind_settlement(
        v_s.id, v_winner, 'TIMEOUT_ONE_SUBMITTER',
        'Only Player 1 submitted Total Damage before the 10-minute deadline and matched the AI reading.', null, null
      );
    end if;
    return public._escalate_blind_settlement(
      v_s.id, case when not v_ai_known then 'ai_reading_missing' when v_conf < 0.92 then 'ai_confidence_low' else 'timeout_one_submitter_unverified' end,
      '10-minute damage window expired with only Player 1 submitting; the entry did not match a >= 0.92 AI damage reading.', null
    );
  end if;

  if v_ai_known and v_conf >= 0.92 and v_2.claim_damage::numeric = v_s.ai_2_damage then
    if v_s.ai_1_damage = v_s.ai_2_damage then
      return public._escalate_blind_settlement(
        v_s.id, 'damage_tie', 'Verified Total Damage is tied; staff review is required to break the tie.', null
      );
    end if;
    v_winner := case when v_s.ai_1_damage > v_s.ai_2_damage then 'player1' else 'player2' end;
    return public._complete_blind_settlement(
      v_s.id, v_winner, 'TIMEOUT_ONE_SUBMITTER',
      'Only Player 2 submitted Total Damage before the 10-minute deadline and matched the AI reading.', null, null
    );
  end if;
  return public._escalate_blind_settlement(
    v_s.id, case when not v_ai_known then 'ai_reading_missing' when v_conf < 0.92 then 'ai_confidence_low' else 'timeout_one_submitter_unverified' end,
    '10-minute damage window expired with only Player 2 submitting; the entry did not match a >= 0.92 AI damage reading.', null
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 2) Vision Worker (service_role) RPCs
-- ----------------------------------------------------------------------------

-- Open (or re-open) the settlement row for a H2H or bracket tournament match.
create or replace function public.vision_open_settlement(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_mtype text;
  v_h2h uuid;
  v_tid text;
  v_tmid text;
  v_scope text;
  v_id uuid;
  v_match public.matches;
  v_t public.tournaments;
  v_bm jsonb;
  v_game text;
  v_p1 uuid;
  v_p2 uuid;
  v_g1 text;
  v_g2 text;
  v_t1 text;
  v_t2 text;
  v_out jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN: vision_open_settlement requires service_role';
  end if;
  v_mtype := upper(coalesce(nullif(p_payload ->> 'match_type', ''), 'H2H'));
  if v_mtype not in ('H2H', 'TOURNAMENT') then
    raise exception 'INVALID_MATCH_TYPE';
  end if;

  if v_mtype = 'H2H' then
    v_h2h := nullif(p_payload ->> 'h2h_match_id', '')::uuid;
    if v_h2h is null then
      raise exception 'H2H_MATCH_REQUIRED';
    end if;
    select * into v_match from public.matches where id = v_h2h;
    if not found then
      raise exception 'H2H_MATCH_NOT_FOUND';
    end if;
    v_scope := 'h2h:' || v_h2h::text;
    v_game := coalesce(nullif(p_payload ->> 'game_id', ''), v_match.game_id);
    if nullif(p_payload ->> 'game_id', '') is not null and p_payload ->> 'game_id' <> v_match.game_id then
      raise exception 'GAME_MISMATCH: session game % does not match H2H match game %', p_payload ->> 'game_id', v_match.game_id;
    end if;
    v_p1 := v_match.player_a;
    v_p2 := v_match.player_b;
    v_g1 := coalesce(nullif(p_payload ->> 'player_1_gamertag', ''), (select username from public.profiles where id = v_p1));
    v_g2 := coalesce(nullif(p_payload ->> 'player_2_gamertag', ''), (select username from public.profiles where id = v_p2));
  else
    v_tid := nullif(p_payload ->> 'tournament_id', '');
    v_tmid := nullif(p_payload ->> 'tournament_match_id', '');
    if v_tid is null or v_tmid is null then
      raise exception 'TOURNAMENT_MATCH_REQUIRED';
    end if;
    select * into v_t from public.tournaments where id = v_tid;
    if not found then
      raise exception 'TOURNAMENT_NOT_FOUND';
    end if;
    v_scope := 'tour:' || v_tid || ':' || v_tmid;
    v_game := coalesce(nullif(p_payload ->> 'game_id', ''), v_t.game_id);
    select b into v_bm from jsonb_array_elements(coalesce(v_t.bracket, '[]'::jsonb)) b
    where b ->> 'id' = v_tmid limit 1;
    v_g1 := coalesce(nullif(p_payload ->> 'player_1_gamertag', ''), v_bm ->> 'playerA');
    v_g2 := coalesce(nullif(p_payload ->> 'player_2_gamertag', ''), v_bm ->> 'playerB');
    v_p1 := nullif(p_payload ->> 'player_1_id', '')::uuid;
    if v_p1 is null and v_g1 is not null and upper(v_g1) not in ('TBD', 'BYE') then
      select id into v_p1 from public.profiles where lower(username) = lower(v_g1) limit 1;
    end if;
    v_p2 := nullif(p_payload ->> 'player_2_id', '')::uuid;
    if v_p2 is null and v_g2 is not null and upper(v_g2) not in ('TBD', 'BYE') then
      select id into v_p2 from public.profiles where lower(username) = lower(v_g2) limit 1;
    end if;
    if v_p1 is not null and v_p2 is not null and v_p1 = v_p2 then
      v_p2 := null;
    end if;
  end if;

  if nullif(p_payload ->> 'twitch_login_1', '') is not null then
    v_t1 := lower(p_payload ->> 'twitch_login_1');
  end if;
  if nullif(p_payload ->> 'twitch_login_2', '') is not null then
    v_t2 := lower(p_payload ->> 'twitch_login_2');
  end if;

  insert into public.match_settlements as ms (
    scope_key, match_type, h2h_match_id, tournament_id, tournament_match_id, game_id,
    primary_metric, primary_label, secondary_label, tie_breaker_kind,
    player_1_id, player_2_id, player_1_gamertag, player_2_gamertag, twitch_login_1, twitch_login_2,
    status, metadata
  ) values (
    v_scope, v_mtype, v_h2h, case when v_mtype = 'TOURNAMENT' then v_tid end, v_tmid, v_game,
    coalesce(nullif(p_payload ->> 'primary_metric', ''), 'kills'),
    coalesce(nullif(p_payload ->> 'primary_label', ''), 'KILLS'),
    nullif(p_payload ->> 'secondary_label', ''),
    coalesce(nullif(p_payload ->> 'tie_breaker_kind', ''), 'none'),
    v_p1, v_p2, v_g1, v_g2, v_t1, v_t2, 'PRE_MATCH', coalesce(p_payload -> 'metadata', '{}'::jsonb)
  )
  on conflict (scope_key) do update set
    game_id = excluded.game_id,
    primary_metric = excluded.primary_metric,
    primary_label = excluded.primary_label,
    secondary_label = coalesce(excluded.secondary_label, ms.secondary_label),
    tie_breaker_kind = excluded.tie_breaker_kind,
    player_1_id = coalesce(excluded.player_1_id, ms.player_1_id),
    player_2_id = coalesce(excluded.player_2_id, ms.player_2_id),
    player_1_gamertag = coalesce(excluded.player_1_gamertag, ms.player_1_gamertag),
    player_2_gamertag = coalesce(excluded.player_2_gamertag, ms.player_2_gamertag),
    twitch_login_1 = coalesce(excluded.twitch_login_1, ms.twitch_login_1),
    twitch_login_2 = coalesce(excluded.twitch_login_2, ms.twitch_login_2),
    metadata = ms.metadata || excluded.metadata
  returning ms.id into v_id;

  perform public._settlement_event(
    v_id, 'opened', coalesce(p_payload ->> 'player_slot', 'system'),
    jsonb_build_object('match_type', v_mtype, 'game_id', v_game, 'round_no', (select round_no from public.match_settlements where id = v_id))
  );

  select jsonb_build_object(
    'settlement_id', s.id, 'scope_key', s.scope_key, 'match_type', s.match_type, 'status', s.status,
    'game_id', s.game_id, 'round_no', s.round_no, 'overtime_round', s.overtime_round,
    'tie_breaker_kind', s.tie_breaker_kind, 'primary_metric', s.primary_metric, 'primary_label', s.primary_label,
    'player_1_gamertag', s.player_1_gamertag, 'player_2_gamertag', s.player_2_gamertag,
    'player_1_id', s.player_1_id, 'player_2_id', s.player_2_id, 'blind_deadline', s.blind_deadline
  ) into v_out
  from public.match_settlements s where s.id = v_id;
  return v_out;
end;
$$;

-- Live stat sync from the Vision Worker (feeds the Module D /watch projection).
create or replace function public.vision_sync_watch_live(
  p_settlement_id uuid,
  p_player_slot text,
  p_primary numeric default null,
  p_secondary jsonb default '{}'::jsonb,
  p_confidence numeric default null,
  p_latency numeric default 0,
  p_is_live boolean default true
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_conf numeric;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN: vision_sync_watch_live requires service_role';
  end if;
  if p_player_slot not in ('player1', 'player2') then
    raise exception 'INVALID_PLAYER_SLOT';
  end if;
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_s.status in ('BLIND_SUBMISSION', 'TIEBREAKER_DAMAGE', 'COMPLETED', 'DISPUTED') then
    return jsonb_build_object('settlement_id', v_s.id, 'status', v_s.status, 'ignored', true);
  end if;

  v_conf := case when p_confidence is null then null else least(greatest(p_confidence, 0), 1) end;

  if p_player_slot = 'player1' then
    update public.match_settlements
    set player_1_live = coalesce(p_is_live, true),
        player_1_live_primary = p_primary,
        player_1_live_secondary = coalesce(p_secondary, '{}'::jsonb),
        player_1_live_confidence = v_conf,
        sync_latency_sec = greatest(coalesce(p_latency, 0), 0)
    where id = v_s.id;
  else
    update public.match_settlements
    set player_2_live = coalesce(p_is_live, true),
        player_2_live_primary = p_primary,
        player_2_live_secondary = coalesce(p_secondary, '{}'::jsonb),
        player_2_live_confidence = v_conf,
        sync_latency_sec = greatest(coalesce(p_latency, 0), 0)
    where id = v_s.id;
  end if;

  if v_s.status = 'PRE_MATCH' and coalesce(p_is_live, true) then
    update public.match_settlements set status = 'LIVE' where id = v_s.id and status = 'PRE_MATCH';
    perform public._settlement_event(v_s.id, 'live', p_player_slot, jsonb_build_object('primary', p_primary, 'latency', p_latency));
  end if;

  select s.* into v_s from public.match_settlements s where s.id = p_settlement_id;
  return jsonb_build_object('settlement_id', v_s.id, 'status', v_s.status, 'sync_latency_sec', v_s.sync_latency_sec);
end;
$$;

-- Finalize one player's AI reading. When both are final, open the 10-minute
-- blind submission window (BLIND_SUBMISSION) for the current round.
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
  if v_s.status in ('BLIND_SUBMISSION', 'TIEBREAKER_DAMAGE', 'COMPLETED', 'DISPUTED') then
    return jsonb_build_object(
      'settlement_id', v_s.id, 'status', v_s.status, 'ignored', true,
      'player_1_finalized', v_s.player_1_finalized, 'player_2_finalized', v_s.player_2_finalized
    );
  end if;
  if v_s.status not in ('PRE_MATCH', 'LIVE', 'OVERTIME_REPLAY') then
    raise exception 'INVALID_STATE: cannot finalize a reading while settlement is %', v_s.status;
  end if;

  v_conf := case when p_confidence is null then null else least(greatest(p_confidence, 0), 1) end;
  v_dconf := case when p_damage_confidence is null then v_conf else least(greatest(p_damage_confidence, 0), 1) end;

  if p_player_slot = 'player1' then
    update public.match_settlements
    set status = case when status = 'PRE_MATCH' then 'LIVE' else status end,
        ai_1_primary = coalesce(p_primary, ai_1_primary),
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
    set status = case when status = 'PRE_MATCH' then 'LIVE' else status end,
        ai_2_primary = coalesce(p_primary, ai_2_primary),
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

  if v_s.player_1_finalized and v_s.player_2_finalized then
    v_conf := least(coalesce(v_s.player_1_confidence, 0), coalesce(v_s.player_2_confidence, 0));
    v_dconf := least(
      coalesce(v_s.player_1_damage_confidence, v_s.player_1_confidence, 0),
      coalesce(v_s.player_2_damage_confidence, v_s.player_2_confidence, 0)
    );
    v_deadline := now() + interval '10 minutes';
    update public.match_settlements
    set ai_confidence = v_conf,
        ai_damage_confidence = case when ai_1_damage is not null and ai_2_damage is not null then v_dconf else ai_damage_confidence end,
        status = 'BLIND_SUBMISSION',
        blind_deadline = v_deadline,
        revealed_at = null,
        escrow_locked = true,
        metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('blind_opened_at', now())
    where id = v_s.id;
    perform public._settlement_event(
      v_s.id, 'blind_submission_open', 'system',
      jsonb_build_object('round_no', v_s.round_no, 'deadline', v_deadline, 'ai_confidence', v_conf)
    );
    select * into v_s from public.match_settlements where id = p_settlement_id;
  end if;

  return jsonb_build_object(
    'settlement_id', v_s.id, 'status', v_s.status, 'round_no', v_s.round_no,
    'player_1_finalized', v_s.player_1_finalized, 'player_2_finalized', v_s.player_2_finalized,
    'ai_confidence', v_s.ai_confidence, 'blind_deadline', v_s.blind_deadline
  );
end;
$$;

-- Mark a sports OVERTIME_REPLAY settlement as re-armed (AI Twitch Watcher +
-- Stream Markers are listening for the replay game).
create or replace function public.vision_mark_replay_armed(
  p_settlement_id uuid,
  p_note text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN: vision_mark_replay_armed requires service_role';
  end if;
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_s.status not in ('OVERTIME_REPLAY') then
    return jsonb_build_object('settlement_id', v_s.id, 'status', v_s.status, 'ignored', true);
  end if;
  update public.match_settlements
  set armed_at = now(), replay_note = coalesce(p_note, replay_note)
  where id = v_s.id;
  perform public._settlement_event(v_s.id, 'replay_armed', 'system', jsonb_build_object('note', p_note, 'round_no', v_s.round_no));
  return jsonb_build_object(
    'settlement_id', v_s.id, 'status', 'OVERTIME_REPLAY', 'round_no', v_s.round_no,
    'overtime_round', v_s.overtime_round, 'armed_at', now()
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 3) Player RPCs (blind submission, damage tie-breaker, dispute, own view)
-- ----------------------------------------------------------------------------

create or replace function public.submit_blind_score(
  p_settlement_id uuid,
  p_my_score integer,
  p_opp_score integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_s public.match_settlements;
  v_slot text;
  v_c1 integer;
  v_c2 integer;
  v_other uuid;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if p_my_score is null or p_opp_score is null or p_my_score < 0 or p_opp_score < 0
     or p_my_score > 99999 or p_opp_score > 99999 then
    raise exception 'INVALID_SCORE: scores must be whole numbers between 0 and 99999';
  end if;
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_uid <> coalesce(v_s.player_1_id, '00000000-0000-0000-0000-000000000000'::uuid)
     and v_uid <> coalesce(v_s.player_2_id, '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'NOT_PARTICIPANT: only the two players can submit a blind score';
  end if;

  if v_s.status = 'BLIND_SUBMISSION' and v_s.blind_deadline is not null and v_s.blind_deadline <= now() then
    perform public._evaluate_blind_primary(v_s.id, true, now());
    select * into v_s from public.match_settlements where id = p_settlement_id;
  end if;
  if v_s.status <> 'BLIND_SUBMISSION' then
    if v_s.status in ('COMPLETED', 'DISPUTED', 'OVERTIME_REPLAY', 'TIEBREAKER_DAMAGE') then
      raise exception 'BLIND_WINDOW_CLOSED: the blind submission window is closed (status %)', v_s.status;
    end if;
    raise exception 'INVALID_STATE: blind submissions are not open (status %)', v_s.status;
  end if;

  v_slot := case when v_uid = v_s.player_1_id then 'player1' else 'player2' end;
  v_other := case when v_slot = 'player1' then v_s.player_2_id else v_s.player_1_id end;
  if v_slot = 'player1' then
    v_c1 := p_my_score;
    v_c2 := p_opp_score;
  else
    v_c1 := p_opp_score;
    v_c2 := p_my_score;
  end if;

  insert into public.blind_submissions as b (
    settlement_id, round_no, phase, player_slot, player_id, claim_1, claim_2, submitted_at
  ) values (
    v_s.id, v_s.round_no, 'primary', v_slot, v_uid, v_c1, v_c2, now()
  )
  on conflict (settlement_id, round_no, phase, player_slot) do update set
    player_id = excluded.player_id,
    claim_1 = excluded.claim_1,
    claim_2 = excluded.claim_2,
    submitted_at = now();

  perform public._settlement_event(
    v_s.id, 'primary_submitted', v_slot,
    jsonb_build_object('round_no', v_s.round_no, 'player_slot', v_slot)
  );

  if exists (
    select 1 from public.blind_submissions b
    where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary' and b.player_slot = 'player1'
  ) and exists (
    select 1 from public.blind_submissions b
    where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary' and b.player_slot = 'player2'
  ) then
    perform public._evaluate_blind_primary(v_s.id, false, now());
  end if;

  return public.get_my_blind_settlement(p_settlement_id => p_settlement_id);
end;
$$;

create or replace function public.submit_blind_damage(
  p_settlement_id uuid,
  p_damage integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_s public.match_settlements;
  v_slot text;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if p_damage is null or p_damage < 0 or p_damage > 1000000 then
    raise exception 'INVALID_DAMAGE: Total Match Damage must be a whole number between 0 and 1000000';
  end if;
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_uid <> coalesce(v_s.player_1_id, '00000000-0000-0000-0000-000000000000'::uuid)
     and v_uid <> coalesce(v_s.player_2_id, '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'NOT_PARTICIPANT: only the two players can submit a blind damage entry';
  end if;

  if v_s.status = 'TIEBREAKER_DAMAGE' and v_s.blind_deadline is not null and v_s.blind_deadline <= now() then
    perform public._evaluate_blind_damage(v_s.id, true, now());
    select * into v_s from public.match_settlements where id = p_settlement_id;
  end if;
  if v_s.status <> 'TIEBREAKER_DAMAGE' then
    if v_s.status = 'COMPLETED' then
      raise exception 'BLIND_WINDOW_CLOSED: the damage tie-breaker window is closed (status %)', v_s.status;
    end if;
    raise exception 'INVALID_STATE: the damage tie-breaker is not open (status %)', v_s.status;
  end if;

  v_slot := case when v_uid = v_s.player_1_id then 'player1' else 'player2' end;

  insert into public.blind_submissions as b (
    settlement_id, round_no, phase, player_slot, player_id, claim_damage, submitted_at
  ) values (
    v_s.id, v_s.round_no, 'damage', v_slot, v_uid, p_damage, now()
  )
  on conflict (settlement_id, round_no, phase, player_slot) do update set
    player_id = excluded.player_id,
    claim_damage = excluded.claim_damage,
    submitted_at = now();

  perform public._settlement_event(
    v_s.id, 'damage_submitted', v_slot,
    jsonb_build_object('round_no', v_s.round_no, 'player_slot', v_slot)
  );

  if exists (
    select 1 from public.blind_submissions b
    where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'damage' and b.player_slot = 'player1'
  ) and exists (
    select 1 from public.blind_submissions b
    where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'damage' and b.player_slot = 'player2'
  ) then
    perform public._evaluate_blind_damage(v_s.id, false, now());
  end if;

  return public.get_my_blind_settlement(p_settlement_id => p_settlement_id);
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
  if v_s.status not in ('BLIND_SUBMISSION', 'TIEBREAKER_DAMAGE', 'OVERTIME_REPLAY') then
    raise exception 'INVALID_STATE: this match cannot be disputed while %', v_s.status;
  end if;
  return public._escalate_blind_settlement(v_s.id, 'player_dispute', v_reason, v_uid);
end;
$$;

-- Player-scoped view of the settlement. Hides the opponent's submission and
-- the AI reading until both players submitted or the 10-minute timer expired.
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

  -- Lazy timeout enforcement (Rule 3) so a late reader always sees the settled state.
  if v_role = 'service_role' then
    if v_s.status = 'BLIND_SUBMISSION' and v_s.blind_deadline is not null and v_s.blind_deadline <= v_now then
      perform public._evaluate_blind_primary(v_s.id, true, v_now);
      select s.* into v_s from public.match_settlements s where s.id = v_s.id;
    elsif v_s.status = 'TIEBREAKER_DAMAGE' and v_s.blind_deadline is not null and v_s.blind_deadline <= v_now then
      perform public._evaluate_blind_damage(v_s.id, true, v_now);
      select s.* into v_s from public.match_settlements s where s.id = v_s.id;
    end if;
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
    or v_s.status in ('OVERTIME_REPLAY', 'TIEBREAKER_DAMAGE', 'COMPLETED');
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
    'server_now', v_now,
    'my_slot', v_my_slot,
    'my_primary_submission', v_my_primary,
    'opponent_primary_submission', v_opp_primary,
    'opponent_submitted', v_opp_pub.id is not null,
    'my_damage_submission', v_my_damage,
    'opponent_damage_submission', v_opp_damage,
    'opponent_damage_submitted', v_opp_dmg.id is not null,
    'ai_reading', v_ai_reading,
    'winner_slot', case when v_s.status = 'COMPLETED' then v_s.winner_slot else null end,
    'resolution_rule', case when v_s.status in ('COMPLETED', 'DISPUTED') then v_s.resolution_rule else null end,
    'dispute_case_id', case when v_s.status = 'DISPUTED' then v_s.dispute_case_id else null end,
    'can_submit_primary', v_s.status = 'BLIND_SUBMISSION' and (v_s.blind_deadline is null or v_s.blind_deadline > v_now),
    'can_submit_damage', v_s.status = 'TIEBREAKER_DAMAGE' and (v_s.blind_deadline is null or v_s.blind_deadline > v_now),
    'can_dispute', v_s.status in ('BLIND_SUBMISSION', 'TIEBREAKER_DAMAGE', 'OVERTIME_REPLAY') and v_role <> 'service_role',
    'replay_armed', v_s.armed_at is not null,
    'armed_at', v_s.armed_at,
    'previous_round', case when v_s.status in ('OVERTIME_REPLAY', 'BLIND_SUBMISSION', 'TIEBREAKER_DAMAGE', 'COMPLETED', 'DISPUTED')
      then coalesce(v_s.metadata -> 'last_round', v_s.metadata -> 'damage_tiebreak') else null end,
    'my_player_id', case when v_my_slot = 'player1' then v_s.player_1_id else v_s.player_2_id end
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 4) Timeout sweeper + staff resolution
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
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN: expire_blind_settlements requires service_role';
  end if;
  for r in
    select s.id, s.status from public.match_settlements s
    where s.status in ('BLIND_SUBMISSION', 'TIEBREAKER_DAMAGE')
      and s.blind_deadline is not null and s.blind_deadline <= now()
    order by s.blind_deadline
    for update skip locked
  loop
    v_status_before := r.status;
    if r.status = 'BLIND_SUBMISSION' then
      perform public._evaluate_blind_primary(r.id, true, now());
    else
      perform public._evaluate_blind_damage(r.id, true, now());
    end if;
    select s.status into v_status_after from public.match_settlements s where s.id = r.id;
    v_processed := v_processed + 1;
    if v_status_after = 'COMPLETED' then v_completed := v_completed + 1;
    elsif v_status_after = 'DISPUTED' then v_disputed := v_disputed + 1;
    elsif v_status_after = 'OVERTIME_REPLAY' or v_status_after = 'TIEBREAKER_DAMAGE' then v_advanced := v_advanced + 1;
    end if;
  end loop;
  return jsonb_build_object(
    'processed', v_processed, 'completed', v_completed, 'disputed', v_disputed, 'advanced', v_advanced
  );
end;
$$;

create or replace function public.staff_resolve_blind_settlement(
  p_settlement_id uuid,
  p_winner_slot text,
  p_reason text default 'Resolved by staff'
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_reason text;
  v_result jsonb;
  v_case_resolution text;
  v_legacy_resolution public.dispute_resolution;
  v_actor uuid := auth.uid();
begin
  if coalesce(auth.role(), '') <> 'service_role' and not public.has_permission('disputes.resolve') then
    raise exception 'FORBIDDEN: staff disputes.resolve permission or service_role required';
  end if;
  if p_winner_slot not in ('player1', 'player2') then
    raise exception 'INVALID_WINNER_SLOT: winner must be player1 or player2';
  end if;
  v_reason := left(coalesce(nullif(btrim(p_reason), ''), 'Resolved by staff'), 500);
  if char_length(v_reason) < 3 then
    v_reason := 'Resolved by staff';
  end if;

  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_s.status <> 'DISPUTED' then
    raise exception 'INVALID_STATE: only DISPUTED settlements can be staff-resolved (status %)', v_s.status;
  end if;

  v_result := public._complete_blind_settlement(v_s.id, p_winner_slot, 'STAFF', v_reason, null, null);
  v_case_resolution := case when p_winner_slot = 'player1' then 'award_player_a' else 'award_player_b' end;
  v_legacy_resolution := case when p_winner_slot = 'player1' then 'award_a' else 'award_b' end;

  if v_s.dispute_case_id is not null then
    update public.dispute_cases
    set status = 'resolved', resolution = v_case_resolution, resolution_note = v_reason,
        resolved_at = now(), resolved_by = v_actor
    where id = v_s.dispute_case_id and status in ('open', 'under_review', 'escalated');
  end if;

  if v_s.legacy_dispute_id is not null then
    update public.disputes
    set status = 'resolved', resolution = v_legacy_resolution, resolution_note = v_reason,
        resolved_at = now(), resolved_by = coalesce(v_actor, resolved_by)
    where id = v_s.legacy_dispute_id and status in ('open', 'escalated');
  end if;

  perform public._settlement_event(v_s.id, 'staff_resolved', coalesce(v_actor::text, 'service_role'),
    jsonb_build_object('winner_slot', p_winner_slot, 'reason', v_reason));
  return v_result;
end;
$$;

-- ----------------------------------------------------------------------------
-- 5) Sync the new settlement when staff resolve through the existing
--    resolve_dispute admin flow (legacy disputes row -> settlement).
-- ----------------------------------------------------------------------------
create or replace function public._trg_disputes_sync_blind_settlement()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_winner text;
  v_case_resolution text;
begin
  if new.status not in ('resolved', 'voided') then
    return new;
  end if;
  if new.status is not distinct from old.status then
    return new;
  end if;

  select s.* into v_s from public.match_settlements s
  where s.status = 'DISPUTED'
    and (s.legacy_dispute_id = new.id
      or (s.h2h_match_id is not null and s.h2h_match_id = new.match_id)
      or (s.tournament_match_id is not null and s.tournament_id = new.tournament_id and s.tournament_match_id = new.bracket_match_id))
  order by s.created_at desc limit 1
  for update;
  if v_s.id is null then
    return new;
  end if;

  if new.status = 'voided' or new.resolution = 'void_refund' or new.resolution is null then
    update public.match_settlements
    set status = 'COMPLETED', winner_slot = null, resolution_rule = 'VOID', finalized_at = now(),
        revealed_at = now(), escrow_locked = false, blind_deadline = null
    where id = v_s.id;
    if v_s.dispute_case_id is not null then
      update public.dispute_cases
      set status = 'voided', resolution = 'void', resolution_note = coalesce(new.resolution_note, 'Voided by staff'),
          resolved_at = coalesce(new.resolved_at, now()), resolved_by = new.resolved_by
      where id = v_s.dispute_case_id and status in ('open', 'under_review', 'escalated');
    end if;
    perform public._settlement_event(v_s.id, 'staff_voided', coalesce(new.resolved_by::text, 'staff'),
      jsonb_build_object('legacy_dispute_id', new.id, 'note', new.resolution_note));
    return new;
  end if;

  if new.resolution = 'award_a' then
    v_winner := 'player1';
  elsif new.resolution = 'award_b' then
    v_winner := 'player2';
  else
    return new;
  end if;

  perform public._complete_blind_settlement(v_s.id, v_winner, 'STAFF', coalesce(new.resolution_note, 'Resolved by staff'), null, null);
  v_case_resolution := case when v_winner = 'player1' then 'award_player_a' else 'award_player_b' end;
  if v_s.dispute_case_id is not null then
    update public.dispute_cases
    set status = 'resolved', resolution = v_case_resolution,
        resolution_note = coalesce(new.resolution_note, 'Resolved by staff'),
        resolved_at = coalesce(new.resolved_at, now()), resolved_by = new.resolved_by
    where id = v_s.dispute_case_id and status in ('open', 'under_review', 'escalated');
  end if;
  return new;
end;
$$;

drop trigger if exists disputes_sync_blind_settlement on public.disputes;
create trigger disputes_sync_blind_settlement
  after update of status, resolution on public.disputes
  for each row execute function public._trg_disputes_sync_blind_settlement();

-- ----------------------------------------------------------------------------
-- 5b) Immediate Rule 4 escalation on stream.offline / INTERRUPTED_REVIEW
-- A Twitch stream.offline disconnect (stream_interrupted anti-cheat signal or an
-- INTERRUPTED_REVIEW integrity state) freezes the active settlement at once:
-- escrow locked, bracket paused, case pushed to the Active Queue.
-- ----------------------------------------------------------------------------
create or replace function public._trg_disconnect_escalate_settlement()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rec record;
  v_id uuid;
  v_h2h uuid;
  v_tid text;
  v_tmid text;
begin
  if tg_table_name = 'anti_cheat_signals' then
    if coalesce(new.signal_type, '') <> 'stream_interrupted' then
      return new;
    end if;
  elsif tg_table_name = 'match_integrity_states' then
    if coalesce(new.review_state, '') <> 'INTERRUPTED_REVIEW' then
      return new;
    end if;
    if tg_op = 'UPDATE' and coalesce(old.review_state, '') = 'INTERRUPTED_REVIEW' then
      return new;
    end if;
  else
    return new;
  end if;

  v_h2h := new.h2h_match_id;
  v_tid := new.tournament_id;
  v_tmid := new.tournament_match_id;
  if v_h2h is null and (v_tid is null or v_tmid is null) then
    return new;
  end if;

  for v_rec in
    select s.id as sid
    from public.match_settlements s
    where s.status not in ('COMPLETED', 'DISPUTED')
      and (
        (v_h2h is not null and s.h2h_match_id = v_h2h)
        or (v_tid is not null and v_tmid is not null and s.tournament_id = v_tid and s.tournament_match_id = v_tmid)
      )
  loop
    v_id := v_rec.sid;
    begin
      perform public._escalate_blind_settlement(
        v_id,
        'stream_disconnect',
        'Twitch stream.offline disconnect detected — match frozen for staff review.',
        null
      );
    exception when others then
      raise warning 'disconnect escalation failed for settlement %: %', v_id, sqlerrm;
    end;
  end loop;
  return new;
end;
$$;

drop trigger if exists anti_cheat_signals_escalate_blind_settlement on public.anti_cheat_signals;
create trigger anti_cheat_signals_escalate_blind_settlement
  after insert on public.anti_cheat_signals
  for each row execute function public._trg_disconnect_escalate_settlement();

drop trigger if exists match_integrity_states_escalate_blind_settlement on public.match_integrity_states;
create trigger match_integrity_states_escalate_blind_settlement
  after insert or update of review_state on public.match_integrity_states
  for each row execute function public._trg_disconnect_escalate_settlement();

-- ----------------------------------------------------------------------------
-- 6) RLS, grants and Realtime publication
-- ----------------------------------------------------------------------------

alter table public.match_settlements enable row level security;
alter table public.blind_submissions enable row level security;
alter table public.match_settlement_events enable row level security;
alter table public.watch_match_states enable row level security;

-- match_settlements: staff read only (contains AI readings + hidden state).
revoke all on public.match_settlements from anon, authenticated;
grant select on public.match_settlements to authenticated;
grant all on public.match_settlements to service_role;
drop policy if exists match_settlements_staff_read on public.match_settlements;
create policy match_settlements_staff_read on public.match_settlements
  for select to authenticated using (public.has_permission('disputes.view'));

-- blind_submissions: a player can read ONLY their own row; staff can read all.
revoke all on public.blind_submissions from anon, authenticated;
grant select on public.blind_submissions to authenticated;
grant all on public.blind_submissions to service_role;
drop policy if exists blind_submissions_own_read on public.blind_submissions;
create policy blind_submissions_own_read on public.blind_submissions
  for select to authenticated using (player_id = auth.uid());
drop policy if exists blind_submissions_staff_read on public.blind_submissions;
create policy blind_submissions_staff_read on public.blind_submissions
  for select to authenticated using (public.has_permission('disputes.view'));

-- match_settlement_events: staff read only.
revoke all on public.match_settlement_events from anon, authenticated;
grant select on public.match_settlement_events to authenticated;
grant all on public.match_settlement_events to service_role;
drop policy if exists match_settlement_events_staff_read on public.match_settlement_events;
create policy match_settlement_events_staff_read on public.match_settlement_events
  for select to authenticated using (public.has_permission('disputes.view'));

-- watch_match_states: public read-only projection for /watch (masked rows carry no numbers).
revoke all on public.watch_match_states from anon, authenticated;
grant select on public.watch_match_states to anon, authenticated;
grant all on public.watch_match_states to service_role;
drop policy if exists watch_match_states_public_read on public.watch_match_states;
create policy watch_match_states_public_read on public.watch_match_states
  for select to anon, authenticated using (true);

-- RPC execution grants. Supabase default privileges grant new functions to
-- anon/authenticated explicitly, so every revoke lists all three roles and
-- only the intended roles get EXECUTE back.
revoke all on function public.get_my_blind_settlement(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.get_my_blind_settlement(uuid, uuid, text, text) to authenticated, service_role;
revoke all on function public.submit_blind_score(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.submit_blind_score(uuid, integer, integer) to authenticated, service_role;
revoke all on function public.submit_blind_damage(uuid, integer) from public, anon, authenticated;
grant execute on function public.submit_blind_damage(uuid, integer) to authenticated, service_role;
revoke all on function public.dispute_blind_settlement(uuid, text) from public, anon, authenticated;
grant execute on function public.dispute_blind_settlement(uuid, text) to authenticated, service_role;
revoke all on function public.staff_resolve_blind_settlement(uuid, text, text) from public, anon, authenticated;
grant execute on function public.staff_resolve_blind_settlement(uuid, text, text) to authenticated, service_role;
revoke all on function public.vision_open_settlement(jsonb) from public, anon, authenticated;
grant execute on function public.vision_open_settlement(jsonb) to service_role;
revoke all on function public.vision_sync_watch_live(uuid, text, numeric, jsonb, numeric, numeric, boolean) from public, anon, authenticated;
grant execute on function public.vision_sync_watch_live(uuid, text, numeric, jsonb, numeric, numeric, boolean) to service_role;
revoke all on function public.vision_finalize_player(uuid, text, numeric, numeric, numeric, numeric, jsonb) from public, anon, authenticated;
grant execute on function public.vision_finalize_player(uuid, text, numeric, numeric, numeric, numeric, jsonb) to service_role;
revoke all on function public.vision_mark_replay_armed(uuid, text) from public, anon, authenticated;
grant execute on function public.vision_mark_replay_armed(uuid, text) to service_role;
revoke all on function public.expire_blind_settlements() from public, anon, authenticated;
grant execute on function public.expire_blind_settlements() to service_role;

-- Internal SECURITY DEFINER helpers (rules, settlement completion/escalation,
-- bracket advancement, evidence packet, watch sync, sync triggers): never
-- callable by anon or authenticated. Triggers still fire normally, and the
-- public RPCs (SECURITY DEFINER, owned by the migration role) keep working.
revoke all on function public._sync_watch_state_from_settlement() from public, anon, authenticated;
revoke all on function public._settlement_event(uuid, text, text, jsonb) from public, anon, authenticated;
revoke all on function public._settlement_has_disconnect(public.match_settlements) from public, anon, authenticated;
revoke all on function public._settlement_evidence_packet(public.match_settlements) from public, anon, authenticated;
revoke all on function public._advance_tournament_bracket(text, text, text, numeric, numeric) from public, anon, authenticated;
revoke all on function public._mark_tournament_bracket_disputed(text, text, text) from public, anon, authenticated;
revoke all on function public._complete_blind_settlement(uuid, text, text, text, numeric, numeric) from public, anon, authenticated;
revoke all on function public._log_auto_resolved(uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public._escalate_blind_settlement(uuid, text, text, uuid) from public, anon, authenticated;
revoke all on function public._resolve_primary_result(uuid, numeric, numeric, text, text, text, timestamptz) from public, anon, authenticated;
revoke all on function public._evaluate_blind_primary(uuid, boolean, timestamptz) from public, anon, authenticated;
revoke all on function public._evaluate_blind_damage(uuid, boolean, timestamptz) from public, anon, authenticated;
revoke all on function public._trg_disputes_sync_blind_settlement() from public, anon, authenticated;
revoke all on function public._trg_disconnect_escalate_settlement() from public, anon, authenticated;
grant execute on function public._sync_watch_state_from_settlement() to service_role;
grant execute on function public._settlement_event(uuid, text, text, jsonb) to service_role;
grant execute on function public._settlement_has_disconnect(public.match_settlements) to service_role;
grant execute on function public._settlement_evidence_packet(public.match_settlements) to service_role;
grant execute on function public._advance_tournament_bracket(text, text, text, numeric, numeric) to service_role;
grant execute on function public._mark_tournament_bracket_disputed(text, text, text) to service_role;
grant execute on function public._complete_blind_settlement(uuid, text, text, text, numeric, numeric) to service_role;
grant execute on function public._log_auto_resolved(uuid, text, text, text, text) to service_role;
grant execute on function public._escalate_blind_settlement(uuid, text, text, uuid) to service_role;
grant execute on function public._resolve_primary_result(uuid, numeric, numeric, text, text, text, timestamptz) to service_role;
grant execute on function public._evaluate_blind_primary(uuid, boolean, timestamptz) to service_role;
grant execute on function public._evaluate_blind_damage(uuid, boolean, timestamptz) to service_role;
grant execute on function public._trg_disputes_sync_blind_settlement() to service_role;
grant execute on function public._trg_disconnect_escalate_settlement() to service_role;

-- Publish the public watch projection to Supabase Realtime.
do $$
begin
  alter publication supabase_realtime add table public.watch_match_states;
exception
  when duplicate_object then null;
  when undefined_object then null;
end $$;
