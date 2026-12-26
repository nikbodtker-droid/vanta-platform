-- ============================================================================
-- 20261225000012_support_live_chat_hub.sql
-- Unified Support & Live Chat Hub + staff-only dispute link cards.
--
--   * Internal staff-only dispute cards live in their OWN table
--     (match_dispute_staff_cards) so players in a match room can never select
--     them. RLS allows SELECT only for authenticated active staff with
--     tickets.manage (Support, Manager, HR, Owner).
--   * Triggers auto-create/dedupe one active dispute case + one staff-only
--     card + one admin flag + one match support thread whenever:
--       - a match enters DISPUTED (H2H or bracket),
--       - a conflicting/duplicate score submission is recorded,
--       - a dispute_cases row is created (AI referee / blind settlement), or
--       - Call Admin / Dispute inserts a match_chat_admin_flags row.
--   * support_tickets gains match/room dedupe + resolution tags; active
--     duplicate tickets for the same match_id collapse into one thread.
--   * support_ticket_messages is the two-way ticket/live-chat thread. Internal
--     notes (is_internal = true) are hidden from the ticket owner by RLS.
--   * RPCs:
--       - submit_support_ticket(...)             deduped ticket + player message
--       - support_ticket_reply(...)              two-way player/staff reply
--       - resolve_support_item(kind, id, tag, note)
--                                                resolves ticket / match flag /
--                                                public report with a tag and
--                                                credits Support Coverage metrics
--       - send_match_chat_staff_reply(...)       posts as [ADMIN] in a flagged
--                                                or disputed private match chat
--   * No existing VIP, withdrawal, player-rule, or role-permission mappings
--     are changed.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Columns on existing chat / support tables
-- ----------------------------------------------------------------------------
alter table public.match_chat_admin_flags
  add column if not exists dispute_case_id uuid references public.dispute_cases (id) on delete set null,
  add column if not exists source text,
  add column if not exists resolution_tag text,
  add column if not exists resolution_note text;

alter table public.support_tickets
  add column if not exists match_id uuid references public.matches (id) on delete set null,
  add column if not exists room_key text,
  add column if not exists dispute_case_id uuid references public.dispute_cases (id) on delete set null,
  add column if not exists dedupe_key text,
  add column if not exists resolution_tag text,
  add column if not exists resolved_by uuid references public.profiles (id) on delete set null,
  add column if not exists last_reply_at timestamptz;

alter table public.public_chat_reports
  add column if not exists resolution_tag text,
  add column if not exists resolution_note text;

alter table public.support_tickets drop constraint if exists support_tickets_resolution_tag_check;
alter table public.support_tickets
  add constraint support_tickets_resolution_tag_check check (
    resolution_tag is null or resolution_tag in (
      'Deposit / Wallet Resolved',
      'Gamertag / Twitch Linked',
      'Chat Warning / Mute Issued',
      'Escalated to AI Dispute',
      'Other'
    )
  );

alter table public.match_chat_admin_flags drop constraint if exists match_chat_admin_flags_resolution_tag_check;
alter table public.match_chat_admin_flags
  add constraint match_chat_admin_flags_resolution_tag_check check (
    resolution_tag is null or resolution_tag in (
      'Deposit / Wallet Resolved',
      'Gamertag / Twitch Linked',
      'Chat Warning / Mute Issued',
      'Escalated to AI Dispute',
      'Other'
    )
  );

alter table public.match_chat_admin_flags drop constraint if exists match_chat_admin_flags_source_check;
alter table public.match_chat_admin_flags
  add constraint match_chat_admin_flags_source_check check (
    source is null or source in ('match_disputed', 'score_conflict', 'duplicate_score', 'call_admin', 'bracket_dispute')
  );

alter table public.public_chat_reports drop constraint if exists public_chat_reports_resolution_tag_check;
alter table public.public_chat_reports
  add constraint public_chat_reports_resolution_tag_check check (
    resolution_tag is null or resolution_tag in (
      'Deposit / Wallet Resolved',
      'Gamertag / Twitch Linked',
      'Chat Warning / Mute Issued',
      'Escalated to AI Dispute',
      'Other'
    )
  );

-- ----------------------------------------------------------------------------
-- 2) Staff-only dispute link cards (separate table = never visible to players)
-- ----------------------------------------------------------------------------
create table if not exists public.match_dispute_staff_cards (
  id uuid primary key default gen_random_uuid(),
  room_key text not null check (
    room_key ~ '^h2h:[0-9a-fA-F-]{36}$'
    or room_key ~ '^tournament:[^:]+:[^:]+$'
  ),
  match_id uuid references public.matches (id) on delete cascade,
  tournament_id text references public.tournaments (id) on delete cascade,
  bracket_match_id text,
  dispute_case_id uuid not null references public.dispute_cases (id) on delete cascade,
  source text not null default 'match_disputed'
    check (source in ('match_disputed', 'score_conflict', 'duplicate_score', 'call_admin', 'bracket_dispute')),
  conflict_reason text not null check (char_length(btrim(conflict_reason)) between 3 and 600),
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint match_dispute_staff_cards_target check (
    (match_id is not null and tournament_id is null and bracket_match_id is null)
    or (match_id is null and tournament_id is not null and bracket_match_id is not null)
  )
);

create unique index if not exists match_dispute_staff_cards_case_idx
  on public.match_dispute_staff_cards (dispute_case_id);
create index if not exists match_dispute_staff_cards_room_idx
  on public.match_dispute_staff_cards (room_key, created_at desc);

comment on table public.match_dispute_staff_cards is
  'Internal staff-only dispute link cards shown in Private Match Chat and the Support & Live Chat thread. RLS: SELECT only for active staff with tickets.manage (Support, Manager, HR, Owner). Players never see these rows.';

-- ----------------------------------------------------------------------------
-- 3) Two-way support ticket thread + match/room dedupe
-- ----------------------------------------------------------------------------
create table if not exists public.support_ticket_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.support_tickets (id) on delete cascade,
  sender_id uuid references public.profiles (id) on delete set null,
  sender_name text not null default 'Player',
  sender_role text not null default 'player' check (sender_role in ('player', 'staff', 'system')),
  body text not null check (char_length(btrim(body)) between 1 and 1000),
  is_internal boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists support_ticket_messages_ticket_idx
  on public.support_ticket_messages (ticket_id, created_at asc);

-- True only when p_uid is allowed to open/attach a support ticket to the given
-- H2H match / private match room / tournament bracket match. Players must be a
-- participant; staff may attach tickets on behalf of others.
create or replace function public._support_room_allowed(
  p_room_key text,
  p_match_id uuid,
  p_uid uuid
) returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
 declare
  v_h2h uuid;
  v_match public.matches;
  v_tid text;
  v_bmid text;
  v_bm jsonb;
  v_uname text;
begin
  if p_uid is null then
    return false;
  end if;

  if p_match_id is not null then
    select * into v_match from public.matches where id = p_match_id;
    if not found then
      return false;
    end if;
    if p_uid is distinct from v_match.player_a and p_uid is distinct from v_match.player_b then
      return false;
    end if;
  end if;

  if nullif(btrim(coalesce(p_room_key, '')), '') is null then
    return true;
  end if;

  if p_room_key ~ '^h2h:' then
    begin
      v_h2h := substring(p_room_key from 5)::uuid;
    exception when others then
      return false;
    end;
    if p_match_id is not null and v_h2h <> p_match_id then
      return false;
    end if;
    select * into v_match from public.matches where id = v_h2h;
    if not found then
      return false;
    end if;
    return p_uid is not distinct from v_match.player_a or p_uid is not distinct from v_match.player_b;
  end if;

  if p_room_key ~ '^tournament:' then
    v_tid := split_part(p_room_key, ':', 2);
    v_bmid := split_part(p_room_key, ':', 3);
    if v_tid = '' or v_bmid = '' then
      return false;
    end if;
    select b into v_bm
    from public.tournaments t, jsonb_array_elements(coalesce(t.bracket, '[]'::jsonb)) b
    where t.id = v_tid and b->>'id' = v_bmid
    limit 1;
    if v_bm is null then
      return false;
    end if;
    select username into v_uname from public.profiles where id = p_uid;
    return coalesce(v_bm->>'playerAIsUser', 'false') = 'true'
        or coalesce(v_bm->>'playerBIsUser', 'false') = 'true'
        or lower(coalesce(v_bm->>'playerA', '')) = lower(coalesce(v_uname, '~'))
        or lower(coalesce(v_bm->>'playerB', '')) = lower(coalesce(v_uname, '~'));
  end if;

  return false;
end;
$$;

create or replace function public._support_tickets_dedupe_key()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_staff boolean := public.has_permission('tickets.manage');
  -- Set to '1' only around trusted inserts made inside ensure_match_dispute_case().
  v_internal boolean := coalesce(current_setting('app.support_internal', true), '') = '1';
begin
  -- Security guard: direct player INSERTs (and player-called RPC inserts) can only
  -- open a plain ticket for themselves on a match/room they participate in. They
  -- cannot forge resolution fields, status, dispute links, dedupe keys or scope
  -- onto someone else's match. Server-side trusted writes (v_uid null / service_role)
  -- and staff with tickets.manage bypass the guard.
  if v_uid is not null and not v_staff and not v_internal then
    if new.player_id is distinct from v_uid then
      raise exception 'FORBIDDEN: Tickets can only be opened for your own account.';
    end if;
    if not public._support_room_allowed(new.room_key, new.match_id, v_uid) then
      raise exception 'FORBIDDEN: You are not a player in this match.';
    end if;
    new.status := 'open';
    new.created_at := now();
    new.resolved_at := null;
    new.resolved_by := null;
    new.resolution_note := null;
    new.resolution_tag := null;
    new.assignee_id := null;
    new.dispute_case_id := null;
    new.dedupe_key := null;
  end if;

  if new.dedupe_key is null then
    if new.match_id is not null then
      new.dedupe_key := 'match:' || new.match_id::text;
    elsif nullif(btrim(coalesce(new.room_key, '')), '') is not null then
      new.dedupe_key := 'room:' || btrim(new.room_key);
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists support_tickets_dedupe_key on public.support_tickets;
create trigger support_tickets_dedupe_key
  before insert on public.support_tickets
  for each row execute function public._support_tickets_dedupe_key();

-- At most one OPEN ticket per match/room dedupe key, so repeated submissions
-- cannot flood the support queue. (Historical resolved tickets are kept.)
create unique index if not exists support_tickets_active_dedupe_idx
  on public.support_tickets (dedupe_key)
  where status = 'open' and dedupe_key is not null;

-- ----------------------------------------------------------------------------
-- 4) Internal helper functions (not client-executable)
-- ----------------------------------------------------------------------------
create or replace function public.room_has_open_support(p_room_key text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.match_chat_admin_flags f
    where f.room_key = p_room_key and f.resolved_at is null
  ) or exists (
    select 1
    from public.match_dispute_staff_cards c
    join public.dispute_cases d on d.id = c.dispute_case_id
    where c.room_key = p_room_key
      and d.status in ('open', 'under_review', 'escalated')
  );
$$;

create or replace function public._credit_support_metric(p_uid uuid, p_opened_at timestamptz)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_minutes integer;
begin
  if p_uid is null then
    return;
  end if;
  v_minutes := greatest(1, round(extract(epoch from (now() - coalesce(p_opened_at, now()))) / 60.0))::integer;
  update public.profiles
  set avg_resolution_mins = round(
        (avg_resolution_mins * tickets_resolved + v_minutes)::numeric / (tickets_resolved + 1)
      )::integer,
      tickets_resolved = tickets_resolved + 1,
      last_active_at = now()
  where id = p_uid;
end;
$$;

create or replace function public._upsert_match_dispute_staff_card(
  p_room_key text,
  p_case_id uuid,
  p_source text,
  p_reason text,
  p_actor uuid default null
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_h2h uuid;
  v_tid text;
  v_bmid text;
  v_source text;
  v_reason text;
  v_id uuid;
begin
  if p_case_id is null or p_room_key is null then
    return null;
  end if;

  if p_room_key ~ '^h2h:' then
    begin
      v_h2h := substring(p_room_key from 5)::uuid;
    exception when others then
      return null;
    end;
    if not exists (select 1 from public.matches m where m.id = v_h2h) then
      return null;
    end if;
  elsif p_room_key ~ '^tournament:' then
    v_tid := split_part(p_room_key, ':', 2);
    v_bmid := split_part(p_room_key, ':', 3);
    if v_tid = '' or v_bmid = '' then
      return null;
    end if;
  else
    return null;
  end if;

  v_source := case
    when p_source in ('match_disputed', 'score_conflict', 'duplicate_score', 'call_admin', 'bracket_dispute') then p_source
    else 'match_disputed'
  end;
  v_reason := left(btrim(coalesce(p_reason, '')), 600);
  if char_length(v_reason) < 3 then
    v_reason := 'Match dispute requires staff review.';
  end if;

  insert into public.match_dispute_staff_cards
    (room_key, match_id, tournament_id, bracket_match_id, dispute_case_id, source, conflict_reason, created_by)
  values
    (p_room_key, v_h2h, v_tid, v_bmid, p_case_id, v_source, v_reason, p_actor)
  on conflict (dispute_case_id) do update
    set updated_at = now(),
        conflict_reason = case
          when char_length(btrim(public.match_dispute_staff_cards.conflict_reason)) >= 3
            then public.match_dispute_staff_cards.conflict_reason
          else excluded.conflict_reason
        end
  returning id into v_id;

  return v_id;
end;
$$;

-- Ensure one active dispute case + staff-only card + admin flag + support thread
-- for a private match room. Idempotent: repeated triggers reuse the active case.
create or replace function public.ensure_match_dispute_case(
  p_room_key text,
  p_source text,
  p_reason text default null,
  p_actor uuid default null
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := coalesce(p_actor, auth.uid());
  v_match public.matches;
  v_tournament public.tournaments;
  v_bm jsonb;
  v_h2h uuid;
  v_tid text;
  v_bmid text;
  v_case public.dispute_cases;
  v_card uuid;
  v_source text;
  v_reason text;
  v_priority text;
  v_case_type text;
  v_ticket public.support_tickets;
  v_ticket_key text;
  v_ticket_subject text;
  v_actor_name text;
begin
  if p_room_key is null then
    return null;
  end if;

  v_source := case
    when p_source in ('match_disputed', 'score_conflict', 'duplicate_score', 'call_admin', 'bracket_dispute') then p_source
    else 'match_disputed'
  end;
  v_reason := left(btrim(coalesce(p_reason, '')), 500);
  if char_length(v_reason) < 3 then
    v_reason := 'Match dispute requires staff review.';
  end if;
  v_priority := case when v_source = 'call_admin' then 'high' else 'normal' end;
  v_case_type := case when v_source = 'call_admin' then 'other' else 'score_dispute' end;

  if p_room_key ~ '^h2h:' then
    begin
      v_h2h := substring(p_room_key from 5)::uuid;
    exception when others then
      return null;
    end;
    select * into v_match from public.matches where id = v_h2h;
    if not found then
      return null;
    end if;

    select * into v_case from public.dispute_cases
    where h2h_match_id = v_h2h and status in ('open', 'under_review', 'escalated')
    order by created_at desc
    limit 1;

    if v_case.id is null then
      begin
        insert into public.dispute_cases
          (h2h_match_id, opened_by, player_a, player_b, game_id, case_type, status, priority,
           reason, details, metadata)
        values
          (v_h2h, coalesce(v_uid, v_match.score_reported_by, v_match.player_a), v_match.player_a, v_match.player_b,
           v_match.game_id, v_case_type, 'open', v_priority, v_reason,
           'Auto-created from the match room support flow (' || v_source || ').',
           jsonb_build_object('source', v_source, 'room_key', p_room_key))
        returning * into v_case;
      exception when unique_violation then
        select * into v_case from public.dispute_cases
        where h2h_match_id = v_h2h and status in ('open', 'under_review', 'escalated')
        order by created_at desc limit 1;
      end;
    end if;
  elsif p_room_key ~ '^tournament:' then
    v_tid := split_part(p_room_key, ':', 2);
    v_bmid := split_part(p_room_key, ':', 3);
    if v_tid = '' or v_bmid = '' then
      return null;
    end if;
    select * into v_tournament from public.tournaments where id = v_tid;
    if not found then
      return null;
    end if;
    select b into v_bm
    from jsonb_array_elements(coalesce(v_tournament.bracket, '[]'::jsonb)) b
    where b->>'id' = v_bmid
    limit 1;
    if v_bm is null then
      return null;
    end if;

    select * into v_case from public.dispute_cases
    where tournament_id = v_tid and tournament_match_id = v_bmid
      and status in ('open', 'under_review', 'escalated')
    order by created_at desc
    limit 1;

    if v_case.id is null then
      begin
        insert into public.dispute_cases
          (tournament_id, tournament_match_id, opened_by, game_id, case_type, status, priority,
           reason, details, metadata)
        values
          (v_tid, v_bmid, coalesce(v_uid, auth.uid()), v_tournament.game_id, v_case_type, 'open', v_priority,
           v_reason, 'Auto-created from the match room support flow (' || v_source || ').',
           jsonb_build_object('source', v_source, 'room_key', p_room_key))
        returning * into v_case;
      exception when unique_violation then
        select * into v_case from public.dispute_cases
        where tournament_id = v_tid and tournament_match_id = v_bmid
          and status in ('open', 'under_review', 'escalated')
        order by created_at desc limit 1;
      end;
    end if;
  else
    return null;
  end if;

  if v_case.id is null then
    return null;
  end if;

  select username into v_actor_name from public.profiles where id = v_uid;

  -- Staff-only card (RLS-protected, never visible to players).
  v_card := public._upsert_match_dispute_staff_card(p_room_key, v_case.id, v_source, v_reason, v_uid);

  -- Link exactly one active admin flag row to the case.
  update public.match_chat_admin_flags
  set dispute_case_id = v_case.id,
      source = coalesce(source, v_source)
  where room_key = p_room_key
    and resolved_at is null
    and dispute_case_id is null;

  if not exists (
    select 1 from public.match_chat_admin_flags
    where room_key = p_room_key and resolved_at is null
  ) then
    insert into public.match_chat_admin_flags
      (room_key, match_id, tournament_id, bracket_match_id, requested_by, requested_by_name,
       note, dispute_case_id, source)
    values
      (p_room_key, v_h2h, v_tid, v_bmid, v_uid,
       coalesce(nullif(v_actor_name, ''), case when v_source = 'call_admin' then 'Player' else 'VANTA' end),
       left(v_reason, 500), v_case.id, v_source)
    on conflict (room_key) where resolved_at is null do nothing;

    update public.match_chat_admin_flags
    set dispute_case_id = v_case.id,
        source = coalesce(source, v_source)
    where room_key = p_room_key
      and resolved_at is null
      and dispute_case_id is null;
  end if;

  -- One deduped support thread/ticket for the match + an internal staff-only card message.
  v_ticket_key := case
    when v_h2h is not null then 'match:' || v_h2h::text
    else 'room:' || p_room_key
  end;
  v_ticket_subject := left(
    'Match dispute · ' || case
      when v_h2h is not null then 'H2H ' || left(v_h2h::text, 8)
      else coalesce(v_tournament.title, 'Bracket match')
    end,
    120
  );

  select * into v_ticket from public.support_tickets
  where status = 'open'
    and (dedupe_key = v_ticket_key or (room_key = p_room_key and status = 'open'))
  order by created_at desc
  limit 1;

  if v_ticket.id is null then
    -- Trusted server insert: mark the transaction so the player-insert guard does
    -- not strip the dispute link / dedupe key from this system-created ticket.
    perform set_config('app.support_internal', '1', true);
    begin
      insert into public.support_tickets
        (player_id, subject, channel, priority, status, match_id, room_key, dispute_case_id,
         dedupe_key, last_reply_at)
      values
        (coalesce(v_uid, case when v_h2h is not null then v_match.player_a end),
         v_ticket_subject, 'Live Chat',
         case when v_source = 'call_admin' then 'High' else 'Normal' end,
         'open', v_h2h, p_room_key, v_case.id, v_ticket_key, now())
      returning * into v_ticket;
      perform set_config('app.support_internal', '0', true);

      insert into public.support_ticket_messages
        (ticket_id, sender_id, sender_name, sender_role, body, is_internal)
      values
        (v_ticket.id, null, 'VANTA', 'system',
         'Internal staff-only dispute card — Dispute Case ID ' || v_case.id::text
           || ' · Conflict reason: ' || v_reason,
         true);
    exception when unique_violation then
      perform set_config('app.support_internal', '0', true);
      select * into v_ticket from public.support_tickets
      where status = 'open' and dedupe_key = v_ticket_key
      order by created_at desc limit 1;
    end;
  end if;

  if v_ticket.id is not null then
    update public.support_tickets
    set dispute_case_id = v_case.id,
        room_key = coalesce(room_key, p_room_key),
        match_id = coalesce(match_id, v_h2h)
    where id = v_ticket.id;

    if not exists (
      select 1 from public.support_ticket_messages m
      where m.ticket_id = v_ticket.id
        and m.is_internal = true
        and m.body like '%' || v_case.id::text || '%'
    ) then
      insert into public.support_ticket_messages
        (ticket_id, sender_id, sender_name, sender_role, body, is_internal)
      values
        (v_ticket.id, null, 'VANTA', 'system',
         'Internal staff-only dispute card — Dispute Case ID ' || v_case.id::text
           || ' · Conflict reason: ' || v_reason,
         true);
    end if;
  end if;

  return v_case.id;
end;
$$;

-- ----------------------------------------------------------------------------
-- 5) Automatic triggers (DISPUTED status, conflicts, Call Admin, case inserts)
-- ----------------------------------------------------------------------------
create or replace function public._dispute_cases_staff_card_events()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room text;
  v_source text;
begin
  if new.h2h_match_id is not null then
    v_room := 'h2h:' || new.h2h_match_id::text;
  elsif new.tournament_id is not null and new.tournament_match_id is not null then
    v_room := 'tournament:' || new.tournament_id || ':' || new.tournament_match_id;
  else
    return new;
  end if;

  v_source := case
    when new.case_type = 'score_dispute' then 'score_conflict'
    when new.tournament_id is not null then 'bracket_dispute'
    else 'match_disputed'
  end;

  if new.status in ('open', 'under_review', 'escalated') then
    perform public.ensure_match_dispute_case(v_room, v_source, new.reason, coalesce(new.opened_by, auth.uid()));
  else
    -- Already-resolved case (e.g. AI consensus): keep a card for context, never open a new case.
    perform public._upsert_match_dispute_staff_card(v_room, new.id, v_source, new.reason, coalesce(new.opened_by, auth.uid()));
  end if;
  return new;
end;
$$;

drop trigger if exists dispute_cases_staff_card_events on public.dispute_cases;
create trigger dispute_cases_staff_card_events
  after insert on public.dispute_cases
  for each row execute function public._dispute_cases_staff_card_events();

create or replace function public._match_chat_flags_staff_card_events()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_case uuid;
begin
  if new.dispute_case_id is not null or new.resolved_at is not null then
    return new;
  end if;
  -- Call Admin / Dispute: auto-create or reuse the single active case + card.
  v_case := public.ensure_match_dispute_case(
    new.room_key,
    'call_admin',
    coalesce(nullif(btrim(coalesce(new.note, '')), ''), 'Player requested admin support in match chat.'),
    coalesce(new.requested_by, auth.uid())
  );
  if v_case is not null then
    update public.match_chat_admin_flags
    set dispute_case_id = v_case,
        source = coalesce(source, 'call_admin')
    where id = new.id and dispute_case_id is null;
  end if;
  return new;
end;
$$;

drop trigger if exists match_chat_flags_staff_card_events on public.match_chat_admin_flags;
create trigger match_chat_flags_staff_card_events
  after insert on public.match_chat_admin_flags
  for each row execute function public._match_chat_flags_staff_card_events();

create or replace function public._matches_staff_card_events()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room text := 'h2h:' || new.id::text;
  v_reason text;
  v_actor uuid;
begin
  v_actor := coalesce(new.score_reported_by, new.player_a);

  if tg_op = 'INSERT' then
    if new.status = 'disputed' then
      v_reason := coalesce(
        nullif(btrim(coalesce(to_jsonb(new)->>'dispute_reason', '')), ''),
        'Match entered DISPUTED status.'
      );
      perform public.ensure_match_dispute_case(v_room, 'match_disputed', v_reason, v_actor);
    end if;
    return new;
  end if;

  if new.status = 'disputed' and old.status is distinct from 'disputed' then
    v_reason := coalesce(
      nullif(btrim(coalesce(to_jsonb(new)->>'dispute_reason', '')), ''),
      'Match entered DISPUTED status.'
    );
    perform public.ensure_match_dispute_case(v_room, 'match_disputed', v_reason, v_actor);
  elsif old.status = 'score_reported' and new.status = 'score_reported'
        and (new.player_a_score is distinct from old.player_a_score
          or new.player_b_score is distinct from old.player_b_score) then
    v_reason := 'Conflicting / duplicate score submission: previously reported '
      || coalesce(old.player_a_score::text, '—') || '–' || coalesce(old.player_b_score::text, '—')
      || ', new submission '
      || coalesce(new.player_a_score::text, '—') || '–' || coalesce(new.player_b_score::text, '—') || '.';
    perform public.ensure_match_dispute_case(v_room, 'duplicate_score', v_reason, v_actor);
  end if;
  return new;
end;
$$;

drop trigger if exists matches_staff_card_events on public.matches;
create trigger matches_staff_card_events
  after insert or update of status, player_a_score, player_b_score on public.matches
  for each row execute function public._matches_staff_card_events();

create or replace function public._tournaments_staff_card_events()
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
  v_reason text;
  v_actor uuid;
begin
  if tg_op <> 'UPDATE' then
    return new;
  end if;
  if new.bracket is not distinct from old.bracket then
    return new;
  end if;

  for v_bm in select value from jsonb_array_elements(coalesce(new.bracket, '[]'::jsonb)) loop
    continue when v_bm->>'id' is null;
    v_new_status := coalesce(v_bm->>'status', 'waiting');
    if v_new_status <> 'disputed' then
      continue;
    end if;
    v_old_bm := null;
    select b into v_old_bm
    from jsonb_array_elements(coalesce(old.bracket, '[]'::jsonb)) b
    where b->>'id' = v_bm->>'id'
    limit 1;
    v_old_status := coalesce(v_old_bm->>'status', 'waiting');
    continue when v_new_status = v_old_status;

    v_room := 'tournament:' || new.id || ':' || (v_bm->>'id');
    v_reason := coalesce(
      nullif(btrim(coalesce(v_bm->>'disputeReason', '')), ''),
      'Bracket match entered DISPUTED status.'
    );
    select id into v_actor from public.profiles
    where lower(username) = lower(coalesce(v_bm->>'playerA', ''))
    limit 1;
    perform public.ensure_match_dispute_case(v_room, 'bracket_dispute', v_reason, coalesce(v_actor, auth.uid()));
  end loop;
  return new;
end;
$$;

drop trigger if exists tournaments_staff_card_events on public.tournaments;
create trigger tournaments_staff_card_events
  after update of status, bracket on public.tournaments
  for each row execute function public._tournaments_staff_card_events();

-- ----------------------------------------------------------------------------
-- 6) RPCs: staff [ADMIN] reply in flagged match chat
-- ----------------------------------------------------------------------------
create or replace function public.send_match_chat_staff_reply(
  p_room_key text,
  p_body text
) returns public.match_chat_messages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_actor text;
  v_match_id uuid;
  v_tid text;
  v_bmid text;
  v_match public.matches;
  v_tournament public.tournaments;
  v_bm jsonb;
  v_status text;
  v_msg public.match_chat_messages;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if not public.has_permission('tickets.manage') then
    raise exception 'FORBIDDEN: Support, Manager, HR or Owner access required.';
  end if;
  if p_body is null or char_length(btrim(p_body)) < 1 then
    raise exception 'MESSAGE_REQUIRED';
  end if;
  if char_length(p_body) > 600 then
    raise exception 'MESSAGE_TOO_LONG';
  end if;

  if p_room_key ~ '^h2h:' then
    begin
      v_match_id := substring(p_room_key from 5)::uuid;
    exception when others then
      raise exception 'ROOM_NOT_FOUND';
    end;
    select * into v_match from public.matches where id = v_match_id;
    if not found then
      raise exception 'ROOM_NOT_FOUND';
    end if;
    v_status := case
      when v_match.status = 'disputed' then 'disputed'
      when v_match.status in ('live', 'ready_check', 'score_reported') then 'in_progress'
      when v_match.status = 'completed' then 'completed'
      when v_match.status in ('cancelled', 'voided') then 'canceled'
      else 'scheduled'
    end;
  elsif p_room_key ~ '^tournament:' then
    v_tid := split_part(p_room_key, ':', 2);
    v_bmid := split_part(p_room_key, ':', 3);
    select * into v_tournament from public.tournaments where id = v_tid;
    if not found then
      raise exception 'ROOM_NOT_FOUND';
    end if;
    select b into v_bm
    from jsonb_array_elements(coalesce(v_tournament.bracket, '[]'::jsonb)) b
    where b->>'id' = v_bmid limit 1;
    if v_bm is null then
      raise exception 'ROOM_NOT_FOUND';
    end if;
    if v_tournament.status = 'cancelled' then
      v_status := 'canceled';
    elsif v_tournament.status = 'completed' or coalesce(v_bm->>'status', '') = 'completed' then
      v_status := 'completed';
    elsif coalesce(v_bm->>'status', '') = 'disputed' then
      v_status := 'disputed';
    elsif v_tournament.status = 'live' then
      v_status := 'in_progress';
    else
      v_status := 'scheduled';
    end if;
  else
    raise exception 'ROOM_NOT_FOUND';
  end if;

  if v_status in ('completed', 'canceled') then
    raise exception 'MATCH_CHAT_LOCKED: This match has ended. Chat is closed and read-only.';
  end if;
  if v_status = 'scheduled' then
    raise exception 'CHAT_NOT_OPEN: Chat opens when the match starts.';
  end if;
  if v_status <> 'disputed' and not public.room_has_open_support(p_room_key) then
    raise exception 'NOT_FLAGGED: Staff replies are available in disputed rooms and flagged support rooms only.';
  end if;

  select username into v_actor from public.profiles where id = v_uid;

  insert into public.match_chat_messages
    (room_key, match_id, tournament_id, bracket_match_id, sender_id, sender_name, sender_role, kind, body)
  values
    (p_room_key, v_match_id, v_tid, v_bmid, v_uid, coalesce(nullif(v_actor, ''), 'Staff'), 'admin', 'text', btrim(p_body))
  returning * into v_msg;

  return v_msg;
end;
$$;

-- ----------------------------------------------------------------------------
-- 7) RPCs: two-way ticket replies + deduped ticket submission
-- ----------------------------------------------------------------------------
create or replace function public.submit_support_ticket(
  p_subject text,
  p_channel text default 'Live Chat',
  p_priority text default 'Normal',
  p_match_id uuid default null,
  p_room_key text default null,
  p_message text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_subject text := left(btrim(coalesce(p_subject, '')), 140);
  v_channel text := coalesce(nullif(btrim(coalesce(p_channel, '')), ''), 'Live Chat');
  v_priority text := coalesce(nullif(btrim(coalesce(p_priority, '')), ''), 'Normal');
  v_message text := left(btrim(coalesce(p_message, '')), 1000);
  v_dedupe text;
  v_ticket public.support_tickets;
  v_existing public.support_tickets;
  v_actor text;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if char_length(v_subject) < 3 then
    raise exception 'SUBJECT_REQUIRED: Describe the issue in at least 3 characters.';
  end if;
  if v_channel not in ('Live Chat', 'Email', 'Discord') then
    raise exception 'INVALID_CHANNEL';
  end if;
  if v_priority not in ('Low', 'Normal', 'High') then
    raise exception 'INVALID_PRIORITY';
  end if;

  v_dedupe := case
    when p_match_id is not null then 'match:' || p_match_id::text
    when nullif(btrim(coalesce(p_room_key, '')), '') is not null then 'room:' || btrim(p_room_key)
    else null
  end;

  -- Players can only open or add to tickets for matches/rooms they participate in.
  if not public.has_permission('tickets.manage')
     and not public._support_room_allowed(nullif(btrim(coalesce(p_room_key, '')), ''), p_match_id, v_uid) then
    raise exception 'FORBIDDEN: You are not a player in this match.';
  end if;

  if v_dedupe is not null then
    select * into v_existing from public.support_tickets
    where status = 'open'
      and (dedupe_key = v_dedupe
        or (p_match_id is not null and match_id = p_match_id)
        or (nullif(btrim(coalesce(p_room_key, '')), '') is not null and room_key = btrim(p_room_key)))
    order by created_at asc
    limit 1;

    if v_existing.id is not null then
      if v_message <> '' then
        select username into v_actor from public.profiles where id = v_uid;
        insert into public.support_ticket_messages
          (ticket_id, sender_id, sender_name, sender_role, body, is_internal)
        values
          (v_existing.id, v_uid, coalesce(nullif(v_actor, ''), 'Player'), 'player', v_message, false);
        update public.support_tickets set last_reply_at = now() where id = v_existing.id;
      end if;
      return jsonb_build_object('ok', true, 'deduplicated', true, 'ticket_id', v_existing.id);
    end if;
  end if;

  begin
    insert into public.support_tickets
      (player_id, subject, channel, priority, status, match_id, room_key, dispute_case_id,
       dedupe_key, last_reply_at)
    values
      (v_uid, v_subject, v_channel, v_priority, 'open', p_match_id, nullif(btrim(coalesce(p_room_key, '')), ''),
       null, v_dedupe, case when v_message <> '' then now() else null end)
    returning * into v_ticket;
  exception when unique_violation then
    select * into v_existing from public.support_tickets
    where status = 'open' and dedupe_key = v_dedupe
    order by created_at asc limit 1;
    if v_existing.id is null then
      raise;
    end if;
    return jsonb_build_object('ok', true, 'deduplicated', true, 'ticket_id', v_existing.id);
  end;

  if v_message <> '' then
    select username into v_actor from public.profiles where id = v_uid;
    insert into public.support_ticket_messages
      (ticket_id, sender_id, sender_name, sender_role, body, is_internal)
    values
      (v_ticket.id, v_uid, coalesce(nullif(v_actor, ''), 'Player'), 'player', v_message, false);
  end if;

  return jsonb_build_object('ok', true, 'deduplicated', false, 'ticket_id', v_ticket.id);
end;
$$;

create or replace function public.support_ticket_reply(
  p_ticket_id uuid,
  p_body text,
  p_internal boolean default false
) returns public.support_ticket_messages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_staff boolean := public.has_permission('tickets.manage');
  v_ticket public.support_tickets;
  v_actor text;
  v_msg public.support_ticket_messages;
  v_body text := btrim(coalesce(p_body, ''));
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if char_length(v_body) < 1 then
    raise exception 'MESSAGE_REQUIRED';
  end if;
  if char_length(v_body) > 1000 then
    raise exception 'MESSAGE_TOO_LONG';
  end if;

  select * into v_ticket from public.support_tickets where id = p_ticket_id for update;
  if not found then
    raise exception 'TICKET_NOT_FOUND';
  end if;
  if v_ticket.status <> 'open' then
    raise exception 'TICKET_RESOLVED: This ticket is resolved. Replies are closed.';
  end if;
  if not v_staff and v_ticket.player_id is distinct from v_uid then
    raise exception 'FORBIDDEN';
  end if;
  if not v_staff and coalesce(p_internal, false) then
    raise exception 'FORBIDDEN: Internal notes are staff-only.';
  end if;

  select username into v_actor from public.profiles where id = v_uid;
  insert into public.support_ticket_messages
    (ticket_id, sender_id, sender_name, sender_role, body, is_internal)
  values
    (p_ticket_id, v_uid,
     coalesce(nullif(v_actor, ''), case when v_staff then 'Staff' else 'Player' end),
     case when v_staff then 'staff' else 'player' end,
     v_body, v_staff and coalesce(p_internal, false))
  returning * into v_msg;

  update public.support_tickets
  set last_reply_at = now(),
      assignee_id = case when v_staff then coalesce(assignee_id, v_uid) else assignee_id end
  where id = p_ticket_id;

  return v_msg;
end;
$$;

-- ----------------------------------------------------------------------------
-- 8) RPC: resolve ticket / match flag / public report with a structured tag
-- ----------------------------------------------------------------------------
create or replace function public.resolve_support_item(
  p_kind text,
  p_id uuid,
  p_tag text,
  p_note text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_actor text;
  v_note text := left(btrim(coalesce(p_note, '')), 500);
  v_reason text;
  v_ticket public.support_tickets;
  v_merged integer := 0;
  v_flag public.match_chat_admin_flags;
  v_report public.public_chat_reports;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;
  if not public.has_permission('tickets.manage') then
    raise exception 'FORBIDDEN: Support, Manager, HR or Owner access required.';
  end if;
  if p_tag is null or p_tag not in (
    'Deposit / Wallet Resolved',
    'Gamertag / Twitch Linked',
    'Chat Warning / Mute Issued',
    'Escalated to AI Dispute',
    'Other'
  ) then
    raise exception 'INVALID_RESOLUTION_TAG';
  end if;
  v_reason := case when char_length(v_note) >= 3 then v_note else p_tag end;
  select username into v_actor from public.profiles where id = v_uid;

  if p_kind = 'ticket' then
    select * into v_ticket from public.support_tickets where id = p_id for update;
    if not found then
      raise exception 'TICKET_NOT_FOUND';
    end if;
    if v_ticket.status <> 'open' then
      raise exception 'ALREADY_RESOLVED';
    end if;

    update public.support_tickets
    set status = 'resolved',
        resolution_note = p_tag,
        resolution_tag = p_tag,
        resolved_by = v_uid,
        resolved_at = now(),
        assignee_id = coalesce(assignee_id, v_uid),
        last_reply_at = now()
    where id = p_id;

    -- Dedupe: close any duplicate open tickets for the same match/room group.
    if v_ticket.dedupe_key is not null then
      update public.support_tickets
      set status = 'resolved',
          resolution_note = p_tag,
          resolution_tag = p_tag,
          resolved_by = v_uid,
          resolved_at = now(),
          assignee_id = coalesce(assignee_id, v_uid),
          last_reply_at = now()
      where id <> p_id and status = 'open' and dedupe_key = v_ticket.dedupe_key;
      get diagnostics v_merged = row_count;
    end if;

    insert into public.support_ticket_messages
      (ticket_id, sender_id, sender_name, sender_role, body, is_internal)
    values
      (p_id, v_uid, coalesce(nullif(v_actor, ''), 'Staff'), 'system',
       'Marked resolved — ' || p_tag || '.', false);

    if v_note <> '' then
      insert into public.support_ticket_messages
        (ticket_id, sender_id, sender_name, sender_role, body, is_internal)
      values
        (p_id, v_uid, coalesce(nullif(v_actor, ''), 'Staff'), 'staff',
         left('Internal note: ' || v_note, 1000), true);
    end if;

    perform public._credit_support_metric(v_uid, v_ticket.created_at);

    insert into public.staff_audit_logs
      (actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason,
       before_state, after_state)
    values
      (v_uid, v_actor, coalesce(public.current_app_role(), 'support'::public.app_role),
       'ticket.resolve', 'support_tickets', p_id::text,
       'Resolved support ticket "' || v_ticket.subject || '" · ' || p_tag
         || case when v_merged > 0 then ' · merged ' || v_merged || ' duplicate ticket(s)' else '' end,
       v_reason,
       jsonb_build_object('status', v_ticket.status, 'resolution_tag', v_ticket.resolution_tag),
       jsonb_build_object('status', 'resolved', 'resolution_tag', p_tag, 'merged_duplicates', v_merged));

    return jsonb_build_object('ok', true, 'kind', 'ticket', 'id', p_id, 'resolution_tag', p_tag, 'merged', v_merged);
  end if;

  if p_kind = 'match_flag' then
    select * into v_flag from public.match_chat_admin_flags where id = p_id for update;
    if not found then
      raise exception 'FLAG_NOT_FOUND';
    end if;
    if v_flag.resolved_at is not null then
      raise exception 'ALREADY_RESOLVED';
    end if;

    update public.match_chat_admin_flags
    set resolved_at = now(),
        resolved_by = v_uid,
        resolved_by_name = coalesce(nullif(v_actor, ''), 'Staff'),
        resolution_tag = p_tag,
        resolution_note = nullif(v_note, '')
    where id = p_id;

    perform public.match_chat_system_message(
      v_flag.room_key,
      'Admin ' || coalesce(nullif(v_actor, ''), 'Staff') || ' resolved the support request — ' || p_tag || '.'
    );

    perform public._credit_support_metric(v_uid, v_flag.created_at);

    insert into public.staff_audit_logs
      (actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason,
       before_state, after_state)
    values
      (v_uid, v_actor, coalesce(public.current_app_role(), 'support'::public.app_role),
       'support.resolve', 'match_chat_admin_flags', p_id::text,
       'Resolved match room support flag (' || v_flag.room_key || ') · ' || p_tag
         || case when v_flag.dispute_case_id is not null then ' · linked dispute case ' || v_flag.dispute_case_id::text else '' end,
       v_reason,
       jsonb_build_object('status', 'open', 'room_key', v_flag.room_key),
       jsonb_build_object('status', 'resolved', 'resolution_tag', p_tag, 'dispute_case_id', v_flag.dispute_case_id));

    return jsonb_build_object('ok', true, 'kind', 'match_flag', 'id', p_id, 'resolution_tag', p_tag);
  end if;

  if p_kind = 'public_report' then
    select * into v_report from public.public_chat_reports where id = p_id for update;
    if not found then
      raise exception 'REPORT_NOT_FOUND';
    end if;
    if v_report.status <> 'open' then
      raise exception 'ALREADY_CLOSED';
    end if;

    update public.public_chat_reports
    set status = 'resolved',
        resolved_by = v_uid,
        resolved_by_name = coalesce(nullif(v_actor, ''), 'Staff'),
        resolved_at = now(),
        resolution = case when v_note <> '' then v_note else p_tag end,
        resolution_tag = p_tag,
        resolution_note = nullif(v_note, '')
    where id = p_id;

    perform public._credit_support_metric(v_uid, v_report.created_at);

    insert into public.staff_audit_logs
      (actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason,
       before_state, after_state)
    values
      (v_uid, v_actor, coalesce(public.current_app_role(), 'support'::public.app_role),
       'support.resolve', 'public_chat_reports', p_id::text,
       'Resolved public chat report on ' || v_report.reported_username || ' · ' || p_tag,
       v_reason,
       jsonb_build_object('status', v_report.status),
       jsonb_build_object('status', 'resolved', 'resolution_tag', p_tag));

    return jsonb_build_object('ok', true, 'kind', 'public_report', 'id', p_id, 'resolution_tag', p_tag);
  end if;

  raise exception 'INVALID_KIND';
end;
$$;

-- ----------------------------------------------------------------------------
-- 9) RLS: strict staff-only card visibility + internal ticket notes hidden
-- ----------------------------------------------------------------------------
alter table public.match_dispute_staff_cards enable row level security;
alter table public.support_ticket_messages enable row level security;

-- Staff-only dispute cards: ONLY active Support / Manager / HR / Owner can SELECT.
-- No INSERT / UPDATE / DELETE policies exist: clients can never write cards, and
-- players in the match room have zero access to this table.
drop policy if exists match_dispute_staff_cards_staff_select on public.match_dispute_staff_cards;
create policy match_dispute_staff_cards_staff_select
  on public.match_dispute_staff_cards for select to authenticated
  using (public.has_permission('tickets.manage'));

-- Support ticket thread: staff see every message (including internal notes);
-- a player sees only their own ticket's non-internal messages.
drop policy if exists support_ticket_messages_select on public.support_ticket_messages;
create policy support_ticket_messages_select
  on public.support_ticket_messages for select to authenticated
  using (
    public.has_permission('tickets.manage')
    or (
      is_internal = false
      and exists (
        select 1 from public.support_tickets t
        where t.id = support_ticket_messages.ticket_id
          and t.player_id = auth.uid()
      )
    )
  );

-- Let support staff with tickets.manage (including HR) read messages of a
-- flagged/disputed match room. Players keep the original participant policy.
drop policy if exists match_chat_messages_support_staff_select on public.match_chat_messages;
create policy match_chat_messages_support_staff_select
  on public.match_chat_messages for select to authenticated
  using (
    public.has_permission('tickets.manage')
    and public.room_has_open_support(room_key)
  );

revoke all on public.match_dispute_staff_cards from anon, authenticated;
revoke all on public.support_ticket_messages from anon, authenticated;
grant select on public.match_dispute_staff_cards to authenticated;
grant select on public.support_ticket_messages to authenticated;

-- ----------------------------------------------------------------------------
-- 10) Function privileges
-- ----------------------------------------------------------------------------
revoke all on function public._support_room_allowed(text, uuid, uuid) from public, anon, authenticated;
revoke all on function public._support_tickets_dedupe_key() from public, anon, authenticated;
revoke all on function public._credit_support_metric(uuid, timestamptz) from public, anon, authenticated;
revoke all on function public._upsert_match_dispute_staff_card(text, uuid, text, text, uuid) from public, anon, authenticated;
revoke all on function public.ensure_match_dispute_case(text, text, text, uuid) from public, anon, authenticated;
revoke all on function public._dispute_cases_staff_card_events() from public, anon, authenticated;
revoke all on function public._match_chat_flags_staff_card_events() from public, anon, authenticated;
revoke all on function public._matches_staff_card_events() from public, anon, authenticated;
revoke all on function public._tournaments_staff_card_events() from public, anon, authenticated;

revoke all on function public.room_has_open_support(text) from public, anon;
grant execute on function public.room_has_open_support(text) to authenticated;

revoke all on function public.send_match_chat_staff_reply(text, text) from public, anon;
grant execute on function public.send_match_chat_staff_reply(text, text) to authenticated;

revoke all on function public.submit_support_ticket(text, text, text, uuid, text, text) from public, anon;
grant execute on function public.submit_support_ticket(text, text, text, uuid, text, text) to authenticated;

revoke all on function public.support_ticket_reply(uuid, text, boolean) from public, anon;
grant execute on function public.support_ticket_reply(uuid, text, boolean) to authenticated;

revoke all on function public.resolve_support_item(text, uuid, text, text) from public, anon;
grant execute on function public.resolve_support_item(text, uuid, text, text) to authenticated;

-- ----------------------------------------------------------------------------
-- 11) Realtime publication
-- ----------------------------------------------------------------------------
do $$ begin
  alter publication supabase_realtime add table public.match_dispute_staff_cards;
exception when duplicate_object then null; when undefined_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.support_ticket_messages;
exception when duplicate_object then null; when undefined_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.support_tickets;
exception when duplicate_object then null; when undefined_object then null; end $$;

-- ============================================================================
-- End of 20261225000012_support_live_chat_hub.sql
-- ============================================================================
