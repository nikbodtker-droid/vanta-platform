-- ============================================================================
-- 20261222000006_region_restricted_hard_block.sql
--
-- Hard site-wide access block for the 14 Region Restricted states + VPN/proxy:
--   * AZ, AR, CT, DE, FL, HI, IN, LA, MD, MS, MT, SC, SD, TN default to all four
--     modes OFF (paid_h2h, dynamic_paid_tournaments, guaranteed_paid_tournaments,
--     free_tournaments) so the entire website is blocked in those states.
--   * Unknown states fail closed for every mode.
--   * state_mode_allowed() defaults to false (was: free allowed on unknown state).
--   * assert_paid_action_allowed() now enforces a fresh clean geolocation check,
--     the VPN/proxy block, the full-site Region Restricted block and the mode
--     permission for free tournaments as well as paid actions.
--   * review_withdrawal() blocks approve / mark_paid while the player has no Form
--     W-9 on file for the current tax year and meets the reportable threshold
--     (stored in treasury_settings / w9_records, created below).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Treasury & CPA Tax: Owner settings and digital Form W-9 records
-- ----------------------------------------------------------------------------
create table if not exists public.treasury_settings (
  id boolean primary key default true check (id),
  w9_threshold numeric(10, 2) not null default 600.00 check (w9_threshold between 100 and 10000),
  payout_api_fee numeric(10, 2) not null default 0.25 check (payout_api_fee between 0 and 5),
  vip_subscribers integer not null default 18 check (vip_subscribers >= 0),
  updated_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz not null default now()
);

insert into public.treasury_settings (id) values (true) on conflict (id) do nothing;

alter table public.treasury_settings enable row level security;
revoke insert, update, delete on public.treasury_settings from anon, authenticated;
grant select on public.treasury_settings to authenticated;

drop policy if exists treasury_settings_owner_read on public.treasury_settings;
create policy treasury_settings_owner_read
  on public.treasury_settings for select to authenticated
  using (public.current_app_role() = 'owner');

create table if not exists public.w9_records (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  tax_year integer not null,
  legal_name text not null check (char_length(trim(legal_name)) between 2 and 80),
  address text not null check (char_length(trim(address)) between 5 and 160),
  tin_last4 char(4) not null check (tin_last4 ~ '^[0-9]{4}$'),
  entity_type text not null default 'individual' check (entity_type in ('individual', 'business')),
  submitted_by uuid references public.profiles (id) on delete set null,
  submitted_at timestamptz not null default now(),
  unique (user_id, tax_year)
);

alter table public.w9_records enable row level security;
revoke insert, update, delete on public.w9_records from anon, authenticated;
grant select on public.w9_records to authenticated;

drop policy if exists w9_records_self_or_owner on public.w9_records;
create policy w9_records_self_or_owner
  on public.w9_records for select to authenticated
  using (user_id = auth.uid() or public.current_app_role() in ('owner', 'manager'));

-- ----------------------------------------------------------------------------
-- 2) State permission defaults: 14 restricted states hard-blocked (all modes OFF)
-- ----------------------------------------------------------------------------
update public.state_mode_permissions
set paid_h2h = false,
    dynamic_paid_tournaments = false,
    guaranteed_paid_tournaments = false,
    free_tournaments = false,
    updated_at = now()
where state_code in ('AZ', 'AR', 'CT', 'DE', 'FL', 'HI', 'IN', 'LA', 'MD', 'MS', 'MT', 'SC', 'SD', 'TN');

-- Unknown / invalid state: deny every mode (fail closed).
create or replace function public.state_mode_allowed(p_state text, p_mode text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (
      select case p_mode
        when 'paid_h2h' then s.paid_h2h
        when 'dynamic_paid_tournaments' then s.dynamic_paid_tournaments
        when 'guaranteed_paid_tournaments' then s.guaranteed_paid_tournaments
        when 'free_tournaments' then s.free_tournaments
        else null
      end
      from public.state_mode_permissions s
      where s.state_code = upper(left(trim(coalesce(p_state, '')), 2))
    ),
    false
  );
$$;

-- ----------------------------------------------------------------------------
-- 3) Strict backend gate: VPN + Region Restricted state block every action
-- ----------------------------------------------------------------------------
create or replace function public.assert_paid_action_allowed(
  p_user uuid,
  p_kind text,
  p_pool_mode text default 'dynamic'
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_latest public.geolocation_logs;
  v_state char(2);
  v_mode text;
  v_perm public.state_mode_permissions;
  v_allowed boolean;
  v_region_blocked boolean;
begin
  if p_user is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if p_kind not in ('deposit', 'paid_h2h', 'paid_tournament', 'free_tournament') then
    raise exception 'INVALID_PAID_ACTION: %', coalesce(p_kind, 'null');
  end if;

  select * into v_latest
  from public.geolocation_logs l
  where l.user_id = p_user
  order by l.created_at desc, l.id desc
  limit 1;

  if not found or v_latest.created_at < now() - interval '10 minutes' then
    raise exception 'GEO_CHECK_REQUIRED: run geo-check before this action';
  end if;
  if v_latest.vpn_flag then
    raise exception 'VPN_DETECTED: VPN or Proxy Detected — Please disable your VPN or proxy to access VANTA Skill Arena.';
  end if;
  if v_latest.gps_mismatch then
    raise exception 'GEO_MISMATCH: device GPS does not match your network location';
  end if;

  v_state := v_latest.detected_state;
  if v_state is null then
    raise exception 'GEO_CHECK_REQUIRED: state could not be verified';
  end if;

  select * into v_perm from public.state_mode_permissions where state_code = v_state;
  if not found then
    raise exception 'REGION_RESTRICTED: VANTA Skill Arena is not currently available in state % (permissions not configured).', v_state;
  end if;

  v_region_blocked :=
    not v_perm.paid_h2h
    and not v_perm.dynamic_paid_tournaments
    and not v_perm.guaranteed_paid_tournaments
    and not v_perm.free_tournaments;
  if v_region_blocked then
    raise exception 'REGION_RESTRICTED: VANTA Skill Arena is not currently available in %. Access will unlock automatically if/when your state is enabled.', v_perm.state_name;
  end if;

  if p_kind = 'free_tournament' then
    if not v_perm.free_tournaments then
      raise exception 'STATE_MODE_LOCKED: free_tournaments is disabled for state %', v_state;
    end if;
    return jsonb_build_object(
      'allowed', true,
      'kind', p_kind,
      'state', v_state,
      'mode', 'free_tournaments',
      'log_id', v_latest.id
    );
  end if;

  if p_kind = 'deposit' then
    v_mode := 'deposit';
    v_allowed := v_perm.paid_h2h or v_perm.dynamic_paid_tournaments or v_perm.guaranteed_paid_tournaments;
  elsif p_kind = 'paid_h2h' then
    v_mode := 'paid_h2h';
    v_allowed := v_perm.paid_h2h;
  else
    if p_pool_mode = 'guaranteed' then
      v_mode := 'guaranteed_paid_tournaments';
      v_allowed := v_perm.guaranteed_paid_tournaments;
    else
      v_mode := 'dynamic_paid_tournaments';
      v_allowed := v_perm.dynamic_paid_tournaments;
    end if;
  end if;

  if not v_allowed then
    raise exception 'STATE_MODE_LOCKED: % is disabled for state %', v_mode, v_state;
  end if;

  return jsonb_build_object(
    'allowed', true,
    'kind', p_kind,
    'state', v_state,
    'mode', v_mode,
    'log_id', v_latest.id
  );
end;
$$;

revoke all on function public.state_mode_allowed(text, text) from public, anon, authenticated;
revoke all on function public.assert_paid_action_allowed(uuid, text, text) from public, anon, authenticated;
grant execute on function public.state_mode_allowed(text, text) to service_role;
grant execute on function public.assert_paid_action_allowed(uuid, text, text) to service_role;

-- ----------------------------------------------------------------------------
-- 4) W-9 gate in review_withdrawal(): no approve / mark_paid without Form W-9
--    once calendar-year net prizes or affiliate commissions reach the threshold.
-- ----------------------------------------------------------------------------
create or replace function public.tax_year_net_winnings(p_user uuid, p_year integer)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  with txs as (
    select
      t.type,
      coalesce((t.metadata ->> 'cash_used')::numeric, abs(t.amount), 0) as cash_amount
    from public.ledger_transactions t
    where t.user_id = p_user
      and t.status = 'posted'
      and extract(year from coalesce(t.posted_at, t.created_at)) = p_year
  )
  select round(
    coalesce((select sum(cash_amount) from txs where type = 'prize_payout'), 0)
    - coalesce((select sum(cash_amount) from txs where type = 'entry_lock'), 0),
    2
  );
$$;

create or replace function public.tax_year_affiliate_commissions(p_user uuid, p_year integer)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select round(
    coalesce(
      (
        select sum(abs(t.amount))
        from public.ledger_transactions t
        where t.user_id = p_user
          and t.type = 'affiliate_commission'
          and t.status = 'posted'
          and extract(year from coalesce(t.posted_at, t.created_at)) = p_year
      ),
      0
    ),
    2
  );
$$;

create or replace function public.w9_required_for_payout(p_user uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_threshold numeric := 600.00;
  v_year integer := extract(year from now())::integer;
  v_net numeric;
  v_affiliate numeric;
  v_has_w9 boolean;
begin
  select coalesce(max(w9_threshold), 600.00) into v_threshold from public.treasury_settings;
  v_net := public.tax_year_net_winnings(p_user, v_year);
  v_affiliate := public.tax_year_affiliate_commissions(p_user, v_year);
  if v_net < v_threshold and v_affiliate < v_threshold then
    return false;
  end if;
  select exists (
    select 1
    from public.w9_records w
    where w.user_id = p_user
      and w.tax_year = v_year
      and w.tin_last4 ~ '^[0-9]{4}$'
      and char_length(trim(w.legal_name)) >= 2
      and char_length(trim(w.address)) >= 5
  ) into v_has_w9;
  return not v_has_w9;
end;
$$;

revoke all on function public.tax_year_net_winnings(uuid, integer) from public, anon, authenticated;
revoke all on function public.tax_year_affiliate_commissions(uuid, integer) from public, anon, authenticated;
revoke all on function public.w9_required_for_payout(uuid) from public, anon, authenticated;
grant execute on function public.tax_year_net_winnings(uuid, integer) to service_role;
grant execute on function public.tax_year_affiliate_commissions(uuid, integer) to service_role;
grant execute on function public.w9_required_for_payout(uuid) to service_role;

create or replace function public.review_withdrawal(
  p_id uuid,
  p_action text,
  p_reason text
)
returns public.withdrawals
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role public.app_role := public.current_app_role();
  v_actor text;
  v_item public.withdrawals;
  v_updated public.withdrawals;
  v_settings public.platform_settings;
  v_high boolean;
  v_new_status public.withdrawal_status;
  v_now timestamptz := now();
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if not public.has_permission('payouts.review') then
    raise exception 'FORBIDDEN';
  end if;
  if p_reason is null or char_length(trim(p_reason)) < 3 then
    raise exception 'REASON_REQUIRED';
  end if;

  select * into v_item from public.withdrawals where id = p_id for update;
  if not found then
    raise exception 'WITHDRAWAL_NOT_FOUND';
  end if;
  select * into v_settings from public.platform_settings where id;
  v_high := v_item.amount > v_settings.high_dollar_payout_threshold;
  select username into v_actor from public.profiles where id = v_uid;

  -- W-9 gate: approve / mark_paid require a Form W-9 on file once the player reaches
  -- the calendar-year reporting threshold (net prizes or affiliate commissions).
  -- Submission, send_to_owner and reject stay available.
  if p_action in ('approve', 'mark_paid') and public.w9_required_for_payout(v_item.user_id) then
    raise exception 'W9_REQUIRED: Form W-9 required before this withdrawal can be approved. Collect the digital W-9 (Legal Name, Address, SSN/EIN last 4) first.';
  end if;

  if p_action = 'approve' then
    if v_item.status not in ('pending_review', 'pending_owner_approval') then
      raise exception 'INVALID_STATUS';
    end if;
    if v_high and not public.has_permission('payouts.high_value') then
      raise exception 'OWNER_APPROVAL_REQUIRED: withdrawals above threshold need Owner final approval';
    end if;
    v_new_status := 'approved';
  elsif p_action = 'send_to_owner' then
    if v_item.status not in ('pending_review', 'pending_owner_approval') then
      raise exception 'INVALID_STATUS';
    end if;
    if not v_high then
      raise exception 'NOT_HIGH_VALUE';
    end if;
    v_new_status := 'pending_owner_approval';
  elsif p_action = 'reject' then
    if v_item.status not in ('pending_review', 'pending_owner_approval') then
      raise exception 'INVALID_STATUS';
    end if;
    v_new_status := 'rejected';
  elsif p_action = 'mark_paid' then
    if v_item.status <> 'approved' then
      raise exception 'MUST_BE_APPROVED';
    end if;
    if v_high and not public.has_permission('payouts.high_value') then
      raise exception 'OWNER_APPROVAL_REQUIRED: only the Owner can release high-dollar withdrawals';
    end if;
    v_new_status := 'paid';
  else
    raise exception 'INVALID_ACTION';
  end if;

  update public.withdrawals
  set status = v_new_status,
      reviewed_by = v_uid,
      reviewed_at = v_now,
      review_note = trim(p_reason),
      paid_at = case when v_new_status = 'paid' then v_now else paid_at end
  where id = p_id
  returning * into v_updated;

  if p_action = 'reject' then
    update public.wallets
    set available_balance = available_balance + v_item.amount
    where user_id = v_item.user_id;

    update public.ledger_transactions
    set status = 'voided'
    where type = 'withdrawal_request' and reference = v_item.id::text and status = 'pending';

    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      v_item.user_id, 'refund', v_item.amount, 'posted', 'withdrawal-refund:' || v_item.id::text,
      'Withdrawal rejected · refund', trim(p_reason),
      jsonb_build_object('withdrawal_id', v_item.id), v_now
    )
    on conflict (type, reference) where reference is not null do nothing;
  elsif p_action = 'mark_paid' then
    update public.ledger_transactions
    set status = 'posted'
    where type = 'withdrawal_request' and reference = v_item.id::text and status = 'pending';

    -- Zero-amount marker row: records the release without double-debiting the wallet.
    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      null, 'withdrawal_payout', 0, 'posted', 'withdrawal-payout:' || v_item.id::text,
      'Withdrawal paid · ' || initcap(v_item.method),
      'Net ' || v_item.net::text || ' to ' || v_item.destination,
      jsonb_build_object(
        'withdrawal_id', v_item.id, 'user_id', v_item.user_id, 'amount', v_item.amount,
        'fee', v_item.fee, 'net', v_item.net, 'method', v_item.method, 'released_by', v_actor
      ),
      v_now
    )
    on conflict (type, reference) where reference is not null do nothing;
  end if;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason,
    before_state, after_state
  ) values (
    v_uid, v_actor, coalesce(v_role, 'manager'::public.app_role), 'payout.' || p_action, 'withdrawals', p_id::text,
    'Withdrawal ' || initcap(replace(p_action, '_', ' ')) || ' — $' || v_item.amount::text || ' for user ' || v_item.user_id::text,
    trim(p_reason), to_jsonb(v_item), to_jsonb(v_updated)
  );

  return v_updated;
end;
$$;
