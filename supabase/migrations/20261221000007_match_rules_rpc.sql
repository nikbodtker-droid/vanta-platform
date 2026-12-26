-- ============================================================================
-- VANTA Skill Arena — 0007 Match rules, timers, refund engine & 3-strike RPCs
-- PostgreSQL 15+ / Supabase. Run after 0006 (enum values are usable here).
--
-- Staff/system functions (service_role only, invoked by admin-match-rules and
-- other trusted backend code):
--   apply_false_report_strike  — configurable fine ladder, SR, suspension, ban,
--                                100% wallet forfeiture + blacklist
--   apply_no_show_strike       — -15 SR + No-Show Strike + cooldown threshold
--   expire_abandoned_match     — expired + -10 SR both + abandonment refund rule
-- Player-facing functions (authenticated):
--   cancel_h2h_mutual          — both players request => instant 100% refund, $0 fee
--   claim_match_no_show        — claim after check-in deadline with proof upload
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) False-report strike ladder.
--    Fine order: Available Cash first, then Play Credits.
--    Ban tiers: remaining balance is always confiscated (logged separately as
--    ban_forfeiture when a 100% removal tier or after the fine) and linked
--    gamertags, Twitch ID and withdrawal handles are blacklisted.
-- ----------------------------------------------------------------------------
create or replace function public.apply_false_report_strike(
  p_user uuid,
  p_match_id uuid default null,
  p_dispute_id uuid default null,
  p_tournament_id text default null,
  p_reference text default null,
  p_reason text default 'False score report confirmed.',
  p_actor uuid default null,
  p_actor_role public.app_role default 'manager'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.profiles;
  v_rules public.match_rules_settings;
  v_wallet public.wallets;
  v_existing public.strikes;
  v_strike public.strikes;
  v_tiers jsonb;
  v_tier jsonb;
  v_count integer;
  v_idx integer;
  v_fine_type text;
  v_fine_value numeric;
  v_action text;
  v_sr integer;
  v_days integer;
  v_ref text;
  v_avail numeric;
  v_play numeric;
  v_total numeric;
  v_raw numeric;
  v_fine numeric := 0;
  v_forfeit numeric := 0;
  v_from_avail numeric := 0;
  v_from_play numeric := 0;
  v_f_avail numeric := 0;
  v_f_play numeric := 0;
  v_new_avail numeric;
  v_new_play numeric;
  v_susp_until timestamptz;
  v_gamertags text[];
  v_handles text[];
  v_blacklist jsonb;
begin
  if p_user is null then
    raise exception 'USER_REQUIRED';
  end if;
  if coalesce(trim(p_reason), '') = '' then
    raise exception 'REASON_REQUIRED';
  end if;

  select * into v_user from public.profiles where id = p_user for update;
  if not found then
    raise exception 'USER_NOT_FOUND';
  end if;

  -- Idempotency: one false-report strike per reference (dispute / tournament DQ).
  v_ref := nullif(trim(coalesce(p_reference, '')), '');
  if v_ref is not null then
    select * into v_existing from public.strikes
      where kind = 'false_report' and user_id = p_user and reference = v_ref;
    if found then
      return jsonb_build_object(
        'applied', false,
        'strike_id', v_existing.id,
        'tier', v_existing.tier_label,
        'fine_charged', v_existing.fine_charged,
        'forfeited', v_existing.forfeited,
        'sr_deduction', v_existing.sr_deduction,
        'action', v_existing.action,
        'banned', v_existing.banned
      );
    end if;
  else
    v_ref := 'strike:' || gen_random_uuid()::text;
  end if;

  select * into v_rules from public.match_rules_settings where id = true;
  v_tiers := coalesce(v_rules.strike_tiers, '[]'::jsonb);
  if jsonb_array_length(v_tiers) = 0 then
    raise exception 'NO_STRIKE_TIERS';
  end if;

  select count(*) into v_count from public.strikes
    where kind = 'false_report' and user_id = p_user;
  v_idx := least(v_count, jsonb_array_length(v_tiers) - 1);
  v_tier := v_tiers -> v_idx;
  v_fine_type := coalesce(nullif(v_tier ->> 'fineType', ''), 'fixed');
  v_fine_value := greatest(0, coalesce((v_tier ->> 'fineValue')::numeric, 5));
  v_sr := greatest(0, coalesce((v_tier ->> 'srDeduction')::integer, 25));
  v_action := coalesce(nullif(v_tier ->> 'action', ''), 'warning');

  insert into public.wallets (user_id) values (p_user) on conflict (user_id) do nothing;
  select * into v_wallet from public.wallets where user_id = p_user for update;

  v_avail := coalesce(v_wallet.available_balance, 0);
  v_play := coalesce(v_wallet.play_credits_balance, 0);
  v_total := round(v_avail + v_play, 2);

  if v_fine_type = 'percent' then
    v_raw := round(v_total * least(100, v_fine_value) / 100.0, 2);
  else
    v_raw := round(v_fine_value, 2);
  end if;

  if v_action = 'ban' then
    if v_fine_type = 'percent' and v_fine_value >= 100 then
      -- 100% balance removal is booked in full as ban_forfeiture.
      v_fine := 0;
      v_forfeit := v_total;
    else
      v_fine := least(v_raw, v_total);
      v_forfeit := round(v_total - v_fine, 2);
    end if;
  else
    v_fine := least(v_raw, v_total);
    v_forfeit := 0;
  end if;

  -- Deduct the fine: Available Cash first, then Play Credits.
  v_from_avail := least(v_avail, v_fine);
  v_from_play := round(v_fine - v_from_avail, 2);
  v_new_avail := round(v_avail - v_from_avail, 2);
  v_new_play := round(v_play - v_from_play, 2);

  -- Confiscate the remaining balance on ban tiers.
  if v_forfeit > 0 then
    v_f_avail := least(v_new_avail, v_forfeit);
    v_f_play := round(v_forfeit - v_f_avail, 2);
    v_new_avail := round(v_new_avail - v_f_avail, 2);
    v_new_play := round(v_new_play - v_f_play, 2);
  end if;

  update public.wallets
  set available_balance = greatest(0, v_new_avail),
      play_credits_balance = greatest(0, v_new_play)
  where user_id = p_user;

  if v_fine > 0 then
    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      p_user, 'false_report_penalty', -v_fine, 'posted', v_ref,
      'Strike ' || (v_idx + 1) || ' false-report penalty',
      'Available Cash $' || to_char(v_from_avail, 'FM999999990.00') || ' + Play Credits $' || to_char(v_from_play, 'FM999999990.00'),
      jsonb_build_object(
        'tier_index', v_idx, 'fine_type', v_fine_type, 'fine_value', v_fine_value,
        'fine_charged', v_fine, 'from_available', v_from_avail, 'from_play_credits', v_from_play,
        'match_id', p_match_id, 'dispute_id', p_dispute_id, 'tournament_id', p_tournament_id,
        'reason', trim(p_reason)
      ),
      now()
    )
    on conflict (type, reference) where reference is not null do nothing;
  end if;

  if v_forfeit > 0 then
    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      p_user, 'ban_forfeiture', -v_forfeit, 'posted', v_ref || ':forfeiture',
      'Permanent ban forfeiture · Strike ' || (v_idx + 1),
      'Remaining wallet confiscated · Available Cash $' || to_char(v_f_avail, 'FM999999990.00') || ' + Play Credits $' || to_char(v_f_play, 'FM999999990.00'),
      jsonb_build_object(
        'tier_index', v_idx, 'forfeited', v_forfeit, 'from_available', v_f_avail, 'from_play_credits', v_f_play,
        'match_id', p_match_id, 'dispute_id', p_dispute_id, 'tournament_id', p_tournament_id,
        'reason', trim(p_reason)
      ),
      now()
    )
    on conflict (type, reference) where reference is not null do nothing;
  end if;

  v_days := case v_action
    when 'suspend_24h' then 1
    when 'suspend_3d' then 3
    when 'suspend_7d' then 7
    else null
  end;
  if v_days is not null then
    v_susp_until := now() + make_interval(days => v_days);
  end if;

  if v_action = 'ban' then
    select coalesce(array_agg(distinct value), '{}'::text[]) into v_gamertags
      from jsonb_each_text(coalesce(v_user.linked_gamertags, '{}'::jsonb))
      where value is not null and value <> '';
    if not (v_user.username = any(v_gamertags)) then
      v_gamertags := array_append(v_gamertags, v_user.username);
    end if;
    select coalesce(array_agg(distinct destination), '{}'::text[]) into v_handles
      from public.withdrawals
      where user_id = p_user and destination is not null and destination <> '';
    v_blacklist := jsonb_build_object(
      'gamertags', to_jsonb(v_gamertags),
      'twitch_id', v_user.twitch_user_id,
      'payout_handles', to_jsonb(v_handles),
      'at', now()
    );
  end if;

  -- Permanent bans are sticky: a suspension/warning tier never downgrades a banned account.
  update public.profiles
  set skill_rating = greatest(0, skill_rating - v_sr),
      false_report_strikes = v_count + 1,
      account_status = case
        when account_status = 'banned' then 'banned'
        when v_action = 'ban' then 'banned'
        when v_days is not null then 'suspended'
        else account_status
      end,
      suspended_until = case
        when account_status = 'banned' then suspended_until
        when v_days is not null then v_susp_until
        else suspended_until
      end,
      banned_at = case when v_action = 'ban' then coalesce(banned_at, now()) else banned_at end
  where id = p_user;

  insert into public.strikes (
    user_id, kind, tier_index, tier_label, fine_type, fine_value, fine_charged, forfeited,
    sr_deduction, action, suspension_days, suspended_until, banned, blacklist,
    match_id, dispute_id, tournament_id, reference, reason, issued_by, issued_by_role
  ) values (
    p_user, 'false_report', v_idx, 'Strike ' || (v_idx + 1), v_fine_type, v_fine_value, v_fine, v_forfeit,
    v_sr, v_action, v_days, v_susp_until, (v_action = 'ban'), v_blacklist,
    p_match_id, p_dispute_id, p_tournament_id, v_ref, trim(p_reason), p_actor, p_actor_role
  )
  returning * into v_strike;

  if v_action = 'ban' then
    insert into public.ban_blacklist (user_id, gamertags, twitch_id, payout_handles, strike_id)
    values (
      p_user,
      coalesce(array(select jsonb_array_elements_text(v_blacklist -> 'gamertags')), '{}'::text[]),
      v_user.twitch_user_id,
      coalesce(array(select jsonb_array_elements_text(v_blacklist -> 'payout_handles')), '{}'::text[]),
      v_strike.id
    );
  end if;

  return jsonb_build_object(
    'applied', true,
    'strike_id', v_strike.id,
    'user_id', p_user,
    'strike_number', v_count + 1,
    'tier_index', v_idx,
    'tier', v_strike.tier_label,
    'fine_type', v_fine_type,
    'fine_value', v_fine_value,
    'fine_raw', v_raw,
    'fine_charged', v_fine,
    'forfeited', v_forfeit,
    'wallet_before', v_total,
    'wallet_after', round(greatest(0, v_new_avail) + greatest(0, v_new_play), 2),
    'sr_deduction', v_sr,
    'action', v_action,
    'suspension_days', v_days,
    'suspended_until', v_susp_until,
    'banned', (v_action = 'ban'),
    'blacklist', v_blacklist,
    'reference', v_ref
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 2) No-Show Strike: -15 SR, counter + optional 24h matchmaking cooldown when
--    the player reaches max_no_show_strikes.
-- ----------------------------------------------------------------------------
create or replace function public.apply_no_show_strike(
  p_user uuid,
  p_match_id uuid default null,
  p_reason text default 'No-show: did not check in before the lobby timer ended.',
  p_reference text default null,
  p_actor uuid default null,
  p_actor_role public.app_role default 'manager'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rules public.match_rules_settings;
  v_existing public.strikes;
  v_count integer;
  v_max integer;
  v_cooldown timestamptz;
  v_cooldown_applied boolean := false;
  v_strike public.strikes;
  v_ref text;
begin
  if p_user is null then
    raise exception 'USER_REQUIRED';
  end if;
  perform 1 from public.profiles where id = p_user for update;
  if not found then
    raise exception 'USER_NOT_FOUND';
  end if;

  -- Idempotency: replaying the same no-show reference returns the existing strike.
  v_ref := nullif(trim(coalesce(p_reference, '')), '');
  if v_ref is not null then
    select * into v_existing from public.strikes
      where kind = 'no_show' and user_id = p_user and reference = v_ref;
    if found then
      select count(*) into v_count from public.strikes where kind = 'no_show' and user_id = p_user;
      return jsonb_build_object(
        'strike_id', v_existing.id,
        'user_id', p_user,
        'no_show_strikes', v_count,
        'sr_deduction', v_existing.sr_deduction,
        'cooldown_applied', false,
        'no_show_cooldown_until', null,
        'applied', false
      );
    end if;
  end if;

  select * into v_rules from public.match_rules_settings where id = true;
  v_max := greatest(1, coalesce(v_rules.max_no_show_strikes, 3));

  select count(*) into v_count from public.strikes where kind = 'no_show' and user_id = p_user;
  v_count := v_count + 1;
  if v_count >= v_max then
    v_cooldown := now() + interval '24 hours';
    v_cooldown_applied := true;
    update public.profiles
      set skill_rating = greatest(0, skill_rating - 15),
          no_show_strikes = v_count,
          no_show_cooldown_until = greatest(coalesce(no_show_cooldown_until, now()), v_cooldown)
      where id = p_user;
  else
    update public.profiles
      set skill_rating = greatest(0, skill_rating - 15),
          no_show_strikes = v_count
      where id = p_user;
  end if;

  insert into public.strikes (
    user_id, kind, tier_label, sr_deduction, action, match_id, reference, reason, issued_by, issued_by_role
  ) values (
    p_user, 'no_show', 'No-Show Strike', 15, 'no_show', p_match_id, v_ref, trim(p_reason), p_actor, p_actor_role
  )
  returning * into v_strike;

  return jsonb_build_object(
    'strike_id', v_strike.id,
    'user_id', p_user,
    'no_show_strikes', v_count,
    'max_no_show_strikes', v_max,
    'sr_deduction', 15,
    'cooldown_applied', v_cooldown_applied,
    'no_show_cooldown_until', case when v_cooldown_applied then v_cooldown else null end
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 3) Match expiration rule: in-progress (`live`) match past match_deadline with
--    no score report => `expired`, -10 SR to both players and the configured
--    abandonment rule:
--      abandonment_refund_pct = 0  -> Forfeit Both (no refunds)
--      abandonment_refund_pct > 0  -> refund that % of each entry (original
--                                     Play Credits / cash split preserved),
--                                     remainder kept as abandonment fee.
-- ----------------------------------------------------------------------------
create or replace function public.expire_abandoned_match(
  p_match_id uuid,
  p_actor uuid default null,
  p_actor_role public.app_role default 'manager'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match public.matches;
  v_rules public.match_rules_settings;
  v_pct integer;
  v_refund numeric;
  v_fee numeric;
  v_player uuid;
  v_spend jsonb;
  v_split jsonb;
  v_refunded_credits numeric;
  v_refund_splits jsonb := '[]'::jsonb;
begin
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_match.status <> 'live' or v_match.match_deadline is null or v_match.match_deadline > now() then
    return jsonb_build_object('expired', false);
  end if;

  select * into v_rules from public.match_rules_settings where id = true;
  v_pct := least(100, greatest(0, coalesce(v_rules.abandonment_refund_pct, 0)));
  v_refund := round(v_match.entry_fee * v_pct / 100.0, 2);
  v_fee := round(v_match.entry_fee - v_refund, 2);

  foreach v_player in array array[v_match.player_a, v_match.player_b] loop
    if v_player is null then
      continue;
    end if;
    v_spend := case when v_player = v_match.player_a then coalesce(v_match.player_a_spend, '{}'::jsonb) else coalesce(v_match.player_b_spend, '{}'::jsonb) end;

    if v_refund > 0 then
      v_refunded_credits := round(least(v_refund, greatest(0, coalesce((v_spend ->> 'play_credits')::numeric, 0)) * v_pct / 100.0), 2);
      v_split := jsonb_build_object('play_credits', v_refunded_credits);
      perform public.refund_entry_split(
        v_player,
        v_refund,
        v_split,
        'abandon-refund:' || v_match.id::text || ':' || v_player::text,
        'Abandonment refund (' || v_pct || '%) · ' || v_match.format_name,
        'Match expired with no score report · Play Credits $' || to_char(v_refunded_credits, 'FM999999990.00')
          || ' + Available Cash $' || to_char(v_refund - v_refunded_credits, 'FM999999990.00'),
        v_match.entry_fee
      );
      if v_fee > 0 then
        insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
        values (
          v_player, 'adjustment', 0, 'posted', 'abandon-fee:' || v_match.id::text || ':' || v_player::text,
          'Abandonment fee kept (' || (100 - v_pct) || '%) · ' || v_match.format_name,
          '$' || to_char(v_fee, 'FM999999990.00') || ' kept from the $' || to_char(v_match.entry_fee, 'FM999999990.00') || ' entry (no extra charge)',
          jsonb_build_object('match_id', v_match.id, 'refund_pct', v_pct, 'refund', v_refund, 'fee', v_fee), now()
        )
        on conflict (type, reference) where reference is not null do nothing;
      end if;
      v_refund_splits := v_refund_splits || jsonb_build_array(jsonb_build_object(
        'user_id', v_player, 'refund', v_refund, 'play_credits', v_refunded_credits, 'cash', round(v_refund - v_refunded_credits, 2)
      ));
    elsif v_fee > 0 then
      insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
      values (
        v_player, 'adjustment', 0, 'posted', 'abandon-fee:' || v_match.id::text || ':' || v_player::text,
        'Abandonment forfeiture · Forfeit Both · ' || v_match.format_name,
        '$' || to_char(v_match.entry_fee, 'FM999999990.00') || ' entry kept under Forfeit Both (no refund issued)',
        jsonb_build_object('match_id', v_match.id, 'refund_pct', 0, 'forfeited', v_match.entry_fee), now()
      )
      on conflict (type, reference) where reference is not null do nothing;
    end if;

    update public.profiles set skill_rating = greatest(0, skill_rating - 10) where id = v_player;
  end loop;

  update public.matches
  set status = 'expired',
      expired_at = now(),
      winner_id = null,
      abandonment_refund = v_refund,
      abandonment_fee = v_fee,
      sr_deduction = 10
  where id = v_match.id;

  return jsonb_build_object(
    'expired', true,
    'match_id', v_match.id,
    'refund_pct', v_pct,
    'refund', v_refund,
    'fee', v_fee,
    'sr_deduction', 10,
    'refunds', v_refund_splits
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 4) Mutual cancel before play starts (player-facing, auth.uid()).
--    Each player calls once; when both flags are true the match is cancelled
--    instantly and both entries are refunded 100% with $0 fee.
-- ----------------------------------------------------------------------------
create or replace function public.cancel_h2h_mutual(p_match_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_req_a boolean;
  v_req_b boolean;
  v_player uuid;
  v_spend jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid is distinct from v_match.player_a and v_uid is distinct from v_match.player_b then
    raise exception 'FORBIDDEN';
  end if;
  if v_match.status <> 'live' then
    raise exception 'INVALID_STATUS';
  end if;
  if exists (
    select 1 from public.disputes where match_id = p_match_id and status in ('open', 'escalated')
  ) then
    raise exception 'INVALID_STATUS';
  end if;

  v_req_a := v_match.cancel_requested_by_a or v_uid = v_match.player_a;
  v_req_b := v_match.cancel_requested_by_b or v_uid = v_match.player_b;

  if v_req_a and v_req_b then
    foreach v_player in array array[v_match.player_a, v_match.player_b] loop
      if v_player is null then
        continue;
      end if;
      v_spend := case when v_player = v_match.player_a then coalesce(v_match.player_a_spend, '{}'::jsonb) else coalesce(v_match.player_b_spend, '{}'::jsonb) end;
      if v_match.entry_fee > 0 then
        perform public.refund_entry_split(
          v_player,
          v_match.entry_fee,
          v_spend,
          'mutual-cancel:' || v_match.id::text || ':' || v_player::text,
          'Mutual cancel · 100% refund ($0 fee)',
          'Both players agreed to cancel before play started',
          v_match.entry_fee
        );
      end if;
    end loop;
    update public.matches
    set status = 'cancelled',
        cancel_requested_by_a = true,
        cancel_requested_by_b = true,
        cancelled_at = now(),
        winner_id = null
    where id = v_match.id;
    return jsonb_build_object(
      'cancelled', true,
      'requested_by_a', true,
      'requested_by_b', true,
      'refunded', v_match.entry_fee,
      'fee', 0
    );
  end if;

  update public.matches
  set cancel_requested_by_a = v_req_a,
      cancel_requested_by_b = v_req_b
  where id = v_match.id;

  return jsonb_build_object(
    'cancelled', false,
    'requested_by_a', v_req_a,
    'requested_by_b', v_req_b,
    'refunded', 0,
    'fee', 0
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 5) Claim opponent no-show (player-facing, auth.uid()).
--    Unlocks once check_in_deadline has passed; requires a Twitch VOD link or
--    at least one evidence file. Awards the win and prize via settle_h2h_match,
--    then applies the No-Show Strike (-15 SR + cooldown threshold) to the
--    absent opponent.
-- ----------------------------------------------------------------------------
create or replace function public.claim_match_no_show(
  p_match_id uuid,
  p_vod_url text default null,
  p_files jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_other uuid;
  v_files jsonb := coalesce(p_files, '[]'::jsonb);
  v_vod text := trim(coalesce(p_vod_url, ''));
  v_settlement jsonb;
  v_strike jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid is distinct from v_match.player_a and v_uid is distinct from v_match.player_b then
    raise exception 'FORBIDDEN';
  end if;
  if v_match.status <> 'live' then
    raise exception 'INVALID_STATUS';
  end if;
  if v_match.check_in_deadline is null or now() < v_match.check_in_deadline then
    raise exception 'NO_SHOW_TIMER_ACTIVE';
  end if;
  if v_match.no_show_claim is not null then
    raise exception 'ALREADY_CLAIMED';
  end if;
  if jsonb_typeof(v_files) <> 'array' then
    raise exception 'INVALID_PROOF_FILES';
  end if;
  if v_vod = '' and jsonb_array_length(v_files) = 0 then
    raise exception 'PROOF_REQUIRED';
  end if;

  v_other := case when v_uid = v_match.player_a then v_match.player_b else v_match.player_a end;
  if v_other is null then
    raise exception 'MATCH_NOT_READY';
  end if;

  update public.matches
  set no_show_claim = jsonb_build_object(
    'claimed_by', v_uid,
    'opponent_id', v_other,
    'vod_url', v_vod,
    'proof_files', v_files,
    'claimed_at', now()
  )
  where id = p_match_id;

  -- Prize payment + Skill Rating settlement for the waiting player.
  v_settlement := public.settle_h2h_match(p_match_id, v_uid);
  -- No-Show Strike + -15 SR for the absent opponent.
  v_strike := public.apply_no_show_strike(
    v_other,
    p_match_id,
    'No-show: did not check in before the lobby timer ended.',
    'noshow:' || p_match_id::text,
    null,
    'manager'
  );

  return jsonb_build_object(
    'claimed', true,
    'winner_id', v_uid,
    'opponent_id', v_other,
    'settlement', v_settlement,
    'no_show_strike', v_strike
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- Function privileges
-- ----------------------------------------------------------------------------
revoke all on function public.apply_false_report_strike(uuid, uuid, uuid, text, text, text, uuid, public.app_role) from public, anon, authenticated;
revoke all on function public.apply_no_show_strike(uuid, uuid, text, text, uuid, public.app_role) from public, anon, authenticated;
revoke all on function public.expire_abandoned_match(uuid, uuid, public.app_role) from public, anon, authenticated;
grant execute on function public.apply_false_report_strike(uuid, uuid, uuid, text, text, text, uuid, public.app_role) to service_role;
grant execute on function public.apply_no_show_strike(uuid, uuid, text, text, uuid, public.app_role) to service_role;
grant execute on function public.expire_abandoned_match(uuid, uuid, public.app_role) to service_role;

revoke all on function public.cancel_h2h_mutual(uuid) from public, anon;
revoke all on function public.claim_match_no_show(uuid, text, jsonb) from public, anon;
grant execute on function public.cancel_h2h_mutual(uuid) to authenticated, service_role;
grant execute on function public.claim_match_no_show(uuid, text, jsonb) to authenticated, service_role;
