-- 20261225000008_team_match_integration.sql
-- Additive only: integrates 2v2 / 3v3 / 4v4 team matches and the two existing
-- payout modes (Mode A Captain-Pay + custom split, Mode B Equal Split) into
-- the AI Twitch Watcher, the 3-Way Blind Settlement Engine and the Staff
-- Dispute Console. The existing 10% platform fee formula is NOT changed.

-- ----------------------------------------------------------------------------
-- 1) Schema additions
-- ----------------------------------------------------------------------------
alter table public.matches drop constraint if exists matches_format_check;
alter table public.matches
  add constraint matches_format_check check (format in ('1v1', '2v2', '3v3', '4v4', 'tournament'));

alter table public.matches
  add column if not exists teammate3_id uuid references public.profiles (id) on delete set null,
  add column if not exists team_size integer not null default 1,
  add column if not exists team_payment_mode text,
  add column if not exists team_split jsonb,
  add column if not exists team_roster jsonb;

alter table public.matches drop constraint if exists matches_team_size_check;
alter table public.matches
  add constraint matches_team_size_check check (team_size between 1 and 4);
alter table public.matches drop constraint if exists matches_team_payment_mode_check;
alter table public.matches
  add constraint matches_team_payment_mode_check
  check (team_payment_mode is null or team_payment_mode in ('captain_covers', 'split_entry'));

alter table public.match_settlements
  add column if not exists team_size integer not null default 1,
  add column if not exists team_payment_mode text,
  add column if not exists team_split jsonb,
  add column if not exists team_roster jsonb,
  add column if not exists team_winner_id uuid;

alter table public.match_settlements drop constraint if exists match_settlements_team_size_check;
alter table public.match_settlements
  add constraint match_settlements_team_size_check check (team_size between 1 and 4);
alter table public.match_settlements drop constraint if exists match_settlements_team_payment_mode_check;
alter table public.match_settlements
  add constraint match_settlements_team_payment_mode_check
  check (team_payment_mode is null or team_payment_mode in ('captain_covers', 'split_entry'));

create table if not exists public.match_team_members (
  id uuid primary key default gen_random_uuid(),
  match_id uuid not null references public.matches (id) on delete cascade,
  team_side text not null check (team_side in ('A', 'B')),
  user_id uuid not null references public.profiles (id) on delete cascade,
  slot integer not null check (slot between 1 and 4),
  role text not null default 'teammate' check (role in ('captain', 'teammate')),
  username text,
  gamertag text,
  twitch_login text,
  paid_amount numeric(10, 2) not null default 0 check (paid_amount >= 0),
  created_at timestamptz not null default now(),
  unique (match_id, team_side, slot),
  unique (match_id, user_id)
);

create index if not exists match_team_members_match_idx on public.match_team_members (match_id, team_side, slot);
create index if not exists match_team_members_user_idx on public.match_team_members (user_id);

create or replace function public._is_match_team_member(p_match_id uuid, p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select p_uid is not null and (
    exists (select 1 from public.matches m where m.id = p_match_id
      and p_uid in (m.player_a, m.player_b, m.teammate1_id, m.teammate2_id, m.teammate3_id))
    or exists (select 1 from public.match_team_members tm where tm.match_id = p_match_id and tm.user_id = p_uid)
  )
$$;

revoke all on function public._is_match_team_member(uuid, uuid) from public, anon, authenticated;
grant execute on function public._is_match_team_member(uuid, uuid) to authenticated, service_role;

alter table public.match_team_members enable row level security;
drop policy if exists match_team_members_select on public.match_team_members;
create policy match_team_members_select on public.match_team_members
  for select to authenticated
  using (public._is_match_team_member(match_id, auth.uid()));
drop policy if exists match_team_members_staff_all on public.match_team_members;
create policy match_team_members_staff_all on public.match_team_members
  for all to authenticated
  using (coalesce(auth.role(), '') = 'service_role' or public.has_permission('disputes.view'))
  with check (coalesce(auth.role(), '') = 'service_role' or public.has_permission('disputes.view'));

grant select on public.match_team_members to authenticated;
grant all on public.match_team_members to service_role;

-- ----------------------------------------------------------------------------
-- 2) Team helpers
-- ----------------------------------------------------------------------------
create or replace function public._team_format_size(p_format text)
returns integer
language sql
immutable
as $$
  select case lower(coalesce(p_format, '1v1'))
    when '2v2' then 2
    when '3v3' then 3
    when '4v4' then 4
    else 1
  end
$$;

create or replace function public._normalize_team_payment_mode(p_mode text)
returns text
language sql
immutable
as $$
  select case lower(coalesce(nullif(btrim(p_mode), ''), 'captain_covers'))
    when 'split' then 'split_entry'
    when 'split_entry' then 'split_entry'
    when 'equal_split' then 'split_entry'
    else 'captain_covers'
  end
$$;

-- Canonical roster JSON: {"player1":[{user_id,slot,role,username,gamertag,twitch_login}], "player2":[...]}
create or replace function public._match_team_roster_json(p_match_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_m public.matches;
  v_a jsonb := '[]'::jsonb;
  v_b jsonb := '[]'::jsonb;
  v_member jsonb;
  v_profile public.profiles;
begin
  select * into v_m from public.matches where id = p_match_id;
  if not found then
    return null;
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'user_id', m.user_id,
      'slot', m.slot,
      'role', m.role,
      'username', coalesce(p.username, m.username),
      'gamertag', coalesce(nullif(m.gamertag, ''), p.username),
      'twitch_login', coalesce(nullif(m.twitch_login, ''), p.twitch_username)
    ) order by m.slot
  ), '[]'::jsonb)
  into v_a
  from public.match_team_members m
  left join public.profiles p on p.id = m.user_id
  where m.match_id = p_match_id and m.team_side = 'A';

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'user_id', m.user_id,
      'slot', m.slot,
      'role', m.role,
      'username', coalesce(p.username, m.username),
      'gamertag', coalesce(nullif(m.gamertag, ''), p.username),
      'twitch_login', coalesce(nullif(m.twitch_login, ''), p.twitch_username)
    ) order by m.slot
  ), '[]'::jsonb)
  into v_b
  from public.match_team_members m
  left join public.profiles p on p.id = m.user_id
  where m.match_id = p_match_id and m.team_side = 'B';

  -- Legacy rows (and pre-migration 2v2 matches) store the captain + one teammate.
  if jsonb_array_length(v_a) = 0 and v_m.player_a is not null then
    select * into v_profile from public.profiles where id = v_m.player_a;
    v_a := jsonb_build_array(jsonb_build_object(
      'user_id', v_m.player_a, 'slot', 1, 'role', 'captain',
      'username', v_profile.username, 'gamertag', v_profile.username,
      'twitch_login', v_profile.twitch_username
    ));
    if v_m.teammate1_id is not null then
      select * into v_profile from public.profiles where id = v_m.teammate1_id;
      v_a := v_a || jsonb_build_array(jsonb_build_object(
        'user_id', v_m.teammate1_id, 'slot', 2, 'role', 'teammate',
        'username', v_profile.username, 'gamertag', v_profile.username,
        'twitch_login', v_profile.twitch_username
      ));
    end if;
  end if;
  if jsonb_array_length(v_b) = 0 and v_m.player_b is not null then
    select * into v_profile from public.profiles where id = v_m.player_b;
    v_b := jsonb_build_array(jsonb_build_object(
      'user_id', v_m.player_b, 'slot', 1, 'role', 'captain',
      'username', v_profile.username, 'gamertag', v_profile.username,
      'twitch_login', v_profile.twitch_username
    ));
    if v_m.teammate2_id is not null then
      select * into v_profile from public.profiles where id = v_m.teammate2_id;
      v_b := v_b || jsonb_build_array(jsonb_build_object(
        'user_id', v_m.teammate2_id, 'slot', 2, 'role', 'teammate',
        'username', v_profile.username, 'gamertag', v_profile.username,
        'twitch_login', v_profile.twitch_username
      ));
    end if;
  end if;
  -- teammate3_id is an additive legacy-compatible slot on team B when A already has 2.
  if v_m.teammate3_id is not null then
    if jsonb_array_length(v_a) < public._team_format_size(v_m.format) and jsonb_array_length(v_b) >= 2 then
      select * into v_profile from public.profiles where id = v_m.teammate3_id;
      v_a := v_a || jsonb_build_array(jsonb_build_object(
        'user_id', v_m.teammate3_id, 'slot', jsonb_array_length(v_a) + 1, 'role', 'teammate',
        'username', v_profile.username, 'gamertag', v_profile.username,
        'twitch_login', v_profile.twitch_username
      ));
    elsif jsonb_array_length(v_b) < 4 then
      select * into v_profile from public.profiles where id = v_m.teammate3_id;
      v_b := v_b || jsonb_build_array(jsonb_build_object(
        'user_id', v_m.teammate3_id, 'slot', jsonb_array_length(v_b) + 1, 'role', 'teammate',
        'username', v_profile.username, 'gamertag', v_profile.username,
        'twitch_login', v_profile.twitch_username
      ));
    end if;
  end if;

  return jsonb_build_object('player1', v_a, 'player2', v_b);
end;
$$;

-- True when every member on both sides has paid their required share.
create or replace function public._h2h_team_entry_ready(p_match_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_m public.matches;
  v_size integer;
  v_mode text;
  v_expected numeric;
  v_paid_a numeric := 0;
  v_paid_b numeric := 0;
begin
  select * into v_m from public.matches where id = p_match_id;
  if not found then return false; end if;
  v_size := greatest(public._team_format_size(v_m.format), coalesce(nullif(v_m.team_size, 1), 1));
  if v_size < 2 then return true; end if;
  if not exists (select 1 from public.match_team_members where match_id = p_match_id) then
    -- Legacy 2v2 match created before match_team_members existed: captains paid the team stake.
    return v_m.player_a is not null and v_m.player_b is not null;
  end if;
  v_mode := public._normalize_team_payment_mode(coalesce(v_m.team_payment_mode, v_m.rules_json ->> 'team_payment_mode', v_m.rules_json ->> 'payment_mode'));
  v_expected := round(coalesce(v_m.entry_fee, 0) * v_size, 2);
  select coalesce(sum(paid_amount), 0) into v_paid_a from public.match_team_members where match_id = p_match_id and team_side = 'A';
  select coalesce(sum(paid_amount), 0) into v_paid_b from public.match_team_members where match_id = p_match_id and team_side = 'B';
  -- Mode B can be partially paid while side B has not joined yet; side B validation
  -- only applies once B has members (join/start checks handle the rest).
  if v_paid_a + 0.004 < v_expected then return false; end if;
  if exists (select 1 from public.match_team_members where match_id = p_match_id and team_side = 'B')
     and v_paid_b + 0.004 < v_expected then
    return false;
  end if;
  return v_mode in ('captain_covers', 'split_entry');
end;
$$;

-- ----------------------------------------------------------------------------
-- 3) Settlement team context trigger (fills team columns for H2H and bracket)
-- ----------------------------------------------------------------------------
create or replace function public._trg_settlement_team_context()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match public.matches;
  v_derived jsonb := '{}'::jsonb;
  v_existing jsonb := '{}'::jsonb;
  v_meta_roster jsonb := '{}'::jsonb;
  v_roster jsonb := '{}'::jsonb;
  v_side text;
  v_side_roster jsonb;
  v_size integer := 1;
  v_mode text;
  v_split jsonb;
  v_match_size integer;
begin
  if jsonb_typeof(new.team_roster) = 'object' then
    v_existing := new.team_roster;
  end if;
  if jsonb_typeof(new.metadata) = 'object' and jsonb_typeof(new.metadata -> 'team_roster') = 'object' then
    v_meta_roster := new.metadata -> 'team_roster';
  end if;

  if new.h2h_match_id is not null then
    select * into v_match from public.matches where id = new.h2h_match_id;
    if found then
      v_derived := coalesce(public._match_team_roster_json(new.h2h_match_id), '{}'::jsonb);
      v_match_size := greatest(public._team_format_size(v_match.format), coalesce(nullif(v_match.team_size, 1), 1));
      if v_match_size >= 2 then
        v_size := v_match_size;
      end if;
      v_mode := coalesce(
        nullif(new.team_payment_mode, ''),
        nullif(v_match.team_payment_mode, ''),
        nullif(v_match.rules_json ->> 'team_payment_mode', ''),
        nullif(v_match.rules_json ->> 'payment_mode', '')
      );
      v_split := coalesce(new.team_split, v_match.team_split, v_match.rules_json -> 'team_split');
    end if;
  end if;

  if v_size < 2 then
    v_size := greatest(
      coalesce((new.metadata ->> 'team_size')::integer, 1),
      jsonb_array_length(coalesce(v_derived -> 'player1', '[]'::jsonb)),
      jsonb_array_length(coalesce(v_derived -> 'player2', '[]'::jsonb)),
      jsonb_array_length(coalesce(v_existing -> 'player1', '[]'::jsonb)),
      jsonb_array_length(coalesce(v_existing -> 'player2', '[]'::jsonb)),
      jsonb_array_length(coalesce(v_meta_roster -> 'player1', '[]'::jsonb)),
      jsonb_array_length(coalesce(v_meta_roster -> 'player2', '[]'::jsonb))
    );
    if jsonb_typeof(new.metadata -> 'team_gamertags') = 'array' then
      v_size := greatest(v_size, jsonb_array_length(new.metadata -> 'team_gamertags'));
    end if;
  end if;
  v_size := greatest(1, least(4, v_size));

  foreach v_side in array array['player1', 'player2'] loop
    -- H2H: match_team_members is authoritative; watcher metadata never replaces it.
    -- Bracket/watcher-only settlements fall back to metadata roster when no derived rows exist.
    v_side_roster := coalesce(v_derived -> v_side, '[]'::jsonb);
    if jsonb_array_length(v_side_roster) = 0 then
      v_side_roster := coalesce(v_existing -> v_side, '[]'::jsonb);
    end if;
    if jsonb_array_length(v_side_roster) = 0 then
      v_side_roster := coalesce(v_meta_roster -> v_side, '[]'::jsonb);
    end if;
    v_roster := jsonb_set(v_roster, array[v_side], v_side_roster, true);
  end loop;

  if v_size >= 2 then
    v_mode := public._normalize_team_payment_mode(coalesce(v_mode, new.metadata ->> 'team_payment_mode', new.metadata ->> 'payment_mode'));
    v_split := coalesce(v_split, new.metadata -> 'team_split');
    new.team_size := v_size;
    new.team_payment_mode := v_mode;
    new.team_split := v_split;
    new.team_roster := v_roster;
  else
    new.team_size := 1;
  end if;
  return new;
end;
$$;

drop trigger if exists match_settlements_team_context on public.match_settlements;
create trigger match_settlements_team_context
  before insert or update of metadata, team_roster, team_payment_mode, team_split, h2h_match_id
  on public.match_settlements
  for each row execute function public._trg_settlement_team_context();

-- ----------------------------------------------------------------------------
-- 4) Existing team payout distribution function
--    Preserves the 10% fee math (fee = pot * fee_pct / 100, net = pot - fee).
--    Mode A: Captain keeps remainder; teammates get custom team_split percent.
--    Mode B: equal share of net for every registered team member.
-- ----------------------------------------------------------------------------
create or replace function public.distribute_team_match_payout(
  p_match_id uuid,
  p_winning_team_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match public.matches;
  v_roster jsonb;
  v_members jsonb;
  v_member jsonb;
  v_side text;
  v_member_count integer;
  v_mode text;
  v_split jsonb;
  v_pot numeric;
  v_fee numeric;
  v_net numeric;
  v_payout numeric;
  v_share_pct numeric;
  v_alloc_pct numeric := 0;
  v_alloc_amount numeric := 0;
  v_captain_payout numeric;
  v_member_uid uuid;
  v_member_slot integer;
  v_member_role text;
  v_member_name text;
  v_idx integer := 0;
  v_tpl_text text;
  v_key text;
  v_ref text;
  v_payouts jsonb := '[]'::jsonb;
  v_tpl numeric;
  v_used numeric;
  v_seen_captain boolean := false;
  v_teammate_no integer := 0;
begin
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_match.format not in ('2v2', '3v3', '4v4') then
    raise exception 'NOT_TEAM_MATCH: team payout distribution requires a 2v2, 3v3 or 4v4 match';
  end if;
  if p_winning_team_id is null or p_winning_team_id not in (v_match.player_a, v_match.player_b) then
    raise exception 'INVALID_WINNING_TEAM: winning team id must be one of the two team captains';
  end if;

  v_side := case when p_winning_team_id = v_match.player_a then 'player1' else 'player2' end;
  v_roster := coalesce(v_match.team_roster, public._match_team_roster_json(v_match.id), '{}'::jsonb);
  v_members := coalesce(v_roster -> v_side, '[]'::jsonb);
  if jsonb_array_length(v_members) = 0 then
    v_members := jsonb_build_array(jsonb_build_object(
      'user_id', p_winning_team_id, 'slot', 1, 'role', 'captain',
      'username', (select username from public.profiles where id = p_winning_team_id)
    ));
  end if;
  v_member_count := jsonb_array_length(v_members);
  v_mode := public._normalize_team_payment_mode(coalesce(
    v_match.team_payment_mode,
    v_match.rules_json ->> 'team_payment_mode',
    v_match.rules_json ->> 'payment_mode'
  ));
  v_split := coalesce(v_match.team_split, v_match.rules_json -> 'team_split', '{}'::jsonb);

  -- Same fee calculation as _settle_app_match (unchanged 10% platform fee).
  v_pot := round(case
    when coalesce(v_match.prize_pool, 0) > 0 then v_match.prize_pool
    else v_match.entry_fee * greatest(v_member_count, public._team_format_size(v_match.format)) * 2
  end, 2);
  v_fee := round(v_pot * coalesce(v_match.platform_fee_pct, 10) / 100.0, 2);
  v_net := round(coalesce(v_match.winner_payout, round(v_pot - v_fee, 2)), 2);

  for v_member in select value from jsonb_array_elements(v_members) loop
    v_member_uid := case
      when coalesce(v_member ->> 'user_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (v_member ->> 'user_id')::uuid else null end;
    v_member_slot := coalesce((v_member ->> 'slot')::integer, 1);
    v_member_role := coalesce(
      nullif(v_member ->> 'role', ''),
      case when v_member_uid = p_winning_team_id then 'captain' else 'teammate' end
    );
    v_member_name := coalesce(nullif(v_member ->> 'username', ''), v_member_uid::text, 'teammate');
    if not v_seen_captain and (v_member_role = 'captain' or v_member_uid = p_winning_team_id) then
      v_seen_captain := true;
      continue;
    end if;
    if v_member_uid is null then
      continue;
    end if;
    v_teammate_no := v_teammate_no + 1;

    if v_mode = 'split_entry' then
      -- Mode B: Equal Split / Individual Buy-In.
      v_payout := round(v_net / greatest(v_member_count, 1), 2);
    else
      -- Mode A: Captain-Pay + Custom Percentage Split (2v2 legacy 0-50% teammate share).
      v_key := 'teammate' || greatest(v_member_slot - 1, v_teammate_no)::text;
      v_tpl := null;
      v_tpl_text := null;
      if jsonb_typeof(v_split) = 'object' then
        v_tpl_text := coalesce(
          v_split ->> v_member_uid::text,
          v_split ->> v_key,
          v_split -> 'teammates' ->> v_member_uid::text,
          v_split -> 'teammates' ->> v_key
        );
        if v_tpl_text is null and v_member_count = 2 then
          v_tpl_text := coalesce(
            v_split ->> 'teammateSharePct',
            v_split ->> 'teammate_share_pct',
            v_split ->> 'teammate'
          );
        end if;
        if v_tpl_text ~ '^[0-9]+(\.[0-9]+)?$' then
          v_tpl := v_tpl_text::numeric;
        end if;
      end if;
      if v_tpl is null and v_member_count = 2 then
        v_tpl_text := coalesce(
          v_match.rules_json ->> 'teammate_share_pct',
          v_match.rules_json ->> 'teammateSharePct'
        );
        if v_tpl_text ~ '^[0-9]+(\.[0-9]+)?$' then
          v_tpl := greatest(0, least(50, v_tpl_text::numeric));
        end if;
      end if;
      if v_tpl is null then
        -- Legacy 2v2 teamPayoutSplit defaults a missing/non-finite share to 0%.
        v_tpl := case when v_member_count = 2 then 0 else 100.0 / greatest(v_member_count, 1) end;
      end if;
      -- Legacy 2v2 custom split math caps the teammate share at 50% (src/lib/teamMatch.ts).
      if v_member_count = 2 then
        v_tpl := greatest(0, least(50, v_tpl));
      end if;
      v_used := least(greatest(coalesce(v_tpl, 0), 0), 100 - v_alloc_pct);
      v_alloc_pct := v_alloc_pct + v_used;
      v_payout := round(v_net * v_used / 100.0, 2);
    end if;
    if v_payout < 0 then v_payout := 0; end if;
    v_alloc_amount := v_alloc_amount + v_payout;
    v_ref := 'h2h-payout:' || v_match.id::text || ':' || v_member_uid::text;

    if not exists (
      select 1 from public.ledger_transactions
      where type = 'prize_payout' and reference = v_ref
    ) then
      update public.wallets
      set available_balance = available_balance + v_payout
      where user_id = v_member_uid;
      insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
      values (
        v_member_uid, 'prize_payout', v_payout, 'posted', v_ref,
        'Team prize · ' || coalesce(v_match.format_name, 'Match'),
        'Paid to Available Cash (team share)',
        jsonb_build_object(
          'match_id', v_match.id, 'pot', v_pot, 'fee', v_fee, 'entry_fee', v_match.entry_fee,
          'format', v_match.format, 'payment_mode', v_mode, 'winning_team_id', p_winning_team_id,
          'team_side', v_side, 'slot', v_member_slot, 'share_pct', case when v_mode = 'split_entry' then round(100.0 / greatest(v_member_count, 1), 4) else v_used end
        ),
        now()
      )
      on conflict (type, reference) where reference is not null do nothing;
    end if;
    v_payouts := v_payouts || jsonb_build_array(jsonb_build_object(
      'user_id', v_member_uid, 'username', v_member_name, 'role', 'teammate',
      'slot', v_member_slot, 'payout', v_payout, 'share_pct', case when v_mode = 'split_entry' then round(100.0 / greatest(v_member_count, 1), 4) else v_used end
    ));
    v_idx := v_idx + 1;
  end loop;

  v_captain_payout := round(v_net - v_alloc_amount, 2);
  if v_captain_payout < 0 then v_captain_payout := 0; end if;
  v_ref := 'h2h-payout:' || v_match.id::text;
  if not exists (
    select 1 from public.ledger_transactions
    where type = 'prize_payout' and reference = v_ref
  ) then
    update public.wallets
    set available_balance = available_balance + v_captain_payout
    where user_id = p_winning_team_id;
    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      p_winning_team_id, 'prize_payout', v_captain_payout, 'posted', v_ref,
      'Match prize · ' || coalesce(v_match.format_name, 'Match'),
      'Paid to Available Cash (Team Captain share)',
      jsonb_build_object(
        'match_id', v_match.id, 'pot', v_pot, 'fee', v_fee, 'entry_fee', v_match.entry_fee,
        'format', v_match.format, 'payment_mode', v_mode, 'winning_team_id', p_winning_team_id,
        'team_side', v_side, 'captain', true,
        'share_pct', round(100.0 - case when v_mode = 'split_entry' then 100.0 * (v_member_count - 1) / greatest(v_member_count, 1) else v_alloc_pct end, 4)
      ),
      now()
    )
    on conflict (type, reference) where reference is not null do nothing;
  end if;
  v_payouts := jsonb_build_array(jsonb_build_object(
    'user_id', p_winning_team_id, 'username', (select username from public.profiles where id = p_winning_team_id),
    'role', 'captain', 'slot', 1, 'payout', v_captain_payout,
    'share_pct', round(100.0 - case when v_mode = 'split_entry' then 100.0 * (v_member_count - 1) / greatest(v_member_count, 1) else v_alloc_pct end, 4)
  )) || v_payouts;

  return jsonb_build_object(
    'match_id', v_match.id,
    'status', 'completed',
    'winning_team_id', p_winning_team_id,
    'team_side', v_side,
    'payment_mode', v_mode,
    'team_size', v_member_count,
    'pot', v_pot,
    'platform_fee', v_fee,
    'winner_payout', v_net,
    'payouts', v_payouts
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 5) _settle_app_match: same fee/VIP/affiliate/MMR math, team-aware payout.
-- ----------------------------------------------------------------------------
create or replace function public._settle_app_match(p_match_id uuid, p_winner_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match public.matches;
  v_team_size integer;
  v_is_team boolean := false;
  v_stake numeric;
  v_pot numeric;
  v_fee numeric;
  v_payout numeric;
  v_team_result jsonb := null;
  v_paid_rows integer := 0;
  v_member record;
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

  v_team_size := greatest(public._team_format_size(v_match.format), coalesce(nullif(v_match.team_size, 1), 1));
  v_is_team := v_match.format in ('2v2', '3v3', '4v4');
  v_stake := round(v_match.entry_fee * case when v_is_team then v_team_size else 1 end, 2);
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

  -- Release escrow. Team matches release each member's recorded paid share
  -- (Mode A: captain paid the full team entry; Mode B: every member paid an equal share).
  if v_is_team then
    select count(*) into v_paid_rows
    from public.match_team_members
    where match_id = v_match.id and paid_amount > 0;

    if v_paid_rows > 0 then
      for v_member in
        select user_id, sum(paid_amount) as paid
        from public.match_team_members
        where match_id = v_match.id and paid_amount > 0
        group by user_id
      loop
        update public.wallets
        set locked_escrow_balance = greatest(0, locked_escrow_balance - v_member.paid)
        where user_id = v_member.user_id;
      end loop;
    else
      -- Legacy team match without member payment rows: both captains escrowed the team stake.
      update public.wallets
      set locked_escrow_balance = greatest(0, locked_escrow_balance - v_stake)
      where user_id in (v_match.player_a, v_match.player_b);
    end if;
  else
    update public.wallets
    set locked_escrow_balance = greatest(0, locked_escrow_balance - v_stake)
    where user_id in (v_match.player_a, v_match.player_b);
  end if;

  -- Pay the Winning Team ID through the team payout distribution function so
  -- Mode A (Captain-Pay + custom %) and Mode B (Equal Split) are honored.
  if v_is_team then
    v_team_result := public.distribute_team_match_payout(v_match.id, p_winner_id);
  else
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
  end if;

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
    'winning_team_id', case when v_is_team then p_winner_id else null end,
    'status', 'completed',
    'pot', v_pot,
    'platform_fee', v_fee,
    'winner_payout', v_payout,
    'team_payout', v_team_result,
    'cashback_credited', v_a_cb + v_b_cb,
    'affiliate_commission', v_a_aff + v_b_aff,
    'referral_rewards', v_a_ref2 + v_b_ref2
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 6) _complete_blind_settlement: Winning Team ID dispatch for all three paths
--    (3-Way AI Consensus, 10-minute timeout, Staff Dispute resolution).
-- ----------------------------------------------------------------------------
create or replace function public._complete_blind_settlement(
  p_settlement_id uuid,
  p_winner_slot text,
  p_rule text,
  p_note text default null,
  p_score_1 numeric default null,
  p_score_2 numeric default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s public.match_settlements;
  v_m public.matches;
  v_winner_id uuid;
  v_winning_team_id uuid;
  v_team boolean := false;
  v_adv jsonb;
begin
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  if v_s.status = 'COMPLETED' then
    return jsonb_build_object('settlement_id', v_s.id, 'status', v_s.status, 'idempotent', true);
  end if;
  if p_winner_slot not in ('player1', 'player2') then
    raise exception 'INVALID_WINNER_SLOT';
  end if;
  v_team := coalesce(v_s.team_size, 1) > 1 or v_s.team_roster is not null
    or (v_s.h2h_match_id is not null and exists (
      select 1 from public.matches m where m.id = v_s.h2h_match_id and m.format in ('2v2', '3v3', '4v4')
    ));
  v_winner_id := case when p_winner_slot = 'player1' then v_s.player_1_id else v_s.player_2_id end;
  v_winning_team_id := v_winner_id;
  if v_team then
    select case
        when coalesce(elem ->> 'user_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (elem ->> 'user_id')::uuid else null end
      into v_winning_team_id
      from jsonb_array_elements(coalesce(v_s.team_roster -> p_winner_slot, '[]'::jsonb)) elem
      where coalesce(elem ->> 'role', '') = 'captain'
      limit 1;
    v_winning_team_id := coalesce(v_winning_team_id, v_winner_id);
  end if;
  if v_winning_team_id is null then
    raise exception 'SETTLEMENT_PLAYER_MISSING';
  end if;

  update public.match_settlements
  set status = 'COMPLETED',
      winner_slot = p_winner_slot,
      resolution_rule = p_rule,
      finalized_at = now(),
      revealed_at = now(),
      escrow_locked = false,
      blind_deadline = null,
      team_winner_id = case when v_team then v_winning_team_id else team_winner_id end
  where id = v_s.id;

  perform public._settlement_event(
    v_s.id, 'completed', 'system',
    jsonb_build_object(
      'winner_slot', p_winner_slot, 'rule', p_rule, 'note', p_note,
      'winner_id', v_winner_id, 'winning_team_id', case when v_team then v_winning_team_id else null end,
      'team_size', v_s.team_size, 'payment_mode', v_s.team_payment_mode
    )
  );

  if v_s.h2h_match_id is not null then
    select * into v_m from public.matches where id = v_s.h2h_match_id for update;
    if found then
      if v_m.status not in ('completed', 'cancelled', 'voided') then
        if v_winner_id not in (v_m.player_a, v_m.player_b) then
          raise exception 'INVALID_WINNER: winner is not a player in the H2H match';
        end if;
        update public.matches
        set dispute_status = case when dispute_status in ('open', 'flagged_disconnect') then 'resolved' else dispute_status end
        where id = v_m.id;
        -- H2H: pass the Winning Team ID (the winning team captain) into the existing
        -- settlement path; _settle_app_match calls distribute_team_match_payout for teams.
        perform public._settle_app_match(v_m.id, v_winner_id);
      else
        perform public._settlement_event(
          v_s.id, 'h2h_settlement_skipped', 'system',
          jsonb_build_object('reason', 'match_already_' || v_m.status::text, 'winning_team_id', v_winning_team_id)
        );
      end if;
    end if;
  elsif v_s.tournament_match_id is not null then
    v_adv := public._advance_tournament_bracket(
      v_s.tournament_id, v_s.tournament_match_id, p_winner_slot,
      coalesce(p_score_1, v_s.ai_1_primary), coalesce(p_score_2, v_s.ai_2_primary)
    );
    perform public._settlement_event(
      v_s.id, 'bracket_advanced', 'system',
      v_adv || jsonb_build_object(
        'winning_team_id', case when v_team then v_winning_team_id else null end,
        'winner_slot', p_winner_slot, 'payment_mode', v_s.team_payment_mode
      )
    );
  end if;

  return jsonb_build_object(
    'settlement_id', v_s.id,
    'status', 'COMPLETED',
    'winner_slot', p_winner_slot,
    'resolution_rule', p_rule,
    'winner_id', v_winner_id,
    'winning_team_id', case when v_team then v_winning_team_id else null end
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 7) Captain-only blind submission + tie-breaker guard
-- ----------------------------------------------------------------------------
create or replace function public._blind_captain_slot(p_s public.match_settlements, p_uid uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cap1 uuid;
  v_cap2 uuid;
  v_team boolean;
  v_teammate boolean := false;
begin
  v_team := coalesce(p_s.team_size, 1) > 1 or p_s.team_roster is not null
    or (p_s.h2h_match_id is not null and exists (
      select 1 from public.matches m where m.id = p_s.h2h_match_id and m.format in ('2v2', '3v3', '4v4')
    ));
  if not v_team then
    if p_uid = p_s.player_1_id then return 'player1'; end if;
    if p_uid = p_s.player_2_id then return 'player2'; end if;
    raise exception 'NOT_PARTICIPANT: only the two players can submit a blind score';
  end if;

  select case when coalesce(elem ->> 'user_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (elem ->> 'user_id')::uuid else null end into v_cap1
  from jsonb_array_elements(coalesce(p_s.team_roster -> 'player1', '[]'::jsonb)) elem
  where coalesce(elem ->> 'role', '') = 'captain' limit 1;
  select case when coalesce(elem ->> 'user_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (elem ->> 'user_id')::uuid else null end into v_cap2
  from jsonb_array_elements(coalesce(p_s.team_roster -> 'player2', '[]'::jsonb)) elem
  where coalesce(elem ->> 'role', '') = 'captain' limit 1;
  v_cap1 := coalesce(v_cap1, p_s.player_1_id);
  v_cap2 := coalesce(v_cap2, p_s.player_2_id);

  if v_cap1 is not null and p_uid = v_cap1 then return 'player1'; end if;
  if v_cap2 is not null and p_uid = v_cap2 then return 'player2'; end if;

  select exists (
    select 1 from jsonb_array_elements(coalesce(p_s.team_roster -> 'player1', '[]'::jsonb)) elem
      where coalesce(elem ->> 'user_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        and (elem ->> 'user_id')::uuid = p_uid
    union all
    select 1 from jsonb_array_elements(coalesce(p_s.team_roster -> 'player2', '[]'::jsonb)) elem
      where coalesce(elem ->> 'user_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        and (elem ->> 'user_id')::uuid = p_uid
    union all
    select 1 from public.match_team_members tm where p_s.h2h_match_id is not null and tm.match_id = p_s.h2h_match_id and tm.user_id = p_uid
    union all
    select 1 from public.matches m where p_s.h2h_match_id is not null and m.id = p_s.h2h_match_id
      and p_uid in (m.teammate1_id, m.teammate2_id, m.teammate3_id)
  ) into v_teammate;
  if v_teammate then
    raise exception 'NOT_TEAM_CAPTAIN: only each team''s Team Captain can submit blind scores or the damage tie-breaker';
  end if;
  raise exception 'NOT_PARTICIPANT: only each team''s Team Captain can submit a blind score';
end;
$$;

create or replace function public.submit_blind_score(
  p_settlement_id uuid,
  p_my_score integer,
  p_opp_score integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_s public.match_settlements;
  v_slot text;
  v_c1 integer;
  v_c2 integer;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if p_my_score is null or p_opp_score is null or p_my_score < 0 or p_opp_score < 0
     or p_my_score > 99999 or p_opp_score > 99999 then
    raise exception 'INVALID_SCORE: scores must be whole numbers between 0 and 99999';
  end if;
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  v_slot := public._blind_captain_slot(v_s, v_uid);

  if v_s.status = 'BLIND_SUBMISSION' and v_s.blind_deadline is not null and v_s.blind_deadline <= now() then
    perform public._evaluate_blind_primary(v_s.id, true, now());
    select * into v_s from public.match_settlements where id = p_settlement_id;
  end if;
  if v_s.status <> 'BLIND_SUBMISSION' then
    if v_s.status in ('COMPLETED', 'DISPUTED', 'OVERTIME_REPLAY', 'TIEBREAKER_DAMAGE') then
      raise exception 'BLIND_WINDOW_CLOSED: the blind submission window is closed (status %)', v_s.status;
    end if;
    raise exception 'INVALID_STATE: blind submissions are not open (status %)', v_s.status;
  end if;

  if v_slot = 'player1' then
    v_c1 := p_my_score;
    v_c2 := p_opp_score;
  else
    v_c1 := p_opp_score;
    v_c2 := p_my_score;
  end if;

  insert into public.blind_submissions as b (
    settlement_id, round_no, phase, player_slot, player_id, claim_1, claim_2, submitted_at
  ) values (
    v_s.id, v_s.round_no, 'primary', v_slot, v_uid, v_c1, v_c2, now()
  )
  on conflict (settlement_id, round_no, phase, player_slot) do update set
    player_id = excluded.player_id,
    claim_1 = excluded.claim_1,
    claim_2 = excluded.claim_2,
    submitted_at = now();

  perform public._settlement_event(
    v_s.id, 'primary_submitted', v_slot,
    jsonb_build_object('round_no', v_s.round_no, 'player_slot', v_slot, 'submitted_by', v_uid)
  );

  if exists (
    select 1 from public.blind_submissions b
    where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary' and b.player_slot = 'player1'
  ) and exists (
    select 1 from public.blind_submissions b
    where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'primary' and b.player_slot = 'player2'
  ) then
    perform public._evaluate_blind_primary(v_s.id, false, now());
  end if;

  return public.get_my_blind_settlement(p_settlement_id => p_settlement_id);
end;
$$;

create or replace function public.submit_blind_damage(
  p_settlement_id uuid,
  p_damage integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_s public.match_settlements;
  v_slot text;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if p_damage is null or p_damage < 0 or p_damage > 1000000 then
    raise exception 'INVALID_DAMAGE: Total Match Damage must be a whole number between 0 and 1000000';
  end if;
  select * into v_s from public.match_settlements where id = p_settlement_id for update;
  if not found then
    raise exception 'SETTLEMENT_NOT_FOUND';
  end if;
  v_slot := public._blind_captain_slot(v_s, v_uid);

  if v_s.status = 'TIEBREAKER_DAMAGE' and v_s.blind_deadline is not null and v_s.blind_deadline <= now() then
    perform public._evaluate_blind_damage(v_s.id, true, now());
    select * into v_s from public.match_settlements where id = p_settlement_id;
  end if;
  if v_s.status <> 'TIEBREAKER_DAMAGE' then
    if v_s.status = 'COMPLETED' then
      raise exception 'BLIND_WINDOW_CLOSED: the damage tie-breaker window is closed (status %)', v_s.status;
    end if;
    raise exception 'INVALID_STATE: the damage tie-breaker is not open (status %)', v_s.status;
  end if;

  insert into public.blind_submissions as b (
    settlement_id, round_no, phase, player_slot, player_id, claim_damage, submitted_at
  ) values (
    v_s.id, v_s.round_no, 'damage', v_slot, v_uid, p_damage, now()
  )
  on conflict (settlement_id, round_no, phase, player_slot) do update set
    player_id = excluded.player_id,
    claim_damage = excluded.claim_damage,
    submitted_at = now();

  perform public._settlement_event(
    v_s.id, 'damage_submitted', v_slot,
    jsonb_build_object('round_no', v_s.round_no, 'player_slot', v_slot, 'submitted_by', v_uid)
  );

  if exists (
    select 1 from public.blind_submissions b
    where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'damage' and b.player_slot = 'player1'
  ) and exists (
    select 1 from public.blind_submissions b
    where b.settlement_id = v_s.id and b.round_no = v_s.round_no and b.phase = 'damage' and b.player_slot = 'player2'
  ) then
    perform public._evaluate_blind_damage(v_s.id, false, now());
  end if;

  return public.get_my_blind_settlement(p_settlement_id => p_settlement_id);
end;
$$;

-- ----------------------------------------------------------------------------
-- 8) Grants (follow existing internal/helper privilege conventions)
-- ----------------------------------------------------------------------------
revoke all on function public._team_format_size(text) from public, anon, authenticated;
revoke all on function public._normalize_team_payment_mode(text) from public, anon, authenticated;
revoke all on function public._match_team_roster_json(uuid) from public, anon, authenticated;
revoke all on function public._h2h_team_entry_ready(uuid) from public, anon, authenticated;
revoke all on function public._blind_captain_slot(public.match_settlements, uuid) from public, anon, authenticated;
revoke all on function public._trg_settlement_team_context() from public, anon, authenticated;
revoke all on function public.distribute_team_match_payout(uuid, uuid) from public, anon, authenticated;
grant execute on function public.distribute_team_match_payout(uuid, uuid) to service_role;
grant execute on function public._team_format_size(text) to service_role;
grant execute on function public._normalize_team_payment_mode(text) to service_role;
grant execute on function public._match_team_roster_json(uuid) to service_role;
grant execute on function public._h2h_team_entry_ready(uuid) to service_role;
grant execute on function public._blind_captain_slot(public.match_settlements, uuid) to service_role;
revoke all on function public.submit_blind_score(uuid, integer, integer) from public, anon;
grant execute on function public.submit_blind_score(uuid, integer, integer) to authenticated, service_role;
revoke all on function public.submit_blind_damage(uuid, integer) from public, anon;
grant execute on function public.submit_blind_damage(uuid, integer) to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 9) Team match creation / joining: 2v2, 3v3 and 4v4 with both payment modes
--    Mode A (captain_covers): captain escrows the full team entry; teammates free.
--    Mode B (split_entry): each member escrows an equal per-player share.
--    Prize pool math is unchanged: entry_fee is per player, both teams pay
--    entry_fee * team_size, so pot = entry_fee * team_size * 2 and the fee is
--    still platform_fee_pct (10%) of the pot.
-- ----------------------------------------------------------------------------
create or replace function public.create_h2h_match(
  p_game_id text,
  p_format_name text,
  p_format text default '1v1',
  p_entry_fee numeric default 5,
  p_rules_json jsonb default '{}'::jsonb,
  p_twitch_stream text default null,
  p_teammate_username text default null,
  p_platforms text[] default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_settings public.platform_settings;
  v_rules_settings public.match_rules_settings;
  v_game public.games_config;
  v_format text := lower(coalesce(nullif(btrim(p_format), ''), '1v1'));
  v_format_name text := btrim(coalesce(p_format_name, ''));
  v_fee numeric := round(coalesce(p_entry_fee, 0), 2);
  v_team_size integer;
  v_is_team boolean := false;
  v_mode text;
  v_team_split jsonb;
  v_stake numeric;
  v_pot numeric;
  v_stream text := nullif(btrim(coalesce(p_twitch_stream, '')), '');
  v_rules jsonb := coalesce(p_rules_json, '{}'::jsonb);
  v_team_username text := lower(btrim(ltrim(coalesce(p_teammate_username, ''), '@')));
  v_usernames text[] := '{}';
  v_el jsonb;
  v_u text;
  v_teammate public.profiles;
  v_profile public.profiles;
  v_match_id uuid := gen_random_uuid();
  v_split jsonb;
  v_deadline timestamptz;
  v_slot integer := 2;
  v_pct numeric;
  v_pct_text text;
  v_pct_sum numeric := 0;
  v_key text;
  v_first_teammate uuid;
  v_roster jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  perform public.assert_match_entry_eligible(v_uid);

  select * into v_game from public.games_config where id = p_game_id and is_active = true;
  if not found then
    raise exception 'MATCH_GAME_NOT_FOUND: Choose an active game.';
  end if;

  v_team_size := public._team_format_size(v_format);
  if v_format not in ('1v1', '2v2', '3v3', '4v4') then
    raise exception 'INVALID_FORMAT: Choose 1v1, 2v2, 3v3 or 4v4.';
  end if;
  v_is_team := v_team_size >= 2;
  if v_format_name = '' then
    v_format_name := case when v_is_team then v_format || ' Match' else '1v1 Match' end;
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

  perform public.assert_paid_action_allowed(
    v_uid, 'paid_h2h', 'dynamic', v_match_id::text,
    round(case when v_is_team then v_fee * v_team_size else v_fee end * 100)::bigint
  );

  if v_is_team then
    v_mode := public._normalize_team_payment_mode(coalesce(v_rules ->> 'team_payment_mode', v_rules ->> 'payment_mode', 'captain_covers'));

    if v_team_username <> '' then
      v_usernames := array_append(v_usernames, v_team_username);
    end if;
    if jsonb_typeof(v_rules -> 'teammate_usernames') = 'array' then
      for v_el in select value from jsonb_array_elements(v_rules -> 'teammate_usernames') loop
        v_u := lower(btrim(ltrim(coalesce(case when jsonb_typeof(v_el) = 'string' then v_el #>> '{}' else coalesce(v_el ->> 'username', '') end, ''), '@')));
        if v_u <> '' and not (v_u = any(v_usernames)) then
          v_usernames := array_append(v_usernames, v_u);
        end if;
      end loop;
    elsif jsonb_typeof(v_rules -> 'teammates') = 'array' then
      for v_el in select value from jsonb_array_elements(v_rules -> 'teammates') loop
        v_u := lower(btrim(ltrim(coalesce(case when jsonb_typeof(v_el) = 'string' then v_el #>> '{}' else coalesce(v_el ->> 'username', '') end, ''), '@')));
        if v_u <> '' and not (v_u = any(v_usernames)) then
          v_usernames := array_append(v_usernames, v_u);
        end if;
      end loop;
    end if;

    if coalesce(array_length(v_usernames, 1), 0) < v_team_size - 1 then
      raise exception 'TEAMMATES_REQUIRED: Enter % teammate username(s) for a % match.', v_team_size - 1, v_format;
    end if;
    if array_length(v_usernames, 1) > v_team_size - 1 then
      v_usernames := v_usernames[1:(v_team_size - 1)];
    end if;
    foreach v_u in array v_usernames loop
      if v_u = lower((select username from public.profiles where id = v_uid)) then
        raise exception 'TEAMMATE_IS_SELF: You cannot pick yourself as a teammate.';
      end if;
    end loop;

    if v_mode = 'split_entry' then
      -- Mode B: Equal Split / Individual Buy-In locks an equal prize share.
      v_team_split := null;
      v_stake := round(v_fee, 2);
    else
      -- Mode A: Captain-Pay + Custom Percentage Split.
      v_team_split := v_rules -> 'team_split';
      if v_team_split is null and v_rules ? 'teammate_share_pct' then
        v_team_split := jsonb_build_object('teammate1', greatest(0, least(50, coalesce((v_rules ->> 'teammate_share_pct')::numeric, 0))));
      elsif v_team_split is null and v_rules ? 'teammateSharePct' then
        v_team_split := jsonb_build_object('teammate1', greatest(0, least(50, coalesce((v_rules ->> 'teammateSharePct')::numeric, 0))));
      end if;
      if jsonb_typeof(v_team_split) = 'object' then
        for v_key, v_pct_text in select key, value from jsonb_each_text(v_team_split) loop
          if v_key in ('captain', 'captainSharePct', 'captain_share_pct', 'teammates') then
            continue;
          end if;
          if v_pct_text !~ '^[0-9]+(\.[0-9]+)?$' then
            raise exception 'INVALID_TEAM_SPLIT: Each custom team payout percentage must be a number between 0 and 100.';
          end if;
          v_pct := v_pct_text::numeric;
          if v_pct < 0 or v_pct > 100 then
            raise exception 'INVALID_TEAM_SPLIT: Each custom team payout percentage must be between 0 and 100.';
          end if;
          if v_team_size = 2 and v_pct > 50 then
            raise exception 'INVALID_TEAM_SPLIT: 2v2 teammate payout percentage cannot exceed 50%%.';
          end if;
          v_pct_sum := v_pct_sum + v_pct;
        end loop;
        if v_pct_sum > 100.0001 then
          raise exception 'INVALID_TEAM_SPLIT: Teammate payout percentages cannot total more than 100%%.';
        end if;
      else
        v_team_split := null;
      end if;
      v_stake := round(v_fee * v_team_size, 2);
    end if;
  else
    v_mode := null;
    v_team_split := null;
    v_stake := v_fee;
  end if;
  v_pot := round(v_fee * v_team_size * 2, 2);

  v_rules := v_rules || jsonb_build_object(
    'team_size', v_team_size,
    'teammate_usernames', to_jsonb(v_usernames),
    'team_entry', round(v_fee * v_team_size, 2)
  );
  if v_is_team then
    v_rules := v_rules || jsonb_build_object('team_payment_mode', v_mode);
    if v_team_split is not null then
      v_rules := v_rules || jsonb_build_object('team_split', v_team_split);
    end if;
  end if;

  select * into v_settings from public.platform_settings where id;
  select * into v_rules_settings from public.match_rules_settings where id;

  v_split := public._debit_to_escrow(
    v_uid, v_stake,
    'h2h:' || v_match_id::text || ':' || v_uid::text,
    'Match entry · ' || v_game.name,
    case when v_is_team and v_mode = 'split_entry' then 'Escrowed player share for ' else 'Escrowed entry fee for ' end || v_format_name,
    jsonb_build_object('match_id', v_match_id, 'game_id', v_game.id, 'stake', v_stake, 'format', v_format, 'team_size', v_team_size, 'payment_mode', v_mode)
  );

  v_deadline := now() + make_interval(mins => coalesce(v_rules_settings.match_expiration_mins, 120));

  insert into public.matches (
    id, game_id, game_title, format_name, format, status, entry_fee, prize_pool, platform_fee_pct,
    player_a, player_a_spend, teammate1_id, twitch_stream_p1, rules_json, match_deadline,
    team_size, team_payment_mode, team_split
  ) values (
    v_match_id, v_game.id, left(v_game.name, 120), v_format_name, v_format, 'open', v_fee, v_pot,
    coalesce(v_settings.h2h_fee_pct, 10),
    v_uid, v_split,
    null,
    v_stream, v_rules, v_deadline,
    v_team_size, v_mode, v_team_split
  );

  select * into v_profile from public.profiles where id = v_uid;
  insert into public.match_team_members (match_id, team_side, user_id, slot, role, username, gamertag, twitch_login, paid_amount)
  values (v_match_id, 'A', v_uid, 1, 'captain', v_profile.username, v_profile.username, v_profile.twitch_username, v_stake);

  if v_is_team then
    foreach v_u in array v_usernames loop
      select * into v_teammate from public.profiles where lower(username) = v_u;
      if not found then
        raise exception 'TEAMMATE_NOT_FOUND: Teammate username ''%'' was not found.', v_u;
      end if;
      if v_teammate.id = v_uid then
        raise exception 'TEAMMATE_IS_SELF: You cannot pick yourself as a teammate.';
      end if;
      if exists (select 1 from public.match_team_members where match_id = v_match_id and user_id = v_teammate.id) then
        raise exception 'TEAMMATE_DUPLICATE: Each teammate must be a different player.';
      end if;
      insert into public.match_team_members (match_id, team_side, user_id, slot, role, username, gamertag, twitch_login, paid_amount)
      values (v_match_id, 'A', v_teammate.id, v_slot, 'teammate', v_teammate.username, v_teammate.username, v_teammate.twitch_username, 0);
      if v_first_teammate is null then
        v_first_teammate := v_teammate.id;
      end if;
      v_slot := v_slot + 1;
    end loop;
    v_roster := public._match_team_roster_json(v_match_id);
    update public.matches
    set teammate1_id = v_first_teammate,
        team_roster = v_roster
    where id = v_match_id;
  end if;

  return jsonb_build_object(
    'match_id', v_match_id,
    'status', 'open',
    'format', v_format,
    'team_size', v_team_size,
    'payment_mode', v_mode,
    'team_split', v_team_split,
    'entry_fee', v_fee,
    'stake', v_stake,
    'prize_pool', v_pot,
    'split', v_split,
    'teammate1_id', v_first_teammate,
    'teammate_usernames', to_jsonb(v_usernames),
    'team_roster', v_roster,
    'twitch_stream_p1', v_stream
  );
end;
$$;

create or replace function public.join_h2h_match(
  p_match_id uuid,
  p_twitch_stream text default null,
  p_teammate_username text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_stream text := nullif(btrim(coalesce(p_twitch_stream, '')), '');
  v_team_size integer;
  v_is_team boolean := false;
  v_mode text;
  v_stake numeric;
  v_split jsonb;
  v_usernames text[] := '{}';
  v_u text;
  v_teammate public.profiles;
  v_profile public.profiles;
  v_teammate_id uuid;
  v_first_teammate uuid;
  v_slot integer := 2;
  v_roster jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  perform public.assert_match_entry_eligible(v_uid);

  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_uid = v_match.player_a or v_uid = v_match.teammate1_id
     or exists (select 1 from public.match_team_members where match_id = v_match.id and user_id = v_uid) then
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

  v_team_size := greatest(public._team_format_size(v_match.format), coalesce(nullif(v_match.team_size, 1), 1));
  v_is_team := v_team_size >= 2;
  v_mode := case when v_is_team then public._normalize_team_payment_mode(coalesce(v_match.team_payment_mode, v_match.rules_json ->> 'team_payment_mode', v_match.rules_json ->> 'payment_mode')) else null end;

  perform public.assert_paid_action_allowed(
    v_uid, 'paid_h2h', 'dynamic', v_match.id::text,
    round(case when v_is_team then v_match.entry_fee * v_team_size else v_match.entry_fee end * 100)::bigint
  );

  if v_is_team then
    if not public._h2h_team_entry_ready(v_match.id) then
      raise exception 'TEAM_ENTRY_UNPAID: All members of the first team must pay their share before an opponent can join.';
    end if;
    -- 2v2 accepts one teammate name; 3v3/4v4 accept comma-separated names.
    if nullif(btrim(coalesce(p_teammate_username, '')), '') is not null then
      for v_u in select lower(btrim(ltrim(t.value, '@'))) from regexp_split_to_table(p_teammate_username, ',') as t(value) loop
        if v_u <> '' and not (v_u = any(v_usernames)) then
          v_usernames := array_append(v_usernames, v_u);
        end if;
      end loop;
    else
      select coalesce(array_agg(lower(ltrim(value, '@'))), '{}'::text[])
      into v_usernames
      from jsonb_array_elements_text(coalesce(v_match.rules_json -> 'team_b_teammate_usernames', '[]'::jsonb)) as t(value);
    end if;
    if coalesce(array_length(v_usernames, 1), 0) < v_team_size - 1 then
      raise exception 'TEAMMATES_REQUIRED: Enter % teammate username(s) for a % match.', v_team_size - 1, v_match.format;
    end if;
    if array_length(v_usernames, 1) > v_team_size - 1 then
      v_usernames := v_usernames[1:(v_team_size - 1)];
    end if;
    if v_mode = 'split_entry' then
      v_stake := round(v_match.entry_fee, 2);
    else
      v_stake := round(v_match.entry_fee * v_team_size, 2);
    end if;
  else
    v_team_size := 1;
    v_stake := round(v_match.entry_fee, 2);
  end if;

  v_split := public._debit_to_escrow(
    v_uid, v_stake,
    'h2h:' || v_match.id::text || ':' || v_uid::text,
    'Match entry · ' || coalesce(v_match.game_title, v_match.game_id),
    case when v_is_team and v_mode = 'split_entry' then 'Escrowed player share for ' else 'Escrowed entry fee for ' end || coalesce(v_match.format_name, 'Match'),
    jsonb_build_object('match_id', v_match.id, 'game_id', v_match.game_id, 'stake', v_stake, 'format', v_match.format, 'team_size', v_team_size, 'payment_mode', v_mode)
  );

  update public.matches
  set player_b = v_uid,
      player_b_spend = v_split,
      teammate2_id = null,
      twitch_stream_p2 = v_stream,
      status = 'locked'
  where id = v_match.id;

  select * into v_profile from public.profiles where id = v_uid;
  insert into public.match_team_members (match_id, team_side, user_id, slot, role, username, gamertag, twitch_login, paid_amount)
  values (v_match.id, 'B', v_uid, 1, 'captain', v_profile.username, v_profile.username, v_profile.twitch_username, v_stake);

  if v_is_team then
    foreach v_u in array v_usernames loop
      select * into v_teammate from public.profiles where lower(username) = v_u;
      if not found then
        raise exception 'TEAMMATE_NOT_FOUND: Teammate username ''%'' was not found.', v_u;
      end if;
      if v_teammate.id = v_uid or exists (select 1 from public.match_team_members where match_id = v_match.id and user_id = v_teammate.id) then
        raise exception 'TEAMMATE_IS_SELF: Pick teammates who are not already in this match.';
      end if;
      insert into public.match_team_members (match_id, team_side, user_id, slot, role, username, gamertag, twitch_login, paid_amount)
      values (v_match.id, 'B', v_teammate.id, v_slot, 'teammate', v_teammate.username, v_teammate.username, v_teammate.twitch_username, 0);
      if v_first_teammate is null then
        v_first_teammate := v_teammate.id;
      end if;
      v_slot := v_slot + 1;
    end loop;
    v_roster := public._match_team_roster_json(v_match.id);
    update public.matches
    set teammate2_id = v_first_teammate,
        team_roster = v_roster,
        rules_json = coalesce(rules_json, '{}'::jsonb) || jsonb_build_object('team_b_teammate_usernames', to_jsonb(v_usernames))
    where id = v_match.id;
  end if;

  return jsonb_build_object(
    'match_id', v_match.id,
    'status', 'locked',
    'format', v_match.format,
    'team_size', v_team_size,
    'payment_mode', v_mode,
    'entry_fee', v_match.entry_fee,
    'stake', v_stake,
    'split', v_split,
    'teammate2_id', v_first_teammate,
    'team_roster', v_roster,
    'twitch_stream_p2', v_stream
  );
end;
$$;

-- Mode B teammate payment: each registered teammate pays their equal per-player share.
create or replace function public.pay_team_entry(p_match_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match public.matches;
  v_member public.match_team_members;
  v_share numeric;
  v_split jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;
  if v_match.team_payment_mode is distinct from 'split_entry' then
    raise exception 'NOT_SPLIT_ENTRY: This team match uses Captain-Pay; teammates do not pay an entry share.';
  end if;
  if v_match.status not in ('open', 'locked', 'ready_check') then
    raise exception 'INVALID_STATE: Team entry shares can only be paid before the match starts.';
  end if;
  select * into v_member from public.match_team_members where match_id = v_match.id and user_id = v_uid for update;
  if not found then
    raise exception 'NOT_TEAM_MEMBER: You are not registered on either team in this match.';
  end if;
  v_share := round(greatest(0, v_match.entry_fee - v_member.paid_amount), 2);
  if v_share <= 0 then
    return jsonb_build_object('match_id', v_match.id, 'status', 'already_paid', 'team_side', v_member.team_side, 'paid_amount', v_member.paid_amount);
  end if;
  perform public.assert_match_entry_eligible(v_uid);
  perform public.assert_paid_action_allowed(v_uid, 'paid_h2h', 'dynamic', v_match.id::text, round(v_share * 100)::bigint);
  v_split := public._debit_to_escrow(
    v_uid, v_share,
    'h2h:' || v_match.id::text || ':' || v_uid::text,
    'Team entry share · ' || coalesce(v_match.game_title, v_match.game_id),
    'Escrowed equal player share for ' || coalesce(v_match.format_name, 'Match'),
    jsonb_build_object('match_id', v_match.id, 'game_id', v_match.game_id, 'stake', v_share, 'format', v_match.format, 'team_size', v_match.team_size, 'payment_mode', 'split_entry', 'team_side', v_member.team_side)
  );
  update public.match_team_members
  set paid_amount = paid_amount + v_share
  where id = v_member.id;
  return jsonb_build_object(
    'match_id', v_match.id,
    'status', 'paid',
    'team_side', v_member.team_side,
    'paid_amount', round(v_member.paid_amount + v_share, 2),
    'share', v_share,
    'split', v_split,
    'team_entry_ready', public._h2h_team_entry_ready(v_match.id)
  );
end;
$$;

revoke all on function public.pay_team_entry(uuid) from public, anon, authenticated;
grant execute on function public.pay_team_entry(uuid) to authenticated, service_role;
revoke all on function public.create_h2h_match(text, text, text, numeric, jsonb, text, text, text[]) from public, anon;
grant execute on function public.create_h2h_match(text, text, text, numeric, jsonb, text, text, text[]) to authenticated, service_role;
revoke all on function public.join_h2h_match(uuid, text, text) from public, anon;
grant execute on function public.join_h2h_match(uuid, text, text) to authenticated, service_role;
