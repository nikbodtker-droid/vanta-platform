-- ============================================================================
-- VANTA Skill Arena — 0017 Creator referral claim + 2% match-end commission engine
-- Run after 20261225000016.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Claim a creator referral (permanent creator_user_id binding)
-- ----------------------------------------------------------------------------
create or replace function public.claim_creator_referral(
  p_code text,
  p_signup_ip inet default null,
  p_device_hash text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_partner public.creator_partners;
  v_existing public.creator_referrals;
  v_row public.creator_referrals;
  v_username text;
  v_device text := nullif(left(btrim(coalesce(p_device_hash, '')), 128), '');
  v_ip_flag boolean := false;
  v_device_flag boolean := false;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  v_partner := public._creator_resolve_code(p_code);
  if v_partner.user_id is null then
    raise exception 'CREATOR_CODE_NOT_FOUND: No Creator Partner uses that code or redirect.';
  end if;
  if v_partner.user_id = v_uid then
    raise exception 'SELF_REFERRAL_BLOCKED: You cannot claim your own creator code.';
  end if;
  if v_partner.status <> 'active' then
    raise exception 'CREATOR_PAUSED: This creator code is paused. New referrals cannot be claimed until it is reactivated.';
  end if;

  select * into v_existing from public.creator_referrals where referred_user_id = v_uid;
  if found then
    return jsonb_build_object(
      'ok', true, 'idempotent', true, 'resolved_code', v_partner.code,
      'referral', to_jsonb(v_existing)
    );
  end if;

  v_ip_flag := p_signup_ip is not null and (
    (v_partner.signup_ip is not null and v_partner.signup_ip = p_signup_ip)
    or exists (
      select 1 from public.creator_referrals r
      where r.creator_user_id = v_partner.user_id and r.signup_ip = p_signup_ip
    )
    or exists (
      select 1 from public.referrals sr
      where sr.referrer_id = v_partner.user_id and sr.signup_ip = p_signup_ip
    )
  );
  v_device_flag := v_device is not null and (
    (v_partner.signup_device_hash is not null and v_partner.signup_device_hash = v_device)
    or exists (
      select 1 from public.creator_referrals r
      where r.creator_user_id = v_partner.user_id and r.device_fingerprint = v_device
    )
    or exists (
      select 1 from public.referrals sr
      where sr.referrer_id = v_partner.user_id and sr.signup_device_hash = v_device
    )
  );

  select username into v_username from public.profiles where id = v_uid;
  if v_username is null then raise exception 'PROFILE_NOT_FOUND'; end if;

  insert into public.creator_referrals (
    creator_user_id, referred_user_id, username, code_at_signup,
    signup_ip, device_fingerprint, ip_flagged, device_flagged, self_referral_flagged
  ) values (
    v_partner.user_id, v_uid, v_username, v_partner.code,
    p_signup_ip, v_device, v_ip_flag, v_device_flag, false
  ) returning * into v_row;

  return jsonb_build_object(
    'ok', true,
    'redirected', upper(v_partner.code) <> upper(btrim(coalesce(p_code, ''))),
    'resolved_code', v_partner.code,
    'referral', to_jsonb(v_row)
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 2) Pay a flat 2% cash commission (0x play-through) into Available Cash.
--    Internal / service_role only. Idempotent per referred player + source + event.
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
      v_base, 2.0, 0, 'available_cash', 0, 'blocked', v_reason, p_event_key, v_now
    ) on conflict (referred_user_id, source, event_key) do nothing;
    return 0;
  end if;

  -- Flat 2% of the referred player's paid entry. Never below zero.
  v_amount := round(v_base * 2.0 / 100.0, 2);
  if v_amount <= 0 then return 0; end if;

  v_ref_key := 'creator-commission:' || p_source || ':' || p_event_key || ':' || p_referred_user::text;
  insert into public.ledger_transactions (
    user_id, type, amount, status, reference, title, detail, metadata, posted_at
  ) values (
    v_partner.user_id, 'affiliate_commission', v_amount, 'posted', v_ref_key,
    'Creator 2% Match Commission • 0x Play-Through',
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
      'commission_pct', 2.0,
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
    -- A ledger row for this event already exists: never double-credit.
    return 0;
  end if;

  insert into public.creator_commissions (
    creator_user_id, creator_code_at_settlement, referred_user_id, referred_username,
    source, game, match_id, tournament_id, reference, base_amount, commission_pct,
    amount, bucket, play_through, status, reason, event_key, ledger_transaction_id, created_at
  ) values (
    v_partner.user_id, v_partner.code, v_ref.referred_user_id, v_ref.username,
    p_source, v_game, v_match_id, v_tournament_id, coalesce(p_reference, p_event_key),
    v_base, 2.0, v_amount, 'available_cash', 0, 'credited', null, p_event_key, v_ledger_id, v_now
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
-- 3) H2H settlement hook: only status = completed (valid winner). Cancelled,
--    expired, voided and refunded lobbies never call this.
-- ----------------------------------------------------------------------------
create or replace function public.settle_match_creator_commissions(p_match_id uuid)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match public.matches;
  v_game text := 'VANTA Match';
  v_display text;
  v_overturned boolean := false;
  v_team_size integer := 1;
  v_stake numeric := 0;
  v_total numeric := 0;
  v_rec record;
begin
  select * into v_match from public.matches where id = p_match_id;
  if not found then return 0; end if;
  if v_match.status::text <> 'completed' then return 0; end if;
  if coalesce(v_match.entry_fee, 0) <= 0 then return 0; end if;

  select coalesce(g.name, 'VANTA Match') into v_game
  from public.games_config g where g.id = v_match.game_id;
  v_display := coalesce(nullif(btrim(coalesce(v_match.room_code, '')), ''), v_match.id::text);

  -- Overturned / cheater-forfeited matches never pay: record a blocked $0 row.
  v_overturned :=
    exists (
      select 1 from public.disputes d
      where d.match_id = p_match_id
        and (
          d.resolution::text = 'void_refund'
          or lower(coalesce(d.resolution_note, '')) ~ '(cheat|forfeit|overturn|fraud)'
        )
    )
    or exists (
      select 1 from public.dispute_cases dc
      where dc.h2h_match_id = p_match_id
        and (
          coalesce(dc.resolution, '') in ('void', 'overturned')
          or lower(coalesce(dc.resolution_note, '')) ~ '(cheat|forfeit|overturn|fraud)'
        )
    )
    or lower(coalesce(v_match.admin_notes, '')) ~ '(cheat|forfeit|overturn|fraud)';

  if exists (select 1 from public.match_team_members where match_id = p_match_id) then
    -- Team matches: use each member's own paid share (Mode A/B payout math untouched).
    for v_rec in
      select user_id, sum(paid_amount) as paid
      from public.match_team_members
      where match_id = p_match_id
      group by user_id
      having sum(paid_amount) > 0
    loop
      v_total := v_total + public.pay_creator_commission(
        v_rec.user_id, 'h2h',
        p_match_id::text || ':' || v_rec.user_id::text,
        p_match_id::text, v_display, null, v_game, v_rec.paid, v_overturned
      );
    end loop;
  else
    v_team_size := greatest(
      public._team_format_size(v_match.format::text),
      coalesce(nullif(v_match.team_size, 1), 1)
    );
    v_stake := round(
      v_match.entry_fee * case when v_match.format::text in ('2v2', '3v3', '4v4') then v_team_size else 1 end,
      2
    );
    if v_match.player_a is not null then
      v_total := v_total + public.pay_creator_commission(
        v_match.player_a, 'h2h',
        p_match_id::text || ':' || v_match.player_a::text,
        p_match_id::text, v_display, null, v_game, v_stake, v_overturned
      );
    end if;
    if v_match.player_b is not null then
      v_total := v_total + public.pay_creator_commission(
        v_match.player_b, 'h2h',
        p_match_id::text || ':' || v_match.player_b::text,
        p_match_id::text, v_display, null, v_game, v_stake, v_overturned
      );
    end if;
  end if;

  return round(v_total, 2);
end;
$$;

-- ----------------------------------------------------------------------------
-- 4) Tournament completion hook: paid entrants, settled only when the event
--    reaches completed with a valid champion. Cancelled/refunded never pays.
-- ----------------------------------------------------------------------------
create or replace function public.settle_tournament_creator_commissions(p_tournament_id text)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_t public.tournaments;
  v_game text := 'VANTA Tournament';
  v_overturned boolean := false;
  v_total numeric := 0;
  v_rec record;
begin
  select * into v_t from public.tournaments where id = p_tournament_id;
  if not found then return 0; end if;
  if v_t.status::text <> 'completed' then return 0; end if;
  if coalesce(v_t.entry_fee, 0) <= 0 then return 0; end if;

  select coalesce(g.name, 'VANTA Tournament') into v_game
  from public.games_config g where g.id = v_t.game_id;

  v_overturned := exists (
    select 1 from public.dispute_cases dc
    where dc.tournament_id = p_tournament_id
      and (
        coalesce(dc.resolution, '') in ('void', 'overturned')
        or lower(coalesce(dc.resolution_note, '')) ~ '(cheat|forfeit|overturn|fraud)'
      )
  );

  -- Bracket entries (locked / paid): captains and split-entry teammates.
  for v_rec in
    select eb.captain_id as user_id,
      case
        when eb.bracket_mode = '2v2' and eb.payment_mode = 'captain_covers'
          then round(greatest(coalesce(eb.team_entry_fee, 0), v_t.entry_fee * 2), 2)
        else round(v_t.entry_fee, 2)
      end as base
    from public.tournament_entries_base eb
    where eb.tournament_id = p_tournament_id and eb.status = 'locked'
  loop
    v_total := v_total + public.pay_creator_commission(
      v_rec.user_id, 'tournament',
      p_tournament_id || ':' || v_rec.user_id::text,
      p_tournament_id, p_tournament_id, p_tournament_id, v_game, v_rec.base, v_overturned
    );
  end loop;

  for v_rec in
    select eb.teammate_id as user_id, round(v_t.entry_fee, 2) as base
    from public.tournament_entries_base eb
    where eb.tournament_id = p_tournament_id
      and eb.status = 'locked'
      and eb.bracket_mode = '2v2'
      and eb.payment_mode = 'split'
      and eb.teammate_id is not null
  loop
    v_total := v_total + public.pay_creator_commission(
      v_rec.user_id, 'tournament',
      p_tournament_id || ':' || v_rec.user_id::text,
      p_tournament_id, p_tournament_id, p_tournament_id, v_game, v_rec.base, v_overturned
    );
  end loop;

  -- Legacy registrations without an entry row.
  for v_rec in
    select tr.user_id
    from public.tournament_registrations tr
    where tr.tournament_id = p_tournament_id
      and not exists (
        select 1 from public.tournament_entries_base eb
        where eb.tournament_id = p_tournament_id
          and (eb.captain_id = tr.user_id or eb.teammate_id = tr.user_id)
      )
  loop
    v_total := v_total + public.pay_creator_commission(
      v_rec.user_id, 'tournament',
      p_tournament_id || ':' || v_rec.user_id::text,
      p_tournament_id, p_tournament_id, p_tournament_id, v_game, round(v_t.entry_fee, 2), v_overturned
    );
  end loop;

  return round(v_total, 2);
end;
$$;

-- ----------------------------------------------------------------------------
-- 5) Automatic settlement triggers (never block match/tournament completion)
-- ----------------------------------------------------------------------------
create or replace function public.handle_match_creator_commission()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  begin
    perform public.settle_match_creator_commissions(new.id);
  exception when others then
    raise warning 'creator commission settlement skipped for match %: %', new.id, sqlerrm;
  end;
  return new;
end;
$$;

drop trigger if exists matches_creator_commission_on_complete on public.matches;
create trigger matches_creator_commission_on_complete
  after update of status on public.matches
  for each row
  when (new.status = 'completed' and old.status is distinct from 'completed')
  execute function public.handle_match_creator_commission();

create or replace function public.handle_tournament_creator_commission()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  begin
    perform public.settle_tournament_creator_commissions(new.id);
  exception when others then
    raise warning 'creator commission settlement skipped for tournament %: %', new.id, sqlerrm;
  end;
  return new;
end;
$$;

drop trigger if exists tournaments_creator_commission_on_complete on public.tournaments;
create trigger tournaments_creator_commission_on_complete
  after update of status on public.tournaments
  for each row
  when (new.status = 'completed' and old.status is distinct from 'completed')
  execute function public.handle_tournament_creator_commission();

-- ----------------------------------------------------------------------------
-- 6) Staff code availability check (Owner / Manager via payouts.review)
-- ----------------------------------------------------------------------------
create or replace function public.staff_validate_creator_code(
  p_code text,
  p_for_user uuid default null,
  p_application_id uuid default null,
  p_allow_unchanged boolean default false
) returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' and not public.has_permission('payouts.review') then
    raise exception 'FORBIDDEN: Owner or Manager access is required for Creator Affiliate management.';
  end if;
  return public._creator_validate_code(p_code, p_for_user, p_application_id, coalesce(p_allow_unchanged, false));
end;
$$;

-- ----------------------------------------------------------------------------
-- 7) Function privileges
-- ----------------------------------------------------------------------------
revoke all on function public.claim_creator_referral(text, inet, text) from public, anon;
grant execute on function public.claim_creator_referral(text, inet, text) to authenticated, service_role;

revoke all on function public.pay_creator_commission(uuid, text, text, text, text, text, text, numeric, boolean) from public, anon, authenticated;
revoke all on function public.settle_match_creator_commissions(uuid) from public, anon, authenticated;
revoke all on function public.settle_tournament_creator_commissions(text) from public, anon, authenticated;
grant execute on function public.pay_creator_commission(uuid, text, text, text, text, text, text, numeric, boolean) to service_role;
grant execute on function public.settle_match_creator_commissions(uuid) to service_role;
grant execute on function public.settle_tournament_creator_commissions(text) to service_role;

revoke all on function public.staff_validate_creator_code(text, uuid, uuid, boolean) from public, anon;
grant execute on function public.staff_validate_creator_code(text, uuid, uuid, boolean) to authenticated, service_role;

revoke all on function public.handle_match_creator_commission() from public, anon, authenticated;
revoke all on function public.handle_tournament_creator_commission() from public, anon, authenticated;

-- Internal helpers from 0015 stay private to SECURITY DEFINER owners/service role.
revoke all on function public._creator_actor(uuid) from public, anon, authenticated;
revoke all on function public._creator_audit(uuid, text, public.app_role, text, text, text, text, text, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public._creator_validate_code(text, uuid, uuid, boolean) from public, anon, authenticated;
revoke all on function public._creator_partner_json(uuid) from public, anon, authenticated;
revoke all on function public._creator_resolve_code(text) from public, anon, authenticated;
grant execute on function public._creator_actor(uuid) to service_role;
grant execute on function public._creator_audit(uuid, text, public.app_role, text, text, text, text, text, jsonb, jsonb) to service_role;
grant execute on function public._creator_validate_code(text, uuid, uuid, boolean) to service_role;
grant execute on function public._creator_partner_json(uuid) to service_role;
grant execute on function public._creator_resolve_code(text) to service_role;

-- Player-facing RPCs from 0015: authenticated only (auth.uid() checks inside).
revoke all on function public.validate_creator_code(text) from public, anon;
revoke all on function public.apply_creator_partner(jsonb, text, integer, text, inet, text) from public, anon;
revoke all on function public.get_my_creator_portal() from public, anon;
revoke all on function public.update_my_creator_code(text, boolean) from public, anon;
grant execute on function public.validate_creator_code(text) to authenticated, service_role;
grant execute on function public.apply_creator_partner(jsonb, text, integer, text, inet, text) to authenticated, service_role;
grant execute on function public.get_my_creator_portal() to authenticated, service_role;
grant execute on function public.update_my_creator_code(text, boolean) to authenticated, service_role;
