-- ============================================================================
-- VANTA Skill Arena — 0008 Match rules backend parity
-- PostgreSQL 15+ / Supabase. Run after 0007.
--
-- Wires the new strike / tournament-control policies into the existing RPCs:
--   * resolve_dispute now accepts award_a_penalize_b / award_b_penalize_a
--     (award the win, settle the prize pool, then run apply_false_report_strike on
--     the false reporter and attach the penalty snapshot to the audit row).
--   * get_tournament_leaderboard excludes disqualified submissions.
--   * disqualify_tournament_game / disqualify_tournament_player (service_role)
--     for the /admin Tournament audit tools; player DQ also applies a
--     false-report strike via the Owner-configured ladder.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Leaderboard: ignore disqualified games (and players, whose games are all
--    marked disqualified by disqualify_tournament_player).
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
    cross join ps
    where s.tournament_id = p_tournament_id
      and s.disqualified = false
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
-- 2) Staff tournament disqualification tools (service_role only).
-- ----------------------------------------------------------------------------
create or replace function public.disqualify_tournament_game(
  p_tournament_id text,
  p_submission_id uuid,
  p_reason text,
  p_actor uuid default null,
  p_actor_role public.app_role default 'manager'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sub public.tournament_submissions;
  v_updated integer;
begin
  if p_reason is null or char_length(trim(p_reason)) < 4 then
    raise exception 'REASON_REQUIRED';
  end if;
  select * into v_sub from public.tournament_submissions
    where id = p_submission_id and tournament_id = p_tournament_id
    for update;
  if not found then
    raise exception 'SUBMISSION_NOT_FOUND';
  end if;
  if v_sub.disqualified then
    raise exception 'ALREADY_DISQUALIFIED';
  end if;

  update public.tournament_submissions
  set disqualified = true,
      disqualified_at = now(),
      disqualified_by = p_actor,
      disqualify_reason = trim(p_reason),
      calculated_points = 0
  where id = v_sub.id;

  select count(*)::integer into v_updated from public.tournament_submissions
    where tournament_id = p_tournament_id and disqualified = false;

  return jsonb_build_object(
    'tournament_id', p_tournament_id,
    'submission_id', v_sub.id,
    'user_id', v_sub.user_id,
    'points_before', v_sub.calculated_points,
    'points_after', 0,
    'active_submissions', v_updated,
    'disqualified_by_role', p_actor_role
  );
end;
$$;

create or replace function public.disqualify_tournament_player(
  p_tournament_id text,
  p_user uuid,
  p_reason text,
  p_actor uuid default null,
  p_actor_role public.app_role default 'manager'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_games integer := 0;
  v_strike jsonb;
begin
  if p_user is null then
    raise exception 'USER_REQUIRED';
  end if;
  if p_reason is null or char_length(trim(p_reason)) < 4 then
    raise exception 'REASON_REQUIRED';
  end if;
  if not exists (select 1 from public.tournaments where id = p_tournament_id) then
    raise exception 'TOURNAMENT_NOT_FOUND';
  end if;
  if not exists (
    select 1 from public.tournament_submissions
    where tournament_id = p_tournament_id and user_id = p_user and disqualified = false
  ) then
    raise exception 'ALREADY_DISQUALIFIED';
  end if;

  update public.tournament_submissions
  set disqualified = true,
      disqualified_at = now(),
      disqualified_by = p_actor,
      disqualify_reason = trim(p_reason),
      calculated_points = 0
  where tournament_id = p_tournament_id and user_id = p_user and disqualified = false;
  get diagnostics v_games = row_count;

  -- Configurable false-report strike ladder (idempotent per tournament + player).
  v_strike := public.apply_false_report_strike(
    p_user,
    null,
    null,
    p_tournament_id,
    'tournament:' || p_tournament_id || ':dq:' || p_user::text,
    'Tournament disqualification in ' || p_tournament_id || ': ' || trim(p_reason),
    p_actor,
    p_actor_role
  );

  return jsonb_build_object(
    'tournament_id', p_tournament_id,
    'user_id', p_user,
    'games_disqualified', v_games,
    'strike', v_strike
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 3) resolve_dispute (replaces the 0003 version): adds the two one-click
--    "award win + issue false-report strike" resolutions.
-- ----------------------------------------------------------------------------
create or replace function public.resolve_dispute(
  p_dispute_id uuid,
  p_action text,
  p_reason text
)
returns public.disputes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role public.app_role := public.current_app_role();
  v_actor text;
  v_d public.disputes;
  v_updated public.disputes;
  v_m public.matches;
  v_has_match boolean := false;
  v_settings public.platform_settings;
  v_now timestamptz := now();
  v_pot numeric;
  v_fee numeric;
  v_payout numeric;
  v_winner uuid;
  v_fee_pct numeric;
  v_pa uuid;
  v_pb uuid;
  v_ref text;
  v_penalize boolean := false;
  v_loser uuid := null;
  v_penalty jsonb := null;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if not public.has_permission('disputes.resolve') then
    raise exception 'FORBIDDEN';
  end if;
  if p_reason is null or char_length(trim(p_reason)) < 3 then
    raise exception 'REASON_REQUIRED';
  end if;

  select * into v_d from public.disputes where id = p_dispute_id for update;
  if not found then
    raise exception 'DISPUTE_NOT_FOUND';
  end if;
  if v_d.status in ('resolved', 'voided') then
    raise exception 'ALREADY_CLOSED';
  end if;
  select username into v_actor from public.profiles where id = v_uid;

  if v_d.match_id is not null then
    select * into v_m from public.matches where id = v_d.match_id for update;
    v_has_match := found;
  end if;
  -- Disputes filed against a match may leave player_a/player_b empty: resolve parties from the match.
  v_pa := coalesce(v_d.player_a, case when v_has_match then v_m.player_a end);
  v_pb := coalesce(v_d.player_b, case when v_has_match then v_m.player_b end);

  if p_action = 'escalate' then
    if not public.has_permission('disputes.escalate') then
      raise exception 'ONLY_SUPPORT_ESCALATES';
    end if;
    if v_d.status <> 'open' then
      raise exception 'ONLY_OPEN_CAN_ESCALATE';
    end if;

    update public.disputes
    set status = 'escalated',
        escalated_at = v_now,
        escalated_by = v_uid,
        messages = messages || jsonb_build_array(jsonb_build_object(
          'sender', 'support', 'senderName', v_actor,
          'body', 'Escalated to Manager: ' || trim(p_reason),
          'at', (extract(epoch from v_now) * 1000)::bigint
        ))
    where id = p_dispute_id
    returning * into v_updated;

  elsif p_action in ('award_a', 'award_b', 'void_refund', 'award_a_penalize_b', 'award_b_penalize_a') then
    if v_d.status = 'escalated' and v_role not in ('manager', 'owner') then
      raise exception 'MANAGER_OVERRIDE_REQUIRED';
    end if;
    -- Funds settle once, only while the match is still in dispute. Ledger references are keyed
    -- by match id, so a second dispute on the same match can never pay or refund twice.
    if v_has_match and v_m.status <> 'disputed' then
      raise exception 'MATCH_NOT_DISPUTED';
    end if;
    v_ref := coalesce(case when v_has_match then v_m.id::text end, p_dispute_id::text);

    select * into v_settings from public.platform_settings where id;
    v_pot := coalesce(nullif(v_d.pot, 0), case when v_has_match then v_m.entry_fee * 2 else 0 end);
    v_fee_pct := case when v_has_match then coalesce(v_m.platform_fee_pct, v_settings.h2h_fee_pct) else v_settings.h2h_fee_pct end;

    if p_action = 'void_refund' then
      update public.disputes
      set status = 'voided', resolution = 'void_refund', resolution_note = trim(p_reason),
          resolved_by = v_uid, resolved_at = v_now
      where id = p_dispute_id
      returning * into v_updated;

      if v_has_match then
        update public.matches
        set status = 'voided', payout_amount = 0, completed_at = v_now
        where id = v_m.id;

        insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
        select
          p, 'refund', v_m.entry_fee, 'posted',
          'dispute-refund:' || v_ref || ':' || p::text,
          'Dispute void · entry refunded', trim(p_reason),
          jsonb_build_object('dispute_id', p_dispute_id, 'match_id', v_m.id), v_now
        from (values (v_m.player_a), (v_m.player_b)) as players(p)
        where p is not null
        on conflict (type, reference) where reference is not null do nothing;

        update public.wallets
        set available_balance = available_balance + v_m.entry_fee,
            locked_escrow_balance = greatest(0, locked_escrow_balance - v_m.entry_fee)
        where user_id in (v_m.player_a, v_m.player_b);
      end if;
    else
      v_penalize := p_action in ('award_a_penalize_b', 'award_b_penalize_a');
      v_winner := case p_action
        when 'award_a' then v_pa
        when 'award_a_penalize_b' then v_pa
        else v_pb
      end;
      if v_penalize then
        v_loser := case when v_winner is not distinct from v_pa then v_pb else v_pa end;
      end if;
      v_fee := round(v_pot * v_fee_pct / 100.0, 2);
      v_payout := round(v_pot - v_fee, 2);

      update public.disputes
      set status = 'resolved', resolution = p_action::public.dispute_resolution,
          resolution_note = trim(p_reason), resolved_by = v_uid, resolved_at = v_now
      where id = p_dispute_id
      returning * into v_updated;

      if v_has_match then
        update public.matches
        set status = 'completed', winner_id = v_winner, payout_amount = v_payout, completed_at = v_now
        where id = v_m.id;

        if v_winner is not null then
          update public.wallets
          set available_balance = available_balance + v_payout,
              locked_escrow_balance = greatest(0, locked_escrow_balance - v_m.entry_fee)
          where user_id = v_winner;

          insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
          values (
            v_winner, 'prize_payout', v_payout, 'posted', 'dispute-payout:' || v_ref,
            'Dispute award · prize payment', trim(p_reason),
            jsonb_build_object('dispute_id', p_dispute_id, 'match_id', v_m.id, 'pot', v_pot, 'fee_pct', v_fee_pct), v_now
          )
          on conflict (type, reference) where reference is not null do nothing;
        end if;

        update public.wallets
        set locked_escrow_balance = greatest(0, locked_escrow_balance - v_m.entry_fee)
        where user_id in (v_m.player_a, v_m.player_b)
          and user_id is distinct from v_winner;

        insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
        values (
          null, 'platform_fee', v_fee, 'posted', 'dispute-fee:' || v_ref,
          'Platform fee · dispute settled match', trim(p_reason),
          jsonb_build_object('dispute_id', p_dispute_id, 'match_id', v_m.id, 'fee_pct', v_fee_pct, 'pot', v_pot), v_now
        )
        on conflict (type, reference) where reference is not null do nothing;
      end if;

      -- False-report penalty: run the Owner-configured strike ladder on the losing reporter.
      if v_penalize and v_loser is not null then
        v_penalty := public.apply_false_report_strike(
          v_loser,
          v_d.match_id,
          p_dispute_id,
          null,
          'dispute:' || p_dispute_id::text,
          'False score report confirmed in dispute: ' || trim(p_reason),
          v_uid,
          v_role
        );
      end if;
    end if;
  else
    raise exception 'INVALID_ACTION';
  end if;

  -- Escalating keeps the linked anti-cheat signals open for the Manager's ruling.
  if p_action <> 'escalate' then
    update public.anti_cheat_flags
    set resolved = true, resolved_by = v_uid, resolved_at = v_now
    where resolved = false
      and (dispute_id = p_dispute_id or (v_d.match_id is not null and match_id = v_d.match_id));
  end if;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason,
    before_state, after_state
  ) values (
    v_uid, v_actor, coalesce(v_role, 'support'::public.app_role), 'dispute.' || p_action, 'disputes', p_dispute_id::text,
    'Dispute ' || initcap(replace(p_action, '_', ' ')) || ' — ' || coalesce(v_d.reason, ''),
    trim(p_reason), to_jsonb(v_d),
    to_jsonb(v_updated) || case
      when v_penalty is null then '{}'::jsonb
      else jsonb_build_object('penalty', v_penalty || jsonb_build_object('timestamp', v_now))
    end
  );

  return v_updated;
end;
$$;

-- ----------------------------------------------------------------------------
-- Grants
-- ----------------------------------------------------------------------------
revoke all on function public.disqualify_tournament_game(text, uuid, text, uuid, public.app_role) from public, anon, authenticated;
revoke all on function public.disqualify_tournament_player(text, uuid, text, uuid, public.app_role) from public, anon, authenticated;
grant execute on function public.disqualify_tournament_game(text, uuid, text, uuid, public.app_role) to service_role;
grant execute on function public.disqualify_tournament_player(text, uuid, text, uuid, public.app_role) to service_role;
