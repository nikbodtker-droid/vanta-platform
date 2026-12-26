-- 20261223000013_card_settlement_audit.sql
-- Card deposit settlement always writes an immutable audit row, including service-role
-- settlements, and names the player in the summary instead of only a UUID.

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
  v_actor_name text;
  v_actor_role public.app_role;
  v_player_name text;
  v_row public.ledger_transactions;
  v_wallet public.wallets;
begin
  if not v_is_service then
    if v_uid is null then
      raise exception 'AUTH_REQUIRED';
    end if;
    v_role := public.current_app_role();
    if v_role is null or v_role not in ('owner', 'manager') then
      raise exception 'FORBIDDEN: Only an Owner or Manager can settle card deposit holds.';
    end if;
    select coalesce(nullif(btrim(p.display_name), ''), p.username)
    into v_actor_name
    from public.profiles p where p.id = v_uid;
    v_actor_name := coalesce(v_actor_name, 'Staff');
    v_actor_role := v_role;
  else
    v_actor_name := 'Service role';
    v_actor_role := 'owner'::public.app_role;
  end if;

  select * into v_row from public.ledger_transactions where id = p_ledger_id for update;
  if not found or v_row.type <> 'deposit_card' then
    raise exception 'CARD_DEPOSIT_NOT_FOUND: Card deposit hold was not found.';
  end if;
  if v_row.status <> 'pending' then
    raise exception 'CARD_DEPOSIT_NOT_PENDING: This card deposit hold is no longer pending.';
  end if;

  select coalesce(nullif(btrim(p.display_name), ''), p.username, 'Player')
  into v_player_name
  from public.profiles p where p.id = v_row.user_id;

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

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    v_uid,
    v_actor_name,
    v_actor_role,
    'wallet.card_deposit_settled',
    'ledger_transactions',
    v_row.id::text,
    format(
      'Settled card deposit hold %s (%s) into Available Cash for player %s.',
      coalesce(v_row.reference, v_row.id::text),
      to_char(v_row.amount, 'FM$999999990.00'),
      coalesce(v_player_name, v_row.user_id::text)
    ),
    case
      when v_is_service then 'Card payment verified via service role; hold moved to Available Cash.'
      else 'Card payment verified by staff; hold moved to Available Cash.'
    end,
    jsonb_build_object('status', 'pending'),
    jsonb_build_object(
      'status', 'posted',
      'amount', v_row.amount,
      'availableBalance', v_wallet.available_balance
    )
  );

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
