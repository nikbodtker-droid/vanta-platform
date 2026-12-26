-- 20261223000014_card_processor_settlement.sql
-- Automatic settlement RPC for signed card-processor webhooks (Polar order.paid).
-- Only the service role can call it. It locks the pending card hold, verifies the
-- charged amount against the hold total, credits Available Cash, and writes an audit row.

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

  -- The ledger guard permits pending -> posted while amount/user/type/reference/metadata stay frozen.
  update public.ledger_transactions
  set status = 'posted',
      detail = format('Card payment verified (%s %s) — moved to Available Cash', v_processor, v_payment_id)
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

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    null,
    'Card processor webhook',
    'owner'::public.app_role,
    'wallet.card_deposit_settled',
    'ledger_transactions',
    v_row.id::text,
    format(
      'Settled card deposit hold %s (%s) into Available Cash for player %s via %s payment %s.',
      coalesce(v_row.reference, v_row.id::text),
      to_char(v_row.amount, 'FM$999999990.00'),
      coalesce(v_player_name, v_row.user_id::text),
      v_processor,
      v_payment_id
    ),
    format(
      'Card payment verified by signed %s webhook%s; hold moved to Available Cash.',
      v_processor,
      case when v_event_id is not null then format(' (event %s)', v_event_id) else '' end
    ),
    jsonb_build_object('status', 'pending'),
    jsonb_build_object(
      'status', 'posted',
      'amount', v_row.amount,
      'availableBalance', v_wallet.available_balance,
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
    'posted_at', v_row.posted_at,
    'processor', v_processor,
    'processor_payment_id', v_payment_id
  );
end;
$$;

revoke all on function public.settle_card_deposit_from_processor(uuid, text, text, bigint, text) from public, anon, authenticated;
grant execute on function public.settle_card_deposit_from_processor(uuid, text, text, bigint, text) to service_role;
