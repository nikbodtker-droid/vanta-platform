-- RunPod controller upgrade: wake lock timestamp + Staff Console tournament wake schedule.
--
-- 1) ai_worker_controller.last_active_at records the last confirmed worker activity
--    (wake request accepted, health check 200, or active-match wake). Together with
--    last_wake_at it drives the 30-second single-flight duplicate start guard.
-- 2) tournament_wake_schedules mirrors the Staff Console local tournament schedule so
--    the backend 2-minute cron tick can prewarm RunPod 2 minutes before a scheduled
--    Staff Console tournament starts and can trigger the launch wake after Round 1
--    bracket generation. Creating a scheduled tournament only writes this row; it never
--    wakes the pod. Rows carry an expires_at heartbeat renewed by the open Staff Console
--    scheduler, so stale/demo rows from a closed browser cannot prewarm the GPU.
--    Service-role only; Staff Console writes through public.ai_tournament_schedule_sync().

alter table public.ai_worker_controller
  add column if not exists last_active_at timestamptz;

comment on column public.ai_worker_controller.last_active_at is
  'Last worker activity (wake request accepted, health check 200, or active-match wake). Used for the 30-second single-flight start guard.';

create table if not exists public.tournament_wake_schedules (
  tournament_id text primary key,
  starts_at timestamptz not null,
  status text not null default 'scheduled' check (status in ('scheduled', 'live', 'completed', 'cancelled')),
  entrant_count integer not null default 0 check (entrant_count >= 0),
  launch_wake_pending boolean not null default false,
  expires_at timestamptz not null default (now() + interval '2 minutes'),
  updated_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists tournament_wake_schedules_status_starts_idx
  on public.tournament_wake_schedules (status, starts_at);

drop trigger if exists tournament_wake_schedules_updated_at on public.tournament_wake_schedules;
create trigger tournament_wake_schedules_updated_at
  before update on public.tournament_wake_schedules
  for each row execute function public.set_updated_at();

alter table public.tournament_wake_schedules enable row level security;
revoke all on table public.tournament_wake_schedules from public, anon, authenticated;
grant select, insert, update, delete on table public.tournament_wake_schedules to service_role;

comment on table public.tournament_wake_schedules is
  'Staff Console tournament schedule mirror for the backend RunPod prewarm cron. Service-role only; no direct anon/authenticated access.';

-- Staff Console sync hook. Active Manager/Owner staff (tournaments.manage) or the
-- service role may upsert a schedule row. No RunPod wake happens here.
create or replace function public.ai_tournament_schedule_sync(
  p_tournament_id text,
  p_starts_at timestamptz,
  p_status text default 'scheduled',
  p_entrant_count integer default 0
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id text;
  v_status text;
begin
  if auth.uid() is not null
     and coalesce(public.current_app_role()::text, '') not in ('owner', 'manager') then
    raise exception 'FORBIDDEN: only active Owner or Manager staff can sync tournament wake schedules';
  end if;

  v_id := btrim(coalesce(p_tournament_id, ''));
  v_status := lower(btrim(coalesce(p_status, 'scheduled')));
  if v_id = '' or char_length(v_id) > 120 or p_starts_at is null then
    return false;
  end if;
  if v_status not in ('scheduled', 'live', 'completed', 'cancelled') then
    return false;
  end if;

  -- Opportunistic cleanup of rows that expired more than a day ago.
  delete from public.tournament_wake_schedules where expires_at < now() - interval '1 day';

  insert into public.tournament_wake_schedules as s (
    tournament_id, starts_at, status, entrant_count, launch_wake_pending, expires_at, updated_by, updated_at
  )
  values (
    v_id,
    p_starts_at,
    v_status,
    greatest(0, coalesce(p_entrant_count, 0)),
    v_status = 'live',
    now() + interval '2 minutes',
    auth.uid(),
    now()
  )
  on conflict (tournament_id) do update
    set starts_at = excluded.starts_at,
        -- Status only moves forward: a delayed scheduled heartbeat cannot downgrade a
        -- live row, and terminal rows stay terminal.
        status = case
          when s.status in ('completed', 'cancelled') then s.status
          when s.status = 'live' and excluded.status = 'scheduled' then 'live'
          else excluded.status
        end,
        entrant_count = excluded.entrant_count,
        launch_wake_pending = case
          -- Terminal rows never arm or keep a launch wake.
          when s.status in ('completed', 'cancelled') then false
          when excluded.status in ('completed', 'cancelled') then false
          -- A real scheduled -> live transition always arms the backend launch wake.
          when excluded.status = 'live' and s.status <> 'live' then true
          -- A live row keeps its pending flag while the heartbeat is fresh; an expired
          -- row belongs to an old launch and must not revive the flag.
          when excluded.status = 'live' then (s.expires_at > now() and s.launch_wake_pending)
          -- A delayed scheduled heartbeat must not clear a pending launch on a live row.
          when s.status = 'live' then s.launch_wake_pending
          else false
        end,
        expires_at = now() + interval '2 minutes',
        updated_by = excluded.updated_by,
        updated_at = now();

  return true;
end;
$$;

comment on function public.ai_tournament_schedule_sync(text, timestamptz, text, integer) is
  'Staff Console sync hook: upserts a tournament wake schedule row for the backend prewarm cron. Never wakes RunPod.';

revoke all on function public.ai_tournament_schedule_sync(text, timestamptz, text, integer) from public, anon;
grant execute on function public.ai_tournament_schedule_sync(text, timestamptz, text, integer) to authenticated, service_role;
