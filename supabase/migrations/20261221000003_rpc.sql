-- ============================================================================
-- VANTA Skill Arena — 0003 RPCs: scoring engine, wallet, withdrawals, disputes, KYC
-- Every mutating function is SECURITY DEFINER and re-checks RBAC with
-- public.has_permission(); amounts are rounded to cents; all staff actions
-- append to staff_audit_logs.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Scoring engine helpers
-- ----------------------------------------------------------------------------
create or replace function public.calc_placement_bonus(p_tiers jsonb, p_placement integer)
returns numeric
language sql
immutable
as $$
  select coalesce((
    select (tier ->> 'points')::numeric
    from jsonb_array_elements(coalesce(p_tiers, '[]'::jsonb)) as tier
    where p_placement is not null
      and p_placement between (tier ->> 'rankFrom')::integer and (tier ->> 'rankTo')::integer
    order by (tier ->> 'rankFrom')::integer
    limit 1
  ), 0);
$$;

-- One game score = counted kills * points per kill + placement bonus tier.
create or replace function public.calc_game_points(
  p_points_per_kill numeric,
  p_kill_cap integer,
  p_placement_tiers jsonb,
  p_kills integer,
  p_placement integer
)
returns numeric
language sql
immutable
as $$
  select round(
    least(greatest(coalesce(p_kills, 0), 0), coalesce(p_kill_cap, greatest(coalesce(p_kills, 0), 0)))
      * coalesce(p_points_per_kill, 0)
    + public.calc_placement_bonus(p_placement_tiers, nullif(coalesce(p_placement, 0), 0)),
    2
  );
$$;

grant execute on function public.calc_placement_bonus(jsonb, integer) to anon, authenticated;
grant execute on function public.calc_game_points(numeric, integer, jsonb, integer, integer) to anon, authenticated;

-- ----------------------------------------------------------------------------
-- Tournament: submit a game result (scored by the live point system)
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

  insert into public.tournament_submissions (
    tournament_id, user_id, kills, placement, calculated_points, video_id, video_timestamp, breakdown
  ) values (
    p_tournament_id, v_uid, p_kills, p_placement, v_points, p_video_id, v_ts,
    jsonb_build_object(
      'point_system_id', v_ps.id,
      'point_system_name', v_ps.name,
      'points_per_kill', v_ps.points_per_kill,
      'kill_cap', v_ps.kill_cap,
      'counted_kills', least(p_kills, coalesce(v_ps.kill_cap, p_kills)),
      'placement_points', public.calc_placement_bonus(v_ps.placement_tiers, p_placement)
    )
  )
  returning * into v_row;

  return v_row;
end;
$$;

-- ----------------------------------------------------------------------------
-- Tournament leaderboard: best-of-N games per player, live point system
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
-- Tournament registration: locks entry fee into escrow
-- ----------------------------------------------------------------------------
create or replace function public.register_for_tournament(p_tournament_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_t public.tournaments;
  v_w public.wallets;
  v_entrants integer;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_t from public.tournaments where id = p_tournament_id for update;
  if not found then
    raise exception 'TOURNAMENT_NOT_FOUND';
  end if;
  if v_t.status <> 'scheduled' or v_t.starts_at <= now() then
    raise exception 'REGISTRATION_CLOSED';
  end if;
  if exists (
    select 1 from public.tournament_registrations where tournament_id = v_t.id and user_id = v_uid
  ) then
    raise exception 'ALREADY_REGISTERED';
  end if;
  select count(*) into v_entrants from public.tournament_registrations where tournament_id = v_t.id;
  if v_entrants >= v_t.capacity then
    raise exception 'TOURNAMENT_FULL';
  end if;

  select * into v_w from public.wallets where user_id = v_uid for update;
  if not found then
    raise exception 'WALLET_NOT_FOUND';
  end if;
  if v_w.available_balance < v_t.entry_fee then
    raise exception 'INSUFFICIENT_FUNDS';
  end if;

  update public.wallets
  set available_balance = available_balance - v_t.entry_fee,
      locked_escrow_balance = locked_escrow_balance + v_t.entry_fee
  where user_id = v_uid;

  insert into public.tournament_registrations (tournament_id, user_id, seed)
  values (v_t.id, v_uid, v_entrants + 1);

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, posted_at)
  values (
    v_uid, 'entry_lock', -v_t.entry_fee, 'posted',
    'tournament:' || v_t.id || ':' || v_uid::text,
    'Tournament entry · ' || v_t.title, 'Entry locked in escrow', now()
  )
  on conflict (type, reference) where reference is not null do nothing;

  return jsonb_build_object(
    'tournament_id', v_t.id,
    'spot', v_entrants + 1,
    'entry_fee', v_t.entry_fee,
    'prize_pool', public.calc_tournament_prize_pool(v_t.id)
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- Withdrawals: player request + staff review with Owner > threshold rule
-- ----------------------------------------------------------------------------
create or replace function public.request_withdrawal(
  p_method text,
  p_destination text,
  p_amount numeric
)
returns public.withdrawals
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_settings public.platform_settings;
  v_w public.wallets;
  v_month text := to_char(now(), 'YYYY-MM');
  v_used integer;
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_fee numeric := 0;
  v_net numeric;
  v_row public.withdrawals;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if p_method is null or p_method not in ('paypal', 'venmo') then
    raise exception 'INVALID_METHOD';
  end if;
  if coalesce(trim(p_destination), '') = '' then
    raise exception 'DESTINATION_REQUIRED';
  end if;

  select * into v_settings from public.platform_settings where id;
  if v_amount < v_settings.min_withdrawal then
    raise exception 'BELOW_MIN_WITHDRAWAL';
  end if;

  select * into v_w from public.wallets where user_id = v_uid for update;
  if not found then
    raise exception 'WALLET_NOT_FOUND';
  end if;
  if v_w.withdrawal_month_key <> v_month then
    v_used := 0;
  else
    v_used := v_w.withdrawals_this_month;
  end if;
  if v_used >= v_settings.free_monthly_withdrawals then
    v_fee := v_settings.extra_withdrawal_fee;
  end if;
  v_net := round(v_amount - v_fee, 2);
  if v_net <= 0 then
    raise exception 'AMOUNT_TOO_LOW_FOR_FEE';
  end if;
  if v_w.available_balance < v_amount then
    raise exception 'INSUFFICIENT_FUNDS';
  end if;

  update public.wallets
  set available_balance = available_balance - v_amount,
      withdrawals_this_month = v_used + 1,
      withdrawal_month_key = v_month
  where user_id = v_uid;

  insert into public.withdrawals (user_id, method, destination, amount, fee, net, status)
  values (v_uid, p_method, trim(p_destination), v_amount, v_fee, v_net, 'pending_review')
  returning * into v_row;

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata)
  values (
    v_uid, 'withdrawal_request', -v_amount, 'pending', v_row.id::text,
    'Withdrawal request · ' || initcap(p_method), trim(p_destination),
    jsonb_build_object('withdrawal_id', v_row.id, 'fee', v_fee, 'net', v_net)
  );

  return v_row;
end;
$$;

create or replace function public.review_withdrawal(
  p_id uuid,
  p_action text,
  p_reason text
)
returns public.withdrawals
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role public.app_role := public.current_app_role();
  v_actor text;
  v_item public.withdrawals;
  v_updated public.withdrawals;
  v_settings public.platform_settings;
  v_high boolean;
  v_new_status public.withdrawal_status;
  v_now timestamptz := now();
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if not public.has_permission('payouts.review') then
    raise exception 'FORBIDDEN';
  end if;
  if p_reason is null or char_length(trim(p_reason)) < 3 then
    raise exception 'REASON_REQUIRED';
  end if;

  select * into v_item from public.withdrawals where id = p_id for update;
  if not found then
    raise exception 'WITHDRAWAL_NOT_FOUND';
  end if;
  select * into v_settings from public.platform_settings where id;
  v_high := v_item.amount > v_settings.high_dollar_payout_threshold;
  select username into v_actor from public.profiles where id = v_uid;

  if p_action = 'approve' then
    if v_item.status not in ('pending_review', 'pending_owner_approval') then
      raise exception 'INVALID_STATUS';
    end if;
    if v_high and not public.has_permission('payouts.high_value') then
      raise exception 'OWNER_APPROVAL_REQUIRED: withdrawals above threshold need Owner final approval';
    end if;
    v_new_status := 'approved';
  elsif p_action = 'send_to_owner' then
    if v_item.status not in ('pending_review', 'pending_owner_approval') then
      raise exception 'INVALID_STATUS';
    end if;
    if not v_high then
      raise exception 'NOT_HIGH_VALUE';
    end if;
    v_new_status := 'pending_owner_approval';
  elsif p_action = 'reject' then
    if v_item.status not in ('pending_review', 'pending_owner_approval') then
      raise exception 'INVALID_STATUS';
    end if;
    v_new_status := 'rejected';
  elsif p_action = 'mark_paid' then
    if v_item.status <> 'approved' then
      raise exception 'MUST_BE_APPROVED';
    end if;
    if v_high and not public.has_permission('payouts.high_value') then
      raise exception 'OWNER_APPROVAL_REQUIRED: only the Owner can release high-dollar withdrawals';
    end if;
    v_new_status := 'paid';
  else
    raise exception 'INVALID_ACTION';
  end if;

  update public.withdrawals
  set status = v_new_status,
      reviewed_by = v_uid,
      reviewed_at = v_now,
      review_note = trim(p_reason),
      paid_at = case when v_new_status = 'paid' then v_now else paid_at end
  where id = p_id
  returning * into v_updated;

  if p_action = 'reject' then
    update public.wallets
    set available_balance = available_balance + v_item.amount
    where user_id = v_item.user_id;

    update public.ledger_transactions
    set status = 'voided'
    where type = 'withdrawal_request' and reference = v_item.id::text and status = 'pending';

    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      v_item.user_id, 'refund', v_item.amount, 'posted', 'withdrawal-refund:' || v_item.id::text,
      'Withdrawal rejected · refund', trim(p_reason),
      jsonb_build_object('withdrawal_id', v_item.id), v_now
    )
    on conflict (type, reference) where reference is not null do nothing;
  elsif p_action = 'mark_paid' then
    update public.ledger_transactions
    set status = 'posted'
    where type = 'withdrawal_request' and reference = v_item.id::text and status = 'pending';

    -- Zero-amount marker row: records the release without double-debiting the wallet.
    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      null, 'withdrawal_payout', 0, 'posted', 'withdrawal-payout:' || v_item.id::text,
      'Withdrawal paid · ' || initcap(v_item.method),
      'Net ' || v_item.net::text || ' to ' || v_item.destination,
      jsonb_build_object(
        'withdrawal_id', v_item.id, 'user_id', v_item.user_id, 'amount', v_item.amount,
        'fee', v_item.fee, 'net', v_item.net, 'method', v_item.method, 'released_by', v_actor
      ),
      v_now
    )
    on conflict (type, reference) where reference is not null do nothing;
  end if;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason,
    before_state, after_state
  ) values (
    v_uid, v_actor, coalesce(v_role, 'manager'::public.app_role), 'payout.' || p_action, 'withdrawals', p_id::text,
    'Withdrawal ' || initcap(replace(p_action, '_', ' ')) || ' — $' || v_item.amount::text || ' for user ' || v_item.user_id::text,
    trim(p_reason), to_jsonb(v_item), to_jsonb(v_updated)
  );

  return v_updated;
end;
$$;

-- ----------------------------------------------------------------------------
-- Disputes: award win / void & refund / escalate (Support) + Manager override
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

  elsif p_action in ('award_a', 'award_b', 'void_refund') then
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
      v_winner := case p_action when 'award_a' then v_pa else v_pb end;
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
    trim(p_reason), to_jsonb(v_d), to_jsonb(v_updated)
  );

  return v_updated;
end;
$$;

-- ----------------------------------------------------------------------------
-- KYC review (HR): 18+ and state block rules enforced server-side
-- ----------------------------------------------------------------------------
create or replace function public.review_kyc(
  p_id uuid,
  p_decision public.kyc_status,
  p_note text
)
returns public.kyc_records
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role public.app_role := public.current_app_role();
  v_actor text;
  v_rec public.kyc_records;
  v_updated public.kyc_records;
  v_now timestamptz := now();
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if not public.has_permission('kyc.review') then
    raise exception 'FORBIDDEN';
  end if;
  if p_decision not in ('verified', 'rejected') then
    raise exception 'INVALID_DECISION';
  end if;
  if p_note is null or char_length(trim(p_note)) < 3 then
    raise exception 'NOTE_REQUIRED';
  end if;

  select * into v_rec from public.kyc_records where id = p_id for update;
  if not found then
    raise exception 'KYC_NOT_FOUND';
  end if;
  if v_rec.status <> 'pending' then
    raise exception 'ALREADY_REVIEWED';
  end if;

  if p_decision = 'verified' then
    if v_rec.age < 18 then
      raise exception 'UNDERAGE: cannot approve a player under 18';
    end if;
    if exists (
      select 1 from public.geo_block_rules
      where state_code = v_rec.state_code and is_active
    ) then
      raise exception 'STATE_BLOCKED: applicant is in a restricted state';
    end if;
  end if;

  select username into v_actor from public.profiles where id = v_uid;

  update public.kyc_records
  set status = p_decision, note = trim(p_note), reviewed_by = v_uid, reviewed_at = v_now
  where id = p_id
  returning * into v_updated;

  update public.profiles
  set kyc_status = case when p_decision = 'verified' then 'verified'::public.kyc_status else 'rejected'::public.kyc_status end
  where id = v_rec.user_id;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason,
    before_state, after_state
  ) values (
    v_uid, v_actor, coalesce(v_role, 'hr'::public.app_role),
    case when p_decision = 'verified' then 'kyc.approve' else 'kyc.reject' end,
    'profiles', coalesce(v_rec.username, v_rec.id::text),
    'KYC ' || p_decision || ' for ' || coalesce(v_rec.username, 'player') || ' (' || v_rec.state_code || ', age ' || v_rec.age || ')',
    trim(p_note),
    jsonb_build_object('kyc_status', v_rec.status),
    jsonb_build_object('kyc_status', p_decision)
  );

  return v_updated;
end;
$$;

-- ----------------------------------------------------------------------------
-- Support tickets: resolve with note + support metric
-- ----------------------------------------------------------------------------
create or replace function public.resolve_support_ticket(p_ticket_id uuid, p_note text)
returns public.support_tickets
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role public.app_role := public.current_app_role();
  v_actor text;
  v_ticket public.support_tickets;
  v_updated public.support_tickets;
  v_now timestamptz := now();
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if not public.has_permission('tickets.manage') then
    raise exception 'FORBIDDEN';
  end if;
  if p_note is null or char_length(trim(p_note)) < 3 then
    raise exception 'NOTE_REQUIRED';
  end if;

  select * into v_ticket from public.support_tickets where id = p_ticket_id for update;
  if not found then
    raise exception 'TICKET_NOT_FOUND';
  end if;
  if v_ticket.status <> 'open' then
    raise exception 'ALREADY_RESOLVED';
  end if;

  select username into v_actor from public.profiles where id = v_uid;

  update public.support_tickets
  set status = 'resolved', resolution_note = trim(p_note), resolved_at = v_now,
      assignee_id = coalesce(assignee_id, v_uid)
  where id = p_ticket_id
  returning * into v_updated;

  update public.profiles
  set avg_resolution_mins = round(
        (avg_resolution_mins * tickets_resolved
          + greatest(1, extract(epoch from (v_now - v_ticket.created_at)) / 60.0))
        / (tickets_resolved + 1)
      )::integer,
      tickets_resolved = tickets_resolved + 1,
      last_active_at = v_now
  where id = v_uid;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason,
    before_state, after_state
  ) values (
    v_uid, v_actor, coalesce(v_role, 'support'::public.app_role), 'ticket.resolve', 'support_tickets', p_ticket_id::text,
    'Resolved support ticket "' || v_ticket.subject || '"', trim(p_note),
    jsonb_build_object('status', v_ticket.status), jsonb_build_object('status', 'resolved')
  );

  return v_updated;
end;
$$;

-- ----------------------------------------------------------------------------
-- Function privileges: mutating RPCs are for authenticated users only.
-- ----------------------------------------------------------------------------
revoke all on function public.submit_tournament_result(text, integer, integer, text, text) from public, anon;
revoke all on function public.get_tournament_leaderboard(text) from public, anon;
revoke all on function public.register_for_tournament(text) from public, anon;
revoke all on function public.request_withdrawal(text, text, numeric) from public, anon;
revoke all on function public.review_withdrawal(uuid, text, text) from public, anon;
revoke all on function public.resolve_dispute(uuid, text, text) from public, anon;
revoke all on function public.review_kyc(uuid, public.kyc_status, text) from public, anon;
revoke all on function public.resolve_support_ticket(uuid, text) from public, anon;

grant execute on function public.submit_tournament_result(text, integer, integer, text, text) to authenticated;
grant execute on function public.get_tournament_leaderboard(text) to authenticated;
grant execute on function public.register_for_tournament(text) to authenticated;
grant execute on function public.request_withdrawal(text, text, numeric) to authenticated;
grant execute on function public.review_withdrawal(uuid, text, text) to authenticated;
grant execute on function public.resolve_dispute(uuid, text, text) to authenticated;
grant execute on function public.review_kyc(uuid, public.kyc_status, text) to authenticated;
grant execute on function public.resolve_support_ticket(uuid, text) to authenticated;
