-- ============================================================================
-- 20261224000001_geo_demo_receipt_staff_gate.sql
--
-- Owner/Admin simulated receipts (check_method = 'owner_demo_simulation') are
-- only valid while the caller is still an active Owner or Manager. A demoted
-- or suspended staff account must pass a live geo-check before any paid RPC
-- can use a simulated receipt. Everything else in
-- assert_paid_action_allowed() is unchanged from 20261223000016.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.assert_paid_action_allowed(
  p_user uuid,
  p_kind text,
  p_pool_mode text DEFAULT 'dynamic'::text,
  p_reference_id text DEFAULT NULL::text,
  p_amount_cents bigint DEFAULT NULL::bigint
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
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
  v_used_receipt boolean := false;
  v_ref text := nullif(btrim(coalesce(p_reference_id, '')), '');
  v_amount bigint := case when p_amount_cents is null then null else greatest(0, p_amount_cents) end;
begin
  if p_user is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if p_kind not in ('deposit', 'paid_h2h', 'paid_tournament', 'free_tournament', 'withdrawal') then
    raise exception 'INVALID_PAID_ACTION: %', coalesce(p_kind, 'null');
  end if;

  -- Latest non-expired signed receipt. Free ($0) tournament entry can fall
  -- back to the profile state if the player declined location consent.
  select * into v_receipt
  from public.geo_verification_receipts r
  where r.user_id = p_user
    and r.expires_at > now()
  order by r.verified_at desc, r.created_at desc
  limit 1;

  if found and public.verify_geo_verification_receipt(v_receipt.receipt_id) then
    v_used_receipt := true;
    v_state := upper(v_receipt.detected_state);
  elsif p_kind = 'free_tournament' then
    v_used_receipt := false;
    select upper(coalesce(state_code, '')) into v_state from public.profiles where id = p_user;
    if v_state is null or v_state !~ '^[A-Z]{2}$' then
      raise exception 'GEO_CHECK_REQUIRED: Verify your state eligibility before this action.';
    end if;
    v_receipt := null;
  elsif not found then
    raise exception 'GEO_CHECK_REQUIRED: Verify your state eligibility before this action.';
  else
    raise exception 'GEO_CHECK_REQUIRED: Location receipt could not be verified. Run location verification again.';
  end if;

  -- Real-time gate: money-moving actions must use a fresh check issued right
  -- before the transaction (max 2 minutes old), never a stale session receipt.
  if v_used_receipt and p_kind <> 'free_tournament' then
    if v_receipt.verified_at < now() - interval '2 minutes' then
      raise exception 'GEO_CHECK_REQUIRED: Run a fresh location check right before this action.';
    end if;
  end if;

  -- Owner/Admin simulated receipts are only valid while the caller is still an
  -- active Owner or Manager. A demoted or suspended staff account must run a
  -- live location check before any money-moving RPC can use a receipt.
  if v_used_receipt and v_receipt.check_method = 'owner_demo_simulation' then
    if not exists (
      select 1 from public.profiles p
      where p.id = p_user
        and p.role in ('owner', 'manager')
        and p.staff_status = 'active'
    ) then
      raise exception 'GEO_CHECK_REQUIRED: Run a live location check right before this action.';
    end if;
  end if;

  if v_used_receipt and (v_state in ('OUTSIDE_US', 'UNKNOWN') or v_state !~ '^[A-Z]{2}$') then
    raise exception 'REGION_RESTRICTED: Paid competitions are only available within eligible US states.';
  end if;
  if not v_used_receipt and (v_state in ('OUTSIDE_US', 'UNKNOWN') or v_state !~ '^[A-Z]{2}$') then
    raise exception 'GEO_CHECK_REQUIRED: Verify your state eligibility before this action.';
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
    detected_state, vpn_detected, status, block_reason,
    state_mode_snapshot, reference_id, amount_cents, consent_version
  ) values (
    p_user, coalesce(v_username, 'player'), v_action,
    case when v_used_receipt then v_receipt.receipt_id else null end, v_state,
    v_state, false, 'APPROVED', null,
    v_snapshot, v_ref, v_amount,
    case when v_used_receipt then coalesce(v_receipt.consent_version, 'v1.0') else 'v1.0' end
  ) returning log_id into v_log_id;

  return jsonb_build_object(
    'allowed', true,
    'status', 'APPROVED',
    'kind', p_kind,
    'state', v_state,
    'detected_state', v_state,
    'vpn_detected', false,
    'block_reason', null,
    'mode', v_mode,
    'action_type', v_action,
    'receipt_id', case when v_used_receipt then v_receipt.receipt_id else null end,
    'geo_receipt_id', case when v_used_receipt then v_receipt.receipt_id else null end,
    'receipt_used', v_used_receipt,
    'log_id', v_log_id,
    'site_access', v_perm.site_access,
    'state_mode_snapshot', v_snapshot,
    'expires_at', case when v_used_receipt then v_receipt.expires_at else null end
  );
end;
$function$;

revoke all on function public.assert_paid_action_allowed(uuid, text, text, text, bigint) from public, anon, authenticated;
grant execute on function public.assert_paid_action_allowed(uuid, text, text, text, bigint) to service_role;
