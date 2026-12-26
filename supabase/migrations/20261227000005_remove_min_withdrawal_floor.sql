-- 20261227000005_remove_min_withdrawal_floor.sql
-- Remove the minimum withdrawal floor. Players can withdraw any positive amount
-- greater than $0.00 up to their withdrawable_balance (available_balance).
-- Existing VIP fee rules, zero-fee payout behavior, W-9/1099 thresholds, $250
-- Owner approval gate, custody splits and RBAC permissions are unchanged.

-- ----------------------------------------------------------------------------
-- 1) platform_settings.min_withdrawal: default $0.00, allow 0 in constraint.
-- ----------------------------------------------------------------------------
do $$
declare
  v_constraint record;
begin
  for v_constraint in
    select conname
    from pg_constraint
    where conrelid = 'public.platform_settings'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%min_withdrawal%'
  loop
    execute format('alter table public.platform_settings drop constraint %I', v_constraint.conname);
  end loop;
end;
$$;

alter table public.platform_settings
  alter column min_withdrawal set default 0.00;

update public.platform_settings
set min_withdrawal = 0.00
where id;

alter table public.platform_settings
  add constraint platform_settings_min_withdrawal_check
  check (min_withdrawal between 0 and 500);

-- ----------------------------------------------------------------------------
-- 2) quote_withdrawal: $0.00 minimum, dynamic platform W-9 threshold.
-- ----------------------------------------------------------------------------
create or replace function public.quote_withdrawal(
  p_amount numeric default 0
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_settings public.platform_settings;
  v_w public.wallets;
  v_month text := to_char(now(), 'YYYY-MM');
  v_used integer := 0;
  v_allowance integer;
  v_free_remaining integer;
  v_amount numeric := greatest(0, round(coalesce(p_amount, 0), 2));
  v_fee numeric := 0;
  v_net numeric;
  v_year integer := extract(year from now())::integer;
  v_threshold numeric := public.irs_w9_threshold();
  v_net_winnings numeric := 0;
  v_affiliate numeric := 0;
  v_has_w9 boolean := false;
  v_w9_required boolean := false;
  v_is_vip boolean := false;
  v_legal_name text;
  v_creator jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_settings from public.platform_settings where id;
  select * into v_w from public.wallets where user_id = v_uid;
  if not found then
    raise exception 'WALLET_NOT_FOUND';
  end if;
  if v_w.withdrawal_month_key = v_month then
    v_used := v_w.withdrawals_this_month;
  end if;

  v_allowance := public.free_withdrawal_allowance(v_uid); -- NULL = unlimited
  if v_allowance is not null and v_used >= v_allowance then
    v_fee := v_settings.extra_withdrawal_fee;
  end if;
  v_net := round(v_amount - v_fee, 2);
  if v_allowance is null then
    v_free_remaining := null;
  else
    v_free_remaining := greatest(v_allowance - v_used, 0);
  end if;

  v_threshold := public.irs_w9_threshold();
  v_net_winnings := public.tax_year_net_winnings(v_uid, v_year);
  v_affiliate := public.tax_year_affiliate_commissions(v_uid, v_year);
  select exists (
    select 1 from public.w9_records w
    where w.user_id = v_uid
      and w.tax_year = v_year
      and w.tin_last4 ~ '^[0-9]{4}$'
      and char_length(trim(w.legal_name)) >= 2
      and char_length(trim(w.address)) >= 5
      and coalesce(w.verification_status, 'verified') = 'verified'
  ) into v_has_w9;
  if not v_has_w9 then
    select coalesce(w9_status = 'verified', false)
    into v_has_w9
    from public.wallets
    where user_id = v_uid;
  end if;
  v_w9_required := public.w9_required_for_payout(v_uid);
  select w.legal_name into v_legal_name
  from public.w9_records w
  where w.user_id = v_uid
    and w.tax_year = v_year
    and w.tin_last4 ~ '^[0-9]{4}$'
    and char_length(trim(w.legal_name)) >= 2
    and char_length(trim(w.address)) >= 5
    and coalesce(w.verification_status, 'verified') = 'verified'
  limit 1;
  if v_legal_name is null then
    select coalesce(nullif(btrim(p.display_name), ''), p.username)
    into v_legal_name
    from public.profiles p
    where p.id = v_uid;
  end if;
  v_is_vip := public.is_vip_active(v_uid);

  v_creator := public._creator_commission_ledger_totals(v_uid);

  return jsonb_build_object(
    'amount', v_amount,
    'legal_name', v_legal_name,
    'fee', v_fee,
    'net', v_net,
    'min_withdrawal', 0,
    'extra_withdrawal_fee', v_settings.extra_withdrawal_fee,
    'free_monthly_withdrawals', v_settings.free_monthly_withdrawals,
    'allowance', v_allowance,
    'free_remaining', v_free_remaining,
    'used_this_month', v_used,
    'available_balance', v_w.available_balance,
    'play_credits_balance', v_w.play_credits_balance,
    'is_vip', v_is_vip,
    'tax_year', v_year,
    'w9_threshold', v_threshold,
    'net_winnings', v_net_winnings,
    'affiliate_commissions', v_affiliate,
    'creator_commissions', coalesce((v_creator ->> 'creator_commissions')::numeric, 0),
    'creator_commission_cash', coalesce((v_creator ->> 'creator_commission_cash')::numeric, 0),
    'w9_on_file', coalesce(v_has_w9, false),
    'w9_required', v_w9_required
  );
end;
$$;

revoke all on function public.quote_withdrawal(numeric) from public, anon;
grant execute on function public.quote_withdrawal(numeric) to authenticated;

-- ----------------------------------------------------------------------------
-- 3) _player_withdrawal_breakdown: no minimum floor, dynamic W-9 threshold.
-- ----------------------------------------------------------------------------
create or replace function public._player_withdrawal_breakdown(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_settings public.platform_settings;
  v_w public.wallets;
  v_month text := to_char(now(), 'YYYY-MM');
  v_used integer := 0;
  v_allowance integer;
  v_free_remaining integer;
  v_fee numeric := 0;
  v_amount numeric := 0;
  v_net numeric := 0;
  v_year integer := extract(year from now())::integer;
  v_threshold numeric := public.irs_w9_threshold();
  v_net_winnings numeric := 0;
  v_affiliate numeric := 0;
  v_has_w9 boolean := false;
  v_w9_required boolean := false;
  v_is_vip boolean := false;
  v_legal_name text;
  v_eligible boolean := false;
  v_block_reason text;
  v_geo_eligible boolean := true;
  v_geo_state text;
  v_geo_block_reason text;
  v_geo_receipt public.geo_verification_receipts;
  v_perm public.state_mode_permissions;
  v_creator jsonb;
begin
  select * into v_settings from public.platform_settings where id;
  select * into v_w from public.wallets where user_id = p_user;
  if not found then
    return jsonb_build_object('eligible_for_request', false, 'block_reason', 'Wallet not found');
  end if;

  if v_w.withdrawal_month_key = v_month then
    v_used := v_w.withdrawals_this_month;
  end if;

  v_amount := round(greatest(0, coalesce(v_w.available_balance, 0)), 2);
  v_allowance := public.free_withdrawal_allowance(p_user); -- NULL = unlimited
  if v_allowance is not null and v_used >= v_allowance then
    v_fee := v_settings.extra_withdrawal_fee;
  end if;
  v_net := round(v_amount - v_fee, 2);
  if v_allowance is null then
    v_free_remaining := null;
  else
    v_free_remaining := greatest(v_allowance - v_used, 0);
  end if;

  v_threshold := public.irs_w9_threshold();
  v_net_winnings := public.tax_year_net_winnings(p_user, v_year);
  v_affiliate := public.tax_year_affiliate_commissions(p_user, v_year);
  select exists (
    select 1 from public.w9_records w
    where w.user_id = p_user
      and w.tax_year = v_year
      and w.tin_last4 ~ '^[0-9]{4}$'
      and char_length(trim(w.legal_name)) >= 2
      and char_length(trim(w.address)) >= 5
      and coalesce(w.verification_status, 'verified') = 'verified'
  ) into v_has_w9;
  if not v_has_w9 then
    select coalesce(w9_status = 'verified', false)
    into v_has_w9
    from public.wallets
    where user_id = p_user;
  end if;
  v_w9_required := public.w9_required_for_payout(p_user);
  select w.legal_name into v_legal_name
  from public.w9_records w
  where w.user_id = p_user
    and w.tax_year = v_year
    and w.tin_last4 ~ '^[0-9]{4}$'
    and char_length(trim(w.legal_name)) >= 2
    and char_length(trim(w.address)) >= 5
    and coalesce(w.verification_status, 'verified') = 'verified'
  limit 1;
  if v_legal_name is null then
    select coalesce(nullif(btrim(p.display_name), ''), p.username)
    into v_legal_name
    from public.profiles p where p.id = p_user;
  end if;
  v_is_vip := public.is_vip_active(p_user);

  -- No minimum floor: any positive withdrawable balance is eligible.
  v_eligible := not v_w9_required
    and v_amount > 0
    and v_net > 0
    and v_w.available_balance >= v_amount;
  if v_w9_required then
    v_block_reason := 'W-9 required before this withdrawal can be approved.';
  elsif v_amount <= 0 then
    v_block_reason := 'No withdrawable Available Cash.';
  elsif v_net <= 0 then
    v_block_reason := 'Available Cash does not cover the withdrawal fee.';
  elsif not v_eligible then
    v_block_reason := 'Insufficient Available Cash.';
  else
    v_block_reason := null;
  end if;

  -- Read-only mirror of request_withdrawal's geo gate (no compliance log side effects).
  -- Kept separate from eligible_for_request so the quote_withdrawal fee/tax quote stays exact.
  select * into v_geo_receipt
  from public.geo_verification_receipts r
  where r.user_id = p_user and r.expires_at > now()
  order by r.verified_at desc, r.created_at desc
  limit 1;
  if not found then
    v_geo_eligible := false;
    v_geo_block_reason := 'GEO_CHECK_REQUIRED: Player needs a valid 24-hour state eligibility verification before a withdrawal request.';
  elsif not public.verify_geo_verification_receipt(v_geo_receipt.receipt_id) then
    v_geo_eligible := false;
    v_geo_block_reason := 'GEO_CHECK_REQUIRED: Location receipt could not be verified. Run location verification again.';
  else
    v_geo_state := upper(v_geo_receipt.detected_state);
    if v_geo_state in ('OUTSIDE_US', 'UNKNOWN') or v_geo_state !~ '^[A-Z]{2}$' then
      v_geo_eligible := false;
      v_geo_block_reason := 'REGION_RESTRICTED: Paid competitions are only available within eligible US states.';
    else
      select * into v_perm from public.state_mode_permissions where state_code = v_geo_state;
      if not found then
        v_geo_eligible := false;
        v_geo_block_reason := 'REGION_RESTRICTED: VANTA Skill Arena is not currently available in the verified state.';
      elsif not v_perm.site_access
         or not (v_perm.paid_h2h or v_perm.dynamic_paid_tournaments or v_perm.guaranteed_paid_tournaments) then
        v_geo_eligible := false;
        v_geo_block_reason := format('REGION_RESTRICTED: Paid withdrawal mode is disabled for state %s.', v_geo_state);
      end if;
    end if;
  end if;

  v_creator := public._creator_commission_ledger_totals(p_user);

  return jsonb_build_object(
    'amount', v_amount,
    'legal_name', v_legal_name,
    'fee', v_fee,
    'net', v_net,
    'min_withdrawal', 0,
    'extra_withdrawal_fee', v_settings.extra_withdrawal_fee,
    'free_monthly_withdrawals', v_settings.free_monthly_withdrawals,
    'allowance', v_allowance,
    'free_remaining', v_free_remaining,
    'used_this_month', v_used,
    'available_balance', v_w.available_balance,
    'play_credits_balance', v_w.play_credits_balance,
    'is_vip', v_is_vip,
    'tax_year', v_year,
    'w9_threshold', v_threshold,
    'net_winnings', v_net_winnings,
    'affiliate_commissions', v_affiliate,
    'creator_commissions', coalesce((v_creator ->> 'creator_commissions')::numeric, 0),
    'creator_commission_cash', coalesce((v_creator ->> 'creator_commission_cash')::numeric, 0),
    'w9_on_file', coalesce(v_has_w9, false),
    'w9_required', v_w9_required,
    'eligible_for_request', v_eligible,
    'block_reason', v_block_reason,
    'geo_eligible', v_geo_eligible,
    'geo_state', v_geo_state,
    'geo_block_reason', v_geo_block_reason
  );
end;
$$;

revoke all on function public._player_withdrawal_breakdown(uuid) from public, anon, authenticated;
grant execute on function public._player_withdrawal_breakdown(uuid) to service_role;

-- ----------------------------------------------------------------------------
-- 4) request_withdrawal: allow any positive amount, keep W-9/fee/geo gates.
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
  v_withdrawal_id uuid := gen_random_uuid();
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
  if public.w9_required_for_payout(v_uid) then
    raise exception 'W9_REQUIRED: Submit Form W-9 before this withdrawal can be approved.';
  end if;

  select * into v_settings from public.platform_settings where id;
  -- No minimum withdrawal floor: any positive amount up to withdrawable balance.
  if v_amount <= 0 then
    raise exception 'INVALID_AMOUNT: Enter a withdrawal amount greater than $0.00.';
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

  -- Geo compliance gate: active signed receipt + live state switch + withdrawal log.
  perform public.assert_paid_action_allowed(
    v_uid,
    'withdrawal',
    'dynamic',
    v_withdrawal_id::text,
    round(v_amount * 100)::bigint
  );

  -- Withdrawals pull ONLY from withdrawable_balance (available_balance).
  update public.wallets
  set available_balance = available_balance - v_amount,
      withdrawals_this_month = v_used + 1,
      withdrawal_month_key = v_month
  where user_id = v_uid;

  insert into public.withdrawals (id, user_id, method, destination, amount, fee, net, status)
  values (v_withdrawal_id, v_uid, p_method, trim(p_destination), v_amount, v_fee, v_net, 'pending_review')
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

revoke all on function public.request_withdrawal(text, text, numeric) from public, anon;
grant execute on function public.request_withdrawal(text, text, numeric) to authenticated;
