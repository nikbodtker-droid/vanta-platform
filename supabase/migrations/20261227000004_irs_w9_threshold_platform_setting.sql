-- Dynamic IRS W-9 / 1099 reporting threshold stored in platform_settings.
-- Default: $2,000.00. Existing treasury_settings.w9_threshold stays synced so
-- quote_withdrawal, w9_required_for_payout and existing reports all read the same value.

-- ----------------------------------------------------------------------------
-- 1) platform_settings.irs_w9_threshold
-- ----------------------------------------------------------------------------
alter table public.platform_settings
  add column if not exists irs_w9_threshold numeric(10, 2) not null default 2000.00;

alter table public.platform_settings
  drop constraint if exists platform_settings_irs_w9_threshold_check;
alter table public.platform_settings
  add constraint platform_settings_irs_w9_threshold_check
  check (irs_w9_threshold between 100 and 10000);

update public.platform_settings
set irs_w9_threshold = 2000.00
where id and (irs_w9_threshold is null or irs_w9_threshold = 600.00);

-- Minimum player withdrawal: $0.00 (any positive amount up to withdrawable balance).
alter table public.platform_settings
  alter column min_withdrawal set default 0.00;
update public.platform_settings
set min_withdrawal = 0.00
where id;

-- Keep the legacy treasury_settings mirror aligned with platform_settings.
alter table public.treasury_settings
  alter column w9_threshold set default 2000.00;

create or replace function public.irs_w9_threshold()
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select irs_w9_threshold from public.platform_settings where id),
    2000.00
  );
$$;

grant execute on function public.irs_w9_threshold() to anon, authenticated, service_role;

create or replace function public.sync_treasury_w9_threshold()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.treasury_settings (id, w9_threshold, updated_at)
  values (true, new.irs_w9_threshold, now())
  on conflict (id) do update
    set w9_threshold = excluded.w9_threshold,
        updated_at = now();
  return new;
end;
$$;

drop trigger if exists platform_settings_sync_w9_threshold on public.platform_settings;
create trigger platform_settings_sync_w9_threshold
  after insert or update of irs_w9_threshold on public.platform_settings
  for each row execute function public.sync_treasury_w9_threshold();

-- Backfill mirror right away.
insert into public.treasury_settings (id, w9_threshold)
select true, coalesce((select irs_w9_threshold from public.platform_settings where id), 2000.00)
on conflict (id) do update
  set w9_threshold = excluded.w9_threshold;

-- ----------------------------------------------------------------------------
-- 2) W-9 gate reads the dynamic platform setting
-- ----------------------------------------------------------------------------
create or replace function public.w9_required_for_payout(p_user uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_threshold numeric := public.irs_w9_threshold();
  v_year integer := extract(year from now())::integer;
  v_net numeric;
  v_affiliate numeric;
  v_has_w9 boolean;
  v_wallet_verified boolean := false;
begin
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
      and coalesce(w.verification_status, 'verified') = 'verified'
  ) into v_has_w9;
  begin
    select coalesce(w9_status = 'verified', false)
    into v_wallet_verified
    from public.wallets
    where user_id = p_user;
  exception when undefined_column then
    v_wallet_verified := false;
  end;
  return not (v_has_w9 or coalesce(v_wallet_verified, false));
end;
$$;

revoke all on function public.w9_required_for_payout(uuid) from public, anon, authenticated;
grant execute on function public.w9_required_for_payout(uuid) to service_role;

-- ----------------------------------------------------------------------------
-- 3) Owner-only audited threshold update RPC
-- ----------------------------------------------------------------------------
create or replace function public.set_irs_w9_threshold(
  p_threshold numeric,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role public.app_role;
  v_username text;
  v_before numeric;
  v_threshold numeric := round(coalesce(p_threshold, 0), 2);
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select coalesce(role, 'player'::public.app_role), username
  into v_role, v_username
  from public.profiles
  where id = v_uid;
  if v_role is distinct from 'owner' then
    raise exception 'OWNER_REQUIRED: Only the platform Owner can update the IRS W-9 threshold.';
  end if;
  if v_threshold < 100 or v_threshold > 10000 then
    raise exception 'INVALID_THRESHOLD: IRS W-9 reporting threshold must be between $100.00 and $10,000.00.';
  end if;
  if char_length(v_reason) < 3 then
    raise exception 'REASON_REQUIRED: Add a short audit reason for the threshold change.';
  end if;

  select irs_w9_threshold into v_before
  from public.platform_settings
  where id
  for update;

  update public.platform_settings
  set irs_w9_threshold = v_threshold,
      updated_at = now(),
      updated_by = v_uid
  where id;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    v_uid,
    coalesce(v_username, 'Owner'),
    v_role,
    'IRS_THRESHOLD_UPDATED',
    'platform_settings',
    'global',
    format(
      'Updated IRS W-9 & 1099 Reporting Threshold from $%s to $%s (80%% early warning at $%s).',
      to_char(coalesce(v_before, 0), 'FM999999990.00'),
      to_char(v_threshold, 'FM999999990.00'),
      to_char(round(v_threshold * 0.8, 2), 'FM999999990.00')
    ),
    v_reason,
    jsonb_build_object(
      'irs_w9_threshold', coalesce(v_before, 0),
      'warning_threshold', round(coalesce(v_before, 0) * 0.8, 2)
    ),
    jsonb_build_object(
      'irs_w9_threshold', v_threshold,
      'warning_threshold', round(v_threshold * 0.8, 2)
    )
  );

  return jsonb_build_object(
    'ok', true,
    'irs_w9_threshold', v_threshold,
    'warning_threshold', round(v_threshold * 0.8, 2)
  );
end;
$$;

revoke all on function public.set_irs_w9_threshold(numeric, text) from public, anon;
grant execute on function public.set_irs_w9_threshold(numeric, text) to authenticated;

-- Allow anonymous/public reads of the current threshold through the table policy already in place.

-- ----------------------------------------------------------------------------
-- 4) Electronic Form W-9 fields + submit_my_w9 with e-sign proof
-- ----------------------------------------------------------------------------
alter table public.w9_records
  add column if not exists signed_at timestamptz,
  add column if not exists signer_ip text,
  add column if not exists business_name text,
  add column if not exists tax_classification text,
  add column if not exists signature text,
  add column if not exists verification_status text not null default 'verified';

drop function if exists public.submit_my_w9(text, text, text, text);

create or replace function public.submit_my_w9(
  p_legal_name text,
  p_address text,
  p_tin_last4 text,
  p_entity_type text default 'individual',
  p_business_name text default null,
  p_tax_classification text default null,
  p_signature text default null,
  p_esign_consent boolean default true,
  p_signer_ip text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_legal text := btrim(coalesce(p_legal_name, ''));
  v_business text := nullif(btrim(coalesce(p_business_name, '')), '');
  v_address text := btrim(coalesce(p_address, ''));
  v_tin text := btrim(coalesce(p_tin_last4, ''));
  v_class text := coalesce(nullif(btrim(coalesce(p_tax_classification, '')), ''), btrim(coalesce(p_entity_type, 'individual')));
  v_entity text := case when lower(v_class) = 'individual' then 'individual' else 'business' end;
  v_signature text := btrim(coalesce(p_signature, ''));
  v_signer_ip text := nullif(btrim(coalesce(p_signer_ip, '')), '');
  v_year integer := extract(year from now())::integer;
  v_row public.w9_records;
  v_username text;
  v_role public.app_role;
  v_had_w9 boolean := false;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if char_length(v_legal) < 2 then
    raise exception 'INVALID_LEGAL_NAME: Enter the Full Legal Name shown on your tax return (at least 2 characters).';
  end if;
  if char_length(v_legal) > 80 then
    raise exception 'INVALID_LEGAL_NAME: Legal Name must be 80 characters or fewer.';
  end if;
  if char_length(v_address) < 5 then
    raise exception 'INVALID_ADDRESS: Enter the full mailing address shown on your Form W-9.';
  end if;
  if char_length(v_address) > 160 then
    raise exception 'INVALID_ADDRESS: Address must be 160 characters or fewer.';
  end if;
  if v_tin !~ '^[0-9]{4}$' then
    raise exception 'INVALID_TIN: Enter the last 4 digits of your SSN or EIN (exactly 4 numbers).';
  end if;
  if p_esign_consent is not true then
    raise exception 'ESIGN_REQUIRED: Certify under penalties of perjury before signing your Form W-9.';
  end if;
  if char_length(v_signature) < 2 then
    raise exception 'SIGNATURE_REQUIRED: Type your full legal name as your electronic signature.';
  end if;
  if v_signer_ip is null then
    begin
      v_signer_ip := nullif(btrim(coalesce(current_setting('request.headers', true)::jsonb ->> 'x-forwarded-for', '')), '');
    exception when others then
      v_signer_ip := null;
    end;
  end if;
  v_signer_ip := coalesce(v_signer_ip, 'captured-server');

  select exists (
    select 1 from public.w9_records where user_id = v_uid and tax_year = v_year
  ) into v_had_w9;

  insert into public.w9_records (
    user_id, tax_year, legal_name, business_name, tax_classification, address,
    tin_last4, entity_type, submitted_by, submitted_at, signed_at, signer_ip,
    signature, verification_status
  ) values (
    v_uid, v_year, v_legal, v_business, v_class, v_address, v_tin, v_entity,
    v_uid, now(), now(), v_signer_ip, v_signature, 'verified'
  )
  on conflict (user_id, tax_year) do update
    set legal_name = excluded.legal_name,
        business_name = excluded.business_name,
        tax_classification = excluded.tax_classification,
        address = excluded.address,
        tin_last4 = excluded.tin_last4,
        entity_type = excluded.entity_type,
        submitted_by = excluded.submitted_by,
        submitted_at = now(),
        signed_at = now(),
        signer_ip = excluded.signer_ip,
        signature = excluded.signature,
        verification_status = 'verified'
  returning * into v_row;

  select username, role into v_username, v_role from public.profiles where id = v_uid;
  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    v_uid,
    coalesce(v_username, 'Player'),
    coalesce(v_role, 'player'::public.app_role),
    'tax.w9_submitted',
    'w9_records',
    v_uid::text,
    format(
      'Submitted Electronic Form W-9 for %s (tax year %s, %s ending ••••%s, UTC %s, IP %s).',
      coalesce(v_username, 'Player'),
      v_year,
      case when v_entity = 'business' then 'EIN' else 'SSN' end,
      v_tin,
      to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      coalesce(v_signer_ip, 'not recorded')
    ),
    'Player signed Electronic Form W-9 under penalties of perjury.',
    jsonb_build_object('status', case when v_had_w9 then 'on_file' else 'missing' end, 'taxYear', v_year),
    jsonb_build_object(
      'status', 'on_file', 'taxYear', v_year, 'legalName', v_legal,
      'businessName', v_business, 'taxClassification', v_class,
      'address', v_address, 'tinLast4', v_tin, 'entityType', v_entity,
      'esignConsent', true, 'signedAtUtc', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'signerIp', v_signer_ip
    )
  );

  return jsonb_build_object(
    'id', v_row.id,
    'user_id', v_row.user_id,
    'tax_year', v_row.tax_year,
    'legal_name', v_row.legal_name,
    'business_name', v_row.business_name,
    'tax_classification', v_row.tax_classification,
    'address', v_row.address,
    'tin_last4', v_row.tin_last4,
    'entity_type', v_row.entity_type,
    'signer_ip', v_row.signer_ip,
    'signed_at', v_row.signed_at,
    'verification_status', v_row.verification_status,
    'submitted_at', v_row.submitted_at
  );
end;
$$;

revoke all on function public.submit_my_w9(text, text, text, text, text, text, text, boolean, text) from public, anon;
grant execute on function public.submit_my_w9(text, text, text, text, text, text, text, boolean, text) to authenticated;

-- Make sure the wallet mirror trigger from migration 20261227000003 is present and
-- also copies the e-sign fields when available.
create or replace function public.sync_wallet_w9_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.wallets
  set
    w9_status = case when coalesce(new.verification_status, 'verified') = 'verified' then 'verified' else 'pending' end,
    w9_signed_at = coalesce(new.signed_at, new.submitted_at),
    w9_signed_ip = new.signer_ip,
    w9_legal_name = new.legal_name,
    w9_business_name = case when new.entity_type = 'business' then coalesce(new.business_name, new.legal_name) else null end,
    w9_tax_classification = coalesce(new.tax_classification, new.entity_type),
    w9_address = new.address,
    w9_tin_last4 = btrim(new.tin_last4)
  where user_id = new.user_id;
  return new;
end;
$$;

drop trigger if exists w9_records_sync_wallet on public.w9_records;
create trigger w9_records_sync_wallet
  after insert or update on public.w9_records
  for each row execute function public.sync_wallet_w9_fields();
