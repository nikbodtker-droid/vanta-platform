-- Mandatory 2-Step Pre-Play Onboarding Gate, Owner-controlled Terms versioning,
-- and staff-only electronic signature verification record.
--
-- Notes:
-- * No legal copy is generated here. platform_settings.terms_content starts empty
--   so the Owner can paste lawyer-drafted Terms in Staff Console → Terms & Rules.
-- * Existing per-game ID/stream checks, geo/state compliance, VIP, device
--   fingerprinting, wallet math and RBAC permissions are not modified.

-- ----------------------------------------------------------------------------
-- 1) platform_settings Terms versioning columns
-- ----------------------------------------------------------------------------
alter table public.platform_settings
  add column if not exists terms_version text not null default '1.0',
  add column if not exists terms_content text not null default '',
  add column if not exists terms_updated_at timestamptz;

update public.platform_settings
set terms_version = coalesce(nullif(btrim(terms_version), ''), '1.0'),
    terms_content = coalesce(terms_content, '')
where id;

-- ----------------------------------------------------------------------------
-- 2) profiles onboarding + verified identity + e-signature audit fields
-- ----------------------------------------------------------------------------
alter table public.profiles
  add column if not exists onboarding_completed boolean not null default false,
  add column if not exists accepted_terms_version text,
  add column if not exists accepted_terms_at timestamptz,
  add column if not exists terms_esign_signature text,
  add column if not exists terms_esign_ip text,
  add column if not exists terms_signature_history jsonb not null default '[]'::jsonb,
  add column if not exists date_of_birth date,
  add column if not exists phone text,
  add column if not exists legal_first_name text,
  add column if not exists legal_last_name text,
  add column if not exists verified_legal_name text,
  add column if not exists residential_address text,
  add column if not exists residential_city text,
  add column if not exists residential_state text,
  add column if not exists residential_zip text;

comment on column public.profiles.terms_esign_signature is
  'Raw electronic signature record — staff-only via Player Inspector; never rendered in player UI.';
comment on column public.profiles.accepted_terms_version is
  'Terms & Skill-Gaming Rules version accepted by the last electronic signature.';
comment on column public.profiles.terms_signature_history is
  'Append-only electronic signature history (version, signature, signed_at, ip, legal_name).';

-- Pre-seed all built-in 1-Click Instant Test Login accounts (staff roles and the
-- built-in demo player) as onboarded on the currently active Terms version.
update public.profiles p
set onboarding_completed = true,
    accepted_terms_version = coalesce(
      (select nullif(btrim(s.terms_version), '') from public.platform_settings s where s.id),
      '1.0'
    ),
    accepted_terms_at = coalesce(p.accepted_terms_at, now()),
    verified_legal_name = coalesce(
      nullif(btrim(p.verified_legal_name), ''),
      nullif(btrim(p.display_name), ''),
      p.username
    ),
    legal_first_name = coalesce(
      nullif(btrim(p.legal_first_name), ''),
      split_part(coalesce(nullif(btrim(p.display_name), ''), p.username), ' ', 1)
    ),
    legal_last_name = coalesce(
      nullif(btrim(p.legal_last_name), ''),
      nullif(split_part(coalesce(nullif(btrim(p.display_name), ''), p.username), ' ', 2), ''),
      '-'
    ),
    terms_esign_signature = coalesce(
      nullif(btrim(p.terms_esign_signature), ''),
      coalesce(nullif(btrim(p.display_name), ''), p.username)
    ),
    terms_esign_ip = coalesce(nullif(btrim(p.terms_esign_ip), ''), 'staff-seed'),
    terms_signature_history = case
      when jsonb_typeof(coalesce(p.terms_signature_history, '[]'::jsonb)) = 'array'
       and jsonb_array_length(coalesce(p.terms_signature_history, '[]'::jsonb)) > 0
        then p.terms_signature_history
      else jsonb_build_array(jsonb_build_object(
        'version', coalesce(
          (select nullif(btrim(s.terms_version), '') from public.platform_settings s where s.id),
          '1.0'
        ),
        'signature', coalesce(nullif(btrim(p.display_name), ''), p.username),
        'signed_at', to_jsonb(now()),
        'ip', 'staff-seed',
        'legal_name', coalesce(nullif(btrim(p.display_name), ''), p.username)
      ))
    end
where p.role <> 'player'::public.app_role
   or lower(p.username) in ('neonphantom', 'demo', 'demoplayer', 'testplayer');

-- ----------------------------------------------------------------------------
-- 3) Public active Terms reader + Owner-only audited publisher
-- ----------------------------------------------------------------------------
create or replace function public.get_public_terms()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'terms_version', coalesce(nullif(btrim(s.terms_version), ''), '1.0'),
    'terms_content', coalesce(s.terms_content, ''),
    'terms_updated_at', s.terms_updated_at
  )
  from public.platform_settings s
  where s.id
  limit 1;
$$;

revoke all on function public.get_public_terms() from public;
grant execute on function public.get_public_terms() to anon, authenticated, service_role;

create or replace function public.set_platform_terms(
  p_version text,
  p_content text,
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
  v_version text := btrim(coalesce(p_version, ''));
  v_content text := btrim(coalesce(p_content, ''));
  v_reason text := btrim(coalesce(p_reason, ''));
  v_before public.platform_settings;
  v_now timestamptz := now();
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select coalesce(role, 'player'::public.app_role), username
  into v_role, v_username
  from public.profiles
  where id = v_uid;
  if v_role is distinct from 'owner' then
    raise exception 'OWNER_REQUIRED: Only the platform Owner can publish Terms & Skill-Gaming Rules.';
  end if;
  -- Accept "1.1", "1.1.0" style tags, with optional leading v.
  v_version := regexp_replace(v_version, '^[vV]', '');
  if v_version !~ '^[0-9]+(\.[0-9]+){1,2}$' then
    raise exception 'INVALID_TERMS_VERSION: Terms version must look like 1.0, 1.1 or 2.0.0.';
  end if;
  if char_length(v_content) < 1 then
    raise exception 'TERMS_CONTENT_REQUIRED: Paste the Terms & Skill-Gaming Rules text before publishing.';
  end if;
  if char_length(v_content) > 200000 then
    raise exception 'TERMS_CONTENT_TOO_LONG';
  end if;
  if char_length(v_reason) < 3 then
    raise exception 'REASON_REQUIRED: Add a short audit reason for publishing Terms.';
  end if;

  select * into v_before from public.platform_settings where id for update;
  if v_version = coalesce(nullif(btrim(v_before.terms_version), ''), '1.0') then
    raise exception 'TERMS_VERSION_UNCHANGED: Enter a new version tag to publish updated Terms.';
  end if;

  update public.platform_settings
  set terms_version = v_version,
      terms_content = v_content,
      terms_updated_at = v_now,
      updated_at = v_now,
      updated_by = v_uid
  where id;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    v_uid,
    coalesce(v_username, 'Owner'),
    v_role,
    'TERMS_PUBLISHED',
    'platform_settings',
    'global',
    format(
      'Published Terms & Skill-Gaming Rules v%s (replaces v%s). Returning players must review and re-sign before their next deposit, H2H match or tournament entry.',
      v_version,
      coalesce(nullif(btrim(v_before.terms_version), ''), '1.0')
    ),
    v_reason,
    jsonb_build_object(
      'terms_version', coalesce(v_before.terms_version, '1.0'),
      'terms_content_length', char_length(coalesce(v_before.terms_content, '')),
      'terms_updated_at', v_before.terms_updated_at
    ),
    jsonb_build_object(
      'terms_version', v_version,
      'terms_content', v_content,
      'terms_updated_at', v_now
    )
  );

  return jsonb_build_object(
    'ok', true,
    'terms_version', v_version,
    'terms_content', v_content,
    'terms_updated_at', v_now
  );
end;
$$;

revoke all on function public.set_platform_terms(text, text, text) from public, anon;
grant execute on function public.set_platform_terms(text, text, text) to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 4) Complete the 2-Step Pre-Play Onboarding Gate / returning-player re-sign
-- ----------------------------------------------------------------------------
create or replace function public.complete_preplay_onboarding(
  p_display_name text,
  p_date_of_birth text,
  p_legal_first_name text,
  p_legal_last_name text,
  p_street text,
  p_city text,
  p_state text,
  p_zip text,
  p_phone text,
  p_signature text,
  p_esign_consent boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_profile public.profiles;
  v_settings public.platform_settings;
  v_headers jsonb := '{}'::jsonb;
  v_ip text;
  v_now timestamptz := now();
  v_version text;
  v_is_update boolean;
  v_display_name text;
  v_dob date;
  v_first text;
  v_last text;
  v_full_name text;
  v_signature text := btrim(coalesce(p_signature, ''));
  v_street text := btrim(coalesce(p_street, ''));
  v_city text := btrim(coalesce(p_city, ''));
  v_state text := upper(btrim(coalesce(p_state, '')));
  v_zip text := btrim(coalesce(p_zip, ''));
  v_phone text := btrim(coalesce(p_phone, ''));
  v_phone_digits text;
  v_existing_name text;
  v_history jsonb;
  v_before jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if coalesce(p_esign_consent, false) is not true then
    raise exception 'TERMS_CONSENT_REQUIRED: Review and agree to the Terms & Skill-Gaming Rules before continuing.';
  end if;

  select * into v_profile from public.profiles where id = v_uid for update;
  if not found then
    raise exception 'PROFILE_NOT_FOUND';
  end if;
  select * into v_settings from public.platform_settings where id;
  v_version := coalesce(nullif(btrim(v_settings.terms_version), ''), '1.0');
  v_is_update := v_profile.onboarding_completed is true;

  -- Server-side IP capture from the request headers where available.
  begin
    v_headers := coalesce(nullif(current_setting('request.headers', true), '')::jsonb, '{}'::jsonb);
  exception when others then
    v_headers := '{}'::jsonb;
  end;
  v_ip := coalesce(
    nullif(btrim(split_part(coalesce(v_headers ->> 'x-forwarded-for', ''), ',', 1)), ''),
    nullif(btrim(coalesce(v_headers ->> 'cf-connecting-ip', '')), ''),
    nullif(btrim(coalesce(v_headers ->> 'x-real-ip', '')), ''),
    nullif(inet_client_addr()::text, ''),
    'unavailable'
  );

  v_display_name := coalesce(
    nullif(btrim(coalesce(p_display_name, '')), ''),
    nullif(btrim(coalesce(v_profile.display_name, '')), ''),
    v_profile.username
  );
  v_existing_name := coalesce(
    nullif(btrim(coalesce(v_profile.verified_legal_name, '')), ''),
    nullif(btrim(concat_ws(' ', v_profile.legal_first_name, v_profile.legal_last_name)), ''),
    nullif(btrim(coalesce(v_profile.display_name, '')), ''),
    v_profile.username
  );

  if not v_is_update then
    -- Step 1: Account & Age Verification
    if char_length(v_display_name) < 2 or char_length(v_display_name) > 40 then
      raise exception 'INVALID_DISPLAY_NAME: Enter a competitor display name between 2 and 40 characters.';
    end if;
    if coalesce(btrim(p_date_of_birth), '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      raise exception 'INVALID_DATE_OF_BIRTH: Enter a valid Date of Birth (YYYY-MM-DD).';
    end if;
    begin
      v_dob := btrim(p_date_of_birth)::date;
    exception when others then
      raise exception 'INVALID_DATE_OF_BIRTH: Enter a valid Date of Birth (YYYY-MM-DD).';
    end;
    if v_dob > (current_date - interval '18 years')::date then
      raise exception 'UNDERAGE: You must be at least 18 years old to compete for cash prizes.';
    end if;

    -- Step 2: Verified Legal Identity
    v_first := btrim(coalesce(p_legal_first_name, ''));
    v_last := btrim(coalesce(p_legal_last_name, ''));
    if char_length(v_first) < 2 then
      raise exception 'LEGAL_FIRST_NAME_REQUIRED: Enter your verified legal first name.';
    end if;
    if char_length(v_last) < 2 then
      raise exception 'LEGAL_LAST_NAME_REQUIRED: Enter your verified legal last name.';
    end if;
    v_full_name := btrim(regexp_replace(v_first || ' ' || v_last, '\s+', ' ', 'g'));
    if char_length(v_street) < 3 then
      raise exception 'ADDRESS_REQUIRED: Enter your residential street address.';
    end if;
    if char_length(v_city) < 2 then
      raise exception 'CITY_REQUIRED: Enter your residential city.';
    end if;
    if v_state !~ '^[A-Z]{2}$' then
      raise exception 'STATE_REQUIRED: Select your residential state.';
    end if;
    if v_zip !~ '^[0-9]{5}(-[0-9]{4})?$' then
      raise exception 'INVALID_ZIP: Enter a valid 5-digit ZIP code.';
    end if;
    v_phone_digits := regexp_replace(v_phone, '[^0-9]', '', 'g');
    if char_length(v_phone_digits) < 10 or char_length(v_phone_digits) > 15 then
      raise exception 'INVALID_PHONE: Enter a valid phone number (at least 10 digits).';
    end if;
  else
    -- Returning player: only re-sign the updated Terms. Keep existing verified
    -- identity fields intact, backfilling names from the stored profile if needed.
    if v_profile.date_of_birth is not null then
      v_dob := v_profile.date_of_birth;
    elsif coalesce(btrim(p_date_of_birth), '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      v_dob := btrim(p_date_of_birth)::date;
    end if;
    v_first := coalesce(
      nullif(btrim(coalesce(p_legal_first_name, '')), ''),
      nullif(btrim(coalesce(v_profile.legal_first_name, '')), ''),
      split_part(v_existing_name, ' ', 1)
    );
    v_last := coalesce(
      nullif(btrim(coalesce(p_legal_last_name, '')), ''),
      nullif(btrim(coalesce(v_profile.legal_last_name, '')), ''),
      nullif(split_part(v_existing_name, ' ', 2), ''),
      '-'
    );
    v_full_name := coalesce(nullif(v_existing_name, ''), btrim(v_first || ' ' || v_last));
    v_street := coalesce(nullif(v_street, ''), v_profile.residential_address, '');
    v_city := coalesce(nullif(v_city, ''), v_profile.residential_city, '');
    v_state := coalesce(nullif(v_state, ''), v_profile.residential_state, '');
    v_zip := coalesce(nullif(v_zip, ''), v_profile.residential_zip, '');
    v_phone := coalesce(nullif(v_phone, ''), v_profile.phone, '');
  end if;

  if lower(regexp_replace(v_signature, '\s+', ' ', 'g')) <> lower(regexp_replace(v_full_name, '\s+', ' ', 'g')) then
    raise exception 'SIGNATURE_MISMATCH: Your Electronic Signature must match your verified legal first and last name.';
  end if;

  v_history := coalesce(v_profile.terms_signature_history, '[]'::jsonb);
  if jsonb_typeof(v_history) <> 'array' then
    v_history := '[]'::jsonb;
  end if;
  v_history := v_history || jsonb_build_array(jsonb_build_object(
    'version', v_version,
    'signature', v_signature,
    'signed_at', v_now,
    'ip', v_ip,
    'legal_name', v_full_name
  ));

  v_before := jsonb_build_object(
    'onboarding_completed', coalesce(v_profile.onboarding_completed, false),
    'accepted_terms_version', v_profile.accepted_terms_version,
    'accepted_terms_at', v_profile.accepted_terms_at
  );

  update public.profiles
  set display_name = v_display_name,
      date_of_birth = coalesce(v_dob, date_of_birth),
      phone = coalesce(nullif(v_phone, ''), phone),
      legal_first_name = coalesce(nullif(v_first, ''), legal_first_name),
      legal_last_name = coalesce(nullif(v_last, ''), legal_last_name),
      verified_legal_name = v_full_name,
      residential_address = coalesce(nullif(v_street, ''), residential_address),
      residential_city = coalesce(nullif(v_city, ''), residential_city),
      residential_state = coalesce(nullif(v_state, ''), residential_state),
      residential_zip = coalesce(nullif(v_zip, ''), residential_zip),
      onboarding_completed = true,
      accepted_terms_version = v_version,
      accepted_terms_at = v_now,
      terms_esign_signature = v_signature,
      terms_esign_ip = v_ip,
      terms_signature_history = v_history,
      updated_at = v_now
  where id = v_uid
  returning * into v_profile;

  -- Keep the wallet legal-name mirror aligned for payout/W-9 compliance.
  update public.wallets
  set w9_legal_name = v_full_name
  where user_id = v_uid;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    v_uid,
    v_display_name,
    coalesce(v_profile.role, 'player'::public.app_role),
    'TERMS_ESIGNED',
    'profiles',
    v_uid::text,
    left(format('Electronic signature captured for Terms & Skill-Gaming Rules v%s by @%s.', v_version, v_profile.username), 500),
    'Electronic signature captured during Pre-Play Onboarding / Terms re-sign.',
    v_before,
    jsonb_build_object(
      'onboarding_completed', true,
      'accepted_terms_version', v_version,
      'accepted_terms_at', v_now,
      'terms_esign_signature', v_signature,
      'terms_esign_ip', v_ip,
      'signed_legal_name', v_full_name,
      'signature_history_count', jsonb_array_length(v_history)
    )
  );

  return jsonb_build_object(
    'ok', true,
    'profile', jsonb_build_object(
      'id', v_profile.id,
      'username', v_profile.username,
      'display_name', v_profile.display_name,
      'role', v_profile.role::text,
      'staff_status', v_profile.staff_status::text,
      'account_status', v_profile.account_status,
      'onboarding_completed', v_profile.onboarding_completed,
      'accepted_terms_version', v_profile.accepted_terms_version,
      'accepted_terms_at', v_profile.accepted_terms_at,
      'date_of_birth', v_profile.date_of_birth,
      'phone', v_profile.phone,
      'legal_first_name', v_profile.legal_first_name,
      'legal_last_name', v_profile.legal_last_name,
      'verified_legal_name', v_profile.verified_legal_name,
      'residential_address', v_profile.residential_address,
      'residential_city', v_profile.residential_city,
      'residential_state', v_profile.residential_state,
      'residential_zip', v_profile.residential_zip
    )
  );
end;
$$;

revoke all on function public.complete_preplay_onboarding(text, text, text, text, text, text, text, text, text, text, boolean) from public, anon;
grant execute on function public.complete_preplay_onboarding(text, text, text, text, text, text, text, text, text, text, boolean) to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 5) Staff-only Player Inspector electronic signature verification RPC
--    Authorized roles: Owner, Manager, HR, Support (all hold overview.view).
--    Never exposed through public/player RPCs.
-- ----------------------------------------------------------------------------
create or replace function public.staff_get_player_terms_esign(p_player_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role';
  v_uid uuid := auth.uid();
  v_p public.profiles;
begin
  if not v_is_service then
    if v_uid is null then
      raise exception 'AUTH_REQUIRED';
    end if;
    if not public.has_permission('overview.view') then
      raise exception 'FORBIDDEN: Staff overview.view permission is required to view e-signature records.';
    end if;
  end if;
  if p_player_id is null then
    raise exception 'PLAYER_REQUIRED';
  end if;

  select * into v_p from public.profiles where id = p_player_id;
  if not found then
    raise exception 'PLAYER_NOT_FOUND';
  end if;

  return jsonb_build_object(
    'onboarding_completed', coalesce(v_p.onboarding_completed, false),
    'accepted_terms_version', v_p.accepted_terms_version,
    'accepted_terms_at', v_p.accepted_terms_at,
    'terms_esign_signature', v_p.terms_esign_signature,
    'terms_esign_ip', v_p.terms_esign_ip,
    'signed_legal_name', coalesce(
      nullif(btrim(v_p.verified_legal_name), ''),
      nullif(btrim(concat_ws(' ', v_p.legal_first_name, v_p.legal_last_name)), ''),
      nullif(btrim(v_p.display_name), ''),
      v_p.username
    ),
    'signature_history', coalesce(v_p.terms_signature_history, '[]'::jsonb)
  );
end;
$$;

revoke all on function public.staff_get_player_terms_esign(uuid) from public, anon;
grant execute on function public.staff_get_player_terms_esign(uuid) to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 6) Server-side Pre-Play Onboarding gate for live H2H / tournament entries
--    Reuses the existing eligibility helper without touching geo/state checks,
--    VIP rules, device fingerprinting or wallet math.
-- ----------------------------------------------------------------------------
create or replace function public.assert_match_entry_eligible(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_p public.profiles;
  v_s public.platform_settings;
  v_active_terms text;
begin
  if p_user is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_p from public.profiles where id = p_user;
  if not found then
    raise exception 'PROFILE_NOT_FOUND';
  end if;
  select * into v_s from public.platform_settings where id;

  if coalesce(v_p.account_status, 'active') <> 'active'
     or v_p.banned_at is not null
     or (v_p.suspended_until is not null and v_p.suspended_until > now()) then
    raise exception 'ACCOUNT_NOT_ACTIVE: Your account is not active. Contact support.';
  end if;

  v_active_terms := coalesce(nullif(btrim(v_s.terms_version), ''), '1.0');
  if coalesce(v_p.onboarding_completed, false) is not true
     or coalesce(nullif(btrim(v_p.accepted_terms_version), ''), '') <> v_active_terms then
    raise exception 'PREPLAY_ONBOARDING_REQUIRED: Complete the 2-Step Pre-Play Onboarding and e-sign the current Terms & Skill-Gaming Rules (v%) first.', v_active_terms;
  end if;

  if coalesce(v_p.account_level, 1) < coalesce(v_s.min_match_account_level, 1) then
    raise exception 'ACCOUNT_LEVEL_TOO_LOW: Reach account level % to enter this match.', coalesce(v_s.min_match_account_level, 1);
  end if;

  if coalesce(v_p.mmr_rating, 1000) < coalesce(v_s.min_match_mmr, 0) then
    raise exception 'MMR_TOO_LOW: Reach % MMR to enter this match.', coalesce(v_s.min_match_mmr, 0);
  end if;
end;
$$;
