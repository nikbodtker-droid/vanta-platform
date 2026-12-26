-- 20261223000010_authoritative_wallet_flows.sql
-- Authoritative live deposit approval RPC. It runs the same signed-receipt +
-- live state switch gate as every paid action, logs DEPOSIT_APPROVED atomically,
-- computes the ACH fee on the server and writes the pending wallet/ledger rows.
-- Live withdrawals already use request_withdrawal (WITHDRAWAL_APPROVED + ledger).
create or replace function public.request_deposit(
  p_method text,
  p_amount_cents bigint
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_settings public.platform_settings;
  v_method_raw text := lower(btrim(coalesce(p_method, '')));
  v_is_card boolean;
  v_amount_cents bigint := coalesce(p_amount_cents, 0);
  v_amount numeric;
  v_fee numeric := 0;
  v_total numeric;
  v_reference text;
  v_ledger_id uuid;
  v_now timestamptz := now();
  v_clears_at timestamptz;
  v_deposit_method text;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if v_method_raw not in ('ach', 'gocardless_ach', 'card', 'debit_card', 'credit_card') then
    raise exception 'INVALID_METHOD: Choose a valid deposit method.';
  end if;
  v_is_card := v_method_raw in ('card', 'debit_card', 'credit_card');
  v_deposit_method := case when v_is_card then 'card' else 'gocardless_ach' end;

  select * into v_settings from public.platform_settings where id;
  if v_amount_cents <= 0 then
    raise exception 'INVALID_AMOUNT: Enter a valid deposit amount.';
  end if;
  v_amount := round(v_amount_cents / 100.0, 2);
  if v_amount < v_settings.min_deposit then
    raise exception 'BELOW_MIN_DEPOSIT: Minimum deposit is $%.', to_char(v_settings.min_deposit, 'FM999999990.00');
  end if;
  if v_amount > v_settings.max_deposit then
    raise exception 'ABOVE_MAX_DEPOSIT: Maximum deposit is $%.', to_char(v_settings.max_deposit, 'FM999999990.00');
  end if;

  if v_is_card then
    v_reference := 'GC-CARD-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    v_clears_at := v_now + interval '2 days';
  else
    v_fee := least(round(v_amount * (v_settings.ach_fee_pct / 100.0), 2), v_settings.ach_fee_cap);
    v_reference := 'GC-ACH-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    v_clears_at := v_now + interval '5 days';
  end if;
  v_total := round(v_amount + v_fee, 2);

  -- Geo compliance gate: active signed receipt + live state paid mode switch.
  -- Appends DEPOSIT_APPROVED with this reference and amount to compliance_action_logs.
  perform public.assert_paid_action_allowed(
    v_uid,
    'deposit',
    'dynamic',
    v_reference,
    v_amount_cents
  );

  if not v_is_card then
    update public.wallets
    set pending_ach_balance = pending_ach_balance + v_amount
    where user_id = v_uid;
    if not found then
      raise exception 'WALLET_NOT_FOUND';
    end if;
  end if;

  insert into public.ledger_transactions (
    user_id, type, amount, status, reference, title, detail, metadata
  ) values (
    v_uid,
    (case when v_is_card then 'deposit_card' else 'deposit_gocardless' end)::public.ledger_type,
    v_amount,
    'pending',
    v_reference,
    case when v_is_card then 'Card deposit' else 'ACH deposit · GoCardless' end,
    case when v_is_card
      then 'Card Hold — Under Review'
      else 'GoCardless ACH — Clears in up to 5 business days' end,
    jsonb_build_object(
      'method', case when v_is_card then 'card' else 'ach' end,
      'deposit_method', v_deposit_method,
      'credit', v_amount,
      'fee', v_fee,
      'total', v_total,
      'clears_at_ms', floor(extract(epoch from v_clears_at) * 1000)::bigint,
      'clears_at', v_clears_at
    )
  ) returning id into v_ledger_id;

  return jsonb_build_object(
    'ledger_id', v_ledger_id,
    'reference', v_reference,
    'method', v_deposit_method,
    'amount', v_amount,
    'fee', v_fee,
    'total', v_total,
    'status', 'pending',
    'created_at', v_now,
    'created_ms', floor(extract(epoch from v_now) * 1000)::bigint,
    'clears_at', v_clears_at,
    'clears_at_ms', floor(extract(epoch from v_clears_at) * 1000)::bigint
  );
end;
$$;

revoke all on function public.request_deposit(text, bigint) from public, anon;
grant execute on function public.request_deposit(text, bigint) to authenticated;
