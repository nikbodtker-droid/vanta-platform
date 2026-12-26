-- ============================================================================
-- VANTA Skill Arena — 0016 Creator Affiliate Program RPCs, settlement & triggers
-- Run after 20261225000015. Builds on the 0015 tables/helpers.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Creator self-service code update (safe attribution stays on creator_user_id)
-- ----------------------------------------------------------------------------
create or replace function public.update_my_creator_code(
  p_new_code text,
  p_redirect_old boolean default true
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_partner public.creator_partners;
  v_check jsonb;
  v_old text;
  v_new text;
  v_now timestamptz := now();
  v_actor jsonb;
  v_actor_name text;
  v_actor_role public.app_role;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  select * into v_partner from public.creator_partners where user_id = v_uid for update;
  if not found then
    raise exception 'NOT_CREATOR: Only approved Creator Partners can update a creator code.';
  end if;
  v_old := v_partner.code;
  v_check := public._creator_validate_code(p_new_code, v_uid, null, false);
  if not coalesce((v_check ->> 'ok')::boolean, false) then
    raise exception 'CODE_INVALID: %', coalesce(v_check ->> 'error', 'Choose an available creator code.');
  end if;
  v_new := upper(v_check ->> 'normalized');

  update public.creator_partners
  set code = v_new, updated_at = v_now
  where user_id = v_uid
  returning * into v_partner;

  insert into public.creator_code_history (
    creator_user_id, old_code, new_code, redirected_to, changed_by, changed_by_name, reason, changed_at
  ) values (
    v_uid, v_old, v_new,
    case when coalesce(p_redirect_old, true) then v_new else null end,
    v_uid, (select username from public.profiles where id = v_uid),
    'Creator requested custom code update', v_now
  );

  v_actor := public._creator_actor(v_uid);
  v_actor_name := coalesce(v_actor ->> 'name', 'Creator');
  v_actor_role := case when coalesce(v_actor ->> 'role', 'player') in ('owner', 'manager', 'hr', 'support')
    then (v_actor ->> 'role')::public.app_role else 'player'::public.app_role end;
  perform public._creator_audit(
    v_uid, v_actor_name, v_actor_role,
    'creator.code.update', 'creator_partners', v_uid::text,
    'Creator code changed from ' || v_old || ' to ' || v_new
      || case when coalesce(p_redirect_old, true) then ' (old code redirected).' else ' (old code released).' end,
    'Creator Partner self-service code update. Referred players stay permanently bound to creator_user_id.',
    jsonb_build_object('code', v_old, 'creator_user_id', v_uid),
    jsonb_build_object(
      'code', v_new, 'old_code', v_old, 'new_code', v_new, 'previous_code', v_old,
      'changed_at', v_now, 'timestamp', v_now,
      'redirect_old_code', coalesce(p_redirect_old, true),
      'creator_user_id', v_uid
    )
  );

  return jsonb_build_object(
    'ok', true,
    'partner', public._creator_partner_json(v_uid),
    'old_code', v_old,
    'new_code', v_new,
    'link', 'vanta.gg/c/' || v_new,
    'message', 'Creator code updated to ' || v_new || '. All previously referred players remain linked.'
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 2) Staff Console — Creator Affiliates (Owner / Manager via payouts.review)
-- ----------------------------------------------------------------------------
create or replace function public.staff_list_creator_affiliates()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role';
begin
  if not v_is_service and not public.has_permission('payouts.review') then
    raise exception 'FORBIDDEN: Owner or Manager access is required for Creator Affiliate management.';
  end if;

  return jsonb_build_object(
    'applications', coalesce((
      select jsonb_agg(jsonb_build_object(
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
      ) order by a.submitted_at desc)
      from public.creator_partner_applications a
    ), '[]'::jsonb),
    'partners', coalesce((
      select jsonb_agg(public._creator_partner_json(c.user_id) || jsonb_build_object(
        'referred_players', coalesce((select count(*) from public.creator_referrals r where r.creator_user_id = c.user_id), 0),
        'total_volume', coalesce((select sum(cm.base_amount) from public.creator_commissions cm where cm.creator_user_id = c.user_id and cm.status = 'credited'), 0),
        'commission_earned', coalesce((select sum(cm.amount) from public.creator_commissions cm where cm.creator_user_id = c.user_id and cm.status = 'credited'), 0),
        'blocked_count', coalesce((select count(*) from public.creator_commissions cm where cm.creator_user_id = c.user_id and cm.status = 'blocked'), 0),
        'total_paid_out', coalesce((select sum(w.amount) from public.withdrawals w where w.user_id = c.user_id and w.status = 'paid'), 0)
      ) order by c.username)
      from public.creator_partners c
    ), '[]'::jsonb),
    'code_history', coalesce((
      select jsonb_agg(jsonb_build_object(
        'creator_user_id', h.creator_user_id,
        'old_code', h.old_code,
        'new_code', h.new_code,
        'redirect_to', h.redirected_to,
        'changed_at', h.changed_at,
        'changed_by', coalesce(h.changed_by_name, 'system'),
        'reason', h.reason
      ) order by h.changed_at desc)
      from public.creator_code_history h
    ), '[]'::jsonb),
    'referrals', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id,
        'creator_user_id', r.creator_user_id,
        'referred_user_id', r.referred_user_id,
        'username', r.username,
        'joined_at', r.joined_at,
        'code_at_signup', r.code_at_signup,
        'signup_ip', host(r.signup_ip),
        'device_fingerprint', r.device_fingerprint,
        'ip_flagged', r.ip_flagged,
        'device_flagged', r.device_flagged,
        'self_referral_flagged', r.self_referral_flagged,
        'paid_h2h', r.paid_h2h,
        'paid_tournaments', r.paid_tournaments,
        'commission_earned', r.commission_earned,
        'last_settled_at', r.last_settled_at
      ) order by r.joined_at desc)
      from public.creator_referrals r
    ), '[]'::jsonb),
    'commissions', coalesce((
      select jsonb_agg(jsonb_build_object(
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
        'bucket', c.bucket,
        'play_through', c.play_through,
        'status', initcap(c.status),
        'reason', c.reason,
        'label', 'Creator 2% Match Commission • 0x Play-Through',
        'created_at', c.created_at,
        'event_key', c.event_key
      ) order by c.created_at desc)
      from public.creator_commissions c
    ), '[]'::jsonb),
    'account_options', coalesce((
      select jsonb_agg(jsonb_build_object(
        'user_id', x.id,
        'username', x.username,
        'is_creator', exists (select 1 from public.creator_partners cp where cp.user_id = x.id),
        'code', (select cp.code from public.creator_partners cp where cp.user_id = x.id)
      ) order by x.username)
      from public.profiles x
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function public.staff_review_creator_application(
  p_application_id uuid,
  p_decision text,
  p_code text default null,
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
  v_app public.creator_partner_applications;
  v_decision text := lower(btrim(coalesce(p_decision, '')));
  v_reason text := btrim(coalesce(p_reason, ''));
  v_code text;
  v_check jsonb;
  v_partner public.creator_partners;
  v_now timestamptz := now();
begin
  if not v_is_service and not public.has_permission('payouts.review') then
    raise exception 'FORBIDDEN: Owner or Manager access is required for Creator Affiliate management.';
  end if;
  if char_length(v_reason) < 4 then
    raise exception 'REASON_REQUIRED: Add a short reason (4+ characters). It is saved in the audit log.';
  end if;
  if v_decision not in ('approved', 'rejected') then
    raise exception 'INVALID_DECISION: Decision must be approved or rejected.';
  end if;
  select * into v_app from public.creator_partner_applications where id = p_application_id for update;
  if not found then
    raise exception 'APPLICATION_NOT_FOUND: Creator Partner application not found.';
  end if;
  if v_app.status <> 'pending' then
    raise exception 'ALREADY_REVIEWED: This application is already %.', v_app.status;
  end if;

  v_actor := public._creator_actor(v_actor_id);
  v_actor_name := coalesce(v_actor ->> 'name', 'Staff');
  v_actor_role := coalesce(nullif(v_actor ->> 'role', 'player')::public.app_role, 'owner'::public.app_role);

  if v_decision = 'rejected' then
    update public.creator_partner_applications
    set status = 'rejected', reviewed_at = v_now, reviewed_by = v_actor_id,
        reviewed_by_name = v_actor_name, review_note = v_reason, assigned_code = null
    where id = v_app.id;

    perform public._creator_audit(
      v_actor_id, v_actor_name, v_actor_role,
      'creator.application.reject', 'creator_partner_applications', v_app.id::text,
      'Rejected Creator Partner application from @' || v_app.username || ' (requested ' || v_app.requested_code || ').',
      v_reason,
      jsonb_build_object('status', 'pending', 'requested_code', v_app.requested_code),
      jsonb_build_object('status', 'rejected', 'reviewed_by', v_actor_name, 'reviewed_at', v_now)
    );
    return jsonb_build_object('ok', true, 'id', v_app.id, 'status', 'rejected');
  end if;

  if exists (select 1 from public.creator_partners where user_id = v_app.applicant_user_id) then
    raise exception 'ALREADY_CREATOR: This account is already an approved Creator Partner.';
  end if;
  v_code := upper(btrim(coalesce(nullif(p_code, ''), v_app.requested_code)));
  v_check := public._creator_validate_code(v_code, v_app.applicant_user_id, v_app.id, false);
  if not coalesce((v_check ->> 'ok')::boolean, false) then
    raise exception 'CODE_INVALID: %', coalesce(v_check ->> 'error', 'Choose an available creator code.');
  end if;
  v_code := upper(v_check ->> 'normalized');

  insert into public.creator_partners (
    user_id, username, code, status, handles, primary_link, follower_count,
    signup_ip, signup_device_hash, approved_at, approved_by_name
  ) values (
    v_app.applicant_user_id, v_app.username, v_code, 'active', v_app.handles,
    v_app.primary_link, v_app.follower_count, v_app.signup_ip, v_app.signup_device_hash,
    v_now, v_actor_name
  ) returning * into v_partner;

  update public.creator_partner_applications
  set status = 'approved', reviewed_at = v_now, reviewed_by = v_actor_id,
      reviewed_by_name = v_actor_name, review_note = v_reason, assigned_code = v_code
  where id = v_app.id;

  perform public._creator_audit(
    v_actor_id, v_actor_name, v_actor_role,
    'creator.application.approve', 'creator_partner_applications', v_app.id::text,
    'Approved @' || v_app.username || ' as Creator Partner with code ' || v_code || '.',
    v_reason,
    jsonb_build_object('status', 'pending', 'requested_code', v_app.requested_code),
    jsonb_build_object(
      'status', 'approved', 'creator_user_id', v_partner.user_id, 'code', v_code,
      'previous_requested_code', v_app.requested_code,
      'reviewed_by', v_actor_name, 'reviewed_at', v_now
    )
  );

  return jsonb_build_object(
    'ok', true, 'id', v_app.id, 'status', 'approved', 'assigned_code', v_code,
    'partner', public._creator_partner_json(v_partner.user_id)
  );
end;
$$;

create or replace function public.staff_upsert_creator_partner(
  p_user_id uuid,
  p_code text,
  p_reason text default null,
  p_redirect_old boolean default true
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
  v_check jsonb;
  v_new text;
  v_old text;
  v_now timestamptz := now();
begin
  if not v_is_service and not public.has_permission('payouts.review') then
    raise exception 'FORBIDDEN: Owner or Manager access is required for Creator Affiliate management.';
  end if;
  if char_length(v_reason) < 4 then
    raise exception 'REASON_REQUIRED: Add a short reason (4+ characters). It is saved in the audit log.';
  end if;
  select * into v_profile from public.profiles where id = p_user_id;
  if not found then
    raise exception 'ACCOUNT_NOT_FOUND: Choose an account to promote or update.';
  end if;
  v_actor := public._creator_actor(v_actor_id);
  v_actor_name := coalesce(v_actor ->> 'name', 'Staff');
  v_actor_role := coalesce(nullif(v_actor ->> 'role', 'player')::public.app_role, 'owner'::public.app_role);

  select * into v_existing from public.creator_partners where user_id = p_user_id for update;
  if found then
    v_old := v_existing.code;
    v_check := public._creator_validate_code(p_code, p_user_id, null, true);
    if not coalesce((v_check ->> 'ok')::boolean, false) then
      raise exception 'CODE_INVALID: %', coalesce(v_check ->> 'error', 'Choose an available creator code.');
    end if;
    v_new := upper(v_check ->> 'normalized');
    if coalesce((v_check ->> 'unchanged')::boolean, false) or v_new = v_old then
      return jsonb_build_object('ok', true, 'unchanged', true, 'partner', public._creator_partner_json(p_user_id));
    end if;

    update public.creator_partners
    set code = v_new, updated_at = v_now
    where user_id = p_user_id
    returning * into v_partner;

    insert into public.creator_code_history (
      creator_user_id, old_code, new_code, redirected_to, changed_by, changed_by_name, reason, changed_at
    ) values (
      p_user_id, v_old, v_new,
      case when coalesce(p_redirect_old, true) then v_new else null end,
      v_actor_id, v_actor_name, left(v_reason, 500), v_now
    );

    perform public._creator_audit(
      v_actor_id, v_actor_name, v_actor_role,
      'creator.code.update', 'creator_partners', p_user_id::text,
      'Creator code changed from ' || v_old || ' to ' || v_new
        || case when coalesce(p_redirect_old, true) then ' (old code redirected).' else ' (old code released).' end,
      v_reason,
      jsonb_build_object('code', v_old, 'creator_user_id', p_user_id),
      jsonb_build_object(
        'code', v_new, 'old_code', v_old, 'new_code', v_new, 'previous_code', v_old,
        'changed_at', v_now, 'timestamp', v_now,
        'redirect_old_code', coalesce(p_redirect_old, true),
        'creator_user_id', p_user_id
      )
    );
    return jsonb_build_object(
      'ok', true, 'old_code', v_old, 'new_code', v_new,
      'partner', public._creator_partner_json(p_user_id)
    );
  end if;

  v_check := public._creator_validate_code(p_code, p_user_id, null, false);
  if not coalesce((v_check ->> 'ok')::boolean, false) then
    raise exception 'CODE_INVALID: %', coalesce(v_check ->> 'error', 'Choose an available creator code.');
  end if;
  v_new := upper(v_check ->> 'normalized');
  insert into public.creator_partners (
    user_id, username, code, status, handles, primary_link, follower_count,
    approved_at, approved_by_name
  ) values (
    p_user_id, v_profile.username, v_new, 'active', '{}'::jsonb, '', 0, v_now, v_actor_name
  ) returning * into v_partner;

  perform public._creator_audit(
    v_actor_id, v_actor_name, v_actor_role,
    'creator.partner.promote', 'creator_partners', p_user_id::text,
    'Manually promoted @' || v_profile.username || ' to Creator Partner with code ' || v_new || '.',
    v_reason,
    jsonb_build_object('is_creator_partner', false),
    jsonb_build_object(
      'is_creator_partner', true, 'status', 'active', 'code', v_new,
      'creator_user_id', p_user_id, 'promoted_at', v_now, 'promoted_by', v_actor_name
    )
  );
  return jsonb_build_object(
    'ok', true, 'new_code', v_new,
    'partner', public._creator_partner_json(p_user_id)
  );
end;
$$;

create or replace function public.staff_set_creator_partner_status(
  p_user_id uuid,
  p_status text,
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
  v_status text := lower(btrim(coalesce(p_status, '')));
  v_partner public.creator_partners;
  v_now timestamptz := now();
begin
  if not v_is_service and not public.has_permission('payouts.review') then
    raise exception 'FORBIDDEN: Owner or Manager access is required for Creator Affiliate management.';
  end if;
  if char_length(v_reason) < 4 then
    raise exception 'REASON_REQUIRED: Add a short reason (4+ characters). It is saved in the audit log.';
  end if;
  if v_status not in ('active', 'paused') then
    raise exception 'INVALID_STATUS: Status must be active or paused.';
  end if;
  select * into v_partner from public.creator_partners where user_id = p_user_id for update;
  if not found then
    raise exception 'CREATOR_NOT_FOUND: Creator Partner not found.';
  end if;
  if v_partner.status = v_status then
    raise exception 'NO_CHANGE: @% is already %.', v_partner.username, v_status;
  end if;
  v_actor := public._creator_actor(v_actor_id);
  v_actor_name := coalesce(v_actor ->> 'name', 'Staff');
  v_actor_role := coalesce(nullif(v_actor ->> 'role', 'player')::public.app_role, 'owner'::public.app_role);

  update public.creator_partners
  set status = v_status, updated_at = v_now
  where user_id = p_user_id
  returning * into v_partner;

  perform public._creator_audit(
    v_actor_id, v_actor_name, v_actor_role,
    'creator.partner.status', 'creator_partners', p_user_id::text,
    'Set Creator Partner @' || v_partner.username || ' (' || v_partner.code || ') to ' || v_status || '.',
    v_reason,
    jsonb_build_object('status', case when v_status = 'active' then 'paused' else 'active' end, 'code', v_partner.code),
    jsonb_build_object('status', v_status, 'code', v_partner.code, 'changed_by', v_actor_name, 'changed_at', v_now)
  );

  return jsonb_build_object('ok', true, 'partner', public._creator_partner_json(p_user_id));
end;
$$;

revoke all on function public.staff_list_creator_affiliates() from public, anon;
revoke all on function public.staff_review_creator_application(uuid, text, text, text) from public, anon;
revoke all on function public.staff_upsert_creator_partner(uuid, text, text, boolean) from public, anon;
revoke all on function public.staff_set_creator_partner_status(uuid, text, text) from public, anon;
grant execute on function public.staff_list_creator_affiliates() to authenticated, service_role;
grant execute on function public.staff_review_creator_application(uuid, text, text, text) to authenticated, service_role;
grant execute on function public.staff_upsert_creator_partner(uuid, text, text, boolean) to authenticated, service_role;
grant execute on function public.staff_set_creator_partner_status(uuid, text, text) to authenticated, service_role;
