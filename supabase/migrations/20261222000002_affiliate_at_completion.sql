-- ============================================================================
-- VANTA Skill Arena — 0021 Affiliate commissions at completion
-- PostgreSQL 15+ / Supabase. Run after 0020.
--
-- Affiliate commissions are automatic and only vest when the referred friend
-- actually finishes:
--   * H2H: paid match settled via settle_h2h_match() (already automatic).
--   * Tournament: paid tournament reaches status = 'completed' (final score in).
--     Registration no longer pays commission; cancelling before completion
--     therefore never creates commission to claw back.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) register_for_tournament(): keep geolocation, priority spend and VIP
--    cashback, but do NOT pay affiliate commission at signup.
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

  -- Geolocation + VPN + per-state mode enforcement (cannot be bypassed from the browser).
  perform public.assert_paid_action_allowed(
    v_uid,
    case when v_t.entry_fee > 0 then 'paid_tournament' else 'free_tournament' end,
    coalesce(v_t.prize_pool_mode, 'dynamic')
  );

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
      jsonb_build_object(
        'tournament_id', v_t.id,
        'play_credits_used', v_from_credits,
        'cash_used', v_from_cash,
        'prize_pool_mode', v_t.prize_pool_mode
      ),
      now()
    )
    on conflict (type, reference) where reference is not null do nothing;

    v_cashback := public.grant_vip_cashback(v_uid, 'tournament', v_ref, v_fee, 0);
    if v_cashback > 0 then
      update public.tournament_registrations
      set cashback_credited = v_cashback
      where tournament_id = v_t.id and user_id = v_uid;
    end if;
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
    'prize_pool_mode', v_t.prize_pool_mode,
    'prize_pool', public.calc_tournament_prize_pool(v_t.id)
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 2) Settle affiliate commissions for a paid tournament once it is completed.
--    Idempotent: pay_affiliate_commission() skips an already-credited
--    (referral_id, source, reference) row.
-- ----------------------------------------------------------------------------
create or replace function public.settle_tournament_affiliate_commissions(p_tournament_id text)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_t public.tournaments;
  v_reg record;
  v_total numeric := 0;
  v_paid numeric;
begin
  select * into v_t from public.tournaments where id = p_tournament_id;
  if not found then
    raise exception 'TOURNAMENT_NOT_FOUND';
  end if;
  if v_t.status <> 'completed' then
    raise exception 'TOURNAMENT_NOT_COMPLETED';
  end if;
  if coalesce(v_t.entry_fee, 0) <= 0 then
    return 0;
  end if;

  for v_reg in
    select user_id from public.tournament_registrations where tournament_id = p_tournament_id
  loop
    v_paid := public.pay_affiliate_commission(
      v_reg.user_id,
      'tournament',
      p_tournament_id || ':' || v_reg.user_id::text,
      v_t.entry_fee
    );
    v_total := v_total + coalesce(v_paid, 0);
  end loop;

  return v_total;
end;
$$;

-- Automatic trigger: once the final score is in and the tournament is marked
-- completed, pay all referred friends' referrers with no manual step.
create or replace function public.handle_tournament_affiliate_completion()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  begin
    perform public.settle_tournament_affiliate_commissions(new.id);
  exception when others then
    -- Never block the tournament status update if an affiliate ledger error occurs.
    raise warning 'affiliate settlement skipped for tournament %: %', new.id, sqlerrm;
  end;
  return new;
end;
$$;

drop trigger if exists tournaments_affiliate_on_complete on public.tournaments;
create trigger tournaments_affiliate_on_complete
  after update of status on public.tournaments
  for each row
  when (new.status = 'completed' and old.status is distinct from 'completed')
  execute function public.handle_tournament_affiliate_completion();

revoke all on function public.settle_tournament_affiliate_commissions(text) from public, anon, authenticated;
revoke all on function public.handle_tournament_affiliate_completion() from public, anon, authenticated;
grant execute on function public.settle_tournament_affiliate_commissions(text) to service_role;
