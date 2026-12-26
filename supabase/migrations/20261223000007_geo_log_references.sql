-- 20261223000007_geo_log_references.sql
-- Enrich compliance_action_logs for paid entry approvals with match/tournament
-- reference ids and entry fee amounts (nullable columns in the master log).

CREATE OR REPLACE FUNCTION public.create_h2h_match(p_game_id text, p_format_name text, p_format text DEFAULT '1v1'::text, p_entry_fee numeric DEFAULT 5, p_rules_json jsonb DEFAULT '{}'::jsonb, p_twitch_stream text DEFAULT NULL::text, p_teammate_username text DEFAULT NULL::text, p_platforms text[] DEFAULT NULL::text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  -- State / VPN geo gate: restricted states and VPNs cannot lock escrow.
  perform public.assert_paid_action_allowed(v_uid, 'paid_h2h', 'dynamic', v_match_id::text, round(v_fee * 100)::bigint);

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
$function$;

CREATE OR REPLACE FUNCTION public.join_h2h_match(p_match_id uuid, p_twitch_stream text DEFAULT NULL::text, p_teammate_username text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  -- State / VPN geo gate: restricted states and VPNs cannot lock escrow.
  perform public.assert_paid_action_allowed(v_uid, 'paid_h2h', 'dynamic', v_match.id::text, round(coalesce(v_match.entry_fee, 0) * 100)::bigint);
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
$function$;

CREATE OR REPLACE FUNCTION public.enter_tournament(p_tournament_id text, p_payment_mode text DEFAULT 'captain_covers'::text, p_teammate_username text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  -- State / VPN geo gate: restricted states and VPNs cannot lock escrow.
  perform public.assert_paid_action_allowed(
    v_uid,
    case when v_t.entry_fee > 0 or coalesce(v_t.prize_pool_mode, 'dynamic') = 'guaranteed'
         then 'paid_tournament' else 'free_tournament' end,
    coalesce(v_t.prize_pool_mode, 'dynamic'),
    v_t.id,
    round(coalesce(v_t.entry_fee, 0) * 100)::bigint
  );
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
$function$;

CREATE OR REPLACE FUNCTION public.accept_tournament_entry(p_entry_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  -- State / VPN geo gate: restricted states and VPNs cannot lock escrow.
  perform public.assert_paid_action_allowed(
    v_uid,
    case when v_t.entry_fee > 0 or coalesce(v_t.prize_pool_mode, 'dynamic') = 'guaranteed'
         then 'paid_tournament' else 'free_tournament' end,
    coalesce(v_t.prize_pool_mode, 'dynamic'),
    v_t.id,
    round(coalesce(v_t.entry_fee, 0) * 100)::bigint
  );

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
$function$;

