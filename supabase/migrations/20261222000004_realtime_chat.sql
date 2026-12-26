-- ============================================================================
-- 20261222000004_realtime_chat.sql
-- Dual-layer real-time chat parity with src/lib/chat.ts, src/pages/ChatPage.tsx
-- and src/components/MatchChat.tsx:
--
--   Layer 1 — Public per-game Master LFG channels
--     * public_chat_messages (text + structured LFG jsonb), public_chat_reports,
--       public_chat_mutes, public_chat_bans, chat_presence.
--     * RPCs: send_public_chat_message, post_lfg_card, accept_lfg_challenge,
--       join_lfg_squad, report_public_chat_message, moderate_public_chat,
--       touch_chat_presence.
--     * 3-second slow mode, link / CashApp-Venmo-PayPal / competitor-site filters,
--       mute/ban enforcement and a public channel view keyed by active games.
--
--   Layer 2 — Private match-scoped chats
--     * match_chat_messages keyed by "h2h:<match_uuid>" or
--       "tournament:<tournament_id>:<bracket_match_id>", plus admin support flags.
--     * Read RLS is limited to the competing players and chat.moderate staff.
--     * No UPDATE/DELETE grants or policies: messages are permanent evidence.
--     * RPC send_match_chat_message enforces match status:
--         in-progress   -> players text / lobby codes / proof links or images
--         disputed      -> players + Admins (sender_role = 'admin' => [ADMIN])
--         completed / voided / cancelled / forfeited (stored as voided|cancelled)
--                       -> exact lock message "This match has ended. Chat is closed and read-only."
--     * Triggers append centered system events on match/bracket status changes.
--     * RPCs: flag_match_chat_for_admin, resolve_match_chat_flag.
--
-- Realtime: adds the chat tables to the supabase_realtime publication.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) RBAC: add chat.moderate (support, manager, owner)
-- ----------------------------------------------------------------------------
create or replace function public.has_permission(perm text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select case p.role
      when 'owner' then true
      when 'manager' then perm in (
        'overview.view', 'analytics.view', 'tournaments.manage', 'payouts.review',
        'disputes.view', 'disputes.resolve', 'enforcement.manage', 'tickets.manage',
        'chat.moderate', 'audit.view'
      )
      when 'hr' then perm in (
        'overview.view', 'staff.manage', 'kyc.review', 'compliance.view', 'tickets.manage', 'audit.view'
      )
      when 'support' then perm in (
        'overview.view', 'disputes.view', 'disputes.resolve', 'disputes.escalate',
        'tickets.manage', 'chat.moderate'
      )
      else false
    end
    from public.profiles p
    where p.id = auth.uid()
      and p.staff_status = 'active'
  ), false);
$$;

revoke all on function public.has_permission(text) from public;
grant execute on function public.has_permission(text) to authenticated, anon;

-- Free / practice LFG challenges may create a $0 H2H match room.
alter table public.matches drop constraint if exists matches_entry_fee_check;
alter table public.matches
  add constraint matches_entry_fee_check check (entry_fee between 0 and 500);

-- ----------------------------------------------------------------------------
-- 2) Layer 1 tables: public per-game LFG channels
-- ----------------------------------------------------------------------------
create table if not exists public.public_chat_messages (
  id uuid primary key default gen_random_uuid(),
  game_id text not null references public.games_config (id) on delete cascade,
  author_id uuid not null references public.profiles (id) on delete cascade,
  author_name text not null,
  author_role text not null default 'user' check (author_role in ('user', 'admin')),
  body text not null check (char_length(body) between 1 and 400),
  kind text not null default 'text' check (kind in ('text', 'lfg')),
  lfg jsonb check (lfg is null or jsonb_typeof(lfg) = 'object'),
  moderation_status text not null default 'visible'
    check (moderation_status in ('visible', 'hidden', 'removed')),
  created_at timestamptz not null default now(),
  constraint public_chat_lfg_shape check (
    (kind = 'text' and lfg is null)
    or (kind = 'lfg' and lfg is not null and lfg ? 'id' and lfg ? 'kind' and lfg ? 'format')
  )
);

create index if not exists public_chat_messages_channel_idx
  on public.public_chat_messages (game_id, created_at desc);
create index if not exists public_chat_messages_author_idx
  on public.public_chat_messages (author_id, created_at desc);

create table if not exists public.public_chat_mutes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  username text not null,
  channel_id text references public.games_config (id) on delete cascade,
  muted_until timestamptz not null,
  muted_by uuid references public.profiles (id) on delete set null,
  muted_by_name text not null default 'Staff',
  reason text not null default 'Disruptive public chat behavior.',
  created_at timestamptz not null default now()
);

create index if not exists public_chat_mutes_user_idx
  on public.public_chat_mutes (user_id, muted_until desc);

create table if not exists public.public_chat_bans (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  username text not null,
  banned_by uuid references public.profiles (id) on delete set null,
  banned_by_name text not null default 'Staff',
  reason text not null default 'Serious or repeated public chat rule breaks.',
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by uuid references public.profiles (id) on delete set null
);

create unique index if not exists public_chat_bans_one_active_idx
  on public.public_chat_bans (user_id)
  where revoked_at is null;

create table if not exists public.public_chat_reports (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null references public.public_chat_messages (id) on delete cascade,
  channel_id text not null,
  reporter_id uuid not null references public.profiles (id) on delete cascade,
  reporter_name text not null,
  reported_user_id uuid not null references public.profiles (id) on delete cascade,
  reported_username text not null,
  reason text not null,
  details text,
  status text not null default 'open' check (status in ('open', 'resolved', 'dismissed')),
  resolved_by uuid references public.profiles (id) on delete set null,
  resolved_by_name text,
  resolved_at timestamptz,
  resolution text,
  created_at timestamptz not null default now()
);

create unique index if not exists public_chat_reports_one_open_per_reporter_idx
  on public.public_chat_reports (message_id, reporter_id)
  where status = 'open';
create index if not exists public_chat_reports_status_idx
  on public.public_chat_reports (status, created_at desc);

-- Presence heartbeat so channel switchers can show live online counts.
create table if not exists public.chat_presence (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  game_id text not null references public.games_config (id) on delete cascade,
  last_seen_at timestamptz not null default now()
);

create index if not exists chat_presence_game_idx on public.chat_presence (game_id, last_seen_at desc);

create or replace view public.public_chat_channels
with (security_barrier = true) as
select
  g.id as game_id,
  g.slug || '-chat' as channel_slug,
  g.name,
  g.slug,
  g.accent,
  g.queue_base,
  (
    select count(*)::integer
    from public.chat_presence p
    where p.game_id = g.id
      and p.last_seen_at > now() - interval '2 minutes'
  ) as online_count
from public.games_config g
where g.is_active = true;

grant select on public.public_chat_channels to anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3) Layer 2 tables: private match-scoped chats
-- ----------------------------------------------------------------------------
create table if not exists public.match_chat_messages (
  id uuid primary key default gen_random_uuid(),
  room_key text not null check (
    room_key ~ '^h2h:[0-9a-fA-F-]{36}$'
    or room_key ~ '^tournament:[^:]+:[^:]+$'
  ),
  match_id uuid references public.matches (id) on delete cascade,
  tournament_id text references public.tournaments (id) on delete cascade,
  bracket_match_id text,
  sender_id uuid references public.profiles (id) on delete set null,
  sender_name text not null default 'VANTA',
  sender_role text not null check (sender_role in ('player', 'opponent', 'admin', 'system')),
  kind text not null default 'text' check (kind in ('text', 'proof', 'system')),
  body text not null default '' check (char_length(body) <= 600),
  proof_url text,
  proof_type text check (proof_type is null or proof_type in ('twitch', 'youtube', 'image')),
  proof_storage_path text,
  created_at timestamptz not null default now(),
  constraint match_chat_has_content check (
    kind = 'system'
    or char_length(btrim(body)) > 0
    or proof_url is not null
    or proof_storage_path is not null
  ),
  constraint match_chat_proof_host check (
    proof_url is null
    or proof_url ~* '^https?://((www|m|clips)\.)?(twitch\.tv|youtube\.com|youtu\.be|youtube-nocookie\.com)/'
  ),
  constraint match_chat_one_target check (
    (match_id is not null and tournament_id is null)
    or (match_id is null and tournament_id is not null and bracket_match_id is not null)
  )
);

create index if not exists match_chat_messages_room_idx
  on public.match_chat_messages (room_key, created_at asc);
create index if not exists match_chat_messages_match_idx
  on public.match_chat_messages (match_id);

create table if not exists public.match_chat_admin_flags (
  id uuid primary key default gen_random_uuid(),
  room_key text not null check (
    room_key ~ '^h2h:[0-9a-fA-F-]{36}$'
    or room_key ~ '^tournament:[^:]+:[^:]+$'
  ),
  match_id uuid references public.matches (id) on delete cascade,
  tournament_id text references public.tournaments (id) on delete cascade,
  bracket_match_id text,
  requested_by uuid references public.profiles (id) on delete set null,
  requested_by_name text not null default 'Player',
  note text not null default 'Player requested admin support in match chat.',
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references public.profiles (id) on delete set null,
  resolved_by_name text
);

create unique index if not exists match_chat_flags_one_active_idx
  on public.match_chat_admin_flags (room_key)
  where resolved_at is null;
create index if not exists match_chat_flags_open_idx
  on public.match_chat_admin_flags (created_at desc)
  where resolved_at is null;

-- ----------------------------------------------------------------------------
-- 4) Access + status helpers
-- ----------------------------------------------------------------------------
create or replace function public.tournament_bracket_match(
  p_tournament_id text,
  p_bracket_match_id text
) returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select b
  from public.tournaments t,
       lateral jsonb_array_elements(coalesce(t.bracket, '[]'::jsonb)) b
  where t.id = p_tournament_id
    and b->>'id' = p_bracket_match_id
  limit 1;
$$;

/** True when auth.uid() is one of the two competitors in this room. */
create or replace function public.is_match_chat_participant(p_room_key text)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_match_id uuid;
  v_tid text;
  v_bmid text;
  v_username text;
begin
  if v_uid is null then
    return false;
  end if;

  if p_room_key ~ '^h2h:' then
    begin
      v_match_id := substring(p_room_key from 5)::uuid;
    exception when others then
      return false;
    end;
    return exists (
      select 1 from public.matches m
      where m.id = v_match_id
        and v_uid in (m.player_a, m.player_b)
    );
  end if;

  if p_room_key ~ '^tournament:' then
    v_tid := split_part(p_room_key, ':', 2);
    v_bmid := split_part(p_room_key, ':', 3);
    select p.username into v_username from public.profiles p where p.id = v_uid;
    if v_username is null then
      return false;
    end if;
    return exists (
      select 1
      from public.tournament_registrations r
      join public.tournaments t on t.id = r.tournament_id
      where r.tournament_id = v_tid
        and r.user_id = v_uid
        and exists (
          select 1
          from jsonb_array_elements(coalesce(t.bracket, '[]'::jsonb)) b
          where b->>'id' = v_bmid
            and (
              b->>'playerA' = v_username or b->>'playerB' = v_username
              or b->>'playerA' like v_username || ' & %'
              or b->>'playerB' like v_username || ' & %'
            )
        )
    );
  end if;

  return false;
end;
$$;

/** Read access: competing players of THAT match, or chat.moderate staff. */
create or replace function public.can_access_match_chat(p_room_key text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.has_permission('chat.moderate') or public.is_match_chat_participant(p_room_key);
$$;

/**
 * Canonical chat status for a room:
 * 'scheduled' | 'in_progress' | 'disputed' | 'completed' | 'canceled' | 'missing'
 */
create or replace function public.match_chat_room_status(p_room_key text)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_match_id uuid;
  v_m public.matches;
  v_t public.tournaments;
  v_b jsonb;
  v_bs text;
begin
  -- Never disclose private match state to non-participants / non-staff.
  if not public.can_access_match_chat(p_room_key) then
    return 'missing';
  end if;

  if p_room_key ~ '^h2h:' then
    begin
      v_match_id := substring(p_room_key from 5)::uuid;
    exception when others then
      return 'missing';
    end;
    select * into v_m from public.matches where id = v_match_id;
    if not found then
      return 'missing';
    end if;
    return case v_m.status
      when 'open' then 'scheduled'
      when 'ready_check' then 'in_progress'
      when 'live' then 'in_progress'
      when 'score_reported' then 'in_progress'
      when 'disputed' then 'disputed'
      when 'completed' then 'completed'
      else 'canceled'
    end;
  end if;

  if p_room_key ~ '^tournament:' then
    select * into v_t from public.tournaments where id = split_part(p_room_key, ':', 2);
    if not found then
      return 'missing';
    end if;
    v_b := public.tournament_bracket_match(v_t.id, split_part(p_room_key, ':', 3));
    if v_b is null then
      return 'missing';
    end if;
    if v_t.status = 'cancelled' then
      return 'canceled';
    end if;
    v_bs := coalesce(v_b->>'status', 'waiting');
    if v_t.status = 'completed' or v_bs = 'completed' then
      return 'completed';
    end if;
    if v_bs = 'disputed' then
      return 'disputed';
    end if;
    if v_t.status = 'scheduled' or v_bs in ('waiting', '') then
      return 'scheduled';
    end if;
    return 'in_progress';
  end if;

  return 'missing';
end;
$$;

create or replace function public.match_chat_system_message(p_room_key text, p_body text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match_id uuid;
  v_tid text;
  v_bmid text;
  v_is_h2h boolean := p_room_key ~ '^h2h:';
begin
  if v_is_h2h then
    v_match_id := substring(p_room_key from 5)::uuid;
  else
    v_tid := split_part(p_room_key, ':', 2);
    v_bmid := split_part(p_room_key, ':', 3);
  end if;

  insert into public.match_chat_messages
    (room_key, match_id, tournament_id, bracket_match_id, sender_id, sender_name, sender_role, kind, body)
  values
    (p_room_key, v_match_id, v_tid, v_bmid, null, 'VANTA', 'system', 'system', p_body);
end;
$$;

revoke all on function public.match_chat_system_message(text, text) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 5) Public chat moderation helpers + RPCs
-- ----------------------------------------------------------------------------
/** SECURITY DEFINER ban probe so RLS can check bans without exposing ban rows. */
create or replace function public.is_public_chat_banned(p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.public_chat_bans b
    where b.user_id = p_uid and b.revoked_at is null
  );
$$;

create or replace function public.assert_public_chat_member(p_uid uuid, p_game_id text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if not exists (
    select 1 from public.games_config g where g.id = p_game_id and g.is_active = true
  ) then
    raise exception 'This game channel is not active right now.';
  end if;
  if public.is_public_chat_banned(p_uid) then
    raise exception 'You are banned from public game chat.';
  end if;
  if exists (
    select 1 from public.public_chat_mutes m
    where m.user_id = p_uid and m.muted_until > now()
      and (m.channel_id is null or m.channel_id = p_game_id)
  ) then
    raise exception 'You are muted in public game chat.';
  end if;
end;
$$;

/** Anti-spam / anti-fraud filter (mirrors validatePublicChatText in src/lib/chat.ts). */
create or replace function public.validate_public_chat_body(p_body text)
returns text
language plpgsql
immutable
set search_path = public
as $$
declare
  v_text text := btrim(regexp_replace(coalesce(p_body, ''), '\s+', ' ', 'g'));
begin
  if char_length(v_text) = 0 then
    raise exception 'Write a message before sending.';
  end if;
  if char_length(v_text) > 400 then
    raise exception 'Keep public messages under 400 characters.';
  end if;
  if v_text ~* '\m(cash ?app|cashapp|venmo|pay ?pal|paypal|zelle|apple ?pay|google ?pay|chime|wise)\M|\$[a-z][a-z0-9_]{1,20}\M' then
    raise exception 'Off-platform payment handles (CashApp, Venmo, PayPal) are blocked. Use the platform wallet and match rooms.';
  end if;
  if v_text ~* '(https?://|www\.)|\m[a-z0-9-]+\.(com|net|org|gg|io|tv|me|co|link|xyz|ly|app|shop|site|ru|biz|info)\M' then
    raise exception 'External links are blocked in public game chat. Share proof links inside your private match room.';
  end if;
  if v_text ~* '\m(playerauctions|g2g|eldorado|gameflip|dmarket|playerup|fiverr|upwork|start\.gg|battlefy|faceit|esea|challengermode|gamersaloon|pawnlink|gamerpay|tradeit|playerboost|boostroyal|epicnpc|accsmarket)\M' then
    raise exception 'Competitor site names are not allowed in public game chat.';
  end if;
  return v_text;
end;
$$;

create or replace function public.assert_public_chat_slow_mode(p_uid uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtext('public_chat:' || p_uid::text));
  if exists (
    select 1 from public.public_chat_messages m
    where m.author_id = p_uid
      and m.created_at > now() - interval '3 seconds'
  ) then
    raise exception 'Slow mode is on: wait 3 seconds before sending another message.';
  end if;
end;
$$;

create or replace function public.send_public_chat_message(p_game_id text, p_body text)
returns public.public_chat_messages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_profile public.profiles;
  v_text text;
  v_msg public.public_chat_messages;
begin
  perform public.assert_public_chat_member(v_uid, p_game_id);
  perform public.assert_public_chat_slow_mode(v_uid);
  v_text := public.validate_public_chat_body(p_body);
  select * into v_profile from public.profiles where id = v_uid;

  insert into public.public_chat_messages
    (game_id, author_id, author_name, author_role, body, kind, lfg)
  values
    (p_game_id, v_uid, v_profile.username,
     case when public.has_permission('chat.moderate') then 'admin' else 'user' end,
     v_text, 'text', null)
  returning * into v_msg;

  return v_msg;
end;
$$;

create or replace function public.post_lfg_card(
  p_game_id text,
  p_kind text,
  p_format text,
  p_input text,
  p_wager_label text,
  p_entry_fee numeric,
  p_target_name text default null
) returns public.public_chat_messages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_profile public.profiles;
  v_format text := btrim(coalesce(p_format, ''));
  v_wager text := btrim(coalesce(p_wager_label, ''));
  v_lfg jsonb;
  v_msg public.public_chat_messages;
begin
  perform public.assert_public_chat_member(v_uid, p_game_id);
  perform public.assert_public_chat_slow_mode(v_uid);
  if p_kind not in ('challenge', 'squad') then
    raise exception 'Choose a post type.';
  end if;
  if char_length(v_format) < 2 or char_length(v_format) > 70 then
    raise exception 'Choose a format for your post.';
  end if;
  if p_kind = 'challenge' and not exists (
    select 1 from public.h2h_formats f
    where f.game_id = p_game_id and f.name = v_format and f.is_active = true
  ) then
    raise exception 'This match format is not available for the selected game.';
  end if;
  if p_input not in ('PS5', 'Xbox', 'PC - Controller', 'PC - Keyboard & Mouse', 'Cross-Platform') then
    raise exception 'Choose a console or input.';
  end if;
  if p_entry_fee is null or not (
    (v_wager = '$5.00 Entry' and p_entry_fee = 5)
    or (v_wager = '$10.00 Entry' and p_entry_fee = 10)
    or (v_wager = '$25.00 Entry' and p_entry_fee = 25)
    or (v_wager = '$50.00 Entry' and p_entry_fee = 50)
    or (v_wager = 'Free / Tournament Practice' and p_entry_fee = 0)
  ) then
    raise exception 'Choose an entry option.';
  end if;
  -- The creator must be eligible for paid H2H before posting a paid match card.
  if p_kind = 'challenge' and p_entry_fee > 0 then
    perform public.assert_paid_action_allowed(v_uid, 'paid_h2h', 'dynamic');
  end if;

  select * into v_profile from public.profiles where id = v_uid;
  v_lfg := jsonb_build_object(
    'id', 'lfg_' || encode(extensions.gen_random_bytes(6), 'hex'),
    'kind', p_kind,
    'format', v_format,
    'input', p_input,
    'wagerLabel', v_wager,
    'entryFee', p_entry_fee,
    'status', 'open',
    'creatorId', v_uid::text,
    'creatorName', v_profile.username,
    'targetName', nullif(ltrim(btrim(coalesce(p_target_name, '')), '@'), ''),
    'filledBy', null,
    'filledAt', null,
    'matchId', null
  );

  insert into public.public_chat_messages
    (game_id, author_id, author_name, author_role, body, kind, lfg)
  values
    (p_game_id, v_uid, v_profile.username,
     case when public.has_permission('chat.moderate') then 'admin' else 'user' end,
     (case when p_kind = 'squad' then 'Looking for squad' else 'Challenge posted' end) || ' · ' || v_format,
     'lfg', v_lfg)
  returning * into v_msg;

  return v_msg;
end;
$$;

create or replace function public.accept_lfg_challenge(p_message_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_profile public.profiles;
  v_msg public.public_chat_messages;
  v_lfg jsonb;
  v_game_id text;
  v_fee numeric;
  v_format text;
  v_creator_id uuid;
  v_creator_wallet public.wallets;
  v_geo public.geolocation_logs;
  v_from_credits numeric := 0;
  v_from_cash numeric := 0;
  v_split jsonb;
  v_match_id uuid;
  v_room_code text;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_msg from public.public_chat_messages where id = p_message_id for update;
  if not found or v_msg.kind <> 'lfg' or v_msg.lfg is null then
    raise exception 'This challenge is no longer available.';
  end if;
  v_lfg := v_msg.lfg;
  v_game_id := v_msg.game_id;

  if (v_lfg->>'kind') <> 'challenge' then
    raise exception 'Use Join Squad for this post.';
  end if;
  if (v_lfg->>'status') <> 'open' then
    raise exception 'This challenge is already filled.';
  end if;
  if v_msg.author_id = v_uid then
    raise exception 'You cannot accept your own challenge.';
  end if;

  select * into v_profile from public.profiles where id = v_uid;
  if nullif(v_lfg->>'targetName', '') is not null
     and lower(v_lfg->>'targetName') <> lower(v_profile.username) then
    raise exception 'This challenge was sent directly to @%.', v_lfg->>'targetName';
  end if;

  perform public.assert_public_chat_member(v_uid, v_game_id);
  v_fee := coalesce((v_lfg->>'entryFee')::numeric, 0);
  if v_fee < 0 or v_fee > 500 then
    raise exception 'Invalid entry fee.';
  end if;
  v_format := coalesce(nullif(v_lfg->>'format', ''), '1v1 Kill Race');
  if not exists (
    select 1 from public.h2h_formats f
    where f.game_id = v_game_id and f.name = v_format and f.is_active = true
  ) then
    raise exception 'This match format is not available for the selected game.';
  end if;
  v_creator_id := v_msg.author_id;
  if public.is_public_chat_banned(v_creator_id) then
    raise exception 'This challenge is unavailable — the author is banned from public game chat.';
  end if;
  v_room_code := 'VNT-' || upper(substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 6));

  insert into public.matches
    (game_id, format_name, status, entry_fee, platform_fee_pct, room_code, player_a, match_deadline)
  values
    (v_game_id, v_format, 'open', v_fee, 10.0, v_room_code, v_creator_id, now() + interval '2 hours')
  returning id into v_match_id;

  if v_fee = 0 then
    -- Free practice challenge: no ledger rows, unlock the room for both players.
    update public.matches
    set player_b = v_uid,
        player_b_spend = jsonb_build_object('play_credits', 0, 'cash', 0),
        status = 'ready_check'
    where id = v_match_id;
  else
    -- Paid match invariant: BOTH entries must be funded before the match opens.
    -- Creator eligibility is checked from their latest location record because the
    -- creator is not the caller of this RPC.
    select * into v_geo from public.geolocation_logs
    where user_id = v_creator_id
    order by created_at desc, id desc
    limit 1;
    if not found then
      raise exception 'The challenge creator must complete location verification before accepting paid matches.';
    end if;
    if v_geo.vpn_flag or v_geo.gps_mismatch or v_geo.detected_state is null then
      raise exception 'The challenge creator cannot take paid matches from this location right now.';
    end if;
    if not public.state_mode_allowed(v_geo.detected_state, 'paid_h2h') then
      raise exception 'Paid Head-to-Head matches are not available in the creator''s state.';
    end if;

    -- Lock the creator's entry (Play Credits first, then Available Cash).
    select * into v_creator_wallet from public.wallets where user_id = v_creator_id for update;
    if not found or v_creator_wallet.play_credits_balance + v_creator_wallet.available_balance < v_fee then
      raise exception 'The challenge creator no longer has enough funds for this match.';
    end if;
    v_from_credits := least(v_creator_wallet.play_credits_balance, v_fee);
    v_from_cash := v_fee - v_from_credits;
    v_split := jsonb_build_object('play_credits', v_from_credits, 'cash', v_from_cash);

    update public.wallets
    set play_credits_balance = play_credits_balance - v_from_credits,
        available_balance = available_balance - v_from_cash,
        locked_escrow_balance = locked_escrow_balance + v_fee
    where user_id = v_creator_id;

    update public.matches set player_a_spend = v_split where id = v_match_id;

    insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
    values (
      v_creator_id, 'entry_lock', -v_fee, 'posted',
      'h2h:' || v_match_id::text || ':' || v_creator_id::text,
      'H2H entry · ' || v_format,
      'LFG challenge creator entry · Using $' || to_char(v_from_credits, 'FM999999990.00')
        || ' Play Credits first + $' || to_char(v_from_cash, 'FM999999990.00') || ' Available Cash',
      jsonb_build_object('match_id', v_match_id, 'lfg_message_id', p_message_id,
        'play_credits_used', v_from_credits, 'cash_used', v_from_cash),
      now()
    )
    on conflict (type, reference) where reference is not null do nothing;

    -- Locks the joiner's entry and flips the match to ready_check; the matches
    -- trigger then posts the "Match started" system event. Any failure above rolls
    -- the entire transaction back, including the creator debit.
    perform public.lock_h2h_entry(v_match_id);
  end if;

  v_lfg := jsonb_set(v_lfg, '{status}', '"filled"');
  v_lfg := jsonb_set(v_lfg, '{filledBy}', to_jsonb(v_profile.username));
  v_lfg := jsonb_set(v_lfg, '{filledAt}', to_jsonb((extract(epoch from now()) * 1000)::bigint));
  v_lfg := jsonb_set(v_lfg, '{matchId}', to_jsonb(v_match_id::text));
  update public.public_chat_messages set lfg = v_lfg where id = p_message_id;

  return jsonb_build_object(
    'ok', true,
    'match_id', v_match_id,
    'room_key', 'h2h:' || v_match_id::text
  );
end;
$$;

create or replace function public.join_lfg_squad(p_message_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_profile public.profiles;
  v_msg public.public_chat_messages;
  v_lfg jsonb;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_msg from public.public_chat_messages where id = p_message_id for update;
  if not found or v_msg.kind <> 'lfg' or v_msg.lfg is null then
    raise exception 'This squad post is no longer available.';
  end if;
  v_lfg := v_msg.lfg;
  if (v_lfg->>'kind') <> 'squad' then
    raise exception 'Use Accept Challenge for this post.';
  end if;
  if (v_lfg->>'status') <> 'open' then
    raise exception 'This squad is already full.';
  end if;
  if v_msg.author_id = v_uid then
    raise exception 'You cannot join your own squad post.';
  end if;

  select * into v_profile from public.profiles where id = v_uid;
  if nullif(v_lfg->>'targetName', '') is not null
     and lower(v_lfg->>'targetName') <> lower(v_profile.username) then
    raise exception 'This invite was sent directly to @%.', v_lfg->>'targetName';
  end if;
  perform public.assert_public_chat_member(v_uid, v_msg.game_id);

  v_lfg := jsonb_set(v_lfg, '{status}', '"filled"');
  v_lfg := jsonb_set(v_lfg, '{filledBy}', to_jsonb(v_profile.username));
  v_lfg := jsonb_set(v_lfg, '{filledAt}', to_jsonb((extract(epoch from now()) * 1000)::bigint));
  update public.public_chat_messages set lfg = v_lfg where id = p_message_id;

  return jsonb_build_object('ok', true, 'filledBy', v_profile.username);
end;
$$;

create or replace function public.report_public_chat_message(
  p_message_id uuid,
  p_reason text,
  p_details text default null
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_profile public.profiles;
  v_msg public.public_chat_messages;
  v_reporter_name text;
  v_reported_name text;
  v_id uuid;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  select * into v_msg from public.public_chat_messages where id = p_message_id;
  if not found then
    raise exception 'This message no longer exists.';
  end if;
  if v_msg.author_id = v_uid then
    raise exception 'You cannot report your own message.';
  end if;
  if exists (
    select 1 from public.public_chat_reports r
    where r.message_id = p_message_id and r.reporter_id = v_uid and r.status = 'open'
  ) then
    raise exception 'You already reported this message. Admins will review it.';
  end if;
  select * into v_profile from public.profiles where id = v_uid;
  v_reporter_name := v_profile.username;
  select username into v_reported_name from public.profiles where id = v_msg.author_id;
  v_reported_name := coalesce(v_reported_name, v_msg.author_name);

  insert into public.public_chat_reports
    (message_id, channel_id, reporter_id, reporter_name, reported_user_id, reported_username, reason, details)
  values
    (p_message_id, v_msg.game_id, v_uid, v_reporter_name, v_msg.author_id, v_reported_name,
     coalesce(nullif(btrim(p_reason), ''), 'Other'), nullif(btrim(coalesce(p_details, '')), ''))
  returning id into v_id;

  return v_id;
end;
$$;

create or replace function public.moderate_public_chat(
  p_user_id uuid,
  p_action text,
  p_duration_mins integer default 60,
  p_reason text default null,
  p_report_id uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_actor_name text;
  v_target_name text;
  v_reason text;
  v_until timestamptz;
begin
  if not public.has_permission('chat.moderate') then
    raise exception 'Chat moderation requires an Admin, Manager or Support role.';
  end if;
  select username into v_actor_name from public.profiles where id = v_actor;
  select username into v_target_name from public.profiles where id = p_user_id;
  v_target_name := coalesce(v_target_name, 'Player');
  v_reason := coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'Disruptive public chat behavior.');

  if p_action = 'mute' then
    v_until := now() + make_interval(mins => greatest(1, least(coalesce(p_duration_mins, 60), 43200)));
    delete from public.public_chat_mutes where user_id = p_user_id;
    insert into public.public_chat_mutes
      (user_id, username, channel_id, muted_until, muted_by, muted_by_name, reason)
    values
      (p_user_id, v_target_name, null, v_until, v_actor, coalesce(v_actor_name, 'Staff'), v_reason);
    return jsonb_build_object('ok', true, 'action', 'mute', 'muted_until', v_until);

  elsif p_action = 'ban' then
    update public.public_chat_bans
    set revoked_at = now(), revoked_by = v_actor
    where user_id = p_user_id and revoked_at is null;
    insert into public.public_chat_bans (user_id, username, banned_by, banned_by_name, reason)
    values (p_user_id, v_target_name, v_actor, coalesce(v_actor_name, 'Staff'), v_reason);
    delete from public.public_chat_mutes where user_id = p_user_id;
    update public.public_chat_messages
    set moderation_status = 'hidden'
    where author_id = p_user_id and moderation_status = 'visible';
    return jsonb_build_object('ok', true, 'action', 'ban');

  elsif p_action = 'unmute' then
    delete from public.public_chat_mutes where user_id = p_user_id;
    return jsonb_build_object('ok', true, 'action', 'unmute');

  elsif p_action = 'unban' then
    update public.public_chat_bans
    set revoked_at = now(), revoked_by = v_actor
    where user_id = p_user_id and revoked_at is null;
    update public.public_chat_messages
    set moderation_status = 'visible'
    where author_id = p_user_id and moderation_status = 'hidden';
    return jsonb_build_object('ok', true, 'action', 'unban');

  elsif p_action in ('resolve_report', 'dismiss_report') then
    if p_report_id is null then
      raise exception 'Missing report id.';
    end if;
    update public.public_chat_reports
    set status = case when p_action = 'resolve_report' then 'resolved' else 'dismissed' end,
        resolved_by = v_actor,
        resolved_by_name = coalesce(v_actor_name, 'Staff'),
        resolved_at = now(),
        resolution = nullif(btrim(coalesce(p_reason, '')), '')
    where id = p_report_id;
    return jsonb_build_object('ok', true, 'action', p_action, 'report_id', p_report_id);
  end if;

  raise exception 'Unknown moderation action.';
end;
$$;

create or replace function public.touch_chat_presence(p_game_id text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if not exists (select 1 from public.games_config where id = p_game_id and is_active = true) then
    return;
  end if;
  insert into public.chat_presence (user_id, game_id, last_seen_at)
  values (auth.uid(), p_game_id, now())
  on conflict (user_id) do update
    set game_id = excluded.game_id,
        last_seen_at = now();
end;
$$;

-- ----------------------------------------------------------------------------
-- 6) Private match chat RPCs
-- ----------------------------------------------------------------------------
create or replace function public.send_match_chat_message(
  p_room_key text,
  p_body text default '',
  p_proof_url text default null,
  p_proof_storage_path text default null
) returns public.match_chat_messages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_profile public.profiles;
  v_status text;
  v_participant boolean;
  v_is_staff boolean;
  v_sender_role text;
  v_body text := btrim(regexp_replace(coalesce(p_body, ''), '\s+', ' ', 'g'));
  v_url text := nullif(btrim(coalesce(p_proof_url, '')), '');
  v_proof_type text;
  v_msg public.match_chat_messages;
  v_match_id uuid;
  v_tid text;
  v_bmid text;
  v_kind text;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if p_room_key is null or not (
    p_room_key ~ '^h2h:[0-9a-fA-F-]{36}$'
    or p_room_key ~ '^tournament:[^:]+:[^:]+$'
  ) then
    raise exception 'Match chat room not found.';
  end if;

  v_is_staff := public.has_permission('chat.moderate');
  v_participant := public.is_match_chat_participant(p_room_key);
  if not (v_participant or v_is_staff) then
    raise exception 'Only the competing players and admins can access this match chat.';
  end if;

  v_status := public.match_chat_room_status(p_room_key);
  if v_status = 'missing' then
    raise exception 'Match chat room not found.';
  end if;
  if v_status in ('completed', 'canceled') then
    raise exception 'This match has ended. Chat is closed and read-only.';
  end if;
  if v_status = 'scheduled' then
    raise exception 'Chat opens when the match starts.';
  end if;
  if v_is_staff and not v_participant and v_status <> 'disputed' then
    raise exception 'Admins can send messages in match chat when the match is disputed.';
  end if;

  if char_length(v_body) > 600 then
    raise exception 'Keep match chat messages under 600 characters.';
  end if;
  if v_url is not null then
    if v_url !~* '^https?://((www|m|clips)\.)?(twitch\.tv|youtube\.com|youtu\.be|youtube-nocookie\.com)/' then
      raise exception 'Proof links must be Twitch or YouTube URLs.';
    end if;
    v_proof_type := case when v_url ~* '(youtube\.com|youtu\.be|youtube-nocookie\.com)' then 'youtube' else 'twitch' end;
  elsif p_proof_storage_path is not null then
    v_proof_type := 'image';
  end if;

  if v_body = '' and v_url is null and p_proof_storage_path is null then
    raise exception 'Write a message or attach a proof link/image.';
  end if;

  v_sender_role := case when v_is_staff and v_status = 'disputed' then 'admin' else 'player' end;
  v_kind := case when v_url is not null or p_proof_storage_path is not null then 'proof' else 'text' end;
  select * into v_profile from public.profiles where id = v_uid;

  if p_room_key ~ '^h2h:' then
    v_match_id := substring(p_room_key from 5)::uuid;
  else
    v_tid := split_part(p_room_key, ':', 2);
    v_bmid := split_part(p_room_key, ':', 3);
  end if;

  insert into public.match_chat_messages
    (room_key, match_id, tournament_id, bracket_match_id, sender_id, sender_name,
     sender_role, kind, body, proof_url, proof_type, proof_storage_path)
  values
    (p_room_key, v_match_id, v_tid, v_bmid, v_uid, coalesce(v_profile.username, 'Player'),
     v_sender_role, v_kind, v_body, v_url, v_proof_type, p_proof_storage_path)
  returning * into v_msg;

  return v_msg;
end;
$$;

create or replace function public.flag_match_chat_for_admin(
  p_room_key text,
  p_note text default null
) returns public.match_chat_admin_flags
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_profile public.profiles;
  v_existing public.match_chat_admin_flags;
  v_flag public.match_chat_admin_flags;
  v_match_id uuid;
  v_tid text;
  v_bmid text;
  v_is_h2h boolean := p_room_key ~ '^h2h:';
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if not public.can_access_match_chat(p_room_key) then
    raise exception 'Only the competing players and admins can access this match chat.';
  end if;
  if public.match_chat_room_status(p_room_key) = 'missing' then
    raise exception 'Match chat room not found.';
  end if;

  select * into v_existing from public.match_chat_admin_flags
  where room_key = p_room_key and resolved_at is null
  limit 1;
  if found then
    return v_existing;
  end if;

  if v_is_h2h then
    v_match_id := substring(p_room_key from 5)::uuid;
  else
    v_tid := split_part(p_room_key, ':', 2);
    v_bmid := split_part(p_room_key, ':', 3);
  end if;
  select * into v_profile from public.profiles where id = v_uid;

  insert into public.match_chat_admin_flags
    (room_key, match_id, tournament_id, bracket_match_id, requested_by, requested_by_name, note)
  values
    (p_room_key, v_match_id, v_tid, v_bmid, v_uid, coalesce(v_profile.username, 'Player'),
     coalesce(nullif(btrim(coalesce(p_note, '')), ''), 'Player requested admin support in match chat.'))
  returning * into v_flag;

  perform public.match_chat_system_message(
    p_room_key,
    'Admin requested by ' || coalesce(v_profile.username, 'Player') || ' — support notified.'
  );
  return v_flag;
end;
$$;

create or replace function public.resolve_match_chat_flag(p_flag_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_actor_name text;
  v_flag public.match_chat_admin_flags;
begin
  if not public.has_permission('chat.moderate') then
    raise exception 'Chat moderation requires an Admin, Manager or Support role.';
  end if;
  select * into v_flag from public.match_chat_admin_flags
  where id = p_flag_id and resolved_at is null
  for update;
  if not found then
    raise exception 'Support flag not found.';
  end if;
  select username into v_actor_name from public.profiles where id = v_actor;
  update public.match_chat_admin_flags
  set resolved_at = now(), resolved_by = v_actor, resolved_by_name = coalesce(v_actor_name, 'Staff')
  where id = p_flag_id;
  perform public.match_chat_system_message(
    v_flag.room_key,
    'Admin ' || coalesce(v_actor_name, 'Staff') || ' resolved the support request.'
  );
  return jsonb_build_object('ok', true, 'flag_id', p_flag_id);
end;
$$;

-- ----------------------------------------------------------------------------
-- 7) Automatic system events (centered, non-editable)
-- ----------------------------------------------------------------------------
create or replace function public.matches_chat_system_events()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room text := 'h2h:' || new.id::text;
  v_actor text;
begin
  if tg_op = 'INSERT' then
    if new.status in ('ready_check', 'live') then
      perform public.match_chat_system_message(v_room, 'Match started — private room unlocked for both players and admins.');
    elsif new.status = 'open' then
      perform public.match_chat_system_message(v_room, 'Private match chat created. It opens when an opponent accepts your challenge.');
    end if;
    return new;
  end if;

  if new.status is distinct from old.status then
    if new.status in ('ready_check', 'live') then
      perform public.match_chat_system_message(v_room, 'Match started — private room unlocked for both players and admins.');
    elsif new.status = 'score_reported' then
      select username into v_actor from public.profiles
      where id = coalesce(new.score_reported_by, new.player_a);
      perform public.match_chat_system_message(
        v_room,
        coalesce(v_actor, 'Player') || ' submitted score '
          || coalesce(new.player_a_score, 0)::text || '–' || coalesce(new.player_b_score, 0)::text || '.'
      );
    elsif new.status = 'disputed' then
      perform public.match_chat_system_message(v_room, 'Dispute opened — Admin notified. Chat stays open as evidence.');
      select username into v_actor from public.profiles
      where id = coalesce(new.score_reported_by, new.player_a);
      insert into public.match_chat_admin_flags
        (room_key, match_id, requested_by, requested_by_name, note)
      values
        (v_room, new.id, coalesce(new.score_reported_by, new.player_a), coalesce(v_actor, 'Player'),
         'Dispute opened on H2H match.')
      on conflict do nothing;
    elsif new.status = 'completed' then
      perform public.match_chat_system_message(v_room, 'Match completed — chat is now read-only.');
    elsif new.status in ('cancelled', 'voided') then
      perform public.match_chat_system_message(v_room, 'Match ended — chat is now read-only.');
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists matches_chat_system_events on public.matches;
create trigger matches_chat_system_events
  after insert or update of status on public.matches
  for each row execute function public.matches_chat_system_events();

create or replace function public.tournaments_chat_system_events()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_bm jsonb;
  v_old_bm jsonb;
  v_new_status text;
  v_old_status text;
  v_room text;
  v_actor_name text;
begin
  if tg_op <> 'UPDATE' then
    return new;
  end if;
  if new.status is not distinct from old.status and new.bracket is not distinct from old.bracket then
    return new;
  end if;

  select username into v_actor_name from public.profiles where id = auth.uid();

  if new.status = 'cancelled' and old.status is distinct from 'cancelled' then
    for v_bm in select value from jsonb_array_elements(coalesce(new.bracket, '[]'::jsonb)) loop
      perform public.match_chat_system_message(
        'tournament:' || new.id || ':' || (v_bm->>'id'),
        'Tournament canceled — chat is now read-only.'
      );
    end loop;
    return new;
  end if;

  for v_bm in select value from jsonb_array_elements(coalesce(new.bracket, '[]'::jsonb)) loop
    continue when v_bm->>'id' is null;
    v_new_status := coalesce(v_bm->>'status', 'waiting');
    v_old_bm := null;
    select b into v_old_bm
    from jsonb_array_elements(coalesce(old.bracket, '[]'::jsonb)) b
    where b->>'id' = v_bm->>'id'
    limit 1;
    v_old_status := coalesce(v_old_bm->>'status', 'waiting');
    continue when v_new_status = v_old_status;
    v_room := 'tournament:' || new.id || ':' || (v_bm->>'id');

    if v_new_status in ('ready', 'awaiting_confirmation') then
      perform public.match_chat_system_message(v_room, 'Match started — private room unlocked for both players and admins.');
    elsif v_new_status = 'disputed' then
      perform public.match_chat_system_message(v_room, 'Dispute opened — Admin notified. Chat stays open as evidence.');
      insert into public.match_chat_admin_flags
        (room_key, tournament_id, bracket_match_id, requested_by, requested_by_name, note)
      values
        (v_room, new.id, v_bm->>'id', auth.uid(), coalesce(v_actor_name, 'Player'), 'Bracket dispute opened.')
      on conflict do nothing;
    elsif v_new_status = 'completed' then
      perform public.match_chat_system_message(v_room, 'Match completed — chat is now read-only.');
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists tournaments_chat_system_events on public.tournaments;
create trigger tournaments_chat_system_events
  after update of status, bracket on public.tournaments
  for each row execute function public.tournaments_chat_system_events();

-- ----------------------------------------------------------------------------
-- 8) RLS — strict access, permanent evidence, staff moderation
-- ----------------------------------------------------------------------------
alter table public.public_chat_messages enable row level security;
alter table public.public_chat_mutes enable row level security;
alter table public.public_chat_bans enable row level security;
alter table public.public_chat_reports enable row level security;
alter table public.chat_presence enable row level security;
alter table public.match_chat_messages enable row level security;
alter table public.match_chat_admin_flags enable row level security;

-- Public messages: readable to signed-in players; banned authors' messages stay hidden
-- (staff still see them). All writes run through SECURITY DEFINER RPCs.
drop policy if exists public_chat_messages_select on public.public_chat_messages;
create policy public_chat_messages_select
  on public.public_chat_messages for select to authenticated
  using (
    public.has_permission('chat.moderate')
    or (
      moderation_status = 'visible'
      and not public.is_public_chat_banned(public_chat_messages.author_id)
    )
  );

drop policy if exists public_chat_mutes_select on public.public_chat_mutes;
create policy public_chat_mutes_select
  on public.public_chat_mutes for select to authenticated
  using (user_id = auth.uid() or public.has_permission('chat.moderate'));

drop policy if exists public_chat_bans_select on public.public_chat_bans;
create policy public_chat_bans_select
  on public.public_chat_bans for select to authenticated
  using (user_id = auth.uid() or public.has_permission('chat.moderate'));

drop policy if exists public_chat_reports_select on public.public_chat_reports;
create policy public_chat_reports_select
  on public.public_chat_reports for select to authenticated
  using (reporter_id = auth.uid() or public.has_permission('chat.moderate'));

drop policy if exists chat_presence_select on public.chat_presence;
create policy chat_presence_select
  on public.chat_presence for select to authenticated
  using (user_id = auth.uid() or public.has_permission('chat.moderate'));

-- Private match chats: read ONLY for the two competing players and chat.moderate staff.
drop policy if exists match_chat_messages_select on public.match_chat_messages;
create policy match_chat_messages_select
  on public.match_chat_messages for select to authenticated
  using (public.can_access_match_chat(room_key));

drop policy if exists match_chat_admin_flags_select on public.match_chat_admin_flags;
create policy match_chat_admin_flags_select
  on public.match_chat_admin_flags for select to authenticated
  using (public.can_access_match_chat(room_key));

-- No INSERT / UPDATE / DELETE policies exist for match_chat_messages: clients cannot
-- edit or delete evidence, and writes go through send_match_chat_message / triggers.

revoke all on public.public_chat_messages from anon, authenticated;
revoke all on public.public_chat_mutes from anon, authenticated;
revoke all on public.public_chat_bans from anon, authenticated;
revoke all on public.public_chat_reports from anon, authenticated;
revoke all on public.chat_presence from anon, authenticated;
revoke all on public.match_chat_messages from anon, authenticated;
revoke all on public.match_chat_admin_flags from anon, authenticated;

grant select on public.public_chat_messages to authenticated;
grant select on public.public_chat_mutes to authenticated;
grant select on public.public_chat_bans to authenticated;
grant select on public.public_chat_reports to authenticated;
grant select on public.chat_presence to authenticated;
grant select on public.match_chat_messages to authenticated;
grant select on public.match_chat_admin_flags to authenticated;

-- RPC execution grants (player-facing, authenticated only).
revoke all on function public.assert_public_chat_member(uuid, text) from public, anon, authenticated;
revoke all on function public.is_public_chat_banned(uuid) from public, anon;
revoke all on function public.validate_public_chat_body(text) from public, anon;
revoke all on function public.assert_public_chat_slow_mode(uuid) from public, anon, authenticated;
revoke all on function public.tournament_bracket_match(text, text) from public, anon;
revoke all on function public.is_match_chat_participant(text) from public, anon;
revoke all on function public.can_access_match_chat(text) from public, anon;
revoke all on function public.match_chat_room_status(text) from public, anon;

revoke all on function public.send_public_chat_message(text, text) from public, anon;
revoke all on function public.post_lfg_card(text, text, text, text, text, numeric, text) from public, anon;
revoke all on function public.accept_lfg_challenge(uuid) from public, anon;
revoke all on function public.join_lfg_squad(uuid) from public, anon;
revoke all on function public.report_public_chat_message(uuid, text, text) from public, anon;
revoke all on function public.moderate_public_chat(uuid, text, integer, text, uuid) from public, anon;
revoke all on function public.touch_chat_presence(text) from public, anon;
revoke all on function public.send_match_chat_message(text, text, text, text) from public, anon;
revoke all on function public.flag_match_chat_for_admin(text, text) from public, anon;
revoke all on function public.resolve_match_chat_flag(uuid) from public, anon;

grant execute on function public.validate_public_chat_body(text) to authenticated, anon;
grant execute on function public.is_public_chat_banned(uuid) to authenticated;
grant execute on function public.tournament_bracket_match(text, text) to authenticated;
grant execute on function public.is_match_chat_participant(text) to authenticated;
grant execute on function public.can_access_match_chat(text) to authenticated;
grant execute on function public.match_chat_room_status(text) to authenticated;
grant execute on function public.send_public_chat_message(text, text) to authenticated;
grant execute on function public.post_lfg_card(text, text, text, text, text, numeric, text) to authenticated;
grant execute on function public.accept_lfg_challenge(uuid) to authenticated;
grant execute on function public.join_lfg_squad(uuid) to authenticated;
grant execute on function public.report_public_chat_message(uuid, text, text) to authenticated;
grant execute on function public.moderate_public_chat(uuid, text, integer, text, uuid) to authenticated;
grant execute on function public.touch_chat_presence(text) to authenticated;
grant execute on function public.send_match_chat_message(text, text, text, text) to authenticated;
grant execute on function public.flag_match_chat_for_admin(text, text) to authenticated;
grant execute on function public.resolve_match_chat_flag(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 9) Realtime publication
-- ----------------------------------------------------------------------------
do $$ begin
  alter publication supabase_realtime add table public.public_chat_messages;
exception when duplicate_object then null; when undefined_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.public_chat_reports;
exception when duplicate_object then null; when undefined_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.match_chat_messages;
exception when duplicate_object then null; when undefined_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.match_chat_admin_flags;
exception when duplicate_object then null; when undefined_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.public_chat_mutes;
exception when duplicate_object then null; when undefined_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.public_chat_bans;
exception when duplicate_object then null; when undefined_object then null; end $$;

-- Private Storage bucket for match proof screenshots. Object path convention:
--   <room_key>/<filename>  e.g.  h2h:<match-uuid>/proof.png
--   or tournament:<tournament-id>:<bracket-match-id>/proof.png
-- Reads follow private room access; uploads are allowed only while the room is in
-- progress or disputed. No UPDATE / DELETE policies: evidence is append-only.
insert into storage.buckets (id, name, public)
values ('match-evidence', 'match-evidence', false)
on conflict (id) do nothing;

drop policy if exists match_evidence_select on storage.objects;
create policy match_evidence_select
  on storage.objects for select to authenticated
  using (
    bucket_id = 'match-evidence'
    and public.can_access_match_chat(split_part(name, '/', 1))
  );

drop policy if exists match_evidence_insert on storage.objects;
create policy match_evidence_insert
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'match-evidence'
    and public.can_access_match_chat(split_part(name, '/', 1))
    and public.match_chat_room_status(split_part(name, '/', 1)) in ('in_progress', 'disputed')
  );

-- ============================================================================
-- End of 20261222000004_realtime_chat.sql
-- ============================================================================
