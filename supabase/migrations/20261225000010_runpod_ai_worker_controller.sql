-- RunPod AI worker Wake/Sleep controller ($0 GPU idle cost).
--
-- One singleton state row drives the RunPod startPod/stopPod controller:
--   * auto wake on new H2H match / live match start / bracket tournament launch or
--     Round 1 prewarm (never on scheduled tournament creation) / AI Stream Sandbox
--   * auto sleep after 10 consecutive minutes with zero active match_settlements
--   * live Owner status badge + manual Wake Now / Force Sleep toggle in Platform Settings
--
-- Active settlement statuses counted by the controller:
--   PRE_MATCH, LIVE, BLIND_SUBMISSION, OVERTIME_REPLAY, TIEBREAKER_DAMAGE
--
-- The 2-minute background check is a pg_cron job calling public.ai_worker_cron_tick(),
-- which POSTs {"action":"tick"} to /functions/v1/runpod-controller through pg_net.
-- The controller URL + service key are kept in Supabase Vault as
--   runpod_controller_url, runpod_controller_key
-- The runpod-controller Edge Function auto-seeds those two Vault secrets from its
-- own SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY on the first authenticated call and
-- installs the 2-minute schedule once pg_cron + pg_net are enabled. You can also
-- set them by hand with vault.create_secret(...).
-- The Edge Function reads its optional RunPod secrets from its own environment:
--   RUNPOD_API_KEY, RUNPOD_POD_ID  (optional overrides: RUNPOD_API_BASE_URL,
--   RUNPOD_WORKER_PORT, RUNPOD_WORKER_HEALTH_URL, RUNPOD_CRON_SECRET)
-- When RUNPOD_API_KEY or RUNPOD_POD_ID is blank, RunPod calls fail silently and the
-- controller reports direct AI_VISION_WORKER_URL health (local PC / ngrok testing).

create table if not exists public.ai_worker_controller (
  id boolean primary key default true check (id),
  provider text not null default 'runpod' check (provider in ('runpod')),
  desired_state text not null default 'sleeping' check (desired_state in ('awake', 'sleeping')),
  observed_state text not null default 'sleeping'
    check (observed_state in ('awake', 'sleeping', 'waking', 'stopping', 'unknown')),
  pod_status text,
  wake_requested_at timestamptz,
  wake_source text,
  wake_match_id text,
  wake_tournament_id text,
  active_matches integer not null default 0 check (active_matches >= 0),
  idle_since timestamptz,
  awake_since timestamptz,
  sleeping_since timestamptz default now(),
  last_wake_at timestamptz,
  last_sleep_at timestamptz,
  last_health_ok_at timestamptz,
  last_checked_at timestamptz,
  last_error text check (last_error is null or char_length(last_error) <= 600),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.ai_worker_controller (id)
values (true)
on conflict (id) do nothing;

comment on table public.ai_worker_controller is
  'Singleton RunPod GPU wake/sleep controller state for the AI Referee worker. Service-role only; read through the runpod-controller Edge Function.';

alter table public.ai_worker_controller enable row level security;
revoke all on table public.ai_worker_controller from public, anon, authenticated;
grant all on table public.ai_worker_controller to service_role;

-- pg_cron invokes this every 2 minutes. It reads the controller URL + service key
-- from Supabase Vault at run time and POSTs {"action":"tick"} via pg_net. When the
-- Vault secrets or pg_net are not configured it is a safe no-op.
create or replace function public.ai_worker_cron_tick()
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_url text;
  v_key text;
  v_net_schema text;
  v_request bigint;
begin
  if not exists (select 1 from pg_extension where extname = 'pg_net') then
    return null;
  end if;

  begin
    execute 'select decrypted_secret from vault.decrypted_secrets where name = $1 limit 1'
      into v_url using 'runpod_controller_url';
    execute 'select decrypted_secret from vault.decrypted_secrets where name = $1 limit 1'
      into v_key using 'runpod_controller_key';
  exception when others then
    return null;
  end;

  if v_url is null or v_key is null or btrim(v_url) = '' or btrim(v_key) = '' then
    return null;
  end if;

  select n.nspname
    into v_net_schema
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where p.proname = 'http_post'
  order by n.nspname = 'net' desc, n.nspname = 'extensions' desc
  limit 1;

  if v_net_schema is null then
    return null;
  end if;

  begin
    -- `apikey` carries the service-role secret (works for both JWT and sb_secret_ keys).
    execute format(
      'select %I.http_post(url := $1, headers := jsonb_build_object(''Content-Type'', ''application/json'', ''apikey'', $2), body := $3::jsonb, timeout_milliseconds := 10000)',
      v_net_schema
    )
      into v_request
      using btrim(v_url), btrim(v_key), '{"action":"tick"}';
  exception when others then
    return null;
  end;

  return v_request;
end;
$$;

comment on function public.ai_worker_cron_tick() is
  '2-minute pg_cron entry point: POSTs {"action":"tick"} to the runpod-controller Edge Function using Vault secrets runpod_controller_url and runpod_controller_key.';

revoke all on function public.ai_worker_cron_tick() from public, anon, authenticated;
grant execute on function public.ai_worker_cron_tick() to service_role;

-- Called best-effort by the runpod-controller Edge Function with its own
-- SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY. Stores the cron URL/key in Vault when
-- missing and (re)installs the 2-minute schedule when pg_cron + pg_net are present.
-- Service-role only; never exposed to anon/authenticated.
create or replace function public.ai_worker_ensure_cron_secrets(p_url text, p_key text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_exists boolean;
  v_cron_schema text;
begin
  if p_url is null or btrim(p_url) = '' or p_key is null or btrim(p_key) = '' then
    return false;
  end if;
  if to_regclass('vault.decrypted_secrets') is null then
    return false;
  end if;

  begin
    execute 'select exists (select 1 from vault.decrypted_secrets where name = $1 limit 1)'
      into v_exists using 'runpod_controller_url';
    if not coalesce(v_exists, false) then
      execute 'select vault.create_secret($1, $2, $3)'
        using btrim(p_url), 'runpod_controller_url', 'RunPod AI worker controller cron URL';
    end if;
    execute 'select exists (select 1 from vault.decrypted_secrets where name = $1 limit 1)'
      into v_exists using 'runpod_controller_key';
    if not coalesce(v_exists, false) then
      execute 'select vault.create_secret($1, $2, $3)'
        using btrim(p_key), 'runpod_controller_key', 'RunPod AI worker controller cron key';
    end if;
  exception when others then
    return false;
  end;

  -- Make sure the every-2-minutes job exists once both extensions are enabled.
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_net') then
    begin
      select n.nspname
        into v_cron_schema
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where p.proname = 'schedule'
        and pg_get_function_identity_arguments(p.oid) = 'text, text, text'
        and n.nspname not in ('information_schema')
      order by n.nspname = 'cron' desc, n.nspname = 'extensions' desc, n.nspname = 'pg_catalog' desc
      limit 1;
      if v_cron_schema is not null then
        execute format(
          'select %I.schedule(%L, %L, %L)',
          v_cron_schema,
          'runpod-ai-worker-idle-check',
          '*/2 * * * *',
          'select public.ai_worker_cron_tick();'
        );
      end if;
    exception when others then
      null;
    end;
  end if;

  return true;
end;
$$;

comment on function public.ai_worker_ensure_cron_secrets(text, text) is
  'Service-role helper: stores the runpod-controller URL/key in Vault when missing and installs the 2-minute pg_cron tick when pg_cron + pg_net are enabled.';

revoke all on function public.ai_worker_ensure_cron_secrets(text, text) from public, anon, authenticated;
grant execute on function public.ai_worker_ensure_cron_secrets(text, text) to service_role;

-- Install the 2-minute cron schedule when pg_cron is available. Extension setup
-- is best-effort here so local/plain PostgreSQL databases still apply this
-- migration; on Supabase the Edge Function's ai_worker_ensure_cron_secrets RPC
-- also installs the schedule once pg_cron + pg_net are enabled.
do $$
declare
  v_cron_schema text;
begin
  begin
    execute 'create schema if not exists extensions';
    execute 'create extension if not exists pg_cron with schema pg_catalog';
  exception when others then
    raise notice 'pg_cron is not available here (%); schedule public.ai_worker_cron_tick() every 2 minutes after enabling pg_cron.', sqlerrm;
  end;

  begin
    execute 'create schema if not exists extensions';
    execute 'create extension if not exists pg_net with schema extensions';
  exception when others then
    raise notice 'pg_net is not available here (%); enable pg_net for the cron tick HTTP call.', sqlerrm;
  end;

  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_net') then
    select n.nspname
      into v_cron_schema
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where p.proname = 'schedule'
      and pg_get_function_identity_arguments(p.oid) = 'text, text, text'
      and n.nspname not in ('information_schema')
    order by n.nspname = 'cron' desc, n.nspname = 'extensions' desc, n.nspname = 'pg_catalog' desc
    limit 1;

    if v_cron_schema is not null then
      execute format(
        'select %I.schedule(%L, %L, %L)',
        v_cron_schema,
        'runpod-ai-worker-idle-check',
        '*/2 * * * *',
        'select public.ai_worker_cron_tick();'
      );
      raise notice 'Scheduled runpod-ai-worker-idle-check every 2 minutes via %.schedule().', v_cron_schema;
    else
      raise notice 'pg_cron is enabled but cron.schedule(text, text, text) was not found; add the 2-minute job manually.';
    end if;
  end if;
exception when others then
  raise notice 'RunPod cron schedule was not installed (%); add select cron.schedule(''runpod-ai-worker-idle-check'', ''*/2 * * * *'', ''select public.ai_worker_cron_tick();'') after enabling pg_cron.', sqlerrm;
end;
$$;
