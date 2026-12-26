-- ============================================================================
-- VANTA Skill Arena — 0019 Launch Readiness Features
-- PostgreSQL 15+ / Supabase. Run after 20261225000018.
--
-- 1) Owner-only emergency circuit breakers on platform_settings with immutable
--    staff_audit_logs entries and server-side enforcement triggers:
--      * pause_entries      -> blocks new paid H2H + Tournament entries
--                              (free and fully Play-Credit-covered entries stay open;
--                              in-progress matches keep finishing and settling)
--      * pause_deposits     -> blocks new cash deposit ledger holds
--      * pause_withdrawals  -> locks withdrawal Approve / Mark Paid transitions
-- 2) Public "Verified by VANTA AI" Win Receipt RPC:
--      * cash H2H or Tournament winner only, final COMPLETED settlement
--      * 10-minute grace window closed, no open/voided/overturned dispute
--      * returns public-safe fields only + active creator code (winner or referrer)
-- 3) 4-Step Launch Checklist persistence on profiles.
--
-- Existing VIP rules, H2H Format Builder rules, 10% platform fee, Mode A/B team
-- payouts and RBAC permissions are NOT changed.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Platform Settings emergency columns + audit-bypass guard
-- ----------------------------------------------------------------------------
alter table public.platform_settings
  add column if not exists pause_entries boolean not null default false,
  add column if not exists pause_deposits boolean not null default false,
  add column if not exists pause_withdrawals boolean not null default false,
  add column if not exists emergency_message text not null default '',
  add column if not exists emergency_updated_at timestamptz,
  add column if not exists emergency_updated_by uuid references public.profiles (id) on delete set null;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'platform_settings_emergency_message_len'
  ) then
    alter table public.platform_settings
      add constraint platform_settings_emergency_message_len
      check (char_length(emergency_message) <= 280);
  end if;
end $$;

create or replace function public._emergency_controls_json(p_row public.platform_settings)
returns jsonb
language sql
stable
as $$
  select jsonb_build_object(
    'pauseEntries', coalesce(p_row.pause_entries, false),
    'pauseDeposits', coalesce(p_row.pause_deposits, false),
    'pauseWithdrawals', coalesce(p_row.pause_withdrawals, false),
    'message', coalesce(p_row.emergency_message, ''),
    'updatedAt', case when p_row.emergency_updated_at is null then null
      else (extract(epoch from p_row.emergency_updated_at) * 1000)::bigint end,
    'updatedBy', (
      select coalesce(nullif(btrim(p.display_name), ''), p.username) || ' (Owner)'
      from public.profiles p
      where p.id = p_row.emergency_updated_by
    )
  );
$$;

-- Public read: any player or staff view can see active emergency breakers.
create or replace function public.get_emergency_controls()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_row public.platform_settings;
begin
  select * into v_row from public.platform_settings where id = true;
  if not found then
    return jsonb_build_object(
      'pauseEntries', false,
      'pauseDeposits', false,
      'pauseWithdrawals', false,
      'message', '',
      'updatedAt', null,
      'updatedBy', null
    );
  end if;
  return public._emergency_controls_json(v_row);
end;
$$;

revoke all on function public.get_emergency_controls() from public;
grant execute on function public.get_emergency_controls() to anon, authenticated;

-- Direct REST/table edits to emergency fields are rejected: all changes must go
-- through the Owner-only audited RPCs below.
create or replace function public.platform_settings_emergency_guard()
returns trigger
language plpgsql
as $$
begin
  if (
    new.pause_entries is distinct from old.pause_entries
    or new.pause_deposits is distinct from old.pause_deposits
    or new.pause_withdrawals is distinct from old.pause_withdrawals
    or new.emergency_message is distinct from old.emergency_message
  ) and coalesce(current_setting('vanta.emergency_rpc', true), '') <> 'on' then
    raise exception 'EMERGENCY_RPC_REQUIRED: Emergency circuit breakers can only be changed through the Owner-only audited RPCs.';
  end if;
  return new;
end;
$$;

drop trigger if exists platform_settings_emergency_guard on public.platform_settings;
create trigger platform_settings_emergency_guard
  before update on public.platform_settings
  for each row execute function public.platform_settings_emergency_guard();

-- Owner-only toggle: one independent breaker ON/OFF, reason required, immutable audit row.
create or replace function public.owner_set_emergency_switch(
  p_key text,
  p_on boolean,
  p_message text default null,
  p_reason text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_actor public.profiles;
  v_actor_name text;
  v_before public.platform_settings;
  v_after public.platform_settings;
  v_raw_key text := lower(btrim(coalesce(p_key, '')));
  v_key text;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_msg text;
  v_label text;
  v_now timestamptz := now();
  v_was boolean;
  v_changed boolean := false;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED: Sign in as the platform Owner to change emergency circuit breakers.';
  end if;
  select * into v_actor from public.profiles where id = v_uid;
  if not found
     or v_actor.role <> 'owner'::public.app_role
     or v_actor.staff_status <> 'active'::public.staff_status then
    raise exception 'FORBIDDEN: Owner access required. Only the active platform Owner can change emergency circuit breakers.';
  end if;
  if v_raw_key = 'pauseentries' then v_key := 'pauseEntries';
  elsif v_raw_key = 'pausedeposits' then v_key := 'pauseDeposits';
  elsif v_raw_key = 'pausewithdrawals' then v_key := 'pauseWithdrawals';
  else
    raise exception 'INVALID_BREAKER: Unknown emergency circuit breaker.';
  end if;
  if p_on is null then
    raise exception 'INVALID_SWITCH: Choose ON or OFF.';
  end if;
  if char_length(v_reason) < 4 then
    raise exception 'REASON_REQUIRED: Add a reason (at least 4 characters). It is written to the immutable Audit Log.';
  end if;
  -- Null keeps the existing shared status message; an empty string clears it.
  v_msg := case when p_message is null then null else btrim(p_message) end;
  if char_length(coalesce(v_msg, '')) > 280 then
    raise exception 'MESSAGE_TOO_LONG: Emergency status message must be 280 characters or fewer.';
  end if;

  select * into v_before from public.platform_settings where id = true for update;
  if not found then
    raise exception 'SETTINGS_NOT_FOUND: Platform settings row is missing.';
  end if;

  if v_key = 'pauseEntries' then v_was := coalesce(v_before.pause_entries, false);
  elsif v_key = 'pauseDeposits' then v_was := coalesce(v_before.pause_deposits, false);
  else v_was := coalesce(v_before.pause_withdrawals, false);
  end if;
  v_changed := (v_was is distinct from p_on);
  if not v_changed
     and (v_msg is null or coalesce(v_before.emergency_message, '') is not distinct from v_msg) then
    raise exception 'NO_CHANGE: This breaker is already % with the same status message.', case when p_on then 'ON' else 'OFF' end;
  end if;

  v_label := case v_key
    when 'pauseEntries' then 'Pause New Cash Match & Tournament Entries'
    when 'pauseDeposits' then 'Pause Cash Deposits'
    else 'Pause Withdrawal Releases'
  end;
  v_actor_name := coalesce(nullif(btrim(v_actor.display_name), ''), v_actor.username, 'Owner');

  perform set_config('vanta.emergency_rpc', 'on', true);
  update public.platform_settings
  set pause_entries = case when v_key = 'pauseEntries' then p_on else pause_entries end,
      pause_deposits = case when v_key = 'pauseDeposits' then p_on else pause_deposits end,
      pause_withdrawals = case when v_key = 'pauseWithdrawals' then p_on else pause_withdrawals end,
      emergency_message = coalesce(v_msg, emergency_message),
      emergency_updated_at = v_now,
      emergency_updated_by = v_uid
  where id = true
  returning * into v_after;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    v_uid,
    v_actor_name,
    'owner'::public.app_role,
    'platform.circuit_breaker',
    'platform_settings',
    v_key,
    'Emergency circuit breaker ' || case when p_on then 'ON' else 'OFF' end || ' — ' || v_label
      || case when coalesce(v_after.emergency_message, '') <> ''
              then '. Status message: "' || v_after.emergency_message || '"' else '' end || '.',
    v_reason,
    jsonb_build_object(
      'key', v_key, 'on', v_was,
      'pauseEntries', coalesce(v_before.pause_entries, false),
      'pauseDeposits', coalesce(v_before.pause_deposits, false),
      'pauseWithdrawals', coalesce(v_before.pause_withdrawals, false),
      'message', coalesce(v_before.emergency_message, '')
    ),
    jsonb_build_object(
      'key', v_key, 'on', p_on,
      'pauseEntries', coalesce(v_after.pause_entries, false),
      'pauseDeposits', coalesce(v_after.pause_deposits, false),
      'pauseWithdrawals', coalesce(v_after.pause_withdrawals, false),
      'message', coalesce(v_after.emergency_message, ''),
      'actor', v_actor_name, 'actorRole', 'owner', 'changedAt', v_now
    )
  );

  return public._emergency_controls_json(v_after);
end;
$$;

revoke all on function public.owner_set_emergency_switch(text, boolean, text, text) from public, anon;
grant execute on function public.owner_set_emergency_switch(text, boolean, text, text) to authenticated;

-- Owner-only custom emergency status message, also audit logged.
create or replace function public.owner_set_emergency_message(
  p_message text,
  p_reason text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_actor public.profiles;
  v_actor_name text;
  v_before public.platform_settings;
  v_after public.platform_settings;
  v_msg text := btrim(coalesce(p_message, ''));
  v_reason text := btrim(coalesce(p_reason, ''));
  v_now timestamptz := now();
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED: Sign in as the platform Owner to change the emergency status message.';
  end if;
  select * into v_actor from public.profiles where id = v_uid;
  if not found
     or v_actor.role <> 'owner'::public.app_role
     or v_actor.staff_status <> 'active'::public.staff_status then
    raise exception 'FORBIDDEN: Owner access required. Only the active platform Owner can change the emergency status message.';
  end if;
  if char_length(v_reason) < 4 then
    raise exception 'REASON_REQUIRED: Add a reason (at least 4 characters). It is written to the immutable Audit Log.';
  end if;
  if char_length(v_msg) > 280 then
    raise exception 'MESSAGE_TOO_LONG: Emergency status message must be 280 characters or fewer.';
  end if;

  select * into v_before from public.platform_settings where id = true for update;
  if not found then
    raise exception 'SETTINGS_NOT_FOUND: Platform settings row is missing.';
  end if;
  if coalesce(v_before.emergency_message, '') is not distinct from v_msg then
    raise exception 'NO_CHANGE: The emergency status message is unchanged.';
  end if;

  v_actor_name := coalesce(nullif(btrim(v_actor.display_name), ''), v_actor.username, 'Owner');
  perform set_config('vanta.emergency_rpc', 'on', true);
  update public.platform_settings
  set emergency_message = v_msg,
      emergency_updated_at = v_now,
      emergency_updated_by = v_uid
  where id = true
  returning * into v_after;

  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    v_uid,
    v_actor_name,
    'owner'::public.app_role,
    'platform.circuit_message',
    'platform_settings',
    'emergency_message',
    case when v_msg <> ''
      then 'Updated emergency circuit breaker status message: "' || v_msg || '".'
      else 'Cleared the emergency circuit breaker custom status message (default notices apply).' end,
    v_reason,
    jsonb_build_object('message', coalesce(v_before.emergency_message, '')),
    jsonb_build_object('message', v_msg, 'actor', v_actor_name, 'actorRole', 'owner', 'changedAt', v_now)
  );

  return public._emergency_controls_json(v_after);
end;
$$;

revoke all on function public.owner_set_emergency_message(text, text) from public, anon;
grant execute on function public.owner_set_emergency_message(text, text) to authenticated;

-- ----------------------------------------------------------------------------
-- 2) Server-side breaker enforcement (all RPC + trusted-client paths)
-- ----------------------------------------------------------------------------

-- Entries: block new paid H2H matches unless the payer's Play Credits fully cover
-- the entry (free entries never reach this table). Existing matches are untouched.
create or replace function public.enforce_emergency_entries_matches()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_settings public.platform_settings;
  v_payer uuid;
  v_credits numeric := 0;
begin
  select * into v_settings from public.platform_settings where id = true;
  if not found or coalesce(v_settings.pause_entries, false) is not true then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if coalesce(new.entry_fee, 0) <= 0 then
      return new;
    end if;
    v_payer := coalesce(new.player_a, new.player_b, auth.uid());
  elsif tg_op = 'UPDATE' then
    if not (old.player_b is null and new.player_b is not null) then
      return new;
    end if;
    if coalesce(new.entry_fee, 0) <= 0 then
      return new;
    end if;
    v_payer := new.player_b;
  else
    return new;
  end if;

  select coalesce(play_credits_balance, 0) into v_credits
  from public.wallets where user_id = v_payer;
  if coalesce(v_credits, 0) >= new.entry_fee then
    return new;
  end if;

  raise exception 'ENTRIES_PAUSED: %',
    coalesce(nullif(btrim(v_settings.emergency_message), ''),
      'New paid H2H and Tournament entries are paused for maintenance. Active matches finish normally, and free or Play-Credit lobbies remain open.');
end;
$$;

drop trigger if exists matches_emergency_entries_guard on public.matches;
create trigger matches_emergency_entries_guard
  before insert or update on public.matches
  for each row execute function public.enforce_emergency_entries_matches();

-- Tournament entries: block new paid entries/invites unless the payer's Play
-- Credits fully cover their share. A pending 2v2 split invite can still lock
-- ONLY when the accepting teammate's Play Credits cover their share.
create or replace function public.enforce_emergency_entries_tournaments()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_settings public.platform_settings;
  v_due numeric;
  v_credits numeric := 0;
  v_payer uuid;
begin
  select * into v_settings from public.platform_settings where id = true;
  if not found or coalesce(v_settings.pause_entries, false) is not true then
    return new;
  end if;

  if tg_op = 'UPDATE' then
    -- Only a pending invite transitioning to locked can lock new money.
    if not (old.status = 'pending_partner' and new.status = 'locked') then
      return new;
    end if;
    -- Already-paid (captain covers) invites lock no new cash from the teammate.
    if coalesce(old.teammate_paid, false) is true then
      return new;
    end if;
    if new.payment_mode <> 'split' or coalesce(new.team_entry_fee, 0) <= 0 then
      return new;
    end if;
    v_due := round(new.team_entry_fee / 2.0, 2);
    v_payer := new.teammate_id;
    if v_payer is null then
      return new;
    end if;
  else
    if coalesce(new.team_entry_fee, 0) <= 0 then
      return new;
    end if;
    v_due := case
      when new.bracket_mode = '2v2' and new.payment_mode = 'split' then round(new.team_entry_fee / 2.0, 2)
      else new.team_entry_fee
    end;
    v_payer := new.captain_id;
  end if;

  select coalesce(play_credits_balance, 0) into v_credits
  from public.wallets where user_id = v_payer;
  if coalesce(v_credits, 0) >= v_due then
    return new;
  end if;

  raise exception 'ENTRIES_PAUSED: %',
    coalesce(nullif(btrim(v_settings.emergency_message), ''),
      'New paid H2H and Tournament entries are paused for maintenance. Active matches finish normally, and free or Play-Credit lobbies remain open.');
end;
$$;

drop trigger if exists tournament_entries_emergency_guard on public.tournament_entries_base;
create trigger tournament_entries_emergency_guard
  before insert or update on public.tournament_entries_base
  for each row execute function public.enforce_emergency_entries_tournaments();

-- Deposits: block new deposit ledger holds (ACH and card) while paused.
create or replace function public.enforce_emergency_deposits()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_settings public.platform_settings;
begin
  if new.type not in ('deposit_card', 'deposit_gocardless') then
    return new;
  end if;
  select * into v_settings from public.platform_settings where id = true;
  if found and coalesce(v_settings.pause_deposits, false) is true then
    raise exception 'DEPOSITS_PAUSED: %',
      coalesce(nullif(btrim(v_settings.emergency_message), ''),
        'Cash deposits are temporarily paused for maintenance. Your balance and existing pending deposits are not changed.');
  end if;
  return new;
end;
$$;

drop trigger if exists ledger_transactions_emergency_deposits_guard on public.ledger_transactions;
create trigger ledger_transactions_emergency_deposits_guard
  before insert on public.ledger_transactions
  for each row execute function public.enforce_emergency_deposits();

-- Withdrawals: lock Approve / Mark Paid release transitions while paused.
-- Players may still submit requests; rejects and internal escalations stay open.
create or replace function public.enforce_emergency_withdrawals()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_settings public.platform_settings;
begin
  if new.status in ('approved', 'paid') and new.status is distinct from old.status then
    select * into v_settings from public.platform_settings where id = true;
    if found and coalesce(v_settings.pause_withdrawals, false) is true then
      raise exception 'WITHDRAWAL_RELEASES_PAUSED: %',
        coalesce(nullif(btrim(v_settings.emergency_message), ''),
          'Withdrawal releases are temporarily paused for maintenance. Approved payouts will release when the pause is lifted.');
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists withdrawals_emergency_guard on public.withdrawals;
create trigger withdrawals_emergency_guard
  before update on public.withdrawals
  for each row execute function public.enforce_emergency_withdrawals();

-- ----------------------------------------------------------------------------
-- 3) Launch Checklist persistence on profiles
-- ----------------------------------------------------------------------------
alter table public.profiles
  add column if not exists launch_stream_test_passed_at timestamptz,
  add column if not exists launch_checklist_dismissed_at timestamptz;

create or replace function public.mark_my_stream_check_passed(p_label text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_passed timestamptz;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED: Sign in to save your stream check.';
  end if;
  update public.profiles
  set launch_stream_test_passed_at = coalesce(launch_stream_test_passed_at, now())
  where id = v_uid
  returning launch_stream_test_passed_at into v_passed;
  if not found then
    raise exception 'PROFILE_NOT_FOUND: Your profile could not be loaded.';
  end if;
  return jsonb_build_object('ok', true, 'stream_test_passed_at', v_passed);
end;
$$;

revoke all on function public.mark_my_stream_check_passed(text) from public, anon;
grant execute on function public.mark_my_stream_check_passed(text) to authenticated;

create or replace function public.dismiss_my_launch_checklist()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_dismissed timestamptz;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED: Sign in to dismiss the Launch Checklist.';
  end if;
  update public.profiles
  set launch_checklist_dismissed_at = coalesce(launch_checklist_dismissed_at, now())
  where id = v_uid
  returning launch_checklist_dismissed_at into v_dismissed;
  if not found then
    raise exception 'PROFILE_NOT_FOUND: Your profile could not be loaded.';
  end if;
  return jsonb_build_object('ok', true, 'dismissed_at', v_dismissed);
end;
$$;

revoke all on function public.dismiss_my_launch_checklist() from public, anon;
grant execute on function public.dismiss_my_launch_checklist() to authenticated;

-- ----------------------------------------------------------------------------
-- 4) Public "Verified by VANTA AI" Win Receipt RPC
-- ----------------------------------------------------------------------------

create or replace function public._win_receipt_creator_code(p_user uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select p.code from public.creator_partners p
      where p.user_id = p_user and p.status = 'active' limit 1),
    (select p.code from public.creator_referrals r
      join public.creator_partners p on p.user_id = r.creator_user_id and p.status = 'active'
      where r.referred_user_id = p_user limit 1)
  );
$$;

create or replace function public._win_receipt_gamertag(p_user uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(nullif(btrim(p.in_game_gamertag), ''), p.username, 'VANTA Champion')
  from public.profiles p where p.id = p_user;
$$;

create or replace function public._win_receipt_h2h_blocked(p_match uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    exists (
      select 1 from public.dispute_cases c
      where c.h2h_match_id = p_match
        and (c.status in ('open', 'under_review', 'escalated')
          or c.status = 'voided'
          or c.resolution in ('void', 'overturned'))
    )
    or exists (
      select 1 from public.disputes d
      where d.match_id = p_match
        and (d.status in ('open', 'escalated')
          or d.status = 'voided'
          or d.resolution = 'void_refund')
    );
$$;

create or replace function public._win_receipt_tournament_blocked(p_tid text, p_tmid text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    exists (
      select 1 from public.dispute_cases c
      where c.tournament_id = p_tid and c.tournament_match_id = p_tmid
        and (c.status in ('open', 'under_review', 'escalated')
          or c.status = 'voided'
          or c.resolution in ('void', 'overturned'))
    )
    or exists (
      select 1 from public.disputes d
      where d.tournament_id = p_tid
        and (p_tmid is null or d.bracket_match_id is null or d.bracket_match_id = p_tmid)
        and (d.status in ('open', 'escalated')
          or d.status = 'voided'
          or d.resolution = 'void_refund')
    );
$$;

create or replace function public._win_receipt_for_h2h(p_match uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  m public.matches;
  s public.match_settlements;
  v_has_settlement boolean := false;
  v_winner uuid;
  v_ws numeric;
  v_ls numeric;
  v_conf numeric := 0.986;
  v_label text := 'Score';
  v_settled timestamptz;
  v_payout numeric := 0;
  v_gamertag text;
  v_game text;
  v_code text;
begin
  select * into m from public.matches where id = p_match;
  if not found then return null; end if;
  if m.status not in ('completed'::public.match_status) then return null; end if;
  if coalesce(m.entry_fee, 0) <= 0 then return null; end if;
  if public._win_receipt_h2h_blocked(m.id) then return null; end if;

  select * into s from public.match_settlements
  where h2h_match_id = m.id
  order by case when status = 'COMPLETED' then 0 else 1 end,
    coalesce(finalized_at, updated_at, created_at) desc
  limit 1;
  v_has_settlement := found;

  if v_has_settlement then
    if s.status <> 'COMPLETED' then return null; end if;
    if coalesce(s.resolution_rule, '') not in (
      'THREE_WAY_MATCH', 'TWO_OF_THREE_AI', 'TIMEOUT_ONE_SUBMITTER', 'TIMEOUT_AI_ONLY', 'STAFF'
    ) then
      return null;
    end if;
    v_settled := coalesce(s.finalized_at, s.updated_at, s.created_at);
    if v_settled is null or v_settled > now() - interval '10 minutes' then return null; end if;

    if s.winner_slot = 'player1' then
      v_winner := coalesce(s.player_1_id, m.player_a);
      v_ws := coalesce(s.ai_1_primary, m.player_a_score);
      v_ls := coalesce(s.ai_2_primary, m.player_b_score);
    elsif s.winner_slot = 'player2' then
      v_winner := coalesce(s.player_2_id, m.player_b);
      v_ws := coalesce(s.ai_2_primary, m.player_b_score);
      v_ls := coalesce(s.ai_1_primary, m.player_a_score);
    elsif s.team_winner_id is not null then
      v_winner := s.team_winner_id;
      v_ws := m.player_a_score;
      v_ls := m.player_b_score;
    else
      return null;
    end if;
    if v_winner is null then return null; end if;
    if m.winner_id is not null and m.winner_id <> v_winner then return null; end if;
    v_conf := coalesce(s.ai_confidence, 0.986);
    v_label := coalesce(nullif(btrim(s.primary_label), ''), 'Score');
  else
    -- Legacy H2H matches without a match_settlements row.
    if m.status <> 'completed'::public.match_status or m.winner_id is null then return null; end if;
    if m.completed_at is null or m.completed_at > now() - interval '10 minutes' then return null; end if;
    v_settled := m.completed_at;
    v_winner := m.winner_id;
    if v_winner = m.player_a then
      v_ws := m.player_a_score;
      v_ls := m.player_b_score;
    else
      v_ws := m.player_b_score;
      v_ls := m.player_a_score;
    end if;
    v_conf := 0.986;
    v_label := 'Score';
  end if;

  select coalesce(sum(lt.amount), 0) into v_payout
  from public.ledger_transactions lt
  where lt.user_id = v_winner
    and lt.type = 'prize_payout'::public.ledger_type
    and lt.status = 'posted'
    and (
      lt.metadata ->> 'match_id' = m.id::text
      or lt.reference = 'h2h-payout:' || m.id::text
      or lt.reference like 'h2h-payout:' || m.id::text || ':%'
    );
  if coalesce(v_payout, 0) <= 0 then return null; end if;

  v_gamertag := coalesce(public._win_receipt_gamertag(v_winner), 'VANTA Champion');
  select coalesce(nullif(btrim(g.name), ''), m.game_id, 'VANTA Match') into v_game
  from public.games_config g where g.id = m.game_id;
  if v_game is null then v_game := coalesce(m.game_id, 'VANTA Match'); end if;
  v_code := public._win_receipt_creator_code(v_winner);

  return jsonb_build_object(
    'receipt_key', m.id::text,
    'match_id', m.id::text,
    'match_type', 'H2H',
    'game_title', v_game,
    'format_label', coalesce(nullif(btrim(m.format_name), ''), 'Head-to-Head'),
    'score_label', v_label,
    'winner_gamertag', v_gamertag,
    'winner_score', v_ws,
    'loser_score', v_ls,
    'net_payout', round(v_payout, 2),
    'settled_at', v_settled,
    'ai_confidence', v_conf,
    'creator_code', v_code
  );
end;
$$;

create or replace function public._win_receipt_for_tournament(
  p_tid text default null,
  p_tmid text default null,
  p_settlement_id uuid default null,
  p_scope_key text default null
) returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  s public.match_settlements;
  t public.tournaments;
  v_tid text := p_tid;
  v_tmid text := p_tmid;
  v_winner uuid;
  v_ws numeric;
  v_ls numeric;
  v_conf numeric := 0.986;
  v_label text := 'Final Score';
  v_settled timestamptz;
  v_payout numeric := 0;
  v_gamertag text;
  v_game text;
  v_code text;
  v_bracket jsonb;
begin
  if p_settlement_id is not null then
    select * into s from public.match_settlements
    where id = p_settlement_id and match_type = 'TOURNAMENT' limit 1;
  elsif p_scope_key is not null then
    select * into s from public.match_settlements
    where match_type = 'TOURNAMENT' and scope_key = p_scope_key limit 1;
  else
    select * into s from public.match_settlements
    where match_type = 'TOURNAMENT' and tournament_id = v_tid and tournament_match_id = v_tmid
    order by coalesce(finalized_at, updated_at, created_at) desc limit 1;
  end if;
  if not found then return null; end if;

  v_tid := s.tournament_id;
  v_tmid := s.tournament_match_id;
  if s.status <> 'COMPLETED' then return null; end if;
  if coalesce(s.resolution_rule, '') not in (
    'THREE_WAY_MATCH', 'TWO_OF_THREE_AI', 'TIMEOUT_ONE_SUBMITTER', 'TIMEOUT_AI_ONLY', 'STAFF'
  ) then
    return null;
  end if;
  v_settled := coalesce(s.finalized_at, s.updated_at, s.created_at);
  if v_settled is null or v_settled > now() - interval '10 minutes' then return null; end if;
  if public._win_receipt_tournament_blocked(v_tid, v_tmid) then return null; end if;

  select * into t from public.tournaments where id = v_tid;
  if not found then return null; end if;
  if coalesce(t.entry_fee, 0) <= 0 then return null; end if;

  v_bracket := null;
  select b into v_bracket from jsonb_array_elements(coalesce(t.bracket, '[]'::jsonb)) b
  where b ->> 'id' = v_tmid limit 1;

  if s.winner_slot = 'player1' then
    v_winner := coalesce(s.player_1_id, s.team_winner_id);
    v_ws := coalesce(s.ai_1_primary, (v_bracket ->> 'playerAScore')::numeric);
    v_ls := coalesce(s.ai_2_primary, (v_bracket ->> 'playerBScore')::numeric);
  elsif s.winner_slot = 'player2' then
    v_winner := coalesce(s.player_2_id, s.team_winner_id);
    v_ws := coalesce(s.ai_2_primary, (v_bracket ->> 'playerBScore')::numeric);
    v_ls := coalesce(s.ai_1_primary, (v_bracket ->> 'playerAScore')::numeric);
  elsif s.team_winner_id is not null then
    v_winner := s.team_winner_id;
    v_ws := coalesce((v_bracket ->> 'playerAScore')::numeric, s.ai_1_primary);
    v_ls := coalesce((v_bracket ->> 'playerBScore')::numeric, s.ai_2_primary);
  else
    return null;
  end if;
  if v_winner is null then return null; end if;

  select coalesce(sum(lt.amount), 0) into v_payout
  from public.ledger_transactions lt
  where lt.user_id = v_winner
    and lt.type = 'prize_payout'::public.ledger_type
    and lt.status = 'posted'
    and lt.metadata ->> 'tournament_id' = v_tid;
  if coalesce(v_payout, 0) <= 0 then return null; end if;

  v_gamertag := coalesce(public._win_receipt_gamertag(v_winner), 'VANTA Champion');
  select coalesce(nullif(btrim(g.name), ''), t.game_id, 'VANTA Match') into v_game
  from public.games_config g where g.id = t.game_id;
  if v_game is null then v_game := coalesce(t.game_id, 'VANTA Match'); end if;
  v_conf := coalesce(s.ai_confidence, 0.986);
  v_label := coalesce(nullif(btrim(s.primary_label), ''), 'Final Score');
  v_code := public._win_receipt_creator_code(v_winner);

  return jsonb_build_object(
    'receipt_key', 'tour:' || v_tid || ':' || v_tmid,
    'match_id', v_tmid,
    'match_type', 'TOURNAMENT',
    'game_title', v_game,
    'format_label', coalesce(nullif(btrim(t.title), ''), 'Bracket Tournament'),
    'score_label', v_label,
    'winner_gamertag', v_gamertag,
    'winner_score', v_ws,
    'loser_score', v_ls,
    'net_payout', round(v_payout, 2),
    'settled_at', v_settled,
    'ai_confidence', v_conf,
    'creator_code', v_code
  );
end;
$$;

-- Public receipt entry point. Accepts:
--   * H2H match UUID
--   * Tournament key "tour:<tournament_id>:<tournament_match_id>" or scope_key
--   * match_settlements UUID
-- Returns jsonb public-safe fields, or null when in grace / disputed / overturned / not cash.
create or replace function public.get_public_win_receipt(p_match_key text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_key text := btrim(coalesce(p_match_key, ''));
  v_parts text[];
  v_uuid uuid;
  v_result jsonb;
begin
  if v_key = '' then return null; end if;

  if v_key like 'tour:%' then
    v_parts := regexp_match(v_key, '^tour:([^:]+):(.+)$');
    if v_parts is not null then
      return public._win_receipt_for_tournament(v_parts[1], v_parts[2], null, null);
    end if;
    return public._win_receipt_for_tournament(null, null, null, v_key);
  end if;

  if v_key ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    v_uuid := v_key::uuid;
    v_result := public._win_receipt_for_h2h(v_uuid);
    if v_result is not null then return v_result; end if;
    v_result := public._win_receipt_for_tournament(null, null, v_uuid, null);
    if v_result is not null then return v_result; end if;
  end if;

  return public._win_receipt_for_tournament(null, null, null, v_key);
end;
$$;

revoke all on function public.get_public_win_receipt(text) from public;
grant execute on function public.get_public_win_receipt(text) to anon, authenticated;
