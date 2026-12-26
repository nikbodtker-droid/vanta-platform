-- 20261223000011_wallet_quotes_w9_card_settlement.sql
-- 1) Server-side quotes for live deposit / withdrawal screens (limits, fees, allowance, W-9).
-- 2) Digital Form W-9 self-submission RPC + W-9 enforcement on request_withdrawal.
-- 3) Settlement path for pending live card deposit holds.

-- ----------------------------------------------------------------------------
-- 1a) Deposit quote (platform limits + ACH fee, exact server math)
-- ----------------------------------------------------------------------------
create or replace function public.quote_deposit(
  p_method text,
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
  v_method_raw text := lower(btrim(coalesce(p_method, '')));
  v_is_card boolean;
  v_amount numeric := greatest(0, round(coalesce(p_amount, 0), 2));
  v_fee numeric := 0;
  v_total numeric;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if v_method_raw not in ('ach', 'gocardless_ach', 'card', 'debit_card', 'credit_card') then
    raise exception 'INVALID_METHOD: Choose a valid deposit method.';
  end if;
  v_is_card := v_method_raw in ('card', 'debit_card', 'credit_card');
  select * into v_settings from public.platform_settings where id;
  if v_is_card then
    v_fee := 0;
  else
    v_fee := least(round(v_amount * (v_settings.ach_fee_pct / 100.0), 2), v_settings.ach_fee_cap);
  end if;
  v_total := round(v_amount + v_fee, 2);
  return jsonb_build_object(
    'method', case when v_is_card then 'card' else 'gocardless_ach' end,
    'amount', v_amount,
    'fee', v_fee,
    'total', v_total,
    'min_deposit', v_settings.min_deposit,
    'max_deposit', v_settings.max_deposit,
    'ach_fee_pct', v_settings.ach_fee_pct,
    'ach_fee_cap', v_settings.ach_fee_cap
  );
end;
$$;

revoke all on function public.quote_deposit(text, numeric) from public, anon;
grant execute on function public.quote_deposit(text, numeric) to authenticated;

-- ----------------------------------------------------------------------------
-- 1b) Withdrawal quote (limits, fee, allowance, wallet balances, W-9 state)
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
  v_is_vip := public.is_vip_active(v_uid);

  return jsonb_build_object(
    'amount', v_amount,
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
    'w9_on_file', v_has_w9,
    'w9_required', v_w9_required
  );
end;
$$;

revoke all on function public.quote_withdrawal(numeric) from public, anon;
grant execute on function public.quote_withdrawal(numeric) to authenticated;

-- ----------------------------------------------------------------------------
-- 2a) Submit / update the signed-in player's digital Form W-9 (last 4 only)
-- ----------------------------------------------------------------------------
create or replace function public.submit_my_w9(
  p_legal_name text,
  p_address text,
  p_tin_last4 text,
  p_entity_type text default 'individual'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_legal text := btrim(coalesce(p_legal_name, ''));
  v_address text := btrim(coalesce(p_address, ''));
  v_tin text := btrim(coalesce(p_tin_last4, ''));
  v_entity text := case when lower(btrim(coalesce(p_entity_type, 'individual'))) = 'business' then 'business' else 'individual' end;
  v_year integer := extract(year from now())::integer;
  v_row public.w9_records;
  v_username text;
  v_role public.app_role;
  v_had_w9 boolean := false;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if char_length(v_legal) < 2 then
    raise exception 'INVALID_LEGAL_NAME: Enter the Legal Name shown on your tax return (at least 2 characters).';
  end if;
  if char_length(v_legal) > 80 then
    raise exception 'INVALID_LEGAL_NAME: Legal Name must be 80 characters or fewer.';
  end if;
  if char_length(v_address) < 5 then
    raise exception 'INVALID_ADDRESS: Enter the full mailing address shown on your Form W-9.';
  end if;
  if char_length(v_address) > 160 then
    raise exception 'INVALID_ADDRESS: Address must be 160 characters or fewer.';
  end if;
  if v_tin !~ '^[0-9]{4}$' then
    raise exception 'INVALID_TIN: Enter the last 4 digits of your SSN or EIN (exactly 4 numbers).';
  end if;

  select exists (
    select 1 from public.w9_records where user_id = v_uid and tax_year = v_year
  ) into v_had_w9;

  insert into public.w9_records (
    user_id, tax_year, legal_name, address, tin_last4, entity_type, submitted_by, submitted_at
  ) values (
    v_uid, v_year, v_legal, v_address, v_tin, v_entity, v_uid, now()
  )
  on conflict (user_id, tax_year) do update
    set legal_name = excluded.legal_name,
        address = excluded.address,
        tin_last4 = excluded.tin_last4,
        entity_type = excluded.entity_type,
        submitted_by = excluded.submitted_by,
        submitted_at = now()
  returning * into v_row;

  select username, role into v_username, v_role from public.profiles where id = v_uid;
  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    v_uid,
    coalesce(v_username, 'Player'),
    coalesce(v_role, 'player'::public.app_role),
    'tax.w9_submitted',
    'w9_records',
    v_uid::text,
    format(
      'Submitted digital Form W-9 for %s (tax year %s, %s ending ••••%s).',
      coalesce(v_username, 'Player'),
      v_year,
      case when v_entity = 'business' then 'EIN' else 'SSN' end,
      v_tin
    ),
    'Player submitted digital Form W-9.',
    jsonb_build_object('status', case when v_had_w9 then 'on_file' else 'missing' end, 'taxYear', v_year),
    jsonb_build_object(
      'status', 'on_file', 'taxYear', v_year, 'legalName', v_legal,
      'address', v_address, 'tinLast4', v_tin, 'entityType', v_entity
    )
  );

  return jsonb_build_object(
    'id', v_row.id,
    'user_id', v_row.user_id,
    'tax_year', v_row.tax_year,
    'legal_name', v_row.legal_name,
    'address', v_row.address,
    'tin_last4', v_row.tin_last4,
    'entity_type', v_row.entity_type,
    'submitted_at', v_row.submitted_at
  );
end;
$$;

revoke all on function public.submit_my_w9(text, text, text, text) from public, anon;
grant execute on function public.submit_my_w9(text, text, text, text) to authenticated;

-- ----------------------------------------------------------------------------
-- 2b) Enforce W-9 on live withdrawal requests (same gate as approval)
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

  -- Geo compliance gate: active signed receipt + live state switch + withdrawal log.
  perform public.assert_paid_action_allowed(
    v_uid,
    'withdrawal',
    'dynamic',
    v_withdrawal_id::text,
    round(v_amount * 100)::bigint
  );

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

-- ----------------------------------------------------------------------------
-- 3) Settle a pending live card deposit hold (owner of the hold or staff)
-- ----------------------------------------------------------------------------
create or replace function public.settle_card_deposit(
  p_ledger_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role public.app_role := public.current_app_role();
  v_row public.ledger_transactions;
  v_wallet public.wallets;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_row from public.ledger_transactions where id = p_ledger_id for update;
  if not found or v_row.type <> 'deposit_card' then
    raise exception 'CARD_DEPOSIT_NOT_FOUND: Card deposit hold was not found.';
  end if;
  if v_row.user_id <> v_uid and v_role not in ('owner', 'manager') then
    raise exception 'FORBIDDEN';
  end if;
  if v_row.status <> 'pending' then
    raise exception 'CARD_DEPOSIT_NOT_PENDING: This card deposit hold is no longer pending.';
  end if;

  -- The ledger guard permits pending -> posted while amount/user/type/reference/metadata stay frozen.
  update public.ledger_transactions
  set status = 'posted',
      detail = 'Card payment verified — moved to Available Cash'
  where id = v_row.id
  returning * into v_row;

  update public.wallets
  set available_balance = available_balance + v_row.amount,
      updated_at = now()
  where user_id = v_row.user_id
  returning * into v_wallet;
  if not found then
    raise exception 'WALLET_NOT_FOUND';
  end if;

  return jsonb_build_object(
    'ledger_id', v_row.id,
    'status', v_row.status,
    'amount', v_row.amount,
    'reference', v_row.reference,
    'available_balance', v_wallet.available_balance,
    'posted_at', v_row.posted_at
  );
end;
$$;

revoke all on function public.settle_card_deposit(uuid) from public, anon;
grant execute on function public.settle_card_deposit(uuid) to authenticated, service_role;
