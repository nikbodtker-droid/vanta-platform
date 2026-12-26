-- 20261223000015_card_checkout_sessions.sql
-- One active hosted card checkout per pending card deposit hold. This prevents a player from
-- creating several payable Polar Checkout Sessions for the same hold (double-charge risk) while
-- letting the wallet reuse the open session URL until it expires (Polar sessions last 24 hours).

create table if not exists public.card_checkout_sessions (
  ledger_id uuid primary key references public.ledger_transactions (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  processor text not null default 'polar',
  claim_token uuid,
  checkout_id text,
  checkout_url text,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.card_checkout_sessions enable row level security;
revoke all on public.card_checkout_sessions from public, anon, authenticated;
grant select, insert, update, delete on public.card_checkout_sessions to service_role;

drop trigger if exists card_checkout_sessions_updated_at on public.card_checkout_sessions;
create trigger card_checkout_sessions_updated_at
  before update on public.card_checkout_sessions
  for each row execute function public.set_updated_at();

-- Atomically claim the single checkout slot for a pending card hold. A short in-progress claim
-- stops concurrent clicks from creating two Polar sessions; a saved session URL is reused until
-- its expiry. Expired or stale claims can be reclaimed by the next request.
create or replace function public.claim_card_checkout_session(
  p_ledger_id uuid,
  p_user_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role'
    or coalesce(auth.jwt() ->> 'role', '') = 'service_role';
  v_hold public.ledger_transactions;
  v_existing public.card_checkout_sessions;
  v_token uuid := gen_random_uuid();
begin
  if not v_is_service then
    raise exception 'FORBIDDEN: Only the card checkout service role can claim checkout sessions.';
  end if;
  if p_ledger_id is null or p_user_id is null then
    raise exception 'CARD_DEPOSIT_NOT_FOUND: Card deposit hold was not found.';
  end if;

  select * into v_hold from public.ledger_transactions where id = p_ledger_id;
  if not found or v_hold.type <> 'deposit_card' or v_hold.user_id <> p_user_id then
    raise exception 'CARD_DEPOSIT_NOT_FOUND: Card deposit hold was not found.';
  end if;
  if v_hold.status <> 'pending' then
    raise exception 'CARD_DEPOSIT_NOT_PENDING: This card deposit hold is no longer pending.';
  end if;

  insert into public.card_checkout_sessions (ledger_id, user_id, processor, claim_token)
  values (p_ledger_id, p_user_id, 'polar', v_token)
  on conflict (ledger_id) do nothing;
  if found then
    return jsonb_build_object('claimed', true, 'claim_token', v_token);
  end if;

  select * into v_existing
  from public.card_checkout_sessions
  where ledger_id = p_ledger_id
  for update;
  if v_existing.user_id <> p_user_id then
    raise exception 'CARD_DEPOSIT_NOT_FOUND: Card deposit hold was not found.';
  end if;
  if v_existing.checkout_url is not null
     and v_existing.expires_at is not null
     and v_existing.expires_at > now() then
    return jsonb_build_object(
      'claimed', false,
      'checkout_id', v_existing.checkout_id,
      'checkout_url', v_existing.checkout_url,
      'expires_at', v_existing.expires_at
    );
  end if;
  if v_existing.checkout_url is null
     and v_existing.updated_at > now() - interval '60 seconds' then
    return jsonb_build_object('claimed', false, 'in_progress', true);
  end if;

  update public.card_checkout_sessions
  set claim_token = v_token,
      checkout_id = null,
      checkout_url = null,
      expires_at = null,
      updated_at = now()
  where ledger_id = p_ledger_id;

  return jsonb_build_object('claimed', true, 'claim_token', v_token);
end;
$$;

revoke all on function public.claim_card_checkout_session(uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_card_checkout_session(uuid, uuid) to service_role;
