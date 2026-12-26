-- 20261223000012_wallet_audit_hardening.sql
-- 1) Withdrawal quote also returns the player's account holder / W-9 legal name (no demo data).
-- 2) Card hold settlement is staff/service-role only (no player self-settlement) and audit-logged.
-- 3) Staff RPC to list pending live card deposit holds for settlement.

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
    'w9_on_file', v_has_w9,
    'w9_required', v_w9_required
  );
end;
$$;

revoke all on function public.quote_withdrawal(numeric) from public, anon;
grant execute on function public.quote_withdrawal(numeric) to authenticated;

-- ----------------------------------------------------------------------------
-- Card deposit hold settlement: Owner/Manager staff or service role only.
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
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role'
    or coalesce(auth.jwt() ->> 'role', '') = 'service_role';
  v_uid uuid := auth.uid();
  v_role public.app_role;
  v_row public.ledger_transactions;
  v_wallet public.wallets;
  v_username text;
begin
  if not v_is_service then
    if v_uid is null then
      raise exception 'AUTH_REQUIRED';
    end if;
    v_role := public.current_app_role();
    if v_role is null or v_role not in ('owner', 'manager') then
      raise exception 'FORBIDDEN: Only an Owner or Manager can settle card deposit holds.';
    end if;
  end if;

  select * into v_row from public.ledger_transactions where id = p_ledger_id for update;
  if not found or v_row.type <> 'deposit_card' then
    raise exception 'CARD_DEPOSIT_NOT_FOUND: Card deposit hold was not found.';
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

  if not v_is_service then
    select coalesce(nullif(btrim(p.display_name), ''), p.username)
    into v_username
    from public.profiles p where p.id = v_uid;
    insert into public.staff_audit_logs (
      actor_id, actor_name, actor_role, action_type, target_table, target_id,
      summary, reason, before_state, after_state
    ) values (
      v_uid,
      coalesce(v_username, 'Staff'),
      v_role,
      'wallet.card_deposit_settled',
      'ledger_transactions',
      v_row.id::text,
      format(
        'Settled card deposit hold %s (%s) into Available Cash for player %s.',
        coalesce(v_row.reference, v_row.id::text),
        to_char(v_row.amount, 'FM$999999990.00'),
        v_row.user_id::text
      ),
      'Card payment verified by staff; hold moved to Available Cash.',
      jsonb_build_object('status', 'pending'),
      jsonb_build_object(
        'status', 'posted',
        'amount', v_row.amount,
        'availableBalance', v_wallet.available_balance
      )
    );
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

-- ----------------------------------------------------------------------------
-- Staff queue of pending live card deposit holds.
-- ----------------------------------------------------------------------------
create or replace function public.list_pending_card_deposits()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role'
    or coalesce(auth.jwt() ->> 'role', '') = 'service_role';
  v_role public.app_role;
begin
  if not v_is_service then
    if auth.uid() is null then
      raise exception 'AUTH_REQUIRED';
    end if;
    v_role := public.current_app_role();
    if v_role is null or v_role not in ('owner', 'manager') then
      raise exception 'FORBIDDEN: Only an Owner or Manager can view pending card holds.';
    end if;
  end if;

  return coalesce((
    select jsonb_agg(
      jsonb_build_object(
        'ledger_id', lt.id,
        'user_id', lt.user_id,
        'username', coalesce(nullif(btrim(p.display_name), ''), p.username, 'Player'),
        'amount', lt.amount,
        'reference', lt.reference,
        'created_at', lt.created_at
      ) order by lt.created_at
    )
    from public.ledger_transactions lt
    left join public.profiles p on p.id = lt.user_id
    where lt.type = 'deposit_card' and lt.status = 'pending'
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.list_pending_card_deposits() from public, anon;
grant execute on function public.list_pending_card_deposits() to authenticated, service_role;
