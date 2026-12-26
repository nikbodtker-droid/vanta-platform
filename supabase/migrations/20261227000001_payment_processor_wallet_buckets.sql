-- 20261227000001_payment_processor_wallet_buckets.sql
-- 1) Standard payment processor pass-through: Total Bank Debit = round((deposit + 0.25) / 0.985, 2),
--    Processing Fee = Total Bank Debit - Deposit Amount. Product 100% of the deposit credit.
-- 2) Wallet buckets:
--      unplayed_deposit_balance = deposited funds with 1x playthrough (spent first on entries)
--      play_credits_balance    = referral play credits (non-withdrawable, spent second)
--      available_balance       = withdrawable balance (spent last)
--      playable_balance        = derived total (unplayed deposit + referral play credits + withdrawable)
-- 3) Existing 10% platform fee and Mode A/B payout rules are untouched.

alter table public.wallets
  add column if not exists unplayed_deposit_balance numeric(12, 2) not null default 0;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'wallets_unplayed_deposit_non_negative'
  ) then
    alter table public.wallets
      add constraint wallets_unplayed_deposit_non_negative check (unplayed_deposit_balance >= 0);
  end if;
end;
$$;

alter table public.wallets
  add column if not exists playable_balance numeric(12, 2)
    generated always as (unplayed_deposit_balance + play_credits_balance + available_balance) stored;

-- ----------------------------------------------------------------------------
-- Deposit quote: standard Payment Processor pass-through fee.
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
  v_total numeric := 0;
  v_fee numeric := 0;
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
    v_total := round(v_amount, 2);
  else
    v_total := round((v_amount + 0.25) / 0.985, 2);
    v_fee := round(v_total - v_amount, 2);
  end if;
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
-- Deposit request: only the Deposit Amount credits the wallet. The Processing
-- Fee is logged separately and never added to the wallet balance. ACH deposits
-- credit unplayed_deposit_balance (playable, 1x playthrough) immediately.
-- ----------------------------------------------------------------------------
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
  v_playable numeric;
  v_unplayed numeric;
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
    v_total := round(v_amount, 2);
    v_clears_at := v_now + interval '2 days';
  else
    v_total := round((v_amount + 0.25) / 0.985, 2);
    v_fee := round(v_total - v_amount, 2);
    v_reference := 'GC-ACH-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    v_clears_at := v_now + interval '5 days';
  end if;

  perform public.assert_paid_action_allowed(
    v_uid,
    'deposit',
    'dynamic',
    v_reference,
    v_amount_cents
  );

  if not v_is_card then
    update public.wallets
    set unplayed_deposit_balance = unplayed_deposit_balance + v_amount,
        updated_at = v_now
    where user_id = v_uid
    returning unplayed_deposit_balance, playable_balance into v_unplayed, v_playable;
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
    case when v_is_card then 'Card deposit' else 'ACH deposit · Payment Processor' end,
    case when v_is_card
      then 'Card Hold — Under Review'
      else 'Payment Processor ACH — Clears in up to 5 business days' end,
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

  if v_fee > 0 then
    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      v_uid,
      'ach_fee'::public.ledger_type,
      -v_fee,
      'posted',
      v_reference || ':fee',
      'Processing Fee',
      'Payment Processor Fee (1.5% + $0.25 pass-through) · paid at checkout · not added to playable wallet',
      jsonb_build_object('deposit_reference', v_reference, 'fee', v_fee, 'total', v_total, 'paid_at_checkout', true),
      v_now
    )
    on conflict (type, reference) where reference is not null do nothing;
  end if;

  if v_is_card then
    select unplayed_deposit_balance, playable_balance into v_unplayed, v_playable
    from public.wallets where user_id = v_uid;
  end if;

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
    'clears_at_ms', floor(extract(epoch from v_clears_at) * 1000)::bigint,
    'unplayed_deposit_balance', coalesce(v_unplayed, 0),
    'playable_balance', coalesce(v_playable, 0)
  );
end;
$$;

revoke all on function public.request_deposit(text, bigint) from public, anon;
grant execute on function public.request_deposit(text, bigint) to authenticated;

-- ----------------------------------------------------------------------------
-- Priority spend for match/tournament entries:
--   1) unplayed_deposit_balance (1x playthrough)
--   2) play_credits_balance (referral play credits)
--   3) available_balance (withdrawable)
-- ----------------------------------------------------------------------------
create or replace function public._debit_to_escrow(
  p_uid uuid,
  p_amount numeric,
  p_reference text,
  p_title text,
  p_detail text,
  p_meta jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_w public.wallets;
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_from_deposit numeric := 0;
  v_from_credits numeric := 0;
  v_from_cash numeric := 0;
  v_left numeric := 0;
begin
  if v_amount <= 0 then
    return jsonb_build_object('unplayed_deposit', 0, 'play_credits', 0, 'cash', 0);
  end if;

  select * into v_w from public.wallets where user_id = p_uid for update;
  if not found then
    raise exception 'WALLET_NOT_FOUND';
  end if;
  if coalesce(v_w.unplayed_deposit_balance, 0) + v_w.play_credits_balance + v_w.available_balance < v_amount then
    raise exception 'INSUFFICIENT_FUNDS: Not enough funds in your wallet for this entry.';
  end if;

  v_from_deposit := least(coalesce(v_w.unplayed_deposit_balance, 0), v_amount);
  v_left := round(v_amount - v_from_deposit, 2);
  v_from_credits := least(v_w.play_credits_balance, v_left);
  v_from_cash := round(v_left - v_from_credits, 2);

  update public.wallets
  set unplayed_deposit_balance = unplayed_deposit_balance - v_from_deposit,
      play_credits_balance = play_credits_balance - v_from_credits,
      available_balance = available_balance - v_from_cash,
      locked_escrow_balance = locked_escrow_balance + v_amount
  where user_id = p_uid;

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
  values (
    p_uid, 'entry_lock', -v_amount, 'posted', p_reference, p_title,
    'Using $' || to_char(v_from_deposit, 'FM999999990.00') || ' Unplayed Deposit first + $'
      || to_char(v_from_credits, 'FM999999990.00') || ' Play Credits + $'
      || to_char(v_from_cash, 'FM999999990.00') || ' Available Cash',
    coalesce(p_meta, '{}'::jsonb) || jsonb_build_object(
      'unplayed_deposit_used', v_from_deposit,
      'play_credits_used', v_from_credits,
      'cash_used', v_from_cash
    ),
    now()
  )
  on conflict (type, reference) where reference is not null do nothing;

  return jsonb_build_object(
    'unplayed_deposit', v_from_deposit,
    'play_credits', v_from_credits,
    'cash', v_from_cash
  );
end;
$$;

revoke all on function public._debit_to_escrow(uuid, numeric, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public._debit_to_escrow(uuid, numeric, text, text, text, jsonb) to service_role;

-- ----------------------------------------------------------------------------
-- Withdrawals only debit withdrawable balance. playable_balance is derived.
-- Card hold settlement credits unplayed deposit (playable, 1x playthrough).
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

  update public.ledger_transactions
  set status = 'posted',
      detail = 'Card payment verified — moved to playable wallet (1x playthrough)'
  where id = v_row.id
  returning * into v_row;

  update public.wallets
  set unplayed_deposit_balance = unplayed_deposit_balance + v_row.amount,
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
    'unplayed_deposit_balance', v_wallet.unplayed_deposit_balance,
    'playable_balance', v_wallet.playable_balance,
    'posted_at', v_row.posted_at
  );
end;
$$;

revoke all on function public.settle_card_deposit(uuid) from public, anon;
grant execute on function public.settle_card_deposit(uuid) to authenticated, service_role;

-- Card processor webhook settlement: credit the same unplayed deposit bucket.
create or replace function public.settle_card_deposit_from_processor(
  p_ledger_id uuid,
  p_processor text,
  p_processor_payment_id text,
  p_amount_cents bigint,
  p_event_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role'
    or coalesce(auth.jwt() ->> 'role', '') = 'service_role';
  v_processor text := lower(btrim(coalesce(p_processor, '')));
  v_payment_id text := btrim(coalesce(p_processor_payment_id, ''));
  v_event_id text := nullif(btrim(coalesce(p_event_id, '')), '');
  v_row public.ledger_transactions;
  v_wallet public.wallets;
  v_player_name text;
  v_expected_cents bigint;
begin
  if not v_is_service then
    raise exception 'FORBIDDEN: Only the payment webhook service role can settle card deposits automatically.';
  end if;
  if v_processor = '' or v_payment_id = '' then
    raise exception 'INVALID_PROCESSOR_REFERENCE: Processor and payment id are required.';
  end if;
  if p_ledger_id is null then
    raise exception 'CARD_DEPOSIT_NOT_FOUND: Card deposit hold was not found.';
  end if;

  select * into v_row from public.ledger_transactions where id = p_ledger_id for update;
  if not found or v_row.type <> 'deposit_card' then
    raise exception 'CARD_DEPOSIT_NOT_FOUND: Card deposit hold was not found.';
  end if;
  if v_row.status <> 'pending' then
    raise exception 'CARD_DEPOSIT_NOT_PENDING: This card deposit hold is no longer pending.';
  end if;

  v_expected_cents := round(coalesce((v_row.metadata ->> 'total')::numeric, v_row.amount) * 100);
  if coalesce(p_amount_cents, -1) <> v_expected_cents then
    raise exception 'CARD_PAYMENT_AMOUNT_MISMATCH: Payment amount does not match the card deposit hold.';
  end if;

  select coalesce(nullif(btrim(p.display_name), ''), p.username, 'Player')
  into v_player_name
  from public.profiles p where p.id = v_row.user_id;

  update public.ledger_transactions
  set status = 'posted',
      detail = format('Card payment verified (%s %s) — moved to playable wallet (1x playthrough)', v_processor, v_payment_id)
  where id = v_row.id
  returning * into v_row;

  update public.wallets
  set unplayed_deposit_balance = unplayed_deposit_balance + v_row.amount,
      updated_at = now()
  where user_id = v_row.user_id
  returning * into v_wallet;
  if not found then
    raise exception 'WALLET_NOT_FOUND';
  end if;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    null,
    'Payment Processor webhook',
    'owner'::public.app_role,
    'wallet.card_deposit_settled',
    'ledger_transactions',
    v_row.id::text,
    format(
      'Settled card deposit hold %s (%s) into playable wallet for player %s via %s payment %s.',
      coalesce(v_row.reference, v_row.id::text),
      to_char(v_row.amount, 'FM$999999990.00'),
      coalesce(v_player_name, v_row.user_id::text),
      v_processor,
      v_payment_id
    ),
    format(
      'Card payment verified by signed %s webhook%s; hold moved to playable wallet (1x playthrough).',
      v_processor,
      case when v_event_id is not null then format(' (event %s)', v_event_id) else '' end
    ),
    jsonb_build_object('status', 'pending'),
    jsonb_build_object(
      'status', 'posted',
      'amount', v_row.amount,
      'availableBalance', v_wallet.available_balance,
      'unplayedDepositBalance', v_wallet.unplayed_deposit_balance,
      'playableBalance', v_wallet.playable_balance,
      'processor', v_processor,
      'processor_payment_id', v_payment_id,
      'webhook_event_id', v_event_id
    )
  );

  return jsonb_build_object(
    'ledger_id', v_row.id,
    'status', v_row.status,
    'amount', v_row.amount,
    'reference', v_row.reference,
    'available_balance', v_wallet.available_balance,
    'unplayed_deposit_balance', v_wallet.unplayed_deposit_balance,
    'playable_balance', v_wallet.playable_balance,
    'posted_at', v_row.posted_at,
    'processor', v_processor,
    'processor_payment_id', v_payment_id
  );
end;
$$;

revoke all on function public.settle_card_deposit_from_processor(uuid, text, text, bigint, text) from public, anon, authenticated;
grant execute on function public.settle_card_deposit_from_processor(uuid, text, text, bigint, text) to service_role;
