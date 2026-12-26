-- 20261228000003_ai_worker_match_routes.sql
-- Sticky multi-pod routing for the RunPod AI Referee worker.
-- One row per worker match_id stores the RunPod worker pod base URL that owns
-- that match. Match start, public watch polling and score submission read the
-- same row, so every request reaches the pod that holds the in-memory wager.
-- Service-role only: the Netlify ai-worker-proxy reads and writes this table
-- with the server-only SUPABASE_SERVICE_ROLE_KEY.

create table if not exists public.ai_worker_match_routes (
  match_id text primary key
    check (char_length(match_id) between 1 and 80 and match_id not like '%..%'),
  target_base text not null
    check (char_length(target_base) between 8 and 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists ai_worker_match_routes_updated_idx
  on public.ai_worker_match_routes (updated_at desc);

create trigger ai_worker_match_routes_updated_at
  before update on public.ai_worker_match_routes
  for each row execute function public.set_updated_at();

alter table public.ai_worker_match_routes enable row level security;

revoke all on table public.ai_worker_match_routes from public, anon, authenticated;
grant select, insert, update, delete on table public.ai_worker_match_routes to service_role;

comment on table public.ai_worker_match_routes is
  'Service-role only sticky RunPod worker pod assignment per match_id (match start, watch and score submission).';
