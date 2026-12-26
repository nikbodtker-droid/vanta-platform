-- ============================================================================
-- 20261221000010_state_permissions_fixed_pools_geo.sql
--
-- 1) Guaranteed Fixed Prize Pool tournaments (prize_pool_mode + guaranteed_prize_pool,
--    pool math updated so the podium is always paid the fixed $X).
-- 2) Per-state mode permissions for 50 states + D.C. (state_mode_permissions,
--    14 restricted states default to Free ($0) Tournaments only, all others + D.C.
--    default to all four modes ON; Owner can toggle any mode at any time).
-- 3) Automatic geolocation + anti-VPN enforcement: geolocation_logs (append-only),
--    log_geolocation_check(), assert_paid_action_allowed(), and server-side guards in
--    register_for_tournament() and lock_h2h_entry() so locked modes and VPN/proxy IPs
--    cannot be bypassed from the browser.
--    (Call the geo-check edge function before every paid action; it performs the IP
--    lookup + VPN / proxy / datacenter detection + optional HTML5 GPS cross-check,
--    writes geolocation_logs and returns the allowed/message result.)
-- 4) review_kyc() no longer blocks on state residence: free play and signup are open
--    in every state; paid modes are gated by the permission grid + geolocation checks.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Tournaments: guaranteed fixed prize pool
-- ----------------------------------------------------------------------------
alter table public.tournaments
  add column if not exists prize_pool_mode text not null default 'dynamic',
  add column if not exists guaranteed_prize_pool numeric(10, 2);

alter table public.tournaments drop constraint if exists tournaments_prize_pool_mode_check;
alter table public.tournaments
  add constraint tournaments_prize_pool_mode_check
  check (prize_pool_mode in ('dynamic', 'guaranteed'));

alter table public.tournaments drop constraint if exists tournaments_guaranteed_pool_check;
alter table public.tournaments
  add constraint tournaments_guaranteed_pool_check
  check (
    (prize_pool_mode = 'dynamic' and guaranteed_prize_pool is null)
    or (
      prize_pool_mode = 'guaranteed'
      and entry_fee > 0
      and guaranteed_prize_pool is not null
      and guaranteed_prize_pool >= 1
      and guaranteed_prize_pool <= 1000000
    )
  );

-- ----------------------------------------------------------------------------
-- 2) Per-state mode permissions (50 states + D.C.)
-- ----------------------------------------------------------------------------
create table if not exists public.state_mode_permissions (
  state_code char(2) primary key,
  state_name text not null,
  paid_h2h boolean not null default true,
  dynamic_paid_tournaments boolean not null default true,
  guaranteed_paid_tournaments boolean not null default true,
  free_tournaments boolean not null default true,
  updated_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz not null default now()
);

drop trigger if exists state_mode_permissions_updated_at on public.state_mode_permissions;
create trigger state_mode_permissions_updated_at
  before update on public.state_mode_permissions
  for each row execute function public.set_updated_at();

-- Pre-configured defaults:
--   14 restricted states (AZ, AR, CT, DE, FL, HI, IN, LA, MD, MS, MT, SC, SD, TN)
--   => Paid H2H OFF, Dynamic Prize Pool Paid OFF, Guaranteed Fixed-Prize Paid OFF, Free ($0) ON.
--   Other 36 states + D.C. (including Alabama) => all four modes ON.
insert into public.state_mode_permissions
  (state_code, state_name, paid_h2h, dynamic_paid_tournaments, guaranteed_paid_tournaments, free_tournaments)
values
  ('AL', 'Alabama',                true,  true,  true,  true),
  ('AK', 'Alaska',                 true,  true,  true,  true),
  ('AZ', 'Arizona',                false, false, false, true),
  ('AR', 'Arkansas',               false, false, false, true),
  ('CA', 'California',             true,  true,  true,  true),
  ('CO', 'Colorado',               true,  true,  true,  true),
  ('CT', 'Connecticut',            false, false, false, true),
  ('DE', 'Delaware',               false, false, false, true),
  ('DC', 'District of Columbia',   true,  true,  true,  true),
  ('FL', 'Florida',                false, false, false, true),
  ('GA', 'Georgia',                true,  true,  true,  true),
  ('HI', 'Hawaii',                 false, false, false, true),
  ('ID', 'Idaho',                  true,  true,  true,  true),
  ('IL', 'Illinois',               true,  true,  true,  true),
  ('IN', 'Indiana',                false, false, false, true),
  ('IA', 'Iowa',                   true,  true,  true,  true),
  ('KS', 'Kansas',                 true,  true,  true,  true),
  ('KY', 'Kentucky',               true,  true,  true,  true),
  ('LA', 'Louisiana',              false, false, false, true),
  ('ME', 'Maine',                  true,  true,  true,  true),
  ('MD', 'Maryland',               false, false, false, true),
  ('MA', 'Massachusetts',          true,  true,  true,  true),
  ('MI', 'Michigan',               true,  true,  true,  true),
  ('MN', 'Minnesota',              true,  true,  true,  true),
  ('MS', 'Mississippi',            false, false, false, true),
  ('MO', 'Missouri',               true,  true,  true,  true),
  ('MT', 'Montana',                false, false, false, true),
  ('NE', 'Nebraska',               true,  true,  true,  true),
  ('NV', 'Nevada',                 true,  true,  true,  true),
  ('NH', 'New Hampshire',          true,  true,  true,  true),
  ('NJ', 'New Jersey',             true,  true,  true,  true),
  ('NM', 'New Mexico',             true,  true,  true,  true),
  ('NY', 'New York',               true,  true,  true,  true),
  ('NC', 'North Carolina',         true,  true,  true,  true),
  ('ND', 'North Dakota',           true,  true,  true,  true),
  ('OH', 'Ohio',                   true,  true,  true,  true),
  ('OK', 'Oklahoma',               true,  true,  true,  true),
  ('OR', 'Oregon',                 true,  true,  true,  true),
  ('PA', 'Pennsylvania',           true,  true,  true,  true),
  ('RI', 'Rhode Island',           true,  true,  true,  true),
  ('SC', 'South Carolina',         false, false, false, true),
  ('SD', 'South Dakota',           false, false, false, true),
  ('TN', 'Tennessee',              false, false, false, true),
  ('TX', 'Texas',                  true,  true,  true,  true),
  ('UT', 'Utah',                   true,  true,  true,  true),
  ('VT', 'Vermont',                true,  true,  true,  true),
  ('VA', 'Virginia',               true,  true,  true,  true),
  ('WA', 'Washington',             true,  true,  true,  true),
  ('WV', 'West Virginia',          true,  true,  true,  true),
  ('WI', 'Wisconsin',              true,  true,  true,  true),
  ('WY', 'Wyoming',                true,  true,  true,  true)
on conflict (state_code) do nothing;

alter table public.state_mode_permissions enable row level security;

drop policy if exists state_mode_permissions_read_all on public.state_mode_permissions;
create policy state_mode_permissions_read_all
  on public.state_mode_permissions for select to anon, authenticated
  using (true);

revoke insert, update, delete on public.state_mode_permissions from anon, authenticated;
grant select on public.state_mode_permissions to anon, authenticated;

-- Server-side evaluation helper. Unknown / invalid state: free is allowed, paid is denied
-- so a missing row can never invent a paid allowance.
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
    case when p_mode = 'free_tournaments' then true else false end
  );
$$;

-- ----------------------------------------------------------------------------
-- 3) Geolocation audit log (append-only) + enforcement helpers
-- ----------------------------------------------------------------------------
create table if not exists public.geolocation_logs (
  id bigint generated always as identity primary key,
  user_id uuid references public.profiles (id) on delete set null,
  detected_state char(2),
  vpn_flag boolean not null default false,
  allowed boolean not null default false,
  action text not null default 'login',
  ip_state char(2),
  gps_state char(2),
  gps_mismatch boolean not null default false,
  vpn_reason text,
  source text not null default 'server_ip',
  ip_hash text,
  reason text,
  created_at timestamptz not null default now(),
  -- Explicit spec field for audit readers: "timestamp" mirrors created_at (append-only).
  "timestamp" timestamptz generated always as (created_at) stored
);

create index if not exists geolocation_logs_user_idx on public.geolocation_logs (user_id, created_at desc);
create index if not exists geolocation_logs_created_idx on public.geolocation_logs (created_at desc);

create or replace function public.geolocation_logs_no_update_delete()
returns trigger
language plpgsql
as $$
begin
  raise exception 'GEOLOCATION_LOGS_APPEND_ONLY';
end;
$$;

drop trigger if exists geolocation_logs_immutable on public.geolocation_logs;
create trigger geolocation_logs_immutable
  before update or delete on public.geolocation_logs
  for each row execute function public.geolocation_logs_no_update_delete();

alter table public.geolocation_logs enable row level security;

drop policy if exists geolocation_logs_select_own_or_compliance on public.geolocation_logs;
create policy geolocation_logs_select_own_or_compliance
  on public.geolocation_logs for select to authenticated
  using (
    user_id = auth.uid()
    or public.has_permission('compliance.view')
    or public.has_permission('kyc.review')
    or public.has_permission('audit.view')
  );

revoke insert, update, delete on public.geolocation_logs from anon, authenticated;
grant select on public.geolocation_logs to authenticated;
-- Writes happen only through public.log_geolocation_check() (SECURITY DEFINER) or the
-- service-role geo-check edge function. The trigger blocks UPDATE/DELETE for everyone.

-- Append one geolocation check row. Used by the geo-check edge function and server guards.
create or replace function public.log_geolocation_check(
  p_user uuid,
  p_detected_state text,
  p_vpn_flag boolean,
  p_allowed boolean,
  p_action text default 'login',
  p_ip_state text default null,
  p_gps_state text default null,
  p_vpn_reason text default null,
  p_source text default 'server_ip',
  p_ip_hash text default null,
  p_reason text default null
) returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id bigint;
  -- Accept only 2-letter postal codes; full names are ignored instead of being truncated into wrong codes.
  v_detected text := case when trim(coalesce(p_detected_state, '')) ~ '^[A-Za-z]{2}$' then upper(trim(p_detected_state)) else null end;
  v_ip text := case when trim(coalesce(p_ip_state, '')) ~ '^[A-Za-z]{2}$' then upper(trim(p_ip_state)) else null end;
  v_gps text := case when trim(coalesce(p_gps_state, '')) ~ '^[A-Za-z]{2}$' then upper(trim(p_gps_state)) else null end;
begin
  insert into public.geolocation_logs (
    user_id, detected_state, vpn_flag, allowed, action, ip_state, gps_state,
    gps_mismatch, vpn_reason, source, ip_hash, reason
  ) values (
    p_user,
    v_detected,
    coalesce(p_vpn_flag, false),
    coalesce(p_allowed, false),
    coalesce(nullif(trim(p_action), ''), 'login'),
    v_ip,
    v_gps,
    (v_gps is not null and v_ip is not null and v_gps <> v_ip),
    p_vpn_reason,
    coalesce(nullif(trim(p_source), ''), 'server_ip'),
    p_ip_hash,
    p_reason
  )
  returning id into v_id;
  return v_id;
end;
$$;

/*
 * assert_paid_action_allowed — the backend gate called by paid RPCs (and by any
 * service-role endpoint that moves money) so UI locks cannot be bypassed with dev tools.
 *
 *   p_kind = 'deposit'         -> any paid mode ON for the detected state
 *          | 'paid_h2h'        -> paid_h2h ON
 *          | 'paid_tournament' -> dynamic / guaranteed paid tournaments ON per p_pool_mode
 *          | 'free_tournament' -> free_tournaments ON (no VPN / paid check required)
 *
 * For paid kinds it requires a fresh (last 10 minutes) clean geolocation_logs row for
 * the caller (written by the geo-check edge function on login and before every paid
 * action), with vpn_flag = false, no GPS/IP mismatch and a resolved U.S. state.
 * Raises: VPN_DETECTED, GEO_CHECK_REQUIRED, GEO_MISMATCH, STATE_MODE_LOCKED.
 */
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
begin
  if p_user is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  -- Free ($0) tournaments: only the state's Free toggle applies. No VPN / paid checks.
  if p_kind = 'free_tournament' then
    select l.detected_state into v_state
    from public.geolocation_logs l
    where l.user_id = p_user and l.detected_state is not null
    order by l.created_at desc, l.id desc
    limit 1;
    if v_state is not null and not public.state_mode_allowed(v_state, 'free_tournaments') then
      raise exception 'STATE_MODE_LOCKED: free_tournaments is disabled for state %', v_state;
    end if;
    return jsonb_build_object('allowed', true, 'kind', p_kind, 'state', v_state);
  end if;

  if p_kind not in ('deposit', 'paid_h2h', 'paid_tournament') then
    raise exception 'INVALID_PAID_ACTION: %', coalesce(p_kind, 'null');
  end if;

  select * into v_latest
  from public.geolocation_logs l
  where l.user_id = p_user
  order by l.created_at desc, l.id desc
  limit 1;

  if not found or v_latest.created_at < now() - interval '10 minutes' then
    raise exception 'GEO_CHECK_REQUIRED: run geo-check before this paid action';
  end if;
  if v_latest.vpn_flag then
    raise exception 'VPN_DETECTED: VPN or Proxy Detected — Please disable your VPN to verify your U.S. state eligibility for cash play.';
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
    raise exception 'STATE_MODE_LOCKED: no permissions configured for state %', v_state;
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
revoke all on function public.log_geolocation_check(uuid, text, boolean, boolean, text, text, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.assert_paid_action_allowed(uuid, text, text) from public, anon, authenticated;
grant execute on function public.state_mode_allowed(text, text) to service_role;
grant execute on function public.log_geolocation_check(uuid, text, boolean, boolean, text, text, text, text, text, text, text) to service_role;
grant execute on function public.assert_paid_action_allowed(uuid, text, text) to service_role;

-- ----------------------------------------------------------------------------
-- 4) Prize pool math: guaranteed fixed $X vs dynamic share of entry fees
-- ----------------------------------------------------------------------------
create or replace function public.calc_tournament_prize_pool(p_tournament_id text)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select round(
    case
      when t.prize_pool_mode = 'guaranteed'
        and t.entry_fee > 0
        and t.guaranteed_prize_pool is not null
        then t.guaranteed_prize_pool
      else count(r.user_id)::numeric
        * t.entry_fee
        * (1 - coalesce((select s.tournament_fee_pct from public.platform_settings s where s.id), 20) / 100.0)
    end,
    2
  )
  from public.tournaments t
  left join public.tournament_registrations r on r.tournament_id = t.id
  where t.id = p_tournament_id
  group by t.prize_pool_mode, t.entry_fee, t.guaranteed_prize_pool;
$$;

-- Existing columns stay in the same order; new columns are appended at the end.
create or replace view public.tournament_finance as
select
  t.id as tournament_id,
  t.title,
  t.status,
  t.entry_fee,
  t.capacity,
  count(r.user_id)::integer as entrants,
  round(count(r.user_id)::numeric * t.entry_fee, 2) as gross_entries,
  s.tournament_fee_pct as fee_pct,
  public.calc_tournament_fee(t.id) as platform_fee,
  public.calc_tournament_prize_pool(t.id) as prize_pool,
  t.prize_pool_mode,
  t.guaranteed_prize_pool,
  round(
    count(r.user_id)::numeric * t.entry_fee * (1 - s.tournament_fee_pct / 100.0),
    2
  ) as dynamic_pool,
  greatest(
    0,
    round(
      public.calc_tournament_prize_pool(t.id)
        - round(count(r.user_id)::numeric * t.entry_fee * (1 - s.tournament_fee_pct / 100.0), 2),
      2
    )
  ) as platform_top_up
from public.tournaments t
cross join public.platform_settings s
left join public.tournament_registrations r on r.tournament_id = t.id
where s.id
group by t.id, t.title, t.status, t.entry_fee, t.capacity, s.tournament_fee_pct,
         t.prize_pool_mode, t.guaranteed_prize_pool;

grant execute on function public.calc_tournament_prize_pool(text) to authenticated, anon;
grant execute on function public.calc_tournament_fee(text) to authenticated, anon;

-- ----------------------------------------------------------------------------
-- 5) review_kyc(): 18+ only. State residence never blocks signup, KYC or free play;
--    paid modes are gated by state_mode_permissions + geolocation_logs instead.
-- ----------------------------------------------------------------------------
create or replace function public.review_kyc(
  p_id uuid,
  p_decision public.kyc_status,
  p_note text
)
returns public.kyc_records
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role public.app_role := public.current_app_role();
  v_actor text;
  v_rec public.kyc_records;
  v_updated public.kyc_records;
  v_now timestamptz := now();
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if not public.has_permission('kyc.review') then
    raise exception 'FORBIDDEN';
  end if;
  if p_decision not in ('verified', 'rejected') then
    raise exception 'INVALID_DECISION';
  end if;
  if p_note is null or char_length(trim(p_note)) < 3 then
    raise exception 'NOTE_REQUIRED';
  end if;

  select * into v_rec from public.kyc_records where id = p_id for update;
  if not found then
    raise exception 'KYC_NOT_FOUND';
  end if;
  if v_rec.status <> 'pending' then
    raise exception 'ALREADY_REVIEWED';
  end if;

  if p_decision = 'verified' and v_rec.age < 18 then
    raise exception 'UNDERAGE: cannot approve a player under 18';
  end if;

  select username into v_actor from public.profiles where id = v_uid;

  update public.kyc_records
  set status = p_decision, note = trim(p_note), reviewed_by = v_uid, reviewed_at = v_now
  where id = p_id
  returning * into v_updated;

  update public.profiles
  set kyc_status = case when p_decision = 'verified' then 'verified'::public.kyc_status else 'rejected'::public.kyc_status end
  where id = v_rec.user_id;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason,
    before_state, after_state
  ) values (
    v_uid, v_actor, coalesce(v_role, 'hr'::public.app_role),
    case when p_decision = 'verified' then 'kyc.approve' else 'kyc.reject' end,
    'profiles', coalesce(v_rec.username, v_rec.id::text),
    'KYC ' || p_decision || ' for ' || coalesce(v_rec.username, 'player') || ' (' || v_rec.state_code || ', age ' || v_rec.age || ')',
    trim(p_note),
    jsonb_build_object('kyc_status', v_rec.status),
    jsonb_build_object('kyc_status', p_decision)
  );

  return v_updated;
end;
$$;

-- ----------------------------------------------------------------------------
-- 6) register_for_tournament() (replaces 0005): add geolocation + state mode guard.
--    Paid events need a fresh clean geo-check + the matching Dynamic or Guaranteed
--    Fixed-Prize permission; free ($0) events only check the state's Free toggle.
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
    perform public.pay_affiliate_commission(v_uid, 'tournament', v_ref, v_fee);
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
-- 7) lock_h2h_entry() (replaces 0005): add geolocation + state Paid H2H guard.
-- ----------------------------------------------------------------------------
create or replace function public.lock_h2h_entry(p_match_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_w public.wallets;
  v_from_credits numeric := 0;
  v_from_cash numeric := 0;
  v_fee numeric;
  v_split jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_match.status <> 'open' or v_match.player_a is null then
    raise exception 'MATCH_NOT_OPEN';
  end if;
  if v_match.player_a = v_uid or v_match.player_b = v_uid then
    raise exception 'ALREADY_ENTERED';
  end if;
  if v_match.player_b is not null then
    raise exception 'MATCH_FULL';
  end if;

  -- Geolocation + VPN + per-state Paid H2H permission enforcement.
  perform public.assert_paid_action_allowed(
    v_uid,
    case when v_match.entry_fee > 0 then 'paid_h2h' else 'free_tournament' end,
    'dynamic'
  );

  v_fee := v_match.entry_fee;
  select * into v_w from public.wallets where user_id = v_uid for update;
  if not found then
    raise exception 'WALLET_NOT_FOUND';
  end if;
  if v_w.play_credits_balance + v_w.available_balance < v_fee then
    raise exception 'INSUFFICIENT_FUNDS';
  end if;

  v_from_credits := least(v_w.play_credits_balance, v_fee);
  v_from_cash := v_fee - v_from_credits;
  v_split := jsonb_build_object('play_credits', v_from_credits, 'cash', v_from_cash);

  update public.wallets
  set play_credits_balance = play_credits_balance - v_from_credits,
      available_balance = available_balance - v_from_cash,
      locked_escrow_balance = locked_escrow_balance + v_fee
  where user_id = v_uid;

  update public.matches
  set player_b = v_uid, player_b_spend = v_split, status = 'ready_check'
  where id = v_match.id;

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
  values (
    v_uid, 'entry_lock', -v_fee, 'posted', 'h2h:' || v_match.id::text || ':' || v_uid::text,
    'H2H entry · ' || v_match.format_name,
    'Using $' || to_char(v_from_credits, 'FM999999990.00') || ' Play Credits first + $'
      || to_char(v_from_cash, 'FM999999990.00') || ' Available Cash',
    jsonb_build_object('match_id', v_match.id, 'play_credits_used', v_from_credits, 'cash_used', v_from_cash),
    now()
  )
  on conflict (type, reference) where reference is not null do nothing;

  return jsonb_build_object(
    'match_id', v_match.id,
    'status', 'ready_check',
    'entry_fee', v_fee,
    'play_credits_used', v_from_credits,
    'cash_used', v_from_cash,
    'split', v_split
  );
end;
$$;

-- Grants unchanged from 0005 (player-facing RPCs stay authenticated-only), re-asserted here.
revoke all on function public.register_for_tournament(text) from public, anon;
revoke all on function public.lock_h2h_entry(uuid) from public, anon;
grant execute on function public.register_for_tournament(text) to authenticated;
grant execute on function public.lock_h2h_entry(uuid) to authenticated;

-- Legacy sandbox blocklist (0001) is superseded by state_mode_permissions. Keep the
-- table for historical rows, but deactivate its old five-state list so review_kyc and
-- any older code path cannot block Idaho / Nevada / Washington etc.
update public.geo_block_rules set is_active = false where state_code in ('HI', 'ID', 'MT', 'NV', 'WA');
