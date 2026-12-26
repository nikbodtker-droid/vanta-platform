-- ============================================================================
-- VANTA Skill Arena — 0019 Unified Referral Tiers + Creator Partner Terms
-- PostgreSQL 15+ / Supabase. Run after 20261225000018.
--
-- * Adds per-creator payout_pct (0.5–10.0%, default 2.0%) and complimentary_vip
--   to creator_partners. Creator commissions credit Available Cash at 0x
--   play-through using the creator's exact agreed rate, funded out of VANTA's
--   10% platform fee.
-- * Adds staff_save_creator_partner_terms (Owner/Manager only via
--   payouts.review) for the Player Inspector card. Turning ON activates the
--   creator and grants Complimentary Creator VIP ($0.00); turning OFF pauses
--   the creator and revokes only the complimentary VIP grant while keeping
--   code, attribution (creator_user_id), referrals, commissions and 1099-NEC
--   history intact. Every save writes CREATOR_PARTNER_UPDATED to staff audit.
-- * Enforces the exact 3-tier referral rules:
--     1. Creator Partner: instant unlock, Complimentary VIP, custom rate,
--        Available Cash 0x play-through.
--     2. Standard VIP: instant unlock, Play Credits (play-through required).
--     3. Free tier: unlock at 10 settled paid H2H OR 10 settled paid
--        tournament entries, then Play Credits (play-through required).
-- * No platform fee math (10%), Mode A/B team payouts, withdrawal thresholds
--   or existing RBAC permissions are changed.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Creator Partner terms columns
-- ----------------------------------------------------------------------------
alter table public.creator_partners
  add column if not exists payout_pct numeric(5, 2) not null default 2.00;
alter table public.creator_partners
  add column if not exists complimentary_vip boolean not null default true;

alter table public.creator_partners drop constraint if exists creator_partners_payout_pct_check;
alter table public.creator_partners
  add constraint creator_partners_payout_pct_check check (payout_pct >= 0.5 and payout_pct <= 10.0);

-- ----------------------------------------------------------------------------
-- 2) Partner JSON includes terms
-- ----------------------------------------------------------------------------
create or replace function public._creator_partner_json(p_user uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select case when c.user_id is null then null else jsonb_build_object(
    'user_id', c.user_id,
    'username', c.username,
    'code', c.code,
    'status', c.status,
    'is_creator_partner', c.status = 'active',
    'payout_pct', c.payout_pct,
    'complimentary_vip', c.complimentary_vip,
    'handles', c.handles,
    'primary_link', c.primary_link,
    'follower_count', c.follower_count,
    'approved_at', c.approved_at,
    'approved_by', coalesce(c.approved_by_name, 'VANTA Staff'),
    'code_history', coalesce((
      select jsonb_agg(jsonb_build_object(
        'code', h.old_code,
        'retired_at', h.changed_at,
        'changed_by', coalesce(h.changed_by_name, 'system'),
        'reason', h.reason,
        'redirected_to', h.redirected_to
      ) order by h.changed_at desc)
      from public.creator_code_history h where h.creator_user_id = c.user_id
    ), '[]'::jsonb)
  ) end
  from public.creator_partners c where c.user_id = p_user;
$$;

-- ----------------------------------------------------------------------------
-- 3) Creator commission engine uses the per-creator agreed payout rate
-- ----------------------------------------------------------------------------
create or replace function public.pay_creator_commission(
  p_referred_user uuid,
  p_source text,
  p_reference text,
  p_event_key text,
  p_match_id text,
  p_tournament_id text,
  p_game text,
  p_base numeric,
  p_overturned boolean default false
) returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ref public.creator_referrals;
  v_partner public.creator_partners;
  v_amount numeric;
  v_reason text;
  v_ledger_id uuid;
  v_commission_id uuid;
  v_now timestamptz := now();
  v_ref_key text;
  v_game text := coalesce(nullif(btrim(coalesce(p_game, '')), ''), 'VANTA Match');
  v_match_id text := btrim(coalesce(p_match_id, ''));
  v_tournament_id text := nullif(btrim(coalesce(p_tournament_id, '')), '');
  v_base numeric := round(greatest(coalesce(p_base, 0), 0), 2);
  v_pct numeric := 2.0;
  v_pct_label text;
  v_label text;
begin
  if p_source not in ('h2h', 'tournament') then
    raise exception 'INVALID_SOURCE: source must be h2h or tournament.';
  end if;
  if p_referred_user is null or coalesce(p_event_key, '') = '' then
    return 0;
  end if;

  select * into v_ref from public.creator_referrals
  where referred_user_id = p_referred_user
  for update;
  if not found then return 0; end if;

  select * into v_partner from public.creator_partners where user_id = v_ref.creator_user_id;
  if not found then return 0; end if;

  if exists (
    select 1 from public.creator_commissions
    where referred_user_id = p_referred_user and source = p_source and event_key = p_event_key
  ) then
    return 0;
  end if;

  v_pct := round(greatest(0.5, least(10.0, coalesce(v_partner.payout_pct, 2.0))), 2);
  v_pct_label := regexp_replace(to_char(v_pct, 'FM990.99'), '\.?0+$', '');
  v_label := 'Creator ' || v_pct_label || '% Match Commission • 0x Play-Through';

  v_reason := null;
  if v_ref.self_referral_flagged or v_ref.referred_user_id = v_ref.creator_user_id
     or v_partner.user_id = v_ref.referred_user_id then
    v_reason := 'SELF_REFERRAL_BLOCKED';
  elsif v_ref.ip_flagged or v_ref.device_flagged
     or (v_partner.signup_ip is not null and v_ref.signup_ip = v_partner.signup_ip)
     or (v_partner.signup_device_hash is not null and v_ref.device_fingerprint = v_partner.signup_device_hash) then
    v_reason := 'SAME_IP_OR_DEVICE_BLOCKED';
  elsif coalesce(p_overturned, false) then
    v_reason := 'OVERTURNED_OR_CHEATER_FORFEIT';
  elsif v_partner.status <> 'active' then
    v_reason := 'CREATOR_PAUSED';
  elsif v_base <= 0 then
    v_reason := 'FREE_ENTRY_NOT_ELIGIBLE';
  end if;

  if v_reason is not null then
    insert into public.creator_commissions (
      creator_user_id, creator_code_at_settlement, referred_user_id, referred_username,
      source, game, match_id, tournament_id, reference, base_amount, commission_pct,
      amount, bucket, play_through, status, reason, event_key, created_at
    ) values (
      v_partner.user_id, v_partner.code, v_ref.referred_user_id, v_ref.username,
      p_source, v_game, v_match_id, v_tournament_id, coalesce(p_reference, p_event_key),
      v_base, v_pct, 0, 'available_cash', 0, 'blocked', v_reason, p_event_key, v_now
    ) on conflict (referred_user_id, source, event_key) do nothing;
    return 0;
  end if;

  -- Exact agreed percentage of the referred player's paid entry (funded out of the 10% fee).
  v_amount := round(v_base * v_pct / 100.0, 2);
  if v_amount <= 0 then return 0; end if;

  v_ref_key := 'creator-commission:' || p_source || ':' || p_event_key || ':' || p_referred_user::text;
  insert into public.ledger_transactions (
    user_id, type, amount, status, reference, title, detail, metadata, posted_at
  ) values (
    v_partner.user_id, 'affiliate_commission', v_amount, 'posted', v_ref_key,
    v_label,
    'Available Cash — 0x play-through · withdrawable 1:1 · ' || v_game,
    jsonb_build_object(
      'creator_program', true,
      'creator_user_id', v_partner.user_id,
      'creator_code_at_settlement', v_partner.code,
      'referred_user_id', v_ref.referred_user_id,
      'referred_username', v_ref.username,
      'source', p_source,
      'match_id', v_match_id,
      'tournament_id', v_tournament_id,
      'base_amount', v_base,
      'commission_pct', v_pct,
      'play_through', 0,
      'bucket', 'available_cash',
      'event_key', p_event_key,
      'game', v_game
    ),
    v_now
  )
  on conflict (type, reference) where reference is not null do nothing
  returning id into v_ledger_id;
  if v_ledger_id is null then
    return 0;
  end if;

  insert into public.creator_commissions (
    creator_user_id, creator_code_at_settlement, referred_user_id, referred_username,
    source, game, match_id, tournament_id, reference, base_amount, commission_pct,
    amount, bucket, play_through, status, reason, event_key, ledger_transaction_id, created_at
  ) values (
    v_partner.user_id, v_partner.code, v_ref.referred_user_id, v_ref.username,
    p_source, v_game, v_match_id, v_tournament_id, coalesce(p_reference, p_event_key),
    v_base, v_pct, v_amount, 'available_cash', 0, 'credited', null, p_event_key, v_ledger_id, v_now
  ) on conflict (referred_user_id, source, event_key) do nothing
  returning id into v_commission_id;
  if v_commission_id is null then
    raise exception 'DUPLICATE_COMMISSION: Creator commission already recorded for this event.';
  end if;

  update public.wallets
  set available_balance = available_balance + v_amount
  where user_id = v_partner.user_id;

  update public.creator_referrals
  set paid_h2h = paid_h2h + case when p_source = 'h2h' then 1 else 0 end,
      paid_tournaments = paid_tournaments + case when p_source = 'tournament' then 1 else 0 end,
      commission_earned = commission_earned + v_amount,
      last_settled_at = v_now
  where id = v_ref.id;

  return v_amount;
end;
$$;

-- ----------------------------------------------------------------------------
-- 4) Player Inspector: Owner/Manager save Creator Partner terms
-- ----------------------------------------------------------------------------
create or replace function public.staff_save_creator_partner_terms(
  p_player_id uuid,
  p_is_creator_partner boolean,
  p_payout_pct numeric,
  p_reason text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role';
  v_actor_id uuid := auth.uid();
  v_actor jsonb;
  v_actor_name text;
  v_actor_role public.app_role;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_profile public.profiles;
  v_existing public.creator_partners;
  v_partner public.creator_partners;
  v_pct numeric := round(coalesce(p_payout_pct, 2.0), 2);
  v_wants_on boolean := coalesce(p_is_creator_partner, false);
  v_was_on boolean := false;
  v_old_pct numeric := 2.0;
  v_old_code text;
  v_old_comp boolean := false;
  v_code text;
  v_base text;
  v_candidate text;
  v_check jsonb;
  v_now timestamptz := now();
  v_vip_active boolean := false;
begin
  if not v_is_service and not public.has_permission('payouts.review') then
    raise exception 'FORBIDDEN: Owner or Manager access is required for Creator Partner terms.';
  end if;
  if v_pct < 0.5 or v_pct > 10.0 or ((v_pct * 2) <> floor(v_pct * 2)) then
    raise exception 'RATE_INVALID: Creator payout rate must be between 0.5%% and 10.0%% in 0.5%% steps.';
  end if;

  select * into v_profile from public.profiles where id = p_player_id;
  if not found then
    raise exception 'ACCOUNT_NOT_FOUND: Choose an account to update.';
  end if;
  if char_length(v_reason) < 4 then
    v_reason := 'Creator Partner terms ' || case when v_wants_on then 'activated' else 'deactivated' end
      || ' in Player Inspector for @' || v_profile.username || '.';
  end if;

  v_actor := public._creator_actor(v_actor_id);
  v_actor_name := coalesce(v_actor ->> 'name', 'Staff');
  v_actor_role := coalesce(nullif(v_actor ->> 'role', 'player')::public.app_role, 'owner'::public.app_role);

  select * into v_existing from public.creator_partners where user_id = p_player_id for update;
  if found then
    v_was_on := v_existing.status = 'active';
    v_old_pct := coalesce(v_existing.payout_pct, 2.0);
    v_old_code := v_existing.code;
    v_old_comp := coalesce(v_existing.complimentary_vip, false);
  end if;

  if not v_wants_on and not found then
    raise exception 'CREATOR_NOT_FOUND: This player is not a Creator Partner.';
  end if;

  if found then
    update public.creator_partners
    set username = v_profile.username,
        status = case when v_wants_on then 'active' else 'paused' end,
        payout_pct = v_pct,
        complimentary_vip = v_wants_on,
        updated_at = v_now
    where user_id = p_player_id
    returning * into v_partner;
    v_code := v_partner.code;
  else
    v_base := left(regexp_replace(upper(v_profile.username), '[^A-Z0-9]', '', 'g'), 16);
    if v_base = '' then v_base := 'CREATOR'; end if;
    v_code := null;
    for i in 0..199 loop
      v_candidate := case when i = 0 then v_base else left(v_base, 16) || (i + 1)::text end;
      v_check := public._creator_validate_code(v_candidate, p_player_id, null, true);
      if coalesce((v_check ->> 'ok')::boolean, false) then
        v_code := upper(v_check ->> 'normalized');
        exit;
      end if;
    end loop;
    if v_code is null then
      v_base := 'VNT' || upper(substr(replace(p_player_id::text, '-', ''), 1, 10));
      for i in 0..49 loop
        v_candidate := left(v_base, 17) || case when i = 0 then '' else i::text end;
        v_check := public._creator_validate_code(v_candidate, p_player_id, null, true);
        if coalesce((v_check ->> 'ok')::boolean, false) then
          v_code := upper(v_check ->> 'normalized');
          exit;
        end if;
      end loop;
    end if;
    if v_code is null then
      raise exception 'CODE_UNAVAILABLE: Could not assign a clean creator code.';
    end if;
    insert into public.creator_partners (
      user_id, username, code, status, handles, primary_link, follower_count,
      approved_at, approved_by_name, payout_pct, complimentary_vip
    ) values (
      p_player_id, v_profile.username, v_code, 'active', '{}'::jsonb, '', 0,
      v_now, v_actor_name, v_pct, true
    ) returning * into v_partner;
  end if;

  -- Complimentary Creator VIP ($0.00). Never overwrites an active paid subscription.
  insert into public.vip_memberships (user_id) values (p_player_id) on conflict (user_id) do nothing;
  if v_wants_on then
    update public.vip_memberships
    set status = 'active',
        plan_name = 'Complimentary Creator VIP',
        price_monthly = 0,
        started_at = coalesce(started_at, v_now),
        renews_at = null,
        canceled_at = null,
        updated_at = v_now
    where user_id = p_player_id
      and (status <> 'active' or plan_name = 'Complimentary Creator VIP' or coalesce(price_monthly, 0) = 0);
  else
    update public.vip_memberships
    set status = 'inactive',
        plan_name = null,
        renews_at = null,
        canceled_at = v_now,
        updated_at = v_now
    where user_id = p_player_id
      and status = 'active'
      and (plan_name = 'Complimentary Creator VIP' or coalesce(price_monthly, 0) = 0);
  end if;
  v_vip_active := public.is_vip_active(p_player_id);

  perform public._creator_audit(
    v_actor_id, v_actor_name, v_actor_role,
    'CREATOR_PARTNER_UPDATED', 'creator_partners', p_player_id::text,
    '@' || v_profile.username || ': Creator Partner ' || case when v_was_on then 'ON' else 'OFF' end
      || ' -> ' || case when v_wants_on then 'ON' else 'OFF' end
      || ' · payout ' || to_char(v_old_pct, 'FM990.00') || '% -> ' || to_char(v_pct, 'FM990.00') || '%'
      || '. Complimentary Creator VIP: ' || case when v_wants_on then 'granted ($0.00)' else 'revoked (paid VIP preserved)' end
      || '. Referred players stay bound to creator_user_id ' || p_player_id::text || '.',
    v_reason,
    jsonb_build_object(
      'creator_user_id', p_player_id,
      'is_creator_partner', v_was_on,
      'status', case when v_was_on then 'active' else 'paused' end,
      'payout_pct', v_old_pct,
      'code', v_old_code,
      'complimentary_vip', v_old_comp
    ),
    jsonb_build_object(
      'creator_user_id', p_player_id,
      'is_creator_partner', v_wants_on,
      'status', v_partner.status,
      'payout_pct', v_pct,
      'old_payout_pct', v_old_pct,
      'new_payout_pct', v_pct,
      'code', v_code,
      'old_code', v_old_code,
      'new_code', v_code,
      'old_is_creator_partner', v_was_on,
      'new_is_creator_partner', v_wants_on,
      'complimentary_vip', v_wants_on,
      'vip_active', v_vip_active,
      'changed_by', v_actor_name,
      'changed_at', v_now,
      'timestamp', v_now
    )
  );

  return jsonb_build_object(
    'ok', true,
    'partner', public._creator_partner_json(p_player_id),
    'is_creator_partner', v_wants_on,
    'payout_pct', v_pct,
    'vip_active', v_vip_active
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 5) Exact 3-tier affiliate unlock + Play Credits bucket
-- ----------------------------------------------------------------------------
create or replace function public.affiliate_bucket_for(p_user uuid)
returns public.payout_bucket
language sql
stable
security definer
set search_path = public
as $$
  -- Standard VIP and unlocked Free referral rewards always land in Play Credits
  -- (play-through required in paid matches before withdrawal). Creator Partner
  -- cash commissions use the separate 0x Available Cash engine.
  select 'play_credits'::public.payout_bucket;
$$;

create or replace function public.affiliate_unlocked(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select (
    exists (
      select 1 from public.creator_partners cp
      where cp.user_id = p_user and cp.status = 'active'
    )
    or public.is_vip_active(p_user)
    or (select count(*) from public.matches
        where entry_fee > 0 and status = 'completed'
          and (player_a = p_user or player_b = p_user)) >= 10
    or (select count(*) from public.tournament_registrations r
        join public.tournaments t on t.id = r.tournament_id
        where r.user_id = p_user and t.entry_fee > 0 and t.status = 'completed') >= 10
  );
$$;

-- ----------------------------------------------------------------------------
-- 6) Player portal includes tier state + dynamic commission labels
-- ----------------------------------------------------------------------------
create or replace function public.get_my_creator_portal()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_partner jsonb;
  v_app jsonb;
  v_referrals jsonb := '[]'::jsonb;
  v_commissions jsonb := '[]'::jsonb;
  v_referred_count integer := 0;
  v_settled_count integer := 0;
  v_earned numeric := 0;
  v_volume numeric := 0;
  v_available numeric := 0;
  v_paid_out numeric := 0;
  v_blocked integer := 0;
  v_vip boolean := false;
  v_h2h integer := 0;
  v_tours integer := 0;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  v_partner := public._creator_partner_json(v_uid);
  v_vip := public.is_vip_active(v_uid);

  select count(*) into v_h2h from public.matches
  where entry_fee > 0 and status = 'completed' and (player_a = v_uid or player_b = v_uid);
  select count(*) into v_tours
  from public.tournament_registrations r
  join public.tournaments t on t.id = r.tournament_id
  where r.user_id = v_uid and t.entry_fee > 0 and t.status = 'completed';

  select jsonb_build_object(
    'id', a.id,
    'applicant_user_id', a.applicant_user_id,
    'username', a.username,
    'handles', a.handles,
    'primary_link', a.primary_link,
    'follower_count', a.follower_count,
    'requested_code', a.requested_code,
    'status', a.status,
    'submitted_at', a.submitted_at,
    'reviewed_at', a.reviewed_at,
    'reviewed_by', a.reviewed_by_name,
    'review_note', a.review_note,
    'assigned_code', a.assigned_code
  ) into v_app
  from public.creator_partner_applications a
  where a.applicant_user_id = v_uid
  order by a.submitted_at desc
  limit 1;

  if v_partner is not null then
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id,
      'creator_user_id', r.creator_user_id,
      'referred_user_id', r.referred_user_id,
      'username', r.username,
      'joined_at', r.joined_at,
      'code_at_signup', r.code_at_signup,
      'ip_flagged', r.ip_flagged,
      'device_flagged', r.device_flagged,
      'self_referral_flagged', r.self_referral_flagged,
      'paid_h2h', r.paid_h2h,
      'paid_tournaments', r.paid_tournaments,
      'commission_earned', r.commission_earned,
      'last_settled_at', r.last_settled_at
    ) order by r.joined_at desc), '[]'::jsonb)
    into v_referrals
    from public.creator_referrals r where r.creator_user_id = v_uid;
    v_referred_count := jsonb_array_length(v_referrals);

    select coalesce(jsonb_agg(x.obj order by x.created_at desc), '[]'::jsonb)
    into v_commissions
    from (
      select c.created_at, jsonb_build_object(
        'id', c.id,
        'creator_user_id', c.creator_user_id,
        'creator_code_at_settlement', c.creator_code_at_settlement,
        'referred_user_id', c.referred_user_id,
        'referred_username', c.referred_username,
        'source', c.source,
        'game', c.game,
        'match_id', c.match_id,
        'reference', c.reference,
        'base', c.base_amount,
        'amount', c.amount,
        'commission_pct', c.commission_pct,
        'bucket', c.bucket,
        'play_through', c.play_through,
        'status', initcap(c.status),
        'reason', c.reason,
        'label', 'Creator ' || regexp_replace(to_char(c.commission_pct, 'FM990.99'), '\.?0+$', '')
          || '% Match Commission • 0x Play-Through',
        'created_at', c.created_at,
        'event_key', c.event_key
      ) as obj
      from public.creator_commissions c
      where c.creator_user_id = v_uid
      order by c.created_at desc
      limit 100
    ) x;

    select
      count(*) filter (where c.status = 'credited'),
      coalesce(sum(c.amount) filter (where c.status = 'credited'), 0),
      coalesce(sum(c.base_amount) filter (where c.status = 'credited'), 0),
      count(*) filter (where c.status = 'blocked')
    into v_settled_count, v_earned, v_volume, v_blocked
    from public.creator_commissions c where c.creator_user_id = v_uid;

    select coalesce(available_balance, 0) into v_available from public.wallets where user_id = v_uid;
    select coalesce(sum(amount), 0) into v_paid_out
    from public.withdrawals where user_id = v_uid and status = 'paid';
  end if;

  return jsonb_build_object(
    'partner', v_partner,
    'application', v_app,
    'referrals', v_referrals,
    'commissions', v_commissions,
    'vip_active', v_vip,
    'settled_h2h', v_h2h,
    'settled_tournaments', v_tours,
    'stats', jsonb_build_object(
      'total_referred_players', v_referred_count,
      'referred_matches_settled', v_settled_count,
      'total_commission_earned', round(v_earned, 2),
      'available_cash', round(v_available, 2),
      'total_paid_out', round(v_paid_out, 2),
      'total_volume', round(v_volume, 2),
      'blocked_count', v_blocked,
      'vip_active', v_vip,
      'settled_h2h', v_h2h,
      'settled_tournaments', v_tours
    )
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 7) Grants / revokes
-- ----------------------------------------------------------------------------
revoke all on function public.staff_save_creator_partner_terms(uuid, boolean, numeric, text) from public, anon;
grant execute on function public.staff_save_creator_partner_terms(uuid, boolean, numeric, text) to authenticated, service_role;

revoke all on function public.pay_creator_commission(uuid, text, text, text, text, text, text, numeric, boolean) from public, anon, authenticated;
grant execute on function public.pay_creator_commission(uuid, text, text, text, text, text, text, numeric, boolean) to service_role;

revoke all on function public._creator_partner_json(uuid) from public, anon;
grant execute on function public._creator_partner_json(uuid) to authenticated, service_role;

revoke all on function public.affiliate_bucket_for(uuid) from public, anon, authenticated;
grant execute on function public.affiliate_bucket_for(uuid) to service_role;

revoke all on function public.affiliate_unlocked(uuid) from public, anon, authenticated;
grant execute on function public.affiliate_unlocked(uuid) to service_role;

revoke all on function public.get_my_creator_portal() from public, anon;
grant execute on function public.get_my_creator_portal() to authenticated, service_role;
