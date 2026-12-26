-- ============================================================================
-- VANTA Skill Arena — 0005 Monetization RPCs
-- Priority spend (Play Credits first, then Available Cash), VIP subscription,
-- play-through cashback, two-tier affiliate commissions, VIP-aware withdrawals.
-- Run after 0001 -> 0002 -> 0003 -> 0004.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Read helpers
-- ----------------------------------------------------------------------------
create or replace function public.is_vip_active(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.vip_memberships
    where user_id = p_user and status = 'active'
  );
$$;

-- VIP status is driven by the membership row only: pausing the program blocks new
-- subscriptions but existing VIPs keep their perks until they cancel.
create or replace function public.affiliate_bucket_for(p_user uuid)
returns public.payout_bucket
language sql
stable
security definer
set search_path = public
as $$
  select case
    when public.is_vip_active(p_user) then m.vip_affiliate_bucket
    else m.standard_affiliate_bucket
  end
  from public.monetization_settings m
  where m.id;
$$;

-- Unlock gate: 10 paid H2H matches (completed, entry_fee > 0) OR 1 paid
-- tournament entry (entry_fee > 0, not cancelled). Free entries never count.
create or replace function public.affiliate_unlocked(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select (
    (select count(*) from public.matches
      where entry_fee > 0 and status = 'completed'
        and (player_a = p_user or player_b = p_user)) >= m.affiliate_unlock_h2h
    or
    (select count(*) from public.tournament_registrations r
      join public.tournaments t on t.id = r.tournament_id
      where r.user_id = p_user and t.entry_fee > 0 and t.status <> 'cancelled') >= m.affiliate_unlock_tournaments
  )
  from public.monetization_settings m
  where m.id;
$$;

-- Free withdrawal allowance for the month: NULL means unlimited (VIP perk).
create or replace function public.free_withdrawal_allowance(p_user uuid)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select case
    when public.is_vip_active(p_user) then
      case when m.vip_free_withdrawals_unlimited then null else m.vip_free_withdrawals end
    else s.free_monthly_withdrawals
  end
  from public.monetization_settings m, public.platform_settings s
  where m.id and s.id;
$$;

-- ----------------------------------------------------------------------------
-- VIP play-through cashback: funded out of the platform's fee cut.
--   H2H:        base = prize pool (2 x entry), cut = prize pool x h2h_fee_pct
--   Tournament: base = entry fee,      cut = entry x tournament_fee_pct
-- Credited to the Owner-configured bucket (Play Credits by default).
-- ----------------------------------------------------------------------------
create or replace function public.grant_vip_cashback(
  p_user uuid,
  p_source text,
  p_reference text,
  p_entry_fee numeric,
  p_pot numeric
)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_m public.monetization_settings;
  v_settings public.platform_settings;
  v_fee_pct numeric;
  v_base numeric;
  v_cut numeric;
  v_amount numeric;
  v_bucket public.payout_bucket;
  v_ref text;
begin
  if not public.is_vip_active(p_user) or coalesce(p_entry_fee, 0) <= 0 then
    return 0;
  end if;
  if p_source not in ('h2h', 'tournament') then
    raise exception 'INVALID_SOURCE';
  end if;

  select * into v_m from public.monetization_settings where id;
  select * into v_settings from public.platform_settings where id;

  if p_source = 'h2h' then
    v_fee_pct := v_settings.h2h_fee_pct;
    v_base := coalesce(p_pot, p_entry_fee * 2);
  else
    v_fee_pct := v_settings.tournament_fee_pct;
    v_base := p_entry_fee;
  end if;
  if v_base <= 0 then
    return 0;
  end if;

  v_cut := round(v_base * v_fee_pct / 100.0, 2);
  v_amount := round(least(v_cut, v_base * v_m.cashback_pct / 100.0), 2);
  if v_amount <= 0 then
    return 0;
  end if;

  v_bucket := v_m.cashback_bucket;
  v_ref := 'cashback:' || p_source || ':' || p_reference;
  if exists (select 1 from public.ledger_transactions where type = 'vip_cashback' and reference = v_ref) then
    return 0;
  end if;

  if v_bucket = 'play_credits' then
    update public.wallets set play_credits_balance = play_credits_balance + v_amount where user_id = p_user;
  else
    update public.wallets set available_balance = available_balance + v_amount where user_id = p_user;
  end if;

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
  values (
    p_user, 'vip_cashback', v_amount, 'posted', v_ref,
    'VIP cashback · ' || v_m.tier_name,
    case when v_bucket = 'play_credits'
      then 'Play Credits — used first, non-withdrawable'
      else 'Available Cash — withdrawable' end,
    jsonb_build_object('source', p_source, 'entry_fee', p_entry_fee, 'bucket', v_bucket, 'pct', v_m.cashback_pct),
    now()
  );

  update public.vip_memberships
  set cashback_earned = cashback_earned + v_amount
  where user_id = p_user;

  return v_amount;
end;
$$;

-- ----------------------------------------------------------------------------
-- Two-tier affiliate commissions on PAID entries only.
--   Blocked (audit row, $0): free entry, same-IP/self-referral, referrer locked.
--   Credited: 2% of the platform-fee base -> VIP bucket vs Standard bucket.
--     H2H:        p_base = prize pool (2 x entry fee)
--     Tournament: p_base = entry fee
-- ----------------------------------------------------------------------------
create or replace function public.pay_affiliate_commission(
  p_friend uuid,
  p_source text,
  p_reference text,
  p_base numeric
)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ref public.referrals;
  v_m public.monetization_settings;
  v_amount numeric;
  v_bucket public.payout_bucket;
  v_ref_key text;
  v_reason text;
  v_label text;
begin
  select * into v_ref from public.referrals where friend_user_id = p_friend limit 1 for update;
  if not found then
    return 0;
  end if;

  select * into v_m from public.monetization_settings where id;
  v_bucket := public.affiliate_bucket_for(v_ref.referrer_id);
  v_label := case when p_source = 'h2h' then 'Paid H2H' else 'Paid tournament' end;

  if exists (
    select 1 from public.affiliate_commissions
    where referral_id = v_ref.id and source = p_source and reference = p_reference and status = 'credited'
  ) then
    return 0;
  end if;

  if coalesce(p_base, 0) <= 0 then
    v_reason := 'FREE_ENTRY_NOT_ELIGIBLE';
  elsif v_ref.same_ip_flag or v_ref.referrer_id = p_friend then
    v_reason := 'SAME_IP_OR_SELF_REFERRAL';
  end if;

  if v_reason is not null then
    insert into public.affiliate_commissions (
      referrer_id, referral_id, friend_user_id, source, reference, base_amount,
      commission_pct, amount, bucket, status, reason
    ) values (
      v_ref.referrer_id, v_ref.id, p_friend, p_source, p_reference, 0,
      v_m.affiliate_commission_pct, 0, v_bucket, 'blocked', v_reason
    );
    return 0;
  end if;

  -- Paid entry: track the referred friend's qualifying activity.
  update public.referrals
  set paid_h2h_count = paid_h2h_count + case when p_source = 'h2h' then 1 else 0 end,
      paid_tournament_count = paid_tournament_count + case when p_source = 'tournament' then 1 else 0 end
  where id = v_ref.id;

  if not public.affiliate_unlocked(v_ref.referrer_id) then
    insert into public.affiliate_commissions (
      referrer_id, referral_id, friend_user_id, source, reference, base_amount,
      commission_pct, amount, bucket, status, reason
    ) values (
      v_ref.referrer_id, v_ref.id, p_friend, p_source, p_reference, p_base,
      v_m.affiliate_commission_pct, 0, v_bucket, 'blocked', 'REFERRER_NOT_UNLOCKED'
    );
    return 0;
  end if;

  v_amount := round(p_base * v_m.affiliate_commission_pct / 100.0, 2);
  if v_amount <= 0 then
    return 0;
  end if;

  insert into public.affiliate_commissions (
    referrer_id, referral_id, friend_user_id, source, reference, base_amount,
    commission_pct, amount, bucket, status
  ) values (
    v_ref.referrer_id, v_ref.id, p_friend, p_source, p_reference, p_base,
    v_m.affiliate_commission_pct, v_amount, v_bucket, 'credited'
  );

  update public.referrals
  set commission_earned = commission_earned + v_amount
  where id = v_ref.id;

  if v_bucket = 'play_credits' then
    update public.wallets set play_credits_balance = play_credits_balance + v_amount where user_id = v_ref.referrer_id;
  else
    update public.wallets set available_balance = available_balance + v_amount where user_id = v_ref.referrer_id;
  end if;

  v_ref_key := 'affiliate:' || p_source || ':' || p_reference;
  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
  values (
    v_ref.referrer_id, 'affiliate_commission', v_amount, 'posted', v_ref_key,
    'Affiliate commission · ' || v_label,
    case when v_bucket = 'play_credits'
      then 'Play Credits — used first, non-withdrawable'
      else 'Available Cash — withdrawable' end,
    jsonb_build_object('source', p_source, 'friend_user_id', p_friend, 'bucket', v_bucket, 'pct', v_m.affiliate_commission_pct),
    now()
  )
  on conflict (type, reference) where reference is not null do nothing;

  update public.affiliate_accounts
  set total_earned = total_earned + v_amount
  where user_id = v_ref.referrer_id;

  return v_amount;
end;
$$;

-- ----------------------------------------------------------------------------
-- VIP subscription: billed from Available Cash only (Play Credits cannot pay
-- for the subscription). Paused program blocks NEW subscriptions.
-- Cancelling ends perks immediately; no refund in this flow.
-- ----------------------------------------------------------------------------
create or replace function public.subscribe_vip()
returns public.vip_memberships
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_m public.monetization_settings;
  v_w public.wallets;
  v_row public.vip_memberships;
  v_start timestamptz := now();
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_m from public.monetization_settings where id;
  if not v_m.vip_active then
    raise exception 'VIP_PROGRAM_PAUSED';
  end if;

  select * into v_row from public.vip_memberships where user_id = v_uid for update;
  if found and v_row.status = 'active' then
    raise exception 'ALREADY_SUBSCRIBED';
  end if;

  select * into v_w from public.wallets where user_id = v_uid for update;
  if not found then
    raise exception 'WALLET_NOT_FOUND';
  end if;
  if v_w.available_balance < v_m.price_monthly then
    raise exception 'INSUFFICIENT_FUNDS';
  end if;

  update public.wallets
  set available_balance = available_balance - v_m.price_monthly
  where user_id = v_uid;

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
  values (
    v_uid, 'vip_subscription', -v_m.price_monthly, 'posted',
    'vip:' || v_uid::text || ':' || extract(epoch from v_start)::bigint::text,
    v_m.tier_name || ' subscription',
    'Monthly VIP membership · ' || v_m.price_monthly::text,
    jsonb_build_object('plan', v_m.tier_name, 'price_monthly', v_m.price_monthly, 'cashback_pct', v_m.cashback_pct),
    v_start
  );

  insert into public.vip_memberships (user_id, status, plan_name, price_monthly, started_at, renews_at, canceled_at)
  values (v_uid, 'active', v_m.tier_name, v_m.price_monthly, v_start, v_start + interval '1 month', null)
  on conflict (user_id) do update set
    status = 'active',
    plan_name = excluded.plan_name,
    price_monthly = excluded.price_monthly,
    started_at = excluded.started_at,
    renews_at = excluded.renews_at,
    canceled_at = null
  returning * into v_row;

  return v_row;
end;
$$;

create or replace function public.cancel_vip()
returns public.vip_memberships
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.vip_memberships;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_row from public.vip_memberships where user_id = v_uid for update;
  if not found or v_row.status <> 'active' then
    raise exception 'NOT_SUBSCRIBED';
  end if;

  update public.vip_memberships
  set status = 'cancelled', canceled_at = now(), renews_at = null
  where user_id = v_uid
  returning * into v_row;

  return v_row;
end;
$$;

-- ----------------------------------------------------------------------------
-- Priority spend on paid tournament entry (replaces the 0003 version):
--   Play Credits first -> Available Cash for the shortfall -> escrow the full fee.
--   Records spend_split (for exact refunds), grants VIP cashback and pays any
--   affiliate commission to the referrer. Free ($0) entries skip all three.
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
  v_from_credits numeric := 0;
  v_from_cash numeric := 0;
  v_cashback numeric := 0;
  v_fee numeric;
  v_ref text;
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

  v_fee := v_t.entry_fee;
  select * into v_w from public.wallets where user_id = v_uid for update;
  if not found then
    raise exception 'WALLET_NOT_FOUND';
  end if;
  if v_w.play_credits_balance + v_w.available_balance < v_fee then
    raise exception 'INSUFFICIENT_FUNDS';
  end if;

  -- Play Credits (non-withdrawable) are always spent first.
  v_from_credits := least(v_w.play_credits_balance, v_fee);
  v_from_cash := v_fee - v_from_credits;

  update public.wallets
  set play_credits_balance = play_credits_balance - v_from_credits,
      available_balance = available_balance - v_from_cash,
      locked_escrow_balance = locked_escrow_balance + v_fee
  where user_id = v_uid;

  insert into public.tournament_registrations (tournament_id, user_id, seed, spend_split)
  values (
    v_t.id, v_uid, v_entrants + 1,
    jsonb_build_object('play_credits', v_from_credits, 'cash', v_from_cash)
  );

  if v_fee > 0 then
    v_ref := v_t.id || ':' || v_uid::text;
    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      v_uid, 'entry_lock', -v_fee, 'posted', 'tournament:' || v_ref,
      'Tournament entry · ' || v_t.title,
      'Using $' || to_char(v_from_credits, 'FM999999990.00') || ' Play Credits first + $'
        || to_char(v_from_cash, 'FM999999990.00') || ' Available Cash',
      jsonb_build_object('tournament_id', v_t.id, 'play_credits_used', v_from_credits, 'cash_used', v_from_cash),
      now()
    )
    on conflict (type, reference) where reference is not null do nothing;

    v_cashback := public.grant_vip_cashback(v_uid, 'tournament', v_ref, v_fee, 0);
    if v_cashback > 0 then
      update public.tournament_registrations
      set cashback_credited = v_cashback
      where tournament_id = v_t.id and user_id = v_uid;
    end if;
    perform public.pay_affiliate_commission(v_uid, 'tournament', v_ref, v_fee);
  end if;

  return jsonb_build_object(
    'tournament_id', v_t.id,
    'status', v_t.status,
    'spot', v_entrants + 1,
    'entry_fee', v_fee,
    'play_credits_used', v_from_credits,
    'cash_used', v_from_cash,
    'split', jsonb_build_object('play_credits', v_from_credits, 'cash', v_from_cash),
    'cashback', v_cashback,
    'prize_pool', public.calc_tournament_prize_pool(v_t.id)
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- Paid H2H entry (join an open match): same priority-spend split.
-- ----------------------------------------------------------------------------
create or replace function public.lock_h2h_entry(p_match_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_w public.wallets;
  v_from_credits numeric := 0;
  v_from_cash numeric := 0;
  v_fee numeric;
  v_split jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_match.status <> 'open' or v_match.player_a is null then
    raise exception 'MATCH_NOT_OPEN';
  end if;
  if v_match.player_a = v_uid or v_match.player_b = v_uid then
    raise exception 'ALREADY_ENTERED';
  end if;
  if v_match.player_b is not null then
    raise exception 'MATCH_FULL';
  end if;

  v_fee := v_match.entry_fee;
  select * into v_w from public.wallets where user_id = v_uid for update;
  if not found then
    raise exception 'WALLET_NOT_FOUND';
  end if;
  if v_w.play_credits_balance + v_w.available_balance < v_fee then
    raise exception 'INSUFFICIENT_FUNDS';
  end if;

  v_from_credits := least(v_w.play_credits_balance, v_fee);
  v_from_cash := v_fee - v_from_credits;
  v_split := jsonb_build_object('play_credits', v_from_credits, 'cash', v_from_cash);

  update public.wallets
  set play_credits_balance = play_credits_balance - v_from_credits,
      available_balance = available_balance - v_from_cash,
      locked_escrow_balance = locked_escrow_balance + v_fee
  where user_id = v_uid;

  update public.matches
  set player_b = v_uid, player_b_spend = v_split, status = 'ready_check'
  where id = v_match.id;

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
  values (
    v_uid, 'entry_lock', -v_fee, 'posted', 'h2h:' || v_match.id::text || ':' || v_uid::text,
    'H2H entry · ' || v_match.format_name,
    'Using $' || to_char(v_from_credits, 'FM999999990.00') || ' Play Credits first + $'
      || to_char(v_from_cash, 'FM999999990.00') || ' Available Cash',
    jsonb_build_object('match_id', v_match.id, 'play_credits_used', v_from_credits, 'cash_used', v_from_cash),
    now()
  )
  on conflict (type, reference) where reference is not null do nothing;

  return jsonb_build_object(
    'match_id', v_match.id,
    'status', 'ready_check',
    'entry_fee', v_fee,
    'play_credits_used', v_from_credits,
    'cash_used', v_from_cash,
    'split', v_split
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- Settle a completed paid H2H match (service role / backend only):
--   Winner prize -> Available Cash (even if the entry was paid with Play Credits).
--   Platform fee row (user_id null), then VIP cashback for BOTH players and
--   affiliate commissions for either player who was referred.
-- ----------------------------------------------------------------------------
create or replace function public.settle_h2h_match(p_match_id uuid, p_winner_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match public.matches;
  v_pot numeric;
  v_fee numeric;
  v_payout numeric;
  v_a_cashback numeric := 0;
  v_b_cashback numeric := 0;
  v_a_affiliate numeric := 0;
  v_b_affiliate numeric := 0;
  v_ref_a text;
  v_ref_b text;
begin
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_match.status in ('completed', 'cancelled', 'voided') then
    raise exception 'ALREADY_SETTLED';
  end if;
  if v_match.player_a is null or v_match.player_b is null then
    raise exception 'MATCH_NOT_READY';
  end if;
  if p_winner_id is null or p_winner_id not in (v_match.player_a, v_match.player_b) then
    raise exception 'INVALID_WINNER';
  end if;

  v_pot := round(v_match.entry_fee * 2, 2);
  v_fee := round(v_pot * v_match.platform_fee_pct / 100.0, 2);
  v_payout := round(v_pot - v_fee, 2);

  update public.matches
  set status = 'completed',
      winner_id = p_winner_id,
      winner_payout = v_payout,
      loser_payout = 0,
      payout_amount = v_payout,
      completed_at = now()
  where id = v_match.id;

  -- Release both players' escrow, pay the winner into Available Cash.
  update public.wallets
  set locked_escrow_balance = greatest(0, locked_escrow_balance - v_match.entry_fee)
  where user_id in (v_match.player_a, v_match.player_b);

  update public.wallets
  set available_balance = available_balance + v_payout
  where user_id = p_winner_id;

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
  values (
    p_winner_id, 'prize_payout', v_payout, 'posted', 'h2h-payout:' || v_match.id::text,
    'Match prize · ' || v_match.format_name, 'Paid to Available Cash',
    jsonb_build_object('match_id', v_match.id, 'pot', v_pot, 'fee', v_fee), now()
  )
  on conflict (type, reference) where reference is not null do nothing;

  if v_fee > 0 then
    -- platform_fee entries have no user_id (ledger_platform_entries_have_no_user).
    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      null, 'platform_fee', v_fee, 'posted', 'h2h-fee:' || v_match.id::text,
      'H2H platform fee · ' || v_match.format_name, null,
      jsonb_build_object('match_id', v_match.id, 'fee_pct', v_match.platform_fee_pct, 'pot', v_pot), now()
    )
    on conflict (type, reference) where reference is not null do nothing;
  end if;

  if v_match.entry_fee > 0 then
    v_ref_a := v_match.id::text || ':' || v_match.player_a::text;
    v_ref_b := v_match.id::text || ':' || v_match.player_b::text;

    v_a_cashback := public.grant_vip_cashback(v_match.player_a, 'h2h', v_ref_a, v_match.entry_fee, v_pot);
    v_b_cashback := public.grant_vip_cashback(v_match.player_b, 'h2h', v_ref_b, v_match.entry_fee, v_pot);

    if v_a_cashback > 0 or v_b_cashback > 0 then
      update public.matches
      set cashback_credited = v_a_cashback + v_b_cashback
      where id = v_match.id;
    end if;

    v_a_affiliate := public.pay_affiliate_commission(v_match.player_a, 'h2h', v_ref_a, v_pot);
    v_b_affiliate := public.pay_affiliate_commission(v_match.player_b, 'h2h', v_ref_b, v_pot);
  end if;

  return jsonb_build_object(
    'match_id', v_match.id,
    'winner_id', p_winner_id,
    'status', 'completed',
    'pot', v_pot,
    'platform_fee', v_fee,
    'winner_payout', v_payout,
    'cashback_credited', v_a_cashback + v_b_cashback,
    'affiliate_commission', v_a_affiliate + v_b_affiliate
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- Refund an entry split back to its ORIGINAL buckets (service role / backend):
--   Play Credits portion -> play_credits_balance, cash portion -> available_balance.
-- ----------------------------------------------------------------------------
create or replace function public.refund_entry_split(
  p_user uuid,
  p_amount numeric,
  p_split jsonb,
  p_reference text,
  p_title text,
  p_detail text,
  p_escrow_amount numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_from_credits numeric;
  v_from_cash numeric;
begin
  if v_amount <= 0 then
    raise exception 'AMOUNT_REQUIRED';
  end if;
  if exists (select 1 from public.ledger_transactions where type = 'refund' and reference = p_reference) then
    raise exception 'ALREADY_REFUNDED';
  end if;

  v_from_credits := round(least(greatest(coalesce((p_split ->> 'play_credits')::numeric, 0), 0), v_amount), 2);
  v_from_cash := round(v_amount - v_from_credits, 2);

  update public.wallets
  set play_credits_balance = play_credits_balance + v_from_credits,
      available_balance = available_balance + v_from_cash,
      locked_escrow_balance = greatest(0, locked_escrow_balance - coalesce(p_escrow_amount, v_amount))
  where user_id = p_user;
  if not found then
    raise exception 'WALLET_NOT_FOUND';
  end if;

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
  values (
    p_user, 'refund', v_amount, 'posted', p_reference, p_title,
    coalesce(p_detail, 'Using $' || to_char(v_from_credits, 'FM999999990.00') || ' Play Credits + $'
      || to_char(v_from_cash, 'FM999999990.00') || ' Available Cash'),
    jsonb_build_object('split', jsonb_build_object('play_credits', v_from_credits, 'cash', v_from_cash)),
    now()
  );

  return jsonb_build_object('refunded', v_amount, 'play_credits', v_from_credits, 'cash', v_from_cash);
end;
$$;

-- ----------------------------------------------------------------------------
-- Withdrawals (replaces the 0003 version): VIP-aware free allowance.
--   Standard: platform_settings.free_monthly_withdrawals (default 1).
--   VIP: unlimited (vip_free_withdrawals_unlimited) or vip_free_withdrawals / month.
-- Only available_balance can be withdrawn — Play Credits are never withdrawable.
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
  v_allowance integer;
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

  v_allowance := public.free_withdrawal_allowance(v_uid); -- NULL = unlimited
  if v_allowance is not null and v_used >= v_allowance then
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
    jsonb_build_object('withdrawal_id', v_row.id, 'fee', v_fee, 'net', v_net, 'vip_allowance', v_allowance is null)
  );

  return v_row;
end;
$$;

-- ----------------------------------------------------------------------------
-- Reverse VIP cashback and affiliate commission for a cancelled tournament entry
-- (service role / backend). The ledger stays append-only: offsets are written as
-- negative `adjustment` rows keyed `clawback:<kind>:<source>:<reference>`.
-- ----------------------------------------------------------------------------
create or replace function public.clawback_tournament_rewards(p_tournament_id text, p_user uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ref text := p_tournament_id || ':' || p_user::text;
  v_cb_ref text := 'cashback:tournament:' || v_ref;
  v_cb public.ledger_transactions;
  v_cb_bucket public.payout_bucket;
  v_cb_amount numeric := 0;
  v_cb_reversed numeric := 0;
  v_cmd public.affiliate_commissions;
  v_aff_reversed numeric := 0;
begin
  -- 1) VIP cashback credited when the entry was paid.
  select * into v_cb from public.ledger_transactions
    where type = 'vip_cashback' and reference = v_cb_ref and user_id = p_user;
  if found then
    v_cb_bucket := coalesce((v_cb.metadata ->> 'bucket')::public.payout_bucket, 'play_credits');
    v_cb_amount := v_cb.amount;
    if v_cb_bucket = 'play_credits' then
      select coalesce(least(play_credits_balance, v_cb_amount), 0) into v_cb_reversed
        from public.wallets where user_id = p_user;
      update public.wallets set play_credits_balance = play_credits_balance - v_cb_reversed where user_id = p_user;
    else
      select coalesce(least(available_balance, v_cb_amount), 0) into v_cb_reversed
        from public.wallets where user_id = p_user;
      update public.wallets set available_balance = available_balance - v_cb_reversed where user_id = p_user;
    end if;
    if v_cb_reversed > 0 then
      update public.vip_memberships
      set cashback_earned = greatest(0, cashback_earned - v_cb_reversed)
      where user_id = p_user;
      update public.tournament_registrations
      set cashback_credited = 0
      where tournament_id = p_tournament_id and user_id = p_user;
      insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
      values (
        p_user, 'adjustment', -v_cb_reversed, 'posted', 'clawback:' || v_cb_ref,
        'VIP cashback reversed · tournament cancelled',
        case when v_cb_bucket = 'play_credits' then 'Play Credits — reversed' else 'Available Cash — reversed' end,
        jsonb_build_object('tournament_id', p_tournament_id, 'bucket', v_cb_bucket, 'reversed', v_cb_reversed), now()
      )
      on conflict (type, reference) where reference is not null do nothing;
    end if;
  end if;

  -- 2) Affiliate commission credited to the referrer for this entry.
  select * into v_cmd from public.affiliate_commissions
    where source = 'tournament' and reference = v_ref and status = 'credited'
    order by created_at desc
    limit 1
    for update;
  if found then
    v_aff_reversed := v_cmd.amount;
    if v_cmd.bucket = 'play_credits' then
      update public.wallets
      set play_credits_balance = greatest(0, play_credits_balance - v_aff_reversed)
      where user_id = v_cmd.referrer_id;
    else
      update public.wallets
      set available_balance = greatest(0, available_balance - v_aff_reversed)
      where user_id = v_cmd.referrer_id;
    end if;
    update public.affiliate_commissions set status = 'reversed' where id = v_cmd.id;
    update public.referrals
    set commission_earned = greatest(0, commission_earned - v_aff_reversed),
        paid_tournament_count = greatest(0, paid_tournament_count - 1)
    where id = v_cmd.referral_id;
    update public.affiliate_accounts
    set total_earned = greatest(0, total_earned - v_aff_reversed)
    where user_id = v_cmd.referrer_id;
    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      v_cmd.referrer_id, 'adjustment', -v_aff_reversed, 'posted', 'clawback:affiliate:tournament:' || v_ref,
      'Affiliate commission reversed · tournament cancelled',
      case when v_cmd.bucket = 'play_credits' then 'Play Credits — reversed' else 'Available Cash — reversed' end,
      jsonb_build_object('tournament_id', p_tournament_id, 'friend_user_id', p_user, 'bucket', v_cmd.bucket, 'reversed', v_aff_reversed), now()
    )
    on conflict (type, reference) where reference is not null do nothing;
  end if;

  return jsonb_build_object(
    'cashback_reversed', coalesce(v_cb_reversed, 0),
    'affiliate_reversed', coalesce(v_aff_reversed, 0)
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- Attach a new player to a referrer's code. Self-referrals and duplicate claims
-- are rejected; a signup that shares an IP or device hash with an existing friend
-- of the same referrer is recorded with same_ip_flag = true so commissions stay blocked.
-- ----------------------------------------------------------------------------
create or replace function public.claim_referral(
  p_code text,
  p_signup_ip inet default null,
  p_device_hash text default null
)
returns public.referrals
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_code text := upper(trim(coalesce(p_code, '')));
  v_acct public.affiliate_accounts;
  v_same_ip boolean := false;
  v_row public.referrals;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if v_code = '' then
    raise exception 'CODE_REQUIRED';
  end if;
  select * into v_acct from public.affiliate_accounts where referral_code = v_code;
  if not found then
    raise exception 'REFERRAL_CODE_NOT_FOUND';
  end if;
  if v_acct.user_id = v_uid then
    raise exception 'SELF_REFERRAL_BLOCKED';
  end if;
  if exists (select 1 from public.referrals where friend_user_id = v_uid) then
    raise exception 'ALREADY_REFERRED';
  end if;

  if p_signup_ip is not null or p_device_hash is not null then
    select exists (
      select 1 from public.referrals
      where referrer_id = v_acct.user_id
        and ((p_signup_ip is not null and signup_ip = p_signup_ip)
          or (p_device_hash is not null and signup_device_hash = left(p_device_hash, 128)))
    ) into v_same_ip;
  end if;

  insert into public.referrals (
    referrer_id, code, friend_user_id, friend_username, signup_ip, signup_device_hash, same_ip_flag
  ) values (
    v_acct.user_id, v_code, v_uid,
    (select username from public.profiles where id = v_uid),
    p_signup_ip, left(p_device_hash, 128), v_same_ip
  )
  returning * into v_row;

  return v_row;
end;
$$;

-- ----------------------------------------------------------------------------
-- Function privileges
-- ----------------------------------------------------------------------------
revoke all on function public.is_vip_active(uuid) from public, anon, authenticated;
revoke all on function public.affiliate_bucket_for(uuid) from public, anon, authenticated;
revoke all on function public.affiliate_unlocked(uuid) from public, anon, authenticated;
revoke all on function public.free_withdrawal_allowance(uuid) from public, anon, authenticated;
revoke all on function public.grant_vip_cashback(uuid, text, text, numeric, numeric) from public, anon, authenticated;
revoke all on function public.pay_affiliate_commission(uuid, text, text, numeric) from public, anon, authenticated;
revoke all on function public.settle_h2h_match(uuid, uuid) from public, anon, authenticated;
revoke all on function public.refund_entry_split(uuid, numeric, jsonb, text, text, text, numeric) from public, anon, authenticated;
revoke all on function public.clawback_tournament_rewards(text, uuid) from public, anon, authenticated;
revoke all on function public.claim_referral(text, inet, text) from public, anon;

grant execute on function public.is_vip_active(uuid) to service_role;
grant execute on function public.affiliate_bucket_for(uuid) to service_role;
grant execute on function public.affiliate_unlocked(uuid) to service_role;
grant execute on function public.free_withdrawal_allowance(uuid) to service_role;
grant execute on function public.grant_vip_cashback(uuid, text, text, numeric, numeric) to service_role;
grant execute on function public.pay_affiliate_commission(uuid, text, text, numeric) to service_role;
grant execute on function public.settle_h2h_match(uuid, uuid) to service_role;
grant execute on function public.refund_entry_split(uuid, numeric, jsonb, text, text, text, numeric) to service_role;
grant execute on function public.clawback_tournament_rewards(text, uuid) to service_role;
grant execute on function public.claim_referral(text, inet, text) to authenticated;

revoke all on function public.subscribe_vip() from public, anon;
revoke all on function public.cancel_vip() from public, anon;
revoke all on function public.lock_h2h_entry(uuid) from public, anon;
revoke all on function public.register_for_tournament(text) from public, anon;
revoke all on function public.request_withdrawal(text, text, numeric) from public, anon;

grant execute on function public.subscribe_vip() to authenticated;
grant execute on function public.cancel_vip() to authenticated;
grant execute on function public.lock_h2h_entry(uuid) to authenticated;
grant execute on function public.register_for_tournament(text) to authenticated;
grant execute on function public.request_withdrawal(text, text, numeric) to authenticated;
