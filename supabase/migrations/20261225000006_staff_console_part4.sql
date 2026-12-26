-- ============================================================================
-- VANTA Skill Arena — 20261225000006_staff_console_part4.sql
-- Part 4 of 4: Staff Console upgrades.
--
--   * staff_apply_ai_verdict(p_settlement_id, p_reason)
--       "1-Click Apply AI Verdict" for Disputes & Anti-Cheat: compares both
--       blind submissions (plus damage tie-breaker submissions) against the
--       AI OCR reading + confidence, completes the settlement (H2H escrow
--       payout / bracket advancement via Part 3 helpers), issues a
--       false_report strike to the lying player, resolves the case and
--       writes to staff_audit_logs.
--   * staff_review_anti_cheat_signal(p_signal_id, p_status, p_note)
--       Staff review of live anti-cheat signals (stream.offline, etc.).
--   * owner_save_ocr_template(p_game_id, p_template, p_reason)
--       Owner-only AI Game Mapper save: stores percentage bounding boxes in
--       game_ocr_templates for an EXISTING games_config game. It never creates
--       or changes a game or format. Every save writes staff_audit_logs.
--   * Storage read policy so staff with disputes.view can create signed URLs
--     for AI Evidence Locker objects (PNG + 10 s MP4).
--
-- Role definitions and auth helpers are reused unchanged (profiles.role +
-- profiles.staff_status + public.has_permission()).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) 1-Click Apply AI Verdict
-- ----------------------------------------------------------------------------
create or replace function public.staff_apply_ai_verdict(
  p_settlement_id uuid,
  p_reason text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_actor uuid := auth.uid();
  v_actor_role public.app_role;
  v_actor_name text;
  v_p1 public.blind_submissions;
  v_p2 public.blind_submissions;
  v_d1 public.blind_submissions;
  v_d2 public.blind_submissions;
  v_claim1 numeric;
  v_claim2 numeric;
  v_ai1 numeric := v_s.ai_1_primary;
  v_ai2 numeric := v_s.ai_2_primary;
  v_conf numeric := coalesce(v_s.ai_confidence, 0);
  v_dclaim1 numeric;
  v_dclaim2 numeric;
  v_dai1 numeric := v_s.ai_1_damage;
  v_dai2 numeric := v_s.ai_2_damage;
  v_dconf numeric := coalesce(v_s.ai_damage_confidence, v_s.ai_confidence, 0);
  v_winner text;
  v_liar text;
  v_tied boolean := false;
  v_score1 numeric;
  v_score2 numeric;
  v_note text;
  v_rule text := 'AI_VERDICT';
  v_result jsonb;
  v_complete jsonb;
  v_case_res text;
  v_legacy_res public.dispute_resolution;
  v_liar_id uuid;
  v_liar_username text;
  v_winner_username text;
  v_strike_issued boolean := false;
  v_before jsonb;
  v_after jsonb;
  v_audit_id bigint;
  v_packet jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not public.has_permission('disputes.resolve') then
    raise exception 'FORBIDDEN: staff disputes.resolve permission or service_role required';
  end if;

  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_s.status <> 'DISPUTED' then
    raise exception 'INVALID_STATE: only DISPUTED settlements can receive an AI verdict (status %)', v_s.status;
  end if;

  -- Latest blind submissions for the active round (primary + damage phases).
  select * into v_p1 from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary' and b.player_slot = 'player1'
  order by b.submitted_at desc limit 1;
  select * into v_p2 from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary' and b.player_slot = 'player2'
  order by b.submitted_at desc limit 1;
  select * into v_d1 from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'damage' and b.player_slot = 'player1'
  order by b.submitted_at desc limit 1;
  select * into v_d2 from public.blind_submissions b
  where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'damage' and b.player_slot = 'player2'
  order by b.submitted_at desc limit 1;

  v_ai1 := v_s.ai_1_primary;
  v_ai2 := v_s.ai_2_primary;
  v_conf := coalesce(v_s.ai_confidence, 0);
  v_dai1 := v_s.ai_1_damage;
  v_dai2 := v_s.ai_2_damage;
  v_dconf := coalesce(v_s.ai_damage_confidence, v_s.ai_confidence, 0);

  v_before := jsonb_build_object(
    'status', v_s.status, 'escrow_locked', v_s.escrow_locked,
    'dispute_case_id', v_s.dispute_case_id, 'round_no', v_s.round_no,
    'ai_reading', jsonb_build_object(
      'player_1_primary', v_s.ai_1_primary, 'player_2_primary', v_s.ai_2_primary,
      'confidence', v_s.ai_confidence, 'player_1_damage', v_s.ai_1_damage,
      'player_2_damage', v_s.ai_2_damage, 'damage_confidence', v_s.ai_damage_confidence
    ),
    'submissions', jsonb_build_object(
      'player1_primary', case when v_p1.id is not null then jsonb_build_object('player_1', v_p1.claim_1, 'player_2', v_p1.claim_2) else null end,
      'player2_primary', case when v_p2.id is not null then jsonb_build_object('player_1', v_p2.claim_1, 'player_2', v_p2.claim_2) else null end,
      'player1_damage', v_d1.claim_damage,
      'player2_damage', v_d2.claim_damage
    )
  );

  -- ---- Primary score fact-check (Rule 1 / Rule 2 / Rule 3 thresholds) ----
  if v_p1.id is not null and v_p2.id is not null then
    v_claim1 := v_p1.claim_1;
    v_claim2 := v_p1.claim_2;
    if v_p1.claim_1 = v_p2.claim_1 and v_p1.claim_2 = v_p2.claim_2 then
      -- Player A == Player B
      if v_claim1 = v_claim2 then
        v_tied := true;
        v_score1 := v_claim1;
        v_score2 := v_claim2;
      else
        v_score1 := v_claim1;
        v_score2 := v_claim2;
        v_winner := case when v_claim1 > v_claim2 then 'player1' else 'player2' end;
        if v_conf >= 0.92 and v_ai1 is not null and v_ai2 is not null
           and (v_ai1 <> v_claim1 or v_ai2 <> v_claim2) and v_ai1 <> v_ai2 then
          -- High-confidence AI reading overrides a shared false scoreline.
          v_winner := case when v_ai1 > v_ai2 then 'player1' else 'player2' end;
          v_score1 := v_ai1;
          v_score2 := v_ai2;
          v_liar := case when v_winner = 'player1' then 'player2' else 'player1' end;
        end if;
      end if;
    else
      -- Players disagree: 2-of-3 requires AI confidence >= 0.92.
      if v_conf < 0.92 or v_ai1 is null or v_ai2 is null then
        raise exception 'AI_VERDICT_UNAVAILABLE: AI confidence below 0.92 and players disagree — manual staff ruling required';
      end if;
      if v_ai1 = v_ai2 then
        raise exception 'AI_VERDICT_UNAVAILABLE: AI reading is tied and players disagree — manual staff ruling required';
      end if;
      v_winner := case when v_ai1 > v_ai2 then 'player1' else 'player2' end;
      v_score1 := v_ai1;
      v_score2 := v_ai2;
      -- The losing submitter is the lying player unless their entry matches AI.
      if v_winner = 'player1' then
        if not (v_p2.claim_1 = v_ai1 and v_p2.claim_2 = v_ai2) then
          v_liar := 'player2';
        end if;
      else
        if not (v_p1.claim_1 = v_ai1 and v_p1.claim_2 = v_ai2) then
          v_liar := 'player1';
        end if;
      end if;
    end if;
  elsif v_p1.id is not null or v_p2.id is not null then
    -- Only one player submitted (Rule 3: one submitter needs AI confidence >= 0.92).
    if v_conf < 0.92 or v_ai1 is null or v_ai2 is null or v_ai1 = v_ai2 then
      raise exception 'AI_VERDICT_UNAVAILABLE: one submission with low or tied AI confidence — manual staff ruling required';
    end if;
    v_winner := case when v_ai1 > v_ai2 then 'player1' else 'player2' end;
    v_score1 := v_ai1;
    v_score2 := v_ai2;
    if v_p1.id is not null then
      if v_p1.claim_1 > v_p1.claim_2 and v_winner = 'player2' then
        v_liar := 'player1';
      end if;
    else
      if v_p2.claim_2 > v_p2.claim_1 and v_winner = 'player1' then
        v_liar := 'player2';
      end if;
    end if;
  else
    -- No submissions: Rule 3 AI-only requires confidence >= 0.95.
    if v_conf < 0.95 or v_ai1 is null or v_ai2 is null or v_ai1 = v_ai2 then
      raise exception 'AI_VERDICT_UNAVAILABLE: no submissions and AI confidence below 0.95 (or tied) — manual staff ruling required';
    end if;
    v_winner := case when v_ai1 > v_ai2 then 'player1' else 'player2' end;
    v_score1 := v_ai1;
    v_score2 := v_ai2;
  end if;

  -- ---- Tied primary: battle Total Match Damage tie-breaker ----
  if v_tied then
    if v_s.tie_breaker_kind = 'sports' then
      raise exception 'AI_VERDICT_UNAVAILABLE: tied primary score in a sports game routes to OVERTIME_REPLAY — no winner to apply';
    end if;
    if v_s.tie_breaker_kind <> 'battle_damage' then
      raise exception 'AI_VERDICT_UNAVAILABLE: tied primary score with no tie-breaker — manual staff ruling required';
    end if;
    if v_dconf < 0.92 or v_dai1 is null or v_dai2 is null or v_dai1 = v_dai2 then
      raise exception 'AI_VERDICT_UNAVAILABLE: damage tie-breaker AI confidence below 0.92 or damage is tied — manual staff ruling required';
    end if;
    v_rule := 'AI_VERDICT_DAMAGE';
    v_winner := case when v_dai1 > v_dai2 then 'player1' else 'player2' end;
    v_score1 := coalesce(v_ai1, v_score1, 0);
    v_score2 := coalesce(v_ai2, v_score2, 0);
    v_liar := null;
    v_dclaim1 := v_d1.claim_damage;
    v_dclaim2 := v_d2.claim_damage;
    -- Damage submissions store the value in claim_damage, not claim_1.
    if v_winner = 'player1' then
      if v_d2.id is not null and v_dclaim2 is distinct from v_dai2 then
        v_liar := 'player2';
      end if;
    else
      if v_d1.id is not null and v_dclaim1 is distinct from v_dai1 then
        v_liar := 'player1';
      end if;
    end if;
  end if;

  if v_winner is null or v_winner not in ('player1', 'player2') then
    raise exception 'AI_VERDICT_UNAVAILABLE: no deterministic winner — manual staff ruling required';
  end if;

  select username into v_winner_username from public.profiles
  where id = case when v_winner = 'player1' then v_s.player_1_id else v_s.player_2_id end;
  select username into v_liar_username from public.profiles
  where id = case when v_liar = 'player1' then v_s.player_1_id when v_liar = 'player2' then v_s.player_2_id else null end;

  v_note := left(
    coalesce(
      nullif(btrim(p_reason), ''),
      'Applied AI Fact-Checker verdict: ' || coalesce(v_winner_username, v_winner) || ' wins (AI OCR reading, confidence ' ||
      round(coalesce(case when v_rule = 'AI_VERDICT_DAMAGE' then v_dconf else v_conf end, 0) * 100)::text || '%).'
    ),
    500
  );
  if char_length(v_note) < 3 then
    v_note := 'Applied AI Fact-Checker verdict.';
  end if;

  v_complete := public._complete_blind_settlement(v_s.id, v_winner, 'STAFF', v_note, v_score1, v_score2);

  -- False-report strike against the lying player (once per case/player).
  if v_liar is not null then
    v_liar_id := case when v_liar = 'player1' then v_s.player_1_id else v_s.player_2_id end;
    if v_liar_id is not null then
      if not exists (
        select 1 from public.player_dispute_strikes st
        where st.player_id = v_liar_id and st.strike_type = 'false_report' and st.status = 'active'
          and ((v_s.dispute_case_id is not null and st.dispute_case_id = v_s.dispute_case_id)
            or (st.metadata ->> 'settlement_id' = v_s.id::text))
      ) then
        insert into public.player_dispute_strikes (
          player_id, dispute_case_id, h2h_match_id, tournament_match_id, tournament_id,
          strike_type, points, reason, status, issued_by, metadata
        ) values (
          v_liar_id, v_s.dispute_case_id, v_s.h2h_match_id, v_s.tournament_match_id, v_s.tournament_id,
          'false_report', 1,
          left('False score report: blind submission contradicted the verified AI OCR reading (staff-applied AI verdict).', 500),
          'active', v_actor,
          jsonb_build_object(
            'settlement_id', v_s.id, 'rule', v_rule, 'liar_slot', v_liar, 'winner_slot', v_winner,
            'ai_confidence', case when v_rule = 'AI_VERDICT_DAMAGE' then v_dconf else v_conf end,
            'applied_by', v_actor
          )
        );
        v_strike_issued := true;
      else
        v_strike_issued := true;
      end if;
    end if;
  end if;

  -- Close the Part 1 case queue row + legacy dispute row.
  v_case_res := case when v_winner = 'player1' then 'award_player_a' else 'award_player_b' end;
  v_legacy_res := case when v_winner = 'player1' then 'award_a' else 'award_b' end;
  if v_s.dispute_case_id is not null then
    update public.dispute_cases
    set status = 'resolved', resolution = v_case_res, resolution_note = v_note,
        resolved_at = now(), resolved_by = coalesce(v_actor, resolved_by),
        metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
          'ai_verdict_applied', true, 'winner_slot', v_winner, 'liar_slot', v_liar,
          'strike_issued', v_strike_issued, 'applied_by', v_actor, 'applied_at', now()
        )
    where id = v_s.dispute_case_id and status in ('open', 'under_review', 'escalated');
  end if;
  if v_s.legacy_dispute_id is not null then
    update public.disputes
    set status = 'resolved', resolution = v_legacy_res, resolution_note = v_note,
        resolved_at = now(), resolved_by = coalesce(v_actor, resolved_by)
    where id = v_s.legacy_dispute_id and status in ('open', 'escalated');
  end if;

  -- Existing Audit Log (staff_audit_logs, immutable).
  select role, coalesce(display_name, username, 'Staff') into v_actor_role, v_actor_name
  from public.profiles where id = v_actor;
  if v_actor_role is null then
    v_actor_role := 'owner'::public.app_role;
    v_actor_name := case when v_actor is null then 'service_role' else 'Staff' end;
  end if;

  v_after := jsonb_build_object(
    'status', 'COMPLETED', 'winner_slot', v_winner, 'winner_username', v_winner_username,
    'resolution_rule', 'STAFF', 'ai_verdict_rule', v_rule, 'liar_slot', v_liar,
    'liar_username', v_liar_username, 'strike_issued', v_strike_issued,
    'score_1', v_score1, 'score_2', v_score2, 'escrow_locked', false
  );

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason, before_state, after_state
  ) values (
    v_actor, v_actor_name, v_actor_role, 'AI_VERDICT_APPLIED', 'match_settlements', v_s.id::text,
    left('Applied AI Fact-Checker verdict: ' || coalesce(v_winner_username, v_winner) || ' wins' ||
      case when v_liar is not null then '; false-report strike issued to ' || coalesce(v_liar_username, v_liar) else '' end, 500),
    v_note, v_before, v_after
  ) returning id into v_audit_id;

  perform public._settlement_event(
    v_s.id, 'staff_ai_verdict_applied', coalesce(v_actor::text, 'service_role'),
    jsonb_build_object('winner_slot', v_winner, 'liar_slot', v_liar, 'rule', v_rule,
                       'strike_issued', v_strike_issued, 'audit_log_id', v_audit_id)
  );

  return jsonb_build_object(
    'settlement_id', v_s.id,
    'status', 'COMPLETED',
    'winner_slot', v_winner,
    'winner_username', v_winner_username,
    'resolution_rule', 'STAFF',
    'ai_verdict_rule', v_rule,
    'liar_slot', v_liar,
    'liar_username', v_liar_username,
    'strike_issued', v_strike_issued,
    'score_1', v_score1,
    'score_2', v_score2,
    'dispute_case_id', v_s.dispute_case_id,
    'legacy_dispute_id', v_s.legacy_dispute_id,
    'audit_log_id', v_audit_id,
    'complete', v_complete
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 2) Staff review of live anti-cheat signals
-- ----------------------------------------------------------------------------
create or replace function public.staff_review_anti_cheat_signal(
  p_signal_id uuid,
  p_status text,
  p_note text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sig public.anti_cheat_signals;
  v_actor uuid := auth.uid();
  v_actor_role public.app_role;
  v_actor_name text;
  v_note text;
  v_audit_id bigint;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not public.has_permission('disputes.resolve') then
    raise exception 'FORBIDDEN: staff disputes.resolve permission or service_role required';
  end if;
  if p_status not in ('confirmed', 'dismissed', 'resolved') then
    raise exception 'INVALID_STATUS: status must be confirmed, dismissed or resolved';
  end if;

  select * into v_sig from public.anti_cheat_signals where id = p_signal_id for update;
  if not found then
    raise exception 'SIGNAL_NOT_FOUND';
  end if;

  v_note := left(coalesce(nullif(btrim(p_note), ''), 'Reviewed by staff in Disputes & Anti-Cheat queue.'), 500);
  if char_length(v_note) < 3 then
    v_note := 'Reviewed by staff in Disputes & Anti-Cheat queue.';
  end if;

  update public.anti_cheat_signals
  set status = p_status,
      resolved_by = coalesce(v_actor, resolved_by),
      resolved_at = now(),
      resolution_note = v_note
  where id = v_sig.id;

  select role, coalesce(display_name, username, 'Staff') into v_actor_role, v_actor_name
  from public.profiles where id = v_actor;
  if v_actor_role is null then
    v_actor_role := 'owner'::public.app_role;
    v_actor_name := case when v_actor is null then 'service_role' else 'Staff' end;
  end if;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason, before_state, after_state
  ) values (
    v_actor, v_actor_name, v_actor_role, 'ANTI_CHEAT_SIGNAL_REVIEWED', 'anti_cheat_signals', v_sig.id::text,
    left('Anti-cheat signal ' || v_sig.signal_type || ' marked ' || p_status, 500),
    v_note,
    jsonb_build_object('status', v_sig.status, 'signal_type', v_sig.signal_type, 'severity', v_sig.severity),
    jsonb_build_object('status', p_status, 'resolved_by', v_actor, 'resolution_note', v_note)
  ) returning id into v_audit_id;

  return jsonb_build_object(
    'signal_id', v_sig.id,
    'status', p_status,
    'signal_type', v_sig.signal_type,
    'resolved_at', now(),
    'audit_log_id', v_audit_id
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 3) Owner-only AI Game Mapper: save visual OCR template for an EXISTING game
-- ----------------------------------------------------------------------------
create or replace function public._mapper_region(p_box jsonb, p_index integer)
returns jsonb
language plpgsql
immutable
set search_path = public
as $$
declare
  v_metric text := lower(coalesce(nullif(btrim(p_box ->> 'metric'), ''), 'points'));
  v_scan text := lower(coalesce(nullif(btrim(p_box ->> 'scan'), ''), 'live'));
  v_anchor text := lower(coalesce(nullif(btrim(p_box ->> 'anchor'), ''), 'fixed'));
  v_x numeric := least(1, greatest(0, coalesce((p_box ->> 'x')::numeric, 0)));
  v_y numeric := least(1, greatest(0, coalesce((p_box ->> 'y')::numeric, 0)));
  v_w numeric := least(1 - least(1, greatest(0, coalesce((p_box ->> 'x')::numeric, 0))), greatest(0, coalesce((p_box ->> 'w')::numeric, 0)));
  v_h numeric := least(1 - least(1, greatest(0, coalesce((p_box ->> 'y')::numeric, 0))), greatest(0, coalesce((p_box ->> 'h')::numeric, 0)));
  v_field text;
  v_role text;
  v_label text;
begin
  -- Field names match the CV worker + guardrail contract (contracts, placement).
  v_field := case v_metric
    when 'kills' then 'kills'
    when 'damage' then 'damage'
    when 'assists' then 'assists'
    when 'contracts' then 'contracts'
    when 'objectives' then 'contracts'
    when 'score' then 'points'
    when 'points' then 'points'
    when 'rank' then 'placement'
    when 'leaderboard_rank' then 'placement'
    when 'placement' then 'placement'
    when 'match_end' then 'match_end'
    when 'match_end_trigger' then 'match_end'
    else 'points'
  end;
  v_label := left(coalesce(nullif(btrim(p_box ->> 'label'), ''), v_field), 48);
  if v_field = 'match_end' then
    v_role := 'live';
  elsif v_scan = 'live' or v_scan = 'live_hud' then
    v_role := 'live';
  else
    v_role := 'summary';
  end if;

  return jsonb_build_object(
    'id', 'mapper_' || v_field || '_' || p_index::text,
    'mapper', true,
    'role', v_role,
    'field', v_field,
    'metric', v_field,
    'label', v_label,
    'anchor', case when v_anchor in ('gamertag_locked', 'gamertag_row_locked', 'row_locked') then 'gamertag_locked' else 'fixed' end,
    'scan', case when v_role = 'live' then 'live' else 'scoreboard' end,
    'row_locked', case when v_anchor in ('gamertag_locked', 'gamertag_row_locked', 'row_locked') then true else false end,
    'final', case when v_role = 'summary' then true else false end,
    'parser', case when v_field = 'match_end' then 'presence' else 'int' end,
    'x', round(v_x, 6), 'y', round(v_y, 6), 'w', round(v_w, 6), 'h', round(v_h, 6),
    'x_pct', round(v_x * 100, 3), 'y_pct', round(v_y * 100, 3),
    'w_pct', round(v_w * 100, 3), 'h_pct', round(v_h * 100, 3),
    'preprocess', jsonb_build_object('scale', 3.0, 'threshold', 'adaptive')
  );
end;
$$;

create or replace function public.owner_save_ocr_template(
  p_game_id text,
  p_template jsonb,
  p_reason text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_role public.app_role;
  v_staff_status public.staff_status;
  v_actor_name text;
  v_actor_role public.app_role;
  v_reason text;
  v_game_name text;
  v_regions jsonb := '[]'::jsonb;
  v_region jsonb;
  v_rec record;
  v_i integer := 0;
  v_hud_type text;
  v_name text;
  v_regions_for_type jsonb;
  v_frame_w integer;
  v_frame_h integer;
  v_existing public.game_ocr_templates;
  v_row public.game_ocr_templates;
  v_saved jsonb := '[]'::jsonb;
  v_before jsonb;
  v_after jsonb;
  v_audit_id bigint;
  v_pre jsonb;
begin
  -- Strict Owner-only guard (existing role definition + active staff status).
  if coalesce(auth.role(), '') <> 'service_role' then
    select role, staff_status into v_role, v_staff_status from public.profiles where id = v_actor;
    if v_actor is null or v_role is distinct from 'owner'::public.app_role or v_staff_status is distinct from 'active'::public.staff_status then
      raise exception 'FORBIDDEN: only an active Owner can edit AI Game Mapper templates';
    end if;
  end if;

  if p_game_id is null or btrim(p_game_id) = '' then
    raise exception 'GAME_REQUIRED: choose an existing configured game';
  end if;
  -- Existing configured games only: never create or alter games_config rows.
  select name into v_game_name from public.games_config where id = p_game_id;
  if v_game_name is null then
    raise exception 'GAME_NOT_FOUND: game % is not configured on the platform', p_game_id;
  end if;

  if p_template is null or jsonb_typeof(p_template -> 'regions') <> 'array' or jsonb_array_length(p_template -> 'regions') = 0 then
    raise exception 'REGIONS_REQUIRED: draw at least one stat box before saving';
  end if;
  if jsonb_array_length(p_template -> 'regions') > 24 then
    raise exception 'TOO_MANY_REGIONS: a template can hold at most 24 stat boxes';
  end if;

  v_frame_w := greatest(1, coalesce((p_template ->> 'frame_width')::integer, 1920));
  v_frame_h := greatest(1, coalesce((p_template ->> 'frame_height')::integer, 1080));

  for v_rec in select value as box from jsonb_array_elements(p_template -> 'regions') loop
    v_i := v_i + 1;
    if jsonb_typeof(v_rec.box) <> 'object' then
      continue;
    end if;
    if coalesce((v_rec.box ->> 'x')::numeric, -1) < 0 or coalesce((v_rec.box ->> 'y')::numeric, -1) < 0
       or coalesce((v_rec.box ->> 'w')::numeric, 0) <= 0 or coalesce((v_rec.box ->> 'h')::numeric, 0) <= 0
       or coalesce((v_rec.box ->> 'x')::numeric, 0) > 1 or coalesce((v_rec.box ->> 'y')::numeric, 0) > 1
       or coalesce((v_rec.box ->> 'x')::numeric, 0) + coalesce((v_rec.box ->> 'w')::numeric, 0) > 1.000001
       or coalesce((v_rec.box ->> 'y')::numeric, 0) + coalesce((v_rec.box ->> 'h')::numeric, 0) > 1.000001 then
      raise exception 'INVALID_REGION: box % needs positive normalized coordinates inside 0..1', v_i;
    end if;
    v_region := public._mapper_region(v_rec.box, v_i);
    v_regions := v_regions || jsonb_build_array(v_region);
  end loop;

  if jsonb_array_length(v_regions) = 0 then
    raise exception 'REGIONS_REQUIRED: draw at least one stat box before saving';
  end if;

  v_reason := left(
    coalesce(nullif(btrim(p_reason), ''), 'AI Game Mapper: saved visual OCR boxes for ' || v_game_name || ' (' || p_game_id || ')'),
    500
  );
  if char_length(v_reason) < 3 then
    v_reason := 'AI Game Mapper template saved.';
  end if;

  select coalesce(jsonb_agg(to_jsonb(t) order by t.hud_type, t.name), '[]'::jsonb) into v_before
  from public.game_ocr_templates t where t.game_id = p_game_id and t.is_active = true;

  -- One active template row per scan mode group (live_hud -> 'kills', scoreboard -> 'summary').
  for v_hud_type in
    select distinct case when (r ->> 'role') = 'live' then 'kills' else 'scoreboard' end
    from jsonb_array_elements(v_regions) r
    order by 1
  loop
    select coalesce(jsonb_agg(r order by r ->> 'id'), '[]'::jsonb) into v_regions_for_type
    from jsonb_array_elements(v_regions) r
    where case when (r ->> 'role') = 'live' then 'kills' else 'scoreboard' end = v_hud_type;

    v_name := 'vanta-mapper-' || v_hud_type;
    -- Only one active row per (game_id, hud_type): retire the previous active row.
    update public.game_ocr_templates
    set is_active = false
    where game_id = p_game_id and hud_type = v_hud_type and is_active = true and name <> v_name;

    select * into v_existing from public.game_ocr_templates
    where game_id = p_game_id and name = v_name
    order by version desc limit 1;

    v_pre := jsonb_build_object(
      'mapper', jsonb_build_object(
        'saved_by', v_actor, 'saved_at', now(), 'game_id', p_game_id,
        'frame_width', v_frame_w, 'frame_height', v_frame_h,
        'source', left(coalesce(p_template ->> 'source', 'upload'), 60)
      )
    );

    if v_existing.id is not null then
      update public.game_ocr_templates
      set version = v_existing.version + 1,
          regions = v_regions_for_type,
          frame_width = v_frame_w,
          frame_height = v_frame_h,
          preprocessing = coalesce(v_existing.preprocessing, '{}'::jsonb) || v_pre,
          is_active = true,
          ocr_engine = 'paddleocr',
          notes = left('Visual AI Game Mapper boxes (' || v_hud_type || ') saved by Owner.', 500),
          created_by = coalesce(v_actor, v_existing.created_by)
      where id = v_existing.id
      returning * into v_row;
    else
      insert into public.game_ocr_templates (
        game_id, name, version, hud_type, frame_width, frame_height, regions,
        preprocessing, match_patterns, ocr_engine, is_active, notes, created_by
      ) values (
        p_game_id, v_name, 1, v_hud_type, v_frame_w, v_frame_h, v_regions_for_type,
        v_pre, '{}', 'paddleocr', true,
        left('Visual AI Game Mapper boxes (' || v_hud_type || ') saved by Owner.', 500), v_actor
      ) returning * into v_row;
    end if;
    v_saved := v_saved || jsonb_build_array(to_jsonb(v_row));
  end loop;

  select coalesce(jsonb_agg(to_jsonb(t) order by t.hud_type, t.name), '[]'::jsonb) into v_after
  from public.game_ocr_templates t where t.game_id = p_game_id and t.is_active = true;

  select role, coalesce(display_name, username, 'Owner') into v_actor_role, v_actor_name
  from public.profiles where id = v_actor;
  if v_actor_role is null then
    v_actor_role := 'owner'::public.app_role;
    v_actor_name := case when v_actor is null then 'service_role' else 'Owner' end;
  end if;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason, before_state, after_state
  ) values (
    v_actor, v_actor_name, v_actor_role, 'OCR_TEMPLATE_SAVED', 'game_ocr_templates', p_game_id,
    left('AI Game Mapper saved ' || jsonb_array_length(v_regions)::text || ' visual stat box(es) for ' || v_game_name || ' (' || p_game_id || ')', 500),
    v_reason, v_before, v_after
  ) returning id into v_audit_id;

  return jsonb_build_object(
    'ok', true,
    'game_id', p_game_id,
    'game_name', v_game_name,
    'region_count', jsonb_array_length(v_regions),
    'saved', v_saved,
    'before', v_before,
    'after', v_after,
    'audit_log_id', v_audit_id
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 3b) Manual false-report strike button for Disputes & Anti-Cheat
-- ----------------------------------------------------------------------------
create or replace function public.staff_issue_false_report_strike(
  p_case_id uuid,
  p_player_id uuid,
  p_reason text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_case public.dispute_cases;
  v_actor uuid := auth.uid();
  v_actor_role public.app_role;
  v_actor_name text;
  v_reason text;
  v_reason_code text := 'manual_staff_strike';
  v_strike public.player_dispute_strikes;
  v_audit_id bigint;
  v_player_name text;
begin
  if coalesce(auth.role(), '') <> 'service_role' and not public.has_permission('disputes.resolve') then
    raise exception 'FORBIDDEN: staff disputes.resolve permission or service_role required';
  end if;
  if p_case_id is null or p_player_id is null then
    raise exception 'CASE_AND_PLAYER_REQUIRED';
  end if;
  select * into v_case from public.dispute_cases where id = p_case_id for update;
  if not found then
    raise exception 'CASE_NOT_FOUND';
  end if;
  if v_case.player_a is null and v_case.player_b is null then
    raise exception 'CASE_PLAYERS_MISSING';
  end if;
  if p_player_id is distinct from v_case.player_a and p_player_id is distinct from v_case.player_b then
    raise exception 'INVALID_PLAYER: player is not a party in this case';
  end if;
  if v_case.status in ('voided') then
    raise exception 'INVALID_STATE: voided cases cannot receive a strike';
  end if;

  v_reason := left(
    coalesce(nullif(btrim(p_reason), ''), 'False score report: staff-issued false-report strike from Disputes & Anti-Cheat.'),
    500
  );
  if char_length(v_reason) < 3 then
    v_reason := 'False score report: staff-issued false-report strike.';
  end if;

  select username into v_player_name from public.profiles where id = p_player_id;

  select * into v_strike from public.player_dispute_strikes st
  where st.player_id = p_player_id and st.dispute_case_id = v_case.id
    and st.strike_type = 'false_report' and st.status = 'active'
  limit 1;
  if v_strike.id is null then
    insert into public.player_dispute_strikes (
      player_id, dispute_case_id, h2h_match_id, tournament_match_id, tournament_id,
      strike_type, points, reason, status, issued_by, metadata
    ) values (
      p_player_id, v_case.id, v_case.h2h_match_id, v_case.tournament_match_id, v_case.tournament_id,
      'false_report', 1, v_reason, 'active', v_actor,
      jsonb_build_object('reason_code', v_reason_code, 'issued_from', 'disputes_console', 'issued_by', v_actor)
    ) returning * into v_strike;
  end if;

  select role, coalesce(display_name, username, 'Staff') into v_actor_role, v_actor_name
  from public.profiles where id = v_actor;
  if v_actor_role is null then
    v_actor_role := 'owner'::public.app_role;
    v_actor_name := case when v_actor is null then 'service_role' else 'Staff' end;
  end if;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason, before_state, after_state
  ) values (
    v_actor, v_actor_name, v_actor_role, 'STRIKE_ISSUED', 'player_dispute_strikes', v_strike.id::text,
    left('False-report strike issued to ' || coalesce(v_player_name, p_player_id::text) || ' on case ' || v_case.id::text, 500),
    v_reason,
    jsonb_build_object('case_status', v_case.status, 'case_resolution', v_case.resolution),
    jsonb_build_object('strike_id', v_strike.id, 'player_id', p_player_id, 'strike_type', 'false_report',
                       'status', v_strike.status, 'case_id', v_case.id, 'tournament_id', v_case.tournament_id,
                       'h2h_match_id', v_case.h2h_match_id)
  ) returning id into v_audit_id;

  return jsonb_build_object(
    'strike_id', v_strike.id,
    'player_id', p_player_id,
    'strike_type', 'false_report',
    'status', v_strike.status,
    'case_id', v_case.id,
    'audit_log_id', v_audit_id
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 4) RPC grants (explicit revokes include default anon/authenticated grants)
-- ----------------------------------------------------------------------------
revoke all on function public.staff_issue_false_report_strike(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.staff_issue_false_report_strike(uuid, uuid, text) to authenticated, service_role;
revoke all on function public.staff_apply_ai_verdict(uuid, text) from public, anon, authenticated;
grant execute on function public.staff_apply_ai_verdict(uuid, text) to authenticated, service_role;
revoke all on function public.staff_review_anti_cheat_signal(uuid, text, text) from public, anon, authenticated;
grant execute on function public.staff_review_anti_cheat_signal(uuid, text, text) to authenticated, service_role;
revoke all on function public.owner_save_ocr_template(text, jsonb, text) from public, anon, authenticated;
grant execute on function public.owner_save_ocr_template(text, jsonb, text) to authenticated, service_role;
revoke all on function public._mapper_region(jsonb, integer) from public, anon, authenticated;
grant execute on function public._mapper_region(jsonb, integer) to service_role;

-- ----------------------------------------------------------------------------
-- 5) Staff read access to AI Evidence Locker objects in Supabase Storage
--    (only when the storage schema exists; local PGlite skips this block).
-- ----------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1 from information_schema.tables where table_schema = 'storage' and table_name = 'objects'
  ) then
    execute 'drop policy if exists vision_evidence_staff_read on storage.objects';
    execute 'create policy vision_evidence_staff_read on storage.objects for select to authenticated using (bucket_id in (''vision-evidence'', ''ai-evidence'') and public.has_permission(''disputes.view''))';
  end if;
end $$;
