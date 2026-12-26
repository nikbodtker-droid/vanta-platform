-- ============================================================================
-- VANTA Skill Arena — 0018 Creator Affiliate live money/tax parity + signup capture
-- PostgreSQL 15+ / Supabase. Run after 20261225000017.
--
-- * Adds Creator Partner fields (creator_commissions YTD + creator_commission_cash
--   inside Available Cash) to quote_withdrawal and _player_withdrawal_breakdown so
--   live Withdrawals and Player Inspector show creator cash at 0x play-through.
-- * Adds staff_creator_commission_ledger so live Player Inspector renders the
--   tagged "Creator 2% Match Commission • 0x Play-Through" ledger rows.
-- * Captures client IP from PostgREST request headers (when the RPC call does not
--   pass p_signup_ip) and stores a client device hash for referral/application
--   rows so live matching-IP / matching-device anti-fraud guardrails can fire.
-- * No existing VIP, 10% fee, Mode A/B team payout, withdrawal math, Owner $250
--   approval threshold or W-9 $600 hard block is changed.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Creator commission totals helper (YTD reportable + cash inside Available)
-- ----------------------------------------------------------------------------
create or replace function public._creator_commission_ledger_totals(p_user uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'creator_commissions', coalesce((
      select round(sum(c.amount), 2)
      from public.creator_commissions c
      where c.creator_user_id = p_user
        and c.status = 'credited'
        and extract(year from c.created_at) = extract(year from now())
    ), 0),
    'creator_commission_cash', coalesce((
      select round(least(
        coalesce((
          select sum(c.amount)
          from public.creator_commissions c
          where c.creator_user_id = p_user
            and c.status = 'credited'
            and c.bucket = 'available_cash'
        ), 0),
        coalesce((select greatest(w.available_balance, 0) from public.wallets w where w.user_id = p_user), 0)
      ), 2)::numeric
    ), 0)
  );
$$;
revoke all on function public._creator_commission_ledger_totals(uuid) from public, anon;
grant execute on function public._creator_commission_ledger_totals(uuid) to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 2) Request IP capture helper (safe on local/PostgREST contexts)
-- ----------------------------------------------------------------------------
create or replace function public._creator_request_ip()
returns inet
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_headers jsonb;
  v_raw text;
begin
  begin
    v_headers := nullif(current_setting('request.headers', true), '')::jsonb;
  exception when others then
    v_headers := null;
  end;
  v_raw := coalesce(v_headers ->> 'x-forwarded-for', v_headers ->> 'x-real-ip', '');
  v_raw := btrim(split_part(v_raw, ',', 1));
  if v_raw = '' then return null; end if;
  begin
    return v_raw::inet;
  exception when others then
    return null;
  end;
end;
$$;
revoke all on function public._creator_request_ip() from public, anon;
grant execute on function public._creator_request_ip() to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3) Live withdrawal quote + inspector breakdown include Creator fields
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
  v_threshold numeric := 600.00;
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

  select coalesce(max(w9_threshold), 600.00) into v_threshold from public.treasury_settings;
  v_net_winnings := public.tax_year_net_winnings(v_uid, v_year);
  v_affiliate := public.tax_year_affiliate_commissions(v_uid, v_year);
  select exists (
    select 1 from public.w9_records w
    where w.user_id = v_uid
      and w.tax_year = v_year
      and w.tin_last4 ~ '^[0-9]{4}$'
      and char_length(trim(w.legal_name)) >= 2
      and char_length(trim(w.address)) >= 5
  ) into v_has_w9;
  v_w9_required := public.w9_required_for_payout(v_uid);
  select w.legal_name into v_legal_name
  from public.w9_records w
  where w.user_id = v_uid
    and w.tax_year = v_year
    and w.tin_last4 ~ '^[0-9]{4}$'
    and char_length(trim(w.legal_name)) >= 2
    and char_length(trim(w.address)) >= 5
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
    'min_withdrawal', v_settings.min_withdrawal,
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
    'w9_on_file', v_has_w9,
    'w9_required', v_w9_required
  );
end;
$$;

revoke all on function public.quote_withdrawal(numeric) from public, anon;
grant execute on function public.quote_withdrawal(numeric) to authenticated;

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
  v_threshold numeric := 600.00;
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

  select coalesce(max(w9_threshold), 600.00) into v_threshold from public.treasury_settings;
  v_net_winnings := public.tax_year_net_winnings(p_user, v_year);
  v_affiliate := public.tax_year_affiliate_commissions(p_user, v_year);
  select exists (
    select 1 from public.w9_records w
    where w.user_id = p_user
      and w.tax_year = v_year
      and w.tin_last4 ~ '^[0-9]{4}$'
      and char_length(trim(w.legal_name)) >= 2
      and char_length(trim(w.address)) >= 5
  ) into v_has_w9;
  v_w9_required := public.w9_required_for_payout(p_user);
  select w.legal_name into v_legal_name
  from public.w9_records w
  where w.user_id = p_user
    and w.tax_year = v_year
    and w.tin_last4 ~ '^[0-9]{4}$'
    and char_length(trim(w.legal_name)) >= 2
    and char_length(trim(w.address)) >= 5
  limit 1;
  if v_legal_name is null then
    select coalesce(nullif(btrim(p.display_name), ''), p.username)
    into v_legal_name
    from public.profiles p where p.id = p_user;
  end if;
  v_is_vip := public.is_vip_active(p_user);

  v_eligible := not v_w9_required
    and v_amount >= v_settings.min_withdrawal
    and v_net > 0
    and v_w.available_balance >= v_amount;
  if v_w9_required then
    v_block_reason := 'W-9 required before this withdrawal can be approved.';
  elsif v_amount < v_settings.min_withdrawal then
    v_block_reason := format('Below the minimum withdrawal of $%s.', to_char(v_settings.min_withdrawal, 'FM999999990.00'));
  elsif v_net <= 0 then
    v_block_reason := 'Amount is too low after the withdrawal fee.';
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
    'min_withdrawal', v_settings.min_withdrawal,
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
    'w9_on_file', v_has_w9,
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
-- 4) Live creator commission ledger feed for Player Inspector
-- ----------------------------------------------------------------------------
create or replace function public.staff_creator_commission_ledger(p_player_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' and not public.has_permission('overview.view') then
    raise exception 'FORBIDDEN: Staff overview.view permission is required for the player inspector.';
  end if;
  return coalesce((
    select jsonb_agg(x.obj order by x.created_at desc)
    from (
      select t.created_at, jsonb_build_object(
        'id', t.id,
        'title', coalesce(t.title, 'Creator 2% Match Commission • 0x Play-Through'),
        'amount', t.amount,
        'detail', coalesce(t.detail, ''),
        'created_at', t.created_at
      ) as obj
      from public.ledger_transactions t
      where t.user_id = p_player_id
        and t.type = 'affiliate_commission'
        and t.status = 'posted'
        and t.metadata ->> 'creator_program' = 'true'
      order by t.created_at desc
      limit 100
    ) x
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.staff_creator_commission_ledger(uuid) from public, anon;
grant execute on function public.staff_creator_commission_ledger(uuid) to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 5) Claim creator referral: derive IP from request headers when not supplied
-- ----------------------------------------------------------------------------
create or replace function public.claim_creator_referral(
  p_code text,
  p_signup_ip inet default null,
  p_device_hash text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_partner public.creator_partners;
  v_existing public.creator_referrals;
  v_row public.creator_referrals;
  v_username text;
  v_device text := nullif(left(btrim(coalesce(p_device_hash, '')), 128), '');
  v_ip inet;
  v_ip_flag boolean := false;
  v_device_flag boolean := false;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  v_ip := coalesce(p_signup_ip, public._creator_request_ip());
  v_partner := public._creator_resolve_code(p_code);
  if v_partner.user_id is null then
    raise exception 'CREATOR_CODE_NOT_FOUND: No Creator Partner uses that code or redirect.';
  end if;
  if v_partner.user_id = v_uid then
    raise exception 'SELF_REFERRAL_BLOCKED: You cannot claim your own creator code.';
  end if;
  if v_partner.status <> 'active' then
    raise exception 'CREATOR_PAUSED: This creator code is paused. New referrals cannot be claimed until it is reactivated.';
  end if;

  select * into v_existing from public.creator_referrals where referred_user_id = v_uid;
  if found then
    return jsonb_build_object(
      'ok', true, 'idempotent', true, 'resolved_code', v_partner.code,
      'referral', to_jsonb(v_existing)
    );
  end if;

  v_ip_flag := v_ip is not null and (
    (v_partner.signup_ip is not null and v_partner.signup_ip = v_ip)
    or exists (
      select 1 from public.creator_referrals r
      where r.creator_user_id = v_partner.user_id and r.signup_ip = v_ip
    )
    or exists (
      select 1 from public.referrals sr
      where sr.referrer_id = v_partner.user_id and sr.signup_ip = v_ip
    )
  );
  v_device_flag := v_device is not null and (
    (v_partner.signup_device_hash is not null and v_partner.signup_device_hash = v_device)
    or exists (
      select 1 from public.creator_referrals r
      where r.creator_user_id = v_partner.user_id and r.device_fingerprint = v_device
    )
    or exists (
      select 1 from public.referrals sr
      where sr.referrer_id = v_partner.user_id and sr.signup_device_hash = v_device
    )
  );

  select username into v_username from public.profiles where id = v_uid;
  if v_username is null then raise exception 'PROFILE_NOT_FOUND'; end if;

  insert into public.creator_referrals (
    creator_user_id, referred_user_id, username, code_at_signup,
    signup_ip, device_fingerprint, ip_flagged, device_flagged, self_referral_flagged
  ) values (
    v_partner.user_id, v_uid, v_username, v_partner.code,
    v_ip, v_device, v_ip_flag, v_device_flag, false
  ) returning * into v_row;

  return jsonb_build_object(
    'ok', true,
    'redirected', upper(v_partner.code) <> upper(btrim(coalesce(p_code, ''))),
    'resolved_code', v_partner.code,
    'referral', to_jsonb(v_row)
  );
end;
$$;

revoke all on function public.claim_creator_referral(text, inet, text) from public, anon, authenticated;
grant execute on function public.claim_creator_referral(text, inet, text) to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 6) Fallback signup IP capture for applications / referrals / partner rows
-- ----------------------------------------------------------------------------
create or replace function public._creator_capture_signup_context()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.signup_ip is null then
    new.signup_ip := public._creator_request_ip();
  end if;
  return new;
end;
$$;

drop trigger if exists creator_applications_capture_signup on public.creator_partner_applications;
create trigger creator_applications_capture_signup
  before insert on public.creator_partner_applications
  for each row execute function public._creator_capture_signup_context();

drop trigger if exists creator_referrals_capture_signup on public.creator_referrals;
create trigger creator_referrals_capture_signup
  before insert on public.creator_referrals
  for each row execute function public._creator_capture_signup_context();

drop trigger if exists creator_partners_capture_signup on public.creator_partners;
create trigger creator_partners_capture_signup
  before insert on public.creator_partners
  for each row execute function public._creator_capture_signup_context();

revoke all on function public._creator_capture_signup_context() from public, anon, authenticated;
