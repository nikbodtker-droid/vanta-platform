-- ============================================================================
-- VANTA Skill Arena — 20261223000003_app_backend_rpc.sql
-- Security hardening + server-side money RPCs for the app-facing backend.
--
-- Money rules enforced here (never in the browser):
--   * all entry fees move Play Credits first, then Available Cash, into escrow
--   * winner settlement: prize pool - platform_fee_pct (10%) -> winner Available Cash
--   * platform fee ledger row (user_id null), VIP cashback + affiliate 2%
--   * confirmed scores update W/L, MMR and skill rating
--   * entry eligibility: active account + minimum account_level + minimum MMR
--   * tournament duo spots lock ONLY after both partners accepted and paid
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Strict RLS / privilege tightening
-- ----------------------------------------------------------------------------
-- Players and staff never write matches directly: creation, score reporting,
-- settlement and completion run through SECURITY DEFINER RPCs / service role.
drop policy if exists matches_insert_player_or_staff on public.matches;
drop policy if exists matches_update_participant_or_staff on public.matches;

drop policy if exists matches_select_open_live on public.matches;
create policy matches_select_open_live
  on public.matches for select to authenticated
  using (status in ('open', 'locked', 'live'));

drop policy if exists matches_select_teammates on public.matches;
create policy matches_select_teammates
  on public.matches for select to authenticated
  using (teammate1_id = auth.uid() or teammate2_id = auth.uid());

-- Belt-and-braces: make sure every public table has RLS enabled.
do $$
declare
  r record;
begin
  for r in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and not c.relrowsecurity
  loop
    execute format('alter table public.%I enable row level security', r.relname);
  end loop;
end $$;

-- Financial tables: clients may read (RLS-scoped) but never write.
revoke insert, update, delete, truncate, references, trigger on public.matches from anon, authenticated;
revoke insert, update, delete, truncate, references, trigger on public.wallets from anon, authenticated;
revoke insert, update, delete, truncate, references, trigger on public.ledger_transactions from anon, authenticated;
revoke insert, update, delete, truncate, references, trigger on public.tournaments from anon, authenticated;
revoke insert, update, delete, truncate, references, trigger on public.tournament_registrations from anon, authenticated;
revoke insert, update, delete, truncate, references, trigger on public.platform_settings from anon, authenticated;

-- anon only reads the public views / reference data, never private tables.
revoke select on public.profiles from anon;
revoke select, insert, update, delete, truncate, references, trigger on public.profiles from anon;
revoke insert, update, delete, truncate, references, trigger on public.profiles from authenticated;
revoke select on public.wallets from anon;
revoke select on public.ledger_transactions from anon;
revoke select on public.matches from anon;
revoke select on public.tournament_registrations from anon;

-- Players may edit only these non-financial profile columns. Re-granted here
-- because the table-level UPDATE revoke above also clears column-level grants
-- (the earlier list keeps the columns that were already self-editable).
grant update (
  username, display_name, linked_gamertags, twitch_user_id, twitch_created_at,
  avatar_url, twitch_username, kick_username
) on public.profiles to authenticated;

-- Views are read-only surfaces. New views receive the default ALL grant, so
-- strip write privileges from every view in the public schema.
do $$
declare
  r record;
begin
  for r in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'v'
  loop
    execute format('revoke insert, update, delete, truncate, references, trigger on public.%I from anon, authenticated', r.relname);
  end loop;
end $$;

-- ----------------------------------------------------------------------------
-- 1b) Signup provisioning fix
--     The wallet trigger on profiles (on_profile_created_wallet) already creates
--     the $0 wallet, so handle_new_user() must not fail on its own wallet insert
--     (that duplicate-key error used to abort every auth signup).
-- ----------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  base_name text;
  final_name text;
  suffix integer := 0;
begin
  base_name := regexp_replace(
    coalesce(
      new.raw_user_meta_data ->> 'username',
      new.raw_user_meta_data ->> 'display_name',
      split_part(coalesce(new.email, 'player'), '@', 1),
      'player'
    ),
    '[^a-zA-Z0-9_]', '', 'g'
  );
  if char_length(base_name) < 3 then
    base_name := 'player' || substr(replace(new.id::text, '-', ''), 1, 6);
  end if;
  final_name := left(base_name, 24);
  while exists (select 1 from public.profiles where lower(username) = lower(final_name)) loop
    suffix := suffix + 1;
    final_name := left(base_name, 20) || suffix::text;
  end loop;

  insert into public.profiles (id, username, role, display_name)
  values (new.id, final_name, 'player', left(coalesce(new.raw_user_meta_data ->> 'display_name', final_name), 40))
  on conflict (id) do nothing;

  insert into public.wallets (user_id) values (new.id)
  on conflict (user_id) do nothing;
  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- 2) Internal helpers (never executable by browser roles)
-- ----------------------------------------------------------------------------

-- Account eligibility gate: active account + minimum account level + minimum MMR.
create or replace function public.assert_match_entry_eligible(p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_p public.profiles;
  v_s public.platform_settings;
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

  if coalesce(v_p.account_level, 1) < coalesce(v_s.min_match_account_level, 1) then
    raise exception 'ACCOUNT_LEVEL_TOO_LOW: Reach account level % to enter this match.', coalesce(v_s.min_match_account_level, 1);
  end if;

  if coalesce(v_p.mmr_rating, 1000) < coalesce(v_s.min_match_mmr, 0) then
    raise exception 'MMR_TOO_LOW: Reach % MMR to enter this match.', coalesce(v_s.min_match_mmr, 0);
  end if;
end;
$$;

-- Priority spend (Play Credits first, then Available Cash) into escrow.
-- Shared by match create/join and tournament entry RPCs.
create or replace function public._debit_to_escrow(
  p_uid uuid,
  p_amount numeric,
  p_reference text,
  p_title text,
  p_detail text,
  p_meta jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_w public.wallets;
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_from_credits numeric := 0;
  v_from_cash numeric := 0;
begin
  if v_amount <= 0 then
    return jsonb_build_object('play_credits', 0, 'cash', 0);
  end if;

  select * into v_w from public.wallets where user_id = p_uid for update;
  if not found then
    raise exception 'WALLET_NOT_FOUND';
  end if;
  if v_w.play_credits_balance + v_w.available_balance < v_amount then
    raise exception 'INSUFFICIENT_FUNDS: Not enough funds in your wallet for this entry.';
  end if;

  v_from_credits := least(v_w.play_credits_balance, v_amount);
  v_from_cash := v_amount - v_from_credits;

  update public.wallets
  set play_credits_balance = play_credits_balance - v_from_credits,
      available_balance = available_balance - v_from_cash,
      locked_escrow_balance = locked_escrow_balance + v_amount
  where user_id = p_uid;

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
  values (
    p_uid, 'entry_lock', -v_amount, 'posted', p_reference, p_title,
    'Using $' || to_char(v_from_credits, 'FM999999990.00') || ' Play Credits first + $'
      || to_char(v_from_cash, 'FM999999990.00') || ' Available Cash',
    coalesce(p_meta, '{}'::jsonb) || jsonb_build_object('play_credits_used', v_from_credits, 'cash_used', v_from_cash),
    now()
  )
  on conflict (type, reference) where reference is not null do nothing;

  return jsonb_build_object('play_credits', v_from_credits, 'cash', v_from_cash);
end;
$$;

-- Direct referral reward: 2% of the fee base to profiles.referred_by (when the
-- friend was attached directly instead of through the referrals table, which
-- pay_affiliate_commission() already covers). Idempotent per source/reference.
create or replace function public.pay_referred_by_reward(
  p_user uuid,
  p_source text,
  p_reference text,
  p_base numeric
)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_referrer uuid;
  v_pct numeric;
  v_amount numeric;
  v_ref text;
  v_bucket public.payout_bucket;
  v_bucket_label text;
begin
  if coalesce(p_base, 0) <= 0 then
    return 0;
  end if;

  select p.referred_by into v_referrer from public.profiles p where p.id = p_user;
  if v_referrer is null or v_referrer = p_user then
    return 0;
  end if;
  if not exists (select 1 from public.profiles p where p.id = v_referrer) then
    return 0;
  end if;

  -- Referrals table rows already pay through pay_affiliate_commission().
  if exists (
    select 1 from public.referrals r
    where r.friend_user_id = p_user and r.referrer_id = v_referrer
  ) then
    return 0;
  end if;

  select m.affiliate_commission_pct into v_pct from public.monetization_settings m where m.id;
  v_amount := round(p_base * coalesce(v_pct, 2.0) / 100.0, 2);
  if v_amount <= 0 then
    return 0;
  end if;

  v_ref := 'ref2:' || p_source || ':' || p_reference || ':' || p_user::text;
  if exists (
    select 1 from public.ledger_transactions lt
    where lt.type = 'affiliate_commission' and lt.reference = v_ref
  ) then
    return 0;
  end if;

  v_bucket := public.affiliate_bucket_for(v_referrer);
  v_bucket_label := case when v_bucket = 'play_credits' then 'Play Credits' else 'Available Cash' end;

  if v_bucket = 'play_credits' then
    update public.wallets set play_credits_balance = play_credits_balance + v_amount where user_id = v_referrer;
  else
    update public.wallets set available_balance = available_balance + v_amount where user_id = v_referrer;
  end if;

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
  values (
    v_referrer, 'affiliate_commission', v_amount, 'posted', v_ref,
    'Referral reward · 2% of ' || p_source,
    v_bucket_label || ' — referral commission',
    jsonb_build_object('source', p_source, 'friend_user_id', p_user, 'bucket', v_bucket, 'pct', coalesce(v_pct, 2.0), 'base', p_base, 'direct_referrer', true),
    now()
  )
  on conflict (type, reference) where reference is not null do nothing;

  update public.affiliate_accounts
  set total_earned = total_earned + v_amount
  where user_id = v_referrer;

  return v_amount;
end;
$$;

-- Internal settlement for app matches (called by confirm_match_score()).
create or replace function public._settle_app_match(p_match_id uuid, p_winner_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match public.matches;
  v_stake numeric;
  v_pot numeric;
  v_fee numeric;
  v_payout numeric;
  v_a_cb numeric := 0;
  v_b_cb numeric := 0;
  v_a_aff numeric := 0;
  v_b_aff numeric := 0;
  v_a_ref2 numeric := 0;
  v_b_ref2 numeric := 0;
  v_ref_a text;
  v_ref_b text;
  v_loser uuid;
begin
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_match.status in ('completed', 'cancelled', 'voided', 'expired') then
    raise exception 'ALREADY_SETTLED: This match is already finished.';
  end if;
  if v_match.player_a is null or v_match.player_b is null then
    raise exception 'MATCH_NOT_READY';
  end if;
  if p_winner_id is null or p_winner_id not in (v_match.player_a, v_match.player_b) then
    raise exception 'INVALID_WINNER';
  end if;

  v_stake := round(v_match.entry_fee * (case when v_match.format = '2v2' then 2 else 1 end), 2);
  v_pot := round(case when coalesce(v_match.prize_pool, 0) > 0 then v_match.prize_pool else v_stake * 2 end, 2);
  v_fee := round(v_pot * v_match.platform_fee_pct / 100.0, 2);
  v_payout := round(v_pot - v_fee, 2);
  v_loser := case when p_winner_id = v_match.player_a then v_match.player_b else v_match.player_a end;

  update public.matches
  set status = 'completed',
      winner_id = p_winner_id,
      winner_payout = v_payout,
      loser_payout = 0,
      payout_amount = v_payout,
      completed_at = now(),
      confirmation_deadline = null
  where id = v_match.id;

  -- Release both captains' escrow (equal entry fees), pay the winner into Available Cash.
  update public.wallets
  set locked_escrow_balance = greatest(0, locked_escrow_balance - v_stake)
  where user_id in (v_match.player_a, v_match.player_b);

  update public.wallets
  set available_balance = available_balance + v_payout
  where user_id = p_winner_id;

  insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
  values (
    p_winner_id, 'prize_payout', v_payout, 'posted', 'h2h-payout:' || v_match.id::text,
    'Match prize · ' || coalesce(v_match.format_name, 'Match'),
    'Paid to Available Cash',
    jsonb_build_object('match_id', v_match.id, 'pot', v_pot, 'fee', v_fee, 'entry_fee', v_match.entry_fee, 'format', v_match.format),
    now()
  )
  on conflict (type, reference) where reference is not null do nothing;

  if v_fee > 0 then
    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      null, 'platform_fee', v_fee, 'posted', 'h2h-fee:' || v_match.id::text,
      'H2H platform fee · ' || coalesce(v_match.format_name, 'Match'), null,
      jsonb_build_object('match_id', v_match.id, 'fee_pct', v_match.platform_fee_pct, 'pot', v_pot),
      now()
    )
    on conflict (type, reference) where reference is not null do nothing;
  end if;

  if v_match.entry_fee > 0 then
    v_ref_a := v_match.id::text || ':' || v_match.player_a::text;
    v_ref_b := v_match.id::text || ':' || v_match.player_b::text;

    v_a_cb := public.grant_vip_cashback(v_match.player_a, 'h2h', v_ref_a, v_stake, v_pot);
    v_b_cb := public.grant_vip_cashback(v_match.player_b, 'h2h', v_ref_b, v_stake, v_pot);
    if v_a_cb > 0 or v_b_cb > 0 then
      update public.matches
      set cashback_credited = coalesce(cashback_credited, 0) + v_a_cb + v_b_cb
      where id = v_match.id;
    end if;

    v_a_aff := public.pay_affiliate_commission(v_match.player_a, 'h2h', v_ref_a, v_pot);
    v_b_aff := public.pay_affiliate_commission(v_match.player_b, 'h2h', v_ref_b, v_pot);

    v_a_ref2 := public.pay_referred_by_reward(v_match.player_a, 'h2h', v_ref_a, v_pot);
    v_b_ref2 := public.pay_referred_by_reward(v_match.player_b, 'h2h', v_ref_b, v_pot);
  end if;

  update public.profiles
  set wins = wins + 1,
      mmr_rating = mmr_rating + 24,
      skill_rating = skill_rating + 24
  where id = p_winner_id;

  update public.profiles
  set losses = losses + 1,
      mmr_rating = greatest(0, mmr_rating - 18),
      skill_rating = greatest(0, skill_rating - 18)
  where id = v_loser;

  return jsonb_build_object(
    'match_id', v_match.id,
    'winner_id', p_winner_id,
    'status', 'completed',
    'pot', v_pot,
    'platform_fee', v_fee,
    'winner_payout', v_payout,
    'cashback_credited', v_a_cb + v_b_cb,
    'affiliate_commission', v_a_aff + v_b_aff,
    'referral_rewards', v_a_ref2 + v_b_ref2
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 3) Match lifecycle RPCs
-- ----------------------------------------------------------------------------

-- Create an open match. entry_fee is the per-player entry fee; a 2v2 captain pays
-- for the whole team (2 x entry_fee), so the prize pool is 2x team entry fee (4x entry_fee).
create or replace function public.create_h2h_match(
  p_game_id text,
  p_format_name text,
  p_format text default '1v1',
  p_entry_fee numeric default 5,
  p_rules_json jsonb default '{}'::jsonb,
  p_twitch_stream text default null,
  p_teammate_username text default null,
  p_platforms text[] default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_settings public.platform_settings;
  v_rules_settings public.match_rules_settings;
  v_game public.games_config;
  v_format text := coalesce(nullif(btrim(p_format), ''), '1v1');
  v_format_name text := btrim(coalesce(p_format_name, ''));
  v_fee numeric := round(coalesce(p_entry_fee, 0), 2);
  v_stake numeric;
  v_pot numeric;
  v_stream text := nullif(btrim(coalesce(p_twitch_stream, '')), '');
  v_rules jsonb := coalesce(p_rules_json, '{}'::jsonb);
  v_team_username text := lower(btrim(ltrim(coalesce(p_teammate_username, ''), '@')));
  v_teammate public.profiles;
  v_match_id uuid := gen_random_uuid();
  v_split jsonb;
  v_deadline timestamptz;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  perform public.assert_match_entry_eligible(v_uid);

  select * into v_game from public.games_config where id = p_game_id and is_active = true;
  if not found then
    raise exception 'MATCH_GAME_NOT_FOUND: Choose an active game.';
  end if;

  if v_format not in ('1v1', '2v2') then
    raise exception 'INVALID_FORMAT: Choose 1v1 or 2v2.';
  end if;
  if v_format_name = '' then
    v_format_name := case when v_format = '2v2' then '2v2 Match' else '1v1 Match' end;
  end if;
  v_format_name := left(v_format_name, 60);

  if v_fee < 1 or v_fee > 500 then
    raise exception 'INVALID_FEE: Entry fee must be between $1 and $500.';
  end if;
  if jsonb_typeof(v_rules) <> 'object' then
    raise exception 'INVALID_RULES: Rules must be a JSON object.';
  end if;
  if v_stream is not null and v_stream !~ '^[A-Za-z0-9_]{2,30}$' then
    raise exception 'INVALID_STREAM: Enter a valid Twitch username (2-30 letters, numbers, or underscores).';
  end if;

  if v_format = '2v2' then
    if v_team_username = '' then
      raise exception 'TEAMMATE_REQUIRED: Enter a teammate username for a 2v2 match.';
    end if;
    select * into v_teammate from public.profiles where lower(username) = v_team_username;
    if not found then
      raise exception 'TEAMMATE_NOT_FOUND: That teammate username was not found.';
    end if;
    if v_teammate.id = v_uid then
      raise exception 'TEAMMATE_IS_SELF: You cannot pick yourself as a teammate.';
    end if;
    v_stake := round(v_fee * 2, 2);
  else
    v_stake := v_fee;
  end if;
  v_pot := round(v_stake * 2, 2);

  select * into v_settings from public.platform_settings where id;
  select * into v_rules_settings from public.match_rules_settings where id;

  v_split := public._debit_to_escrow(
    v_uid, v_stake,
    'h2h:' || v_match_id::text || ':' || v_uid::text,
    'Match entry · ' || v_game.name,
    'Escrowed entry fee for ' || v_format_name,
    jsonb_build_object('match_id', v_match_id, 'game_id', v_game.id, 'stake', v_stake, 'format', v_format)
  );

  v_deadline := now() + make_interval(mins => coalesce(v_rules_settings.match_expiration_mins, 120));

  insert into public.matches (
    id, game_id, game_title, format_name, format, status, entry_fee, prize_pool, platform_fee_pct,
    player_a, player_a_spend, teammate1_id, twitch_stream_p1, rules_json, match_deadline
  ) values (
    v_match_id, v_game.id, left(v_game.name, 120), v_format_name, v_format, 'open', v_fee, v_pot,
    coalesce(v_settings.h2h_fee_pct, 10),
    v_uid, v_split,
    case when v_format = '2v2' then v_teammate.id else null end,
    v_stream, v_rules, v_deadline
  );

  return jsonb_build_object(
    'match_id', v_match_id,
    'status', 'open',
    'format', v_format,
    'entry_fee', v_fee,
    'stake', v_stake,
    'prize_pool', v_pot,
    'split', v_split,
    'teammate1_id', case when v_format = '2v2' then v_teammate.id else null end,
    'twitch_stream_p1', v_stream
  );
end;
$$;

-- Join an open match as player_b (captain of the second side).
create or replace function public.join_h2h_match(
  p_match_id uuid,
  p_twitch_stream text default null,
  p_teammate_username text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_stream text := nullif(btrim(coalesce(p_twitch_stream, '')), '');
  v_team_username text := lower(btrim(ltrim(coalesce(p_teammate_username, ''), '@')));
  v_teammate public.profiles;
  v_teammate_id uuid;
  v_stake numeric;
  v_split jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  perform public.assert_match_entry_eligible(v_uid);

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid = v_match.player_a or v_uid = v_match.teammate1_id then
    raise exception 'CANNOT_JOIN_OWN_MATCH: You are already part of this match.';
  end if;
  if v_match.player_b is not null or v_match.status not in ('open') then
    if v_match.player_b is not null or v_match.status = 'locked' then
      raise exception 'MATCH_FULL: This match already has an opponent.';
    end if;
    raise exception 'MATCH_NOT_OPEN: This match is no longer open.';
  end if;
  if v_stream is not null and v_stream !~ '^[A-Za-z0-9_]{2,30}$' then
    raise exception 'INVALID_STREAM: Enter a valid Twitch username (2-30 letters, numbers, or underscores).';
  end if;

  if v_match.format = '2v2' then
    if v_team_username = '' then
      raise exception 'TEAMMATE_REQUIRED: Enter a teammate username for a 2v2 match.';
    end if;
    select * into v_teammate from public.profiles where lower(username) = v_team_username;
    if not found then
      raise exception 'TEAMMATE_NOT_FOUND: That teammate username was not found.';
    end if;
    if v_teammate.id = v_uid or v_teammate.id = v_match.player_a or v_teammate.id = v_match.teammate1_id then
      raise exception 'TEAMMATE_IS_SELF: Pick a teammate who is not already in this match.';
    end if;
    v_teammate_id := v_teammate.id;
    v_stake := round(v_match.entry_fee * 2, 2);
  else
    v_teammate_id := null;
    v_stake := round(v_match.entry_fee, 2);
  end if;

  v_split := public._debit_to_escrow(
    v_uid, v_stake,
    'h2h:' || v_match.id::text || ':' || v_uid::text,
    'Match entry · ' || coalesce(v_match.game_title, v_match.game_id),
    'Escrowed entry fee for ' || coalesce(v_match.format_name, 'Match'),
    jsonb_build_object('match_id', v_match.id, 'game_id', v_match.game_id, 'stake', v_stake, 'format', v_match.format)
  );

  update public.matches
  set player_b = v_uid,
      player_b_spend = v_split,
      teammate2_id = v_teammate_id,
      twitch_stream_p2 = v_stream,
      status = 'locked'
  where id = v_match.id;

  return jsonb_build_object(
    'match_id', v_match.id,
    'status', 'locked',
    'entry_fee', v_match.entry_fee,
    'stake', v_stake,
    'split', v_split,
    'teammate2_id', v_teammate_id,
    'twitch_stream_p2', v_stream
  );
end;
$$;

-- Set or clear the caller's Twitch channel for this match.
create or replace function public.set_match_stream(p_match_id uuid, p_twitch_stream text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_stream text := nullif(btrim(coalesce(p_twitch_stream, '')), '');
  v_side text;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if v_stream is not null and v_stream !~ '^[A-Za-z0-9_]{2,30}$' then
    raise exception 'INVALID_STREAM: Enter a valid Twitch username (2-30 letters, numbers, or underscores).';
  end if;

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;

  if v_uid = v_match.player_a or v_uid = v_match.teammate1_id then
    v_side := 'p1';
  elsif v_uid = v_match.player_b or v_uid = v_match.teammate2_id then
    v_side := 'p2';
  else
    raise exception 'NOT_PARTICIPANT: Only the players in this match can do that.';
  end if;

  if v_match.status not in ('open', 'locked', 'ready_check', 'live', 'score_reported') then
    raise exception 'INVALID_STATE: The match is already finished.';
  end if;

  if v_side = 'p1' then
    update public.matches set twitch_stream_p1 = v_stream where id = v_match.id;
  else
    update public.matches set twitch_stream_p2 = v_stream where id = v_match.id;
  end if;

  return jsonb_build_object('match_id', v_match.id, 'side', v_side, 'twitch_stream', v_stream);
end;
$$;

-- Start a locked match (either captain). Idempotent while already live.
create or replace function public.start_h2h_match(p_match_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_rules public.match_rules_settings;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid is distinct from v_match.player_a and v_uid is distinct from v_match.player_b then
    raise exception 'NOT_CAPTAIN: Only the two captains can start the match.';
  end if;
  if v_match.status = 'live' then
    return jsonb_build_object('match_id', v_match.id, 'status', 'live');
  end if;
  if v_match.status <> 'locked' then
    raise exception 'INVALID_STATE: The match needs both players before it can start.';
  end if;

  select * into v_rules from public.match_rules_settings where id;

  update public.matches
  set status = 'live',
      match_deadline = now() + make_interval(mins => coalesce(v_rules.match_expiration_mins, 120))
  where id = v_match.id;

  return jsonb_build_object('match_id', v_match.id, 'status', 'live');
end;
$$;

-- Report the score (captain only). Opponent must confirm before prize payment.
create or replace function public.submit_match_score(
  p_match_id uuid,
  p_my_score integer,
  p_opp_score integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_rules public.match_rules_settings;
  v_a_score integer;
  v_b_score integer;
  v_deadline timestamptz;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if p_my_score is null or p_opp_score is null
     or p_my_score < 0 or p_opp_score < 0 or p_my_score > 9999 or p_opp_score > 9999 then
    raise exception 'INVALID_SCORE: Enter scores between 0 and 9999.';
  end if;

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid is distinct from v_match.player_a and v_uid is distinct from v_match.player_b then
    raise exception 'NOT_PARTICIPANT: Only the two captains can report the score.';
  end if;

  if v_match.status = 'score_reported' then
    if v_match.score_reported_by = v_uid then
      raise exception 'SCORE_ALREADY_REPORTED: Score already reported. Waiting for your opponent to confirm.';
    end if;
    raise exception 'AWAITING_YOUR_CONFIRMATION: Your opponent reported a score. Confirm it or open a dispute.';
  end if;
  if v_match.status not in ('locked', 'live') then
    raise exception 'INVALID_STATE: Scores can only be reported while the match is live.';
  end if;

  if v_uid = v_match.player_a then
    v_a_score := p_my_score;
    v_b_score := p_opp_score;
  else
    v_a_score := p_opp_score;
    v_b_score := p_my_score;
  end if;

  select * into v_rules from public.match_rules_settings where id;
  v_deadline := now() + make_interval(mins => coalesce(v_rules.score_confirm_mins, 10));

  update public.matches
  set player_a_score = v_a_score,
      player_b_score = v_b_score,
      score_reported_by = v_uid,
      status = 'score_reported',
      confirmation_deadline = v_deadline
  where id = v_match.id;

  return jsonb_build_object(
    'match_id', v_match.id,
    'status', 'score_reported',
    'player1_score', v_a_score,
    'player2_score', v_b_score,
    'confirmation_deadline', v_deadline
  );
end;
$$;

-- Opponent confirms the reported score -> settlement + prize payment.
create or replace function public.confirm_match_score(p_match_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_a_score integer;
  v_b_score integer;
  v_winner uuid;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid is distinct from v_match.player_a and v_uid is distinct from v_match.player_b then
    raise exception 'NOT_PARTICIPANT: Only the two captains can confirm the score.';
  end if;
  if v_match.status <> 'score_reported' then
    raise exception 'INVALID_STATE: No reported score is waiting for confirmation.';
  end if;
  if v_match.score_reported_by = v_uid then
    raise exception 'CANNOT_CONFIRM_OWN_SCORE: Your opponent must confirm the score.';
  end if;

  v_a_score := coalesce(v_match.player_a_score, 0);
  v_b_score := coalesce(v_match.player_b_score, 0);
  if v_a_score = v_b_score then
    raise exception 'TIE_SCORE: Scores are tied. Agree on a winner or open a dispute.';
  end if;

  v_winner := case when v_a_score > v_b_score then v_match.player_a else v_match.player_b end;
  return public._settle_app_match(v_match.id, v_winner);
end;
$$;

-- Open a dispute (participant only) while the match is live or awaiting confirmation.
create or replace function public.dispute_match(p_match_id uuid, p_reason text default 'Score dispute')
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_reason text := left(btrim(coalesce(nullif(p_reason, ''), 'Score dispute')), 500);
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid is distinct from v_match.player_a
     and v_uid is distinct from v_match.player_b
     and v_uid is distinct from v_match.teammate1_id
     and v_uid is distinct from v_match.teammate2_id then
    raise exception 'NOT_PARTICIPANT: Only match players can open a dispute.';
  end if;
  if v_match.status not in ('live', 'score_reported') then
    raise exception 'INVALID_STATE: Disputes can only be opened while a match is live or waiting for score confirmation.';
  end if;
  if char_length(v_reason) < 3 then
    raise exception 'INVALID_REASON: Describe the problem in a few words.';
  end if;

  update public.matches
  set status = 'disputed',
      dispute_reason = v_reason,
      disputed_at = now(),
      confirmation_deadline = null
  where id = v_match.id;

  -- Also push the case into the existing staff dispute queue (best effort).
  begin
    insert into public.disputes (match_id, opened_by, game_id, format_name, entry_fee, pot, player_a, player_b, status, reason)
    values (v_match.id, v_uid, v_match.game_id, v_match.format_name, v_match.entry_fee, coalesce(v_match.prize_pool, 0), v_match.player_a, v_match.player_b, 'open', v_reason);
  exception when others then null;
  end;

  return jsonb_build_object('match_id', v_match.id, 'status', 'disputed', 'reason', v_reason);
end;
$$;

-- Cancel an open match (creator only) -> full entry-fee refund to the original buckets.
create or replace function public.cancel_h2h_match(p_match_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_stake numeric;
  v_split jsonb;
  v_refund jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid is distinct from v_match.player_a then
    raise exception 'NOT_CAPTAIN: Only the match creator can cancel an open match.';
  end if;
  if v_match.status <> 'open' then
    raise exception 'INVALID_STATE: Only open matches with no opponent can be cancelled.';
  end if;

  v_stake := round(v_match.entry_fee * (case when v_match.format = '2v2' then 2 else 1 end), 2);
  v_split := coalesce(v_match.player_a_spend, jsonb_build_object('play_credits', v_stake, 'cash', 0));

  if v_stake > 0 then
    v_refund := public.refund_entry_split(
      v_match.player_a, v_stake, v_split,
      'h2h-cancel:' || v_match.id::text,
      'Match cancelled · ' || coalesce(v_match.format_name, 'Match'),
      'Full entry fee returned to your wallet',
      v_stake
    );
  else
    v_refund := jsonb_build_object('refunded', 0, 'play_credits', 0, 'cash', 0);
  end if;

  update public.matches
  set status = 'cancelled',
      cancelled_at = now()
  where id = v_match.id;

  return jsonb_build_object('match_id', v_match.id, 'status', 'cancelled', 'refund', v_refund);
end;
$$;

-- ----------------------------------------------------------------------------
-- 4) Per-match chat (participants only; locked automatically when finished)
-- ----------------------------------------------------------------------------
create or replace function public.send_match_message(p_match_id uuid, p_body text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_profile public.profiles;
  v_body text := btrim(coalesce(p_body, ''));
  v_role text;
  v_msg public.match_messages;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_match from public.matches where id = p_match_id;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid is distinct from v_match.player_a
     and v_uid is distinct from v_match.player_b
     and v_uid is distinct from v_match.teammate1_id
     and v_uid is distinct from v_match.teammate2_id then
    raise exception 'NOT_PARTICIPANT: Only the players in this match can chat here.';
  end if;
  if v_match.status in ('completed', 'cancelled', 'voided', 'expired') then
    raise exception 'MATCH_CHAT_LOCKED: Chat is locked because the match is finished.';
  end if;
  if char_length(v_body) < 1 or char_length(v_body) > 600 then
    raise exception 'INVALID_BODY: Enter a message (1-600 characters).';
  end if;

  select * into v_profile from public.profiles where id = v_uid;
  if not found then
    raise exception 'PROFILE_NOT_FOUND';
  end if;

  v_role := case when v_uid = v_match.player_a or v_uid = v_match.teammate1_id then 'player' else 'opponent' end;

  insert into public.match_messages (match_id, sender_id, sender_name, sender_role, kind, body)
  values (v_match.id, v_uid, v_profile.username, v_role, 'text', v_body)
  returning * into v_msg;

  return jsonb_build_object(
    'id', v_msg.id,
    'match_id', v_msg.match_id,
    'sender_id', v_msg.sender_id,
    'sender_name', v_msg.sender_name,
    'sender_role', v_msg.sender_role,
    'kind', v_msg.kind,
    'body', v_msg.body,
    'created_at', v_msg.created_at
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 5) Tournament entries: duo spots lock only after BOTH partners accept + pay
-- ----------------------------------------------------------------------------

-- Enter a tournament. Solo: pay + lock immediately. Duo: captain pays (full team
-- fee for captain_covers, own share for split) and the entry waits as
-- pending_partner until the teammate accepts (and pays their share if split).
create or replace function public.enter_tournament(
  p_tournament_id text,
  p_payment_mode text default 'captain_covers',
  p_teammate_username text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_t public.tournaments;
  v_entry_id uuid := gen_random_uuid();
  v_mode text := coalesce(nullif(btrim(p_payment_mode), ''), 'captain_covers');
  v_team_username text := lower(btrim(ltrim(coalesce(p_teammate_username, ''), '@')));
  v_teammate public.profiles;
  v_fee numeric;
  v_team_fee numeric;
  v_captain_pay numeric;
  v_team_paid boolean;
  v_max integer;
  v_locked integer;
  v_split jsonb;
  v_spend jsonb;
  v_result jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  perform public.assert_match_entry_eligible(v_uid);

  select * into v_t from public.tournaments where id = p_tournament_id for update;
  if not found then
    raise exception 'TOURNAMENT_NOT_FOUND';
  end if;
  if v_t.status <> 'scheduled' or v_t.starts_at <= now() then
    raise exception 'TOURNAMENT_CLOSED: Registration for this tournament is closed.';
  end if;
  if v_mode not in ('captain_covers', 'split') then
    raise exception 'INVALID_PAYMENT_MODE: Choose captain_covers or split.';
  end if;

  if exists (select 1 from public.tournament_registrations where tournament_id = v_t.id and user_id = v_uid)
     or exists (
       select 1 from public.tournament_entries_base
       where tournament_id = v_t.id and status in ('pending_partner', 'locked')
         and (captain_id = v_uid or teammate_id = v_uid)
     ) then
    raise exception 'ALREADY_ENTERED: You are already in this tournament.';
  end if;

  v_fee := round(coalesce(v_t.entry_fee, 0), 2);
  v_max := coalesce(v_t.bracket_size, v_t.capacity, 2);
  select count(*) into v_locked
    from public.tournament_entries_base
    where tournament_id = v_t.id and status = 'locked';

  if v_t.bracket_mode = '2v2' then
    if v_team_username = '' then
      raise exception 'TEAMMATE_REQUIRED: Enter your duo partner''s username.';
    end if;
    select * into v_teammate from public.profiles where lower(username) = v_team_username;
    if not found then
      raise exception 'TEAMMATE_NOT_FOUND: That teammate username was not found.';
    end if;
    if v_teammate.id = v_uid then
      raise exception 'TEAMMATE_IS_SELF: You cannot pick yourself as your teammate.';
    end if;
    if exists (select 1 from public.tournament_registrations where tournament_id = v_t.id and user_id = v_teammate.id)
       or exists (
         select 1 from public.tournament_entries_base
         where tournament_id = v_t.id and status in ('pending_partner', 'locked')
           and (captain_id = v_teammate.id or teammate_id = v_teammate.id)
       ) then
      raise exception 'TEAMMATE_BUSY: That player is already in this tournament.';
    end if;
    if v_locked >= v_max then
      raise exception 'TOURNAMENT_FULL: This tournament is full.';
    end if;

    v_team_fee := round(v_fee * 2, 2);
    if v_mode = 'captain_covers' then
      v_captain_pay := v_team_fee;
      v_team_paid := true;
    else
      v_captain_pay := v_fee;
      v_team_paid := false;
    end if;

    if v_captain_pay > 0 then
      v_split := public._debit_to_escrow(
        v_uid, v_captain_pay,
        'tentry:' || v_entry_id::text || ':' || v_uid::text,
        'Tournament team entry · ' || v_t.title,
        'Escrowed team entry with ' || v_teammate.username,
        jsonb_build_object('tournament_id', v_t.id, 'entry_id', v_entry_id, 'payment_mode', v_mode, 'paid_amount', v_captain_pay)
      );
    else
      v_split := jsonb_build_object('play_credits', 0, 'cash', 0);
    end if;
    v_spend := jsonb_build_object('captain_paid_amount', v_captain_pay, 'teammate_paid_amount', 0, 'captain_split', v_split);

    insert into public.tournament_entries_base (
      id, tournament_id, captain_id, teammate_id, teammate_username, bracket_mode, payment_mode,
      team_entry_fee, captain_paid, teammate_paid, spend, status, spot_locked, spot_number,
      invite_status, expires_at
    ) values (
      v_entry_id, v_t.id, v_uid, v_teammate.id, v_teammate.username, '2v2', v_mode,
      v_team_fee, true, v_team_paid, v_spend, 'pending_partner', false, null,
      'pending', now() + interval '24 hours'
    );
  else
    if v_locked >= v_max then
      raise exception 'TOURNAMENT_FULL: This tournament is full.';
    end if;
    v_team_fee := v_fee;
    if v_fee > 0 then
      v_split := public._debit_to_escrow(
        v_uid, v_fee,
        'tentry:' || v_entry_id::text || ':' || v_uid::text,
        'Tournament entry · ' || v_t.title,
        'Escrowed entry fee',
        jsonb_build_object('tournament_id', v_t.id, 'entry_id', v_entry_id, 'paid_amount', v_fee)
      );
    else
      v_split := jsonb_build_object('play_credits', 0, 'cash', 0);
    end if;
    v_spend := jsonb_build_object('captain_paid_amount', v_fee, 'teammate_paid_amount', 0, 'captain_split', v_split);

    insert into public.tournament_entries_base (
      id, tournament_id, captain_id, teammate_id, teammate_username, bracket_mode, payment_mode,
      team_entry_fee, captain_paid, teammate_paid, spend, status, spot_locked, spot_number,
      invite_status, locked_at
    ) values (
      v_entry_id, v_t.id, v_uid, null, null, '1v1', 'captain_covers',
      v_team_fee, true, true, v_spend, 'locked', true, v_locked + 1,
      'accepted', now()
    );

    insert into public.tournament_registrations (tournament_id, user_id, seed, spend_split)
    values (v_t.id, v_uid, v_locked + 1, v_split)
    on conflict (tournament_id, user_id) do nothing;
  end if;

  select to_jsonb(v) into v_result from public.tournament_entries v where v.id = v_entry_id;
  if v_result is null then
    raise exception 'ENTRY_NOT_FOUND';
  end if;
  return v_result;
end;
$$;

-- Teammate accepts: pays their share (split mode) and only then is the spot locked.
create or replace function public.accept_tournament_entry(p_entry_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_e public.tournament_entries_base;
  v_t public.tournaments;
  v_max integer;
  v_locked integer;
  v_fee numeric;
  v_paid numeric := 0;
  v_split jsonb := jsonb_build_object('play_credits', 0, 'cash', 0);
  v_result jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_e from public.tournament_entries_base where id = p_entry_id for update;
  if not found then
    raise exception 'ENTRY_NOT_FOUND';
  end if;
  if v_e.teammate_id is distinct from v_uid then
    raise exception 'ONLY_TEAMMATE: Only the invited teammate can accept this invite.';
  end if;
  if v_e.status <> 'pending_partner' then
    raise exception 'ENTRY_NOT_PENDING: This team invite is no longer open.';
  end if;
  if v_e.expires_at is not null and v_e.expires_at <= now() then
    raise exception 'ENTRY_EXPIRED: This team invite has expired. Ask the captain to cancel it for a refund.';
  end if;

  perform public.assert_match_entry_eligible(v_uid);

  select * into v_t from public.tournaments where id = v_e.tournament_id for update;
  if not found then
    raise exception 'TOURNAMENT_NOT_FOUND';
  end if;
  if v_t.status <> 'scheduled' or v_t.starts_at <= now() then
    raise exception 'TOURNAMENT_CLOSED: Registration for this tournament is closed.';
  end if;

  v_max := coalesce(v_t.bracket_size, v_t.capacity, 2);
  select count(*) into v_locked
    from public.tournament_entries_base
    where tournament_id = v_t.id and status = 'locked';
  if v_locked >= v_max then
    raise exception 'TOURNAMENT_FULL: This tournament is full.';
  end if;

  if exists (select 1 from public.tournament_registrations where tournament_id = v_t.id and user_id = v_uid)
     or exists (
       select 1 from public.tournament_entries_base
       where tournament_id = v_t.id and id <> v_e.id and status in ('pending_partner', 'locked')
         and (captain_id = v_uid or teammate_id = v_uid)
     ) then
    raise exception 'ALREADY_ENTERED: You are already in this tournament.';
  end if;

  v_fee := round(coalesce(v_t.entry_fee, 0), 2);
  if v_e.payment_mode = 'split' and not v_e.teammate_paid and v_fee > 0 then
    v_paid := v_fee;
    v_split := public._debit_to_escrow(
      v_uid, v_paid,
      'tentry:' || v_e.id::text || ':' || v_uid::text,
      'Tournament team entry · ' || v_t.title,
      'Escrowed teammate share',
      jsonb_build_object('tournament_id', v_t.id, 'entry_id', v_e.id, 'payment_mode', 'split', 'paid_amount', v_paid)
    );
  end if;

  update public.tournament_entries_base
  set status = 'locked',
      spot_locked = true,
      teammate_paid = true,
      spot_number = v_locked + 1,
      locked_at = now(),
      invite_status = 'accepted',
      spend = spend || jsonb_build_object('teammate_paid_amount', v_paid, 'teammate_split', v_split),
      updated_at = now()
  where id = v_e.id;

  insert into public.tournament_registrations (tournament_id, user_id, seed, spend_split)
  values (v_t.id, v_e.captain_id, (v_locked * 2) + 1, coalesce(v_e.spend -> 'captain_split', '{"play_credits":0,"cash":0}'::jsonb))
  on conflict (tournament_id, user_id) do nothing;
  insert into public.tournament_registrations (tournament_id, user_id, seed, spend_split)
  values (v_t.id, v_uid, (v_locked * 2) + 2, v_split)
  on conflict (tournament_id, user_id) do nothing;

  select to_jsonb(v) into v_result from public.tournament_entries v where v.id = v_e.id;
  return v_result;
end;
$$;

-- Teammate declines: captain is refunded, the spot was never locked.
create or replace function public.decline_tournament_entry(p_entry_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_e public.tournament_entries_base;
  v_paid numeric;
  v_split jsonb;
  v_result jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_e from public.tournament_entries_base where id = p_entry_id for update;
  if not found then
    raise exception 'ENTRY_NOT_FOUND';
  end if;
  if v_e.teammate_id is distinct from v_uid then
    raise exception 'ONLY_TEAMMATE: Only the invited teammate can decline this invite.';
  end if;
  if v_e.status <> 'pending_partner' then
    raise exception 'ENTRY_NOT_PENDING: This team invite is no longer open.';
  end if;

  v_paid := coalesce((v_e.spend ->> 'captain_paid_amount')::numeric, 0);
  v_split := coalesce(v_e.spend -> 'captain_split', jsonb_build_object('play_credits', v_paid, 'cash', 0));
  if v_e.captain_paid and v_paid > 0 then
    perform public.refund_entry_split(
      v_e.captain_id, v_paid, v_split,
      'tentry-refund:' || v_e.id::text || ':' || v_e.captain_id::text,
      'Tournament team invite declined · refund',
      'Captain entry returned to your wallet',
      v_paid
    );
  end if;

  update public.tournament_entries_base
  set status = 'declined',
      invite_status = 'declined',
      spot_locked = false,
      spot_number = null,
      captain_paid = false,
      updated_at = now()
  where id = v_e.id;

  select to_jsonb(v) into v_result from public.tournament_entries v where v.id = v_e.id;
  return v_result;
end;
$$;

-- Captain cancels a pending team invite: full refund, the spot was never locked.
create or replace function public.cancel_tournament_entry(p_entry_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_e public.tournament_entries_base;
  v_paid numeric;
  v_split jsonb;
  v_result jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  select * into v_e from public.tournament_entries_base where id = p_entry_id for update;
  if not found then
    raise exception 'ENTRY_NOT_FOUND';
  end if;
  if v_e.captain_id <> v_uid then
    raise exception 'NOT_CAPTAIN: Only the team captain can cancel this entry.';
  end if;
  if v_e.status = 'locked' then
    raise exception 'INVALID_STATE: Your spot is locked in. Contact support to withdraw.';
  end if;
  if v_e.status <> 'pending_partner' then
    raise exception 'ENTRY_NOT_PENDING: This entry is no longer pending.';
  end if;

  v_paid := coalesce((v_e.spend ->> 'captain_paid_amount')::numeric, 0);
  v_split := coalesce(v_e.spend -> 'captain_split', jsonb_build_object('play_credits', v_paid, 'cash', 0));
  if v_e.captain_paid and v_paid > 0 then
    perform public.refund_entry_split(
      v_e.captain_id, v_paid, v_split,
      'tentry-refund:' || v_e.id::text || ':' || v_e.captain_id::text,
      'Tournament team entry cancelled · refund',
      'Captain entry returned to your wallet',
      v_paid
    );
  end if;

  update public.tournament_entries_base
  set status = 'cancelled',
      invite_status = 'cancelled',
      spot_locked = false,
      spot_number = null,
      captain_paid = false,
      updated_at = now()
  where id = v_e.id;

  select to_jsonb(v) into v_result from public.tournament_entries v where v.id = v_e.id;
  return v_result;
end;
$$;

-- ----------------------------------------------------------------------------
-- 6) Function privileges
-- ----------------------------------------------------------------------------
-- Internal helpers: never executable by browser roles.
revoke all on function public.assert_match_entry_eligible(uuid) from public, anon, authenticated;
revoke all on function public._debit_to_escrow(uuid, numeric, text, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.pay_referred_by_reward(uuid, text, text, numeric) from public, anon, authenticated;
revoke all on function public._settle_app_match(uuid, uuid) from public, anon, authenticated;
revoke all on function public.matches_app_defaults() from public, anon, authenticated;
revoke all on function public.match_messages_guard() from public, anon, authenticated;
revoke all on function public.sync_lobby_channel_from_game() from public, anon, authenticated;

grant execute on function public.assert_match_entry_eligible(uuid) to service_role;
grant execute on function public._debit_to_escrow(uuid, numeric, text, text, text, jsonb) to service_role;
grant execute on function public.pay_referred_by_reward(uuid, text, text, numeric) to service_role;
grant execute on function public._settle_app_match(uuid, uuid) to service_role;
grant execute on function public.matches_app_defaults() to service_role;
grant execute on function public.match_messages_guard() to service_role;
grant execute on function public.sync_lobby_channel_from_game() to service_role;

-- Player-facing RPCs: signed-in users only (anon has no EXECUTE).
revoke all on function public.create_h2h_match(text, text, text, numeric, jsonb, text, text, text[]) from public, anon, authenticated;
revoke all on function public.join_h2h_match(uuid, text, text) from public, anon, authenticated;
revoke all on function public.set_match_stream(uuid, text) from public, anon, authenticated;
revoke all on function public.start_h2h_match(uuid) from public, anon, authenticated;
revoke all on function public.submit_match_score(uuid, integer, integer) from public, anon, authenticated;
revoke all on function public.confirm_match_score(uuid) from public, anon, authenticated;
revoke all on function public.dispute_match(uuid, text) from public, anon, authenticated;
revoke all on function public.cancel_h2h_match(uuid) from public, anon, authenticated;
revoke all on function public.send_match_message(uuid, text) from public, anon, authenticated;
revoke all on function public.enter_tournament(text, text, text) from public, anon, authenticated;
revoke all on function public.accept_tournament_entry(uuid) from public, anon, authenticated;
revoke all on function public.decline_tournament_entry(uuid) from public, anon, authenticated;
revoke all on function public.cancel_tournament_entry(uuid) from public, anon, authenticated;

grant execute on function public.create_h2h_match(text, text, text, numeric, jsonb, text, text, text[]) to authenticated, service_role;
grant execute on function public.join_h2h_match(uuid, text, text) to authenticated, service_role;
grant execute on function public.set_match_stream(uuid, text) to authenticated, service_role;
grant execute on function public.start_h2h_match(uuid) to authenticated, service_role;
grant execute on function public.submit_match_score(uuid, integer, integer) to authenticated, service_role;
grant execute on function public.confirm_match_score(uuid) to authenticated, service_role;
grant execute on function public.dispute_match(uuid, text) to authenticated, service_role;
grant execute on function public.cancel_h2h_match(uuid) to authenticated, service_role;
grant execute on function public.send_match_message(uuid, text) to authenticated, service_role;
grant execute on function public.enter_tournament(text, text, text) to authenticated, service_role;
grant execute on function public.accept_tournament_entry(uuid) to authenticated, service_role;
grant execute on function public.decline_tournament_entry(uuid) to authenticated, service_role;
grant execute on function public.cancel_tournament_entry(uuid) to authenticated, service_role;

-- ============================================================================
-- End of 20261223000003_app_backend_rpc.sql
-- ============================================================================
