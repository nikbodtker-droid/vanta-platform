-- 20261228000002_runpod_multi_pod_autoscaler.sql
-- RunPod multi-pod autoscaler state for the AI Referee worker.
-- Primary pod stays in ai_worker_controller; scaled pods are tracked here.
-- Every scaled pod runs 4 matches (8 streams) per pod with a 15 GB container
-- disk and a 0 GB volume disk. Service-role only (no client policies).

create table if not exists public.ai_worker_pods (
  id uuid primary key default gen_random_uuid(),
  slot integer not null unique check (slot between 2 and 32),
  pod_id text unique,
  health_url text,
  status text not null default 'provisioning'
    check (status in ('provisioning', 'running', 'stopping', 'stopped', 'error')),
  desired boolean not null default true,
  matches_per_pod integer not null default 4 check (matches_per_pod between 1 and 8),
  container_disk_gb integer not null default 15 check (container_disk_gb between 1 and 200),
  volume_disk_gb integer not null default 0 check (volume_disk_gb between 0 and 500),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  stopped_at timestamptz
);

create index if not exists ai_worker_pods_status_idx on public.ai_worker_pods (status);

create trigger ai_worker_pods_updated_at
  before update on public.ai_worker_pods
  for each row execute function public.set_updated_at();

alter table public.ai_worker_pods enable row level security;

revoke all on table public.ai_worker_pods from public, anon, authenticated;
grant select, insert, update, delete on table public.ai_worker_pods to service_role;

comment on table public.ai_worker_pods is
  'Service-role only RunPod autoscaler pod registry: 4 matches (8 streams) per pod, 15 GB container disk, 0 GB volume disk.';
