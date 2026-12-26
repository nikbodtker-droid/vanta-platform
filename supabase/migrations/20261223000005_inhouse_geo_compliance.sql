-- ============================================================================
-- 100% in-house state eligibility, zero-PII geo receipts and compliance audit
-- ----------------------------------------------------------------------------
-- 1) state_mode_permissions gains an explicit site_access switch + a view with
--    the public mode names used by geo-check and the frontend:
--      paid_h2h_matches, dynamic_pot_paid_tournaments,
--      guaranteed_fixed_prize_tournaments, free_tournaments
-- 2) geo_verification_receipts: signed, non-PII 24h eligibility receipts.
--    Raw GPS coordinates / IP addresses are never written here.
-- 3) compliance_action_logs: append-only master compliance audit trail.
-- 4) assert_paid_action_allowed reads the live state row + an active signed
--    receipt on every action (switch flips apply immediately) and appends the
--    matching approval row to compliance_action_logs.
-- 5) request_withdrawal is gated + logged; record_compliance_action lets the
--    wallet deposit/withdrawal UI ask the server for the same gate + log.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) State access & mode permissions: explicit site_access switch
-- ----------------------------------------------------------------------------
alter table public.state_mode_permissions
  add column if not exists site_access boolean not null default true;

update public.state_mode_permissions
set site_access = (paid_h2h or dynamic_paid_tournaments or guaranteed_paid_tournaments or free_tournaments);

create or replace view public.state_access_mode_permissions as
select
  state_code,
  state_name,
  site_access,
  paid_h2h as paid_h2h_matches,
  dynamic_paid_tournaments as dynamic_pot_paid_tournaments,
  guaranteed_paid_tournaments as guaranteed_fixed_prize_tournaments,
  free_tournaments,
  updated_by,
  updated_at
from public.state_mode_permissions;

alter view public.state_access_mode_permissions set (security_barrier = true);
revoke all on public.state_access_mode_permissions from public, anon, authenticated;
grant select on public.state_access_mode_permissions to anon, authenticated;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'state_mode_permissions'
  ) then
    alter publication supabase_realtime add table public.state_mode_permissions;
  end if;
end
$$;

-- ----------------------------------------------------------------------------
-- 2) Internal signing key (never exposed to clients or Edge Functions)
-- ----------------------------------------------------------------------------
create table if not exists public.geo_receipt_signing_keys (
  id integer primary key default 1 check (id = 1),
  secret text not null default encode(extensions.gen_random_bytes(32), 'hex'),
  created_at timestamptz not null default now()
);

insert into public.geo_receipt_signing_keys (id) values (1) on conflict (id) do nothing;

alter table public.geo_receipt_signing_keys enable row level security;
revoke all on public.geo_receipt_signing_keys from public, anon, authenticated;

create or replace function public.geo_modes_canonical(p_modes jsonb)
returns jsonb
language sql
immutable
set search_path = public
as $$
  select jsonb_build_object(
    'paid_h2h_matches', coalesce((p_modes ->> 'paid_h2h_matches')::boolean, false),
    'dynamic_pot_paid_tournaments', coalesce((p_modes ->> 'dynamic_pot_paid_tournaments')::boolean, false),
    'guaranteed_fixed_prize_tournaments', coalesce((p_modes ->> 'guaranteed_fixed_prize_tournaments')::boolean, false),
    'free_tournaments', coalesce((p_modes ->> 'free_tournaments')::boolean, false)
  );
$$;

create or replace function public.geo_receipt_canonical_payload(
  p_receipt_id uuid,
  p_user_id uuid,
  p_detected_state text,
  p_site_access boolean,
  p_allowed_modes jsonb,
  p_check_method text,
  p_consent_version text,
  p_consent_timestamp timestamptz,
  p_verified_at timestamptz,
  p_expires_at timestamptz
) returns text
language sql
immutable
set search_path = public
as $$
  select concat_ws(
    '|',
    p_receipt_id::text,
    p_user_id::text,
    p_detected_state,
    case when p_site_access then 'true' else 'false' end,
    public.geo_modes_canonical(p_allowed_modes)::text,
    p_check_method,
    p_consent_version,
    to_char(p_consent_timestamp at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    to_char(p_verified_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    to_char(p_expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  );
$$;

create or replace function public.geo_receipt_signature(
  p_receipt_id uuid,
  p_user_id uuid,
  p_detected_state text,
  p_site_access boolean,
  p_allowed_modes jsonb,
  p_check_method text,
  p_consent_version text,
  p_consent_timestamp timestamptz,
  p_verified_at timestamptz,
  p_expires_at timestamptz
) returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_secret text;
  v_payload text;
begin
  select secret into v_secret from public.geo_receipt_signing_keys where id = 1;
  if v_secret is null then
    raise exception 'GEO_SIGNING_KEY_MISSING';
  end if;
  v_payload := public.geo_receipt_canonical_payload(
    p_receipt_id, p_user_id, p_detected_state, p_site_access, p_allowed_modes,
    p_check_method, p_consent_version, p_consent_timestamp, p_verified_at, p_expires_at
  );
  return encode(extensions.hmac(convert_to(v_payload, 'utf8'), convert_to(v_secret, 'utf8'), 'sha256'), 'hex');
end;
$$;

-- ----------------------------------------------------------------------------
-- 3) Non-PII verification receipts (24h, signed, immutable)
-- ----------------------------------------------------------------------------
create table if not exists public.geo_verification_receipts (
  receipt_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  detected_state text not null check (detected_state ~ '^[A-Z]{2}$' or detected_state in ('OUTSIDE_US', 'UNKNOWN')),
  site_access boolean not null default false,
  allowed_modes jsonb not null default '{}'::jsonb,
  check_method text not null default 'in_house_gps_tz_header',
  consent_version text not null default 'v1.0',
  consent_timestamp timestamptz not null default now(),
  verified_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours'),
  signature text not null,
  created_at timestamptz not null default now()
);

create index if not exists geo_verification_receipts_user_idx
  on public.geo_verification_receipts (user_id, verified_at desc);
create index if not exists geo_verification_receipts_expires_idx
  on public.geo_verification_receipts (expires_at desc);

create or replace function public.geo_verification_receipts_immutable()
returns trigger
language plpgsql
as $$
begin
  raise exception 'geo_verification_receipts is append-only: % is not allowed', tg_op;
end;
$$;

drop trigger if exists geo_verification_receipts_immutable on public.geo_verification_receipts;
create trigger geo_verification_receipts_immutable
  before update on public.geo_verification_receipts
  for each row execute function public.geo_verification_receipts_immutable();

alter table public.geo_verification_receipts enable row level security;

drop policy if exists geo_verification_receipts_select_own_or_auditor on public.geo_verification_receipts;
create policy geo_verification_receipts_select_own_or_auditor
  on public.geo_verification_receipts for select to authenticated
  using (user_id = auth.uid() or public.has_permission('audit.view'));

revoke all on public.geo_verification_receipts from public, anon, authenticated;
grant select on public.geo_verification_receipts to authenticated;

create or replace function public.issue_geo_verification_receipt(
  p_user uuid,
  p_state text,
  p_site_access boolean,
  p_modes jsonb,
  p_check_method text default 'in_house_gps_tz_header',
  p_consent_version text default 'v1.0',
  p_consent_timestamp timestamptz default now()
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid := gen_random_uuid();
  v_now timestamptz := now();
  v_expires timestamptz := now() + interval '24 hours';
  v_state text := upper(coalesce(nullif(btrim(coalesce(p_state, '')), ''), 'UNKNOWN'));
  v_site boolean := coalesce(p_site_access, false);
  v_modes jsonb := public.geo_modes_canonical(coalesce(p_modes, '{}'::jsonb));
  v_method text := coalesce(nullif(btrim(coalesce(p_check_method, '')), ''), 'in_house_gps_tz_header');
  v_version text := coalesce(nullif(btrim(coalesce(p_consent_version, '')), ''), 'v1.0');
  v_consent_ts timestamptz := coalesce(p_consent_timestamp, v_now);
  v_sig text;
begin
  if p_user is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if not exists (select 1 from public.profiles where id = p_user) then
    raise exception 'PROFILE_NOT_FOUND';
  end if;
  if not (v_state ~ '^[A-Z]{2}$' or v_state in ('OUTSIDE_US', 'UNKNOWN')) then
    v_state := 'UNKNOWN';
  end if;

  v_sig := public.geo_receipt_signature(
    v_id, p_user, v_state, v_site, v_modes, v_method, v_version, v_consent_ts, v_now, v_expires
  );

  insert into public.geo_verification_receipts (
    receipt_id, user_id, detected_state, site_access, allowed_modes, check_method,
    consent_version, consent_timestamp, verified_at, expires_at, signature
  ) values (
    v_id, p_user, v_state, v_site, v_modes,
    v_method, v_version, v_consent_ts, v_now, v_expires, v_sig
  );

  return jsonb_build_object(
    'receipt_id', v_id,
    'user_id', p_user,
    'detected_state', v_state,
    'site_access', v_site,
    'allowed_modes', v_modes,
    'check_method', v_method,
    'consent_version', v_version,
    'consent_timestamp', v_consent_ts,
    'verified_at', v_now,
    'expires_at', v_expires,
    'signature', v_sig
  );
end;
$$;

create or replace function public.verify_geo_verification_receipt(p_receipt_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_r public.geo_verification_receipts;
  v_expected text;
begin
  if p_receipt_id is null then
    return false;
  end if;
  select * into v_r from public.geo_verification_receipts where receipt_id = p_receipt_id;
  if not found then
    return false;
  end if;
  v_expected := public.geo_receipt_signature(
    v_r.receipt_id, v_r.user_id, v_r.detected_state, v_r.site_access, v_r.allowed_modes,
    v_r.check_method, v_r.consent_version, v_r.consent_timestamp, v_r.verified_at, v_r.expires_at
  );
  return v_r.signature = v_expected;
exception when others then
  return false;
end;
$$;

revoke all on function public.geo_modes_canonical(jsonb) from public, anon, authenticated;
revoke all on function public.geo_receipt_canonical_payload(uuid, uuid, text, boolean, jsonb, text, text, timestamptz, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.geo_receipt_signature(uuid, uuid, text, boolean, jsonb, text, text, timestamptz, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.issue_geo_verification_receipt(uuid, text, boolean, jsonb, text, text, timestamptz) from public, anon, authenticated;
revoke all on function public.verify_geo_verification_receipt(uuid) from public, anon, authenticated;
grant execute on function public.geo_modes_canonical(jsonb) to service_role;
grant execute on function public.geo_receipt_canonical_payload(uuid, uuid, text, boolean, jsonb, text, text, timestamptz, timestamptz, timestamptz) to service_role;
grant execute on function public.geo_receipt_signature(uuid, uuid, text, boolean, jsonb, text, text, timestamptz, timestamptz, timestamptz) to service_role;
grant execute on function public.issue_geo_verification_receipt(uuid, text, boolean, jsonb, text, text, timestamptz) to service_role;
grant execute on function public.verify_geo_verification_receipt(uuid) to service_role;

-- ----------------------------------------------------------------------------
-- 4) Append-only master compliance log
-- ----------------------------------------------------------------------------
create table if not exists public.compliance_action_logs (
  log_id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles (id) on delete set null,
  username text not null default 'player',
  action_type text not null check (
    action_type in (
      'GEO_CONSENT_CHECK',
      'DEPOSIT_APPROVED',
      'PAID_H2H_ENTRY_APPROVED',
      'TOURNAMENT_ENTRY_APPROVED',
      'WITHDRAWAL_APPROVED',
      'ACTION_BLOCKED_GEO'
    )
  ),
  geo_receipt_id uuid references public.geo_verification_receipts (receipt_id) on delete set null,
  verified_state text,
  state_mode_snapshot jsonb not null default '{}'::jsonb,
  reference_id text,
  amount_cents bigint,
  consent_version text not null default 'v1.0',
  created_at timestamptz not null default now()
);

create index if not exists compliance_action_logs_created_idx
  on public.compliance_action_logs (created_at desc);
create index if not exists compliance_action_logs_user_idx
  on public.compliance_action_logs (user_id, created_at desc);
create index if not exists compliance_action_logs_action_idx
  on public.compliance_action_logs (action_type, created_at desc);
create index if not exists compliance_action_logs_state_idx
  on public.compliance_action_logs (verified_state);
create index if not exists compliance_action_logs_receipt_idx
  on public.compliance_action_logs (geo_receipt_id);
create index if not exists compliance_action_logs_username_lower_idx
  on public.compliance_action_logs (lower(username));

create or replace function public.compliance_action_logs_immutable()
returns trigger
language plpgsql
as $$
begin
  raise exception 'COMPLIANCE_LOG_APPEND_ONLY: % is not allowed on compliance_action_logs', tg_op;
end;
$$;

drop trigger if exists compliance_action_logs_append_only on public.compliance_action_logs;
create trigger compliance_action_logs_append_only
  before update or delete on public.compliance_action_logs
  for each row execute function public.compliance_action_logs_immutable();

alter table public.compliance_action_logs enable row level security;

drop policy if exists compliance_action_logs_select_auditors on public.compliance_action_logs;
create policy compliance_action_logs_select_auditors
  on public.compliance_action_logs for select to authenticated
  using (public.has_permission('audit.view'));

revoke all on public.compliance_action_logs from public, anon, authenticated;
grant select on public.compliance_action_logs to authenticated;
-- No INSERT/UPDATE/DELETE privileges or policies for clients: only the service
-- role (Edge Functions) and SECURITY DEFINER backend functions can append rows,
-- and the trigger blocks every UPDATE / DELETE.

-- ----------------------------------------------------------------------------
-- 5) Live-table gate on every paid action + automatic approval logging
-- ----------------------------------------------------------------------------
drop function if exists public.assert_paid_action_allowed(uuid, text, text);

create or replace function public.assert_paid_action_allowed(
  p_user uuid,
  p_kind text,
  p_pool_mode text default 'dynamic',
  p_reference_id text default null,
  p_amount_cents bigint default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_receipt public.geo_verification_receipts;
  v_perm public.state_mode_permissions;
  v_snapshot jsonb;
  v_mode text;
  v_action text;
  v_allowed boolean;
  v_any_paid boolean;
  v_state text;
  v_username text;
  v_log_id uuid;
  v_ref text := nullif(btrim(coalesce(p_reference_id, '')), '');
  v_amount bigint := case when p_amount_cents is null then null else greatest(0, p_amount_cents) end;
begin
  if p_user is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if p_kind not in ('deposit', 'paid_h2h', 'paid_tournament', 'free_tournament', 'withdrawal') then
    raise exception 'INVALID_PAID_ACTION: %', coalesce(p_kind, 'null');
  end if;

  -- A valid, signed, non-expired receipt is always required (24h).
  select * into v_receipt
  from public.geo_verification_receipts r
  where r.user_id = p_user
    and r.expires_at > now()
  order by r.verified_at desc, r.created_at desc
  limit 1;

  if not found then
    raise exception 'GEO_CHECK_REQUIRED: Verify your state eligibility before this action.';
  end if;
  if not public.verify_geo_verification_receipt(v_receipt.receipt_id) then
    raise exception 'GEO_CHECK_REQUIRED: Location receipt could not be verified. Run location verification again.';
  end if;

  v_state := upper(v_receipt.detected_state);
  if v_state in ('OUTSIDE_US', 'UNKNOWN') or v_state !~ '^[A-Z]{2}$' then
    raise exception 'REGION_RESTRICTED: Paid competitions are only available within eligible US states.';
  end if;

  -- Always read the live State access & mode permissions row so Owner/Admin
  -- switch flips apply immediately even with an active receipt.
  select * into v_perm from public.state_mode_permissions where state_code = v_state;
  if not found then
    raise exception 'REGION_RESTRICTED: VANTA Skill Arena is not currently available in your location.';
  end if;

  v_snapshot := jsonb_build_object(
    'site_access', v_perm.site_access,
    'paid_h2h_matches', v_perm.paid_h2h,
    'dynamic_pot_paid_tournaments', v_perm.dynamic_paid_tournaments,
    'guaranteed_fixed_prize_tournaments', v_perm.guaranteed_paid_tournaments,
    'free_tournaments', v_perm.free_tournaments
  );
  v_any_paid := v_perm.paid_h2h or v_perm.dynamic_paid_tournaments or v_perm.guaranteed_paid_tournaments;

  if not v_perm.site_access or not (v_any_paid or v_perm.free_tournaments) then
    raise exception 'REGION_RESTRICTED: VANTA Skill Arena is not currently available in %. Access unlocks automatically if your state is enabled.', v_perm.state_name;
  end if;

  if p_kind = 'free_tournament' then
    v_mode := 'free_tournaments';
    v_allowed := v_perm.free_tournaments;
    v_action := 'TOURNAMENT_ENTRY_APPROVED';
  elsif p_kind = 'deposit' then
    v_mode := 'deposit';
    v_allowed := v_any_paid;
    v_action := 'DEPOSIT_APPROVED';
  elsif p_kind = 'withdrawal' then
    v_mode := 'withdrawal';
    v_allowed := v_any_paid;
    v_action := 'WITHDRAWAL_APPROVED';
  elsif p_kind = 'paid_h2h' then
    v_mode := 'paid_h2h';
    v_allowed := v_perm.paid_h2h;
    v_action := 'PAID_H2H_ENTRY_APPROVED';
  else
    if coalesce(p_pool_mode, 'dynamic') = 'guaranteed' then
      v_mode := 'guaranteed_paid_tournaments';
      v_allowed := v_perm.guaranteed_paid_tournaments;
    else
      v_mode := 'dynamic_paid_tournaments';
      v_allowed := v_perm.dynamic_paid_tournaments;
    end if;
    v_action := 'TOURNAMENT_ENTRY_APPROVED';
  end if;

  if not v_allowed then
    raise exception 'STATE_MODE_LOCKED: % is disabled for state %', v_mode, v_state;
  end if;

  select username into v_username from public.profiles where id = p_user;

  insert into public.compliance_action_logs (
    user_id, username, action_type, geo_receipt_id, verified_state,
    state_mode_snapshot, reference_id, amount_cents, consent_version
  ) values (
    p_user, coalesce(v_username, 'player'), v_action, v_receipt.receipt_id, v_state,
    v_snapshot, v_ref, v_amount, coalesce(v_receipt.consent_version, 'v1.0')
  ) returning log_id into v_log_id;

  return jsonb_build_object(
    'allowed', true,
    'kind', p_kind,
    'state', v_state,
    'mode', v_mode,
    'action_type', v_action,
    'receipt_id', v_receipt.receipt_id,
    'log_id', v_log_id,
    'site_access', v_perm.site_access,
    'state_mode_snapshot', v_snapshot,
    'expires_at', v_receipt.expires_at
  );
end;
$$;

revoke all on function public.assert_paid_action_allowed(uuid, text, text, text, bigint) from public, anon, authenticated;
grant execute on function public.assert_paid_action_allowed(uuid, text, text, text, bigint) to service_role;

-- Wallet deposit / withdrawal approval endpoint used by the live wallet UI.
-- It runs the exact same receipt + live state switch gate before logging.
create or replace function public.record_compliance_action(
  p_action text,
  p_reference_id text default null,
  p_amount_cents bigint default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_action text := lower(btrim(coalesce(p_action, '')));
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if v_action not in ('deposit', 'withdrawal') then
    raise exception 'INVALID_COMPLIANCE_ACTION: %', coalesce(p_action, 'null');
  end if;
  if p_amount_cents is not null and (p_amount_cents < 0 or p_amount_cents > 100000000) then
    raise exception 'INVALID_AMOUNT';
  end if;
  return public.assert_paid_action_allowed(
    v_uid,
    v_action,
    'dynamic',
    left(coalesce(p_reference_id, ''), 120),
    p_amount_cents
  );
end;
$$;

revoke all on function public.record_compliance_action(text, text, bigint) from public, anon;
grant execute on function public.record_compliance_action(text, text, bigint) to authenticated;

-- ----------------------------------------------------------------------------
-- 6) request_withdrawal: geo receipt + live state gate + WITHDRAWAL_APPROVED log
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
