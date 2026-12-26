// Shared types, constants and small helpers for the RunPod Wake/Sleep Controller.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

export const ACTIVE_SETTLEMENT_STATUSES = [
  'PRE_MATCH',
  'LIVE',
  'BLIND_SUBMISSION',
  'AI_AUTO_SETTLED_GRACE',
  'OVERTIME_REPLAY',
  'TIEBREAKER_DAMAGE',
] as const;

export const IDLE_GRACE_SECONDS = 600;
export const WAKE_LOCK_WINDOW_MS = 30_000;
export const MATCHES_PER_POD = 4;
export const POD_CONTAINER_DISK_GB = 15;
export const POD_VOLUME_DISK_GB = 0;
export const DEFAULT_MAX_PODS = 4;

export interface RunpodConfig {
  apiKey: string;
  podId: string;
  apiBaseUrl: string;
  healthUrl: string;
  /** Shared secret sent as X-VANTA-WORKER-SECRET on worker health probes. */
  workerSecret?: string;
  /** Worker HTTP port inside each pod (default 8000). */
  workerPort: string;
  /** Active matches per pod (always 4 = 8 streams). */
  matchesPerPod: number;
  /** Maximum pods including the primary pod. */
  maxPods: number;
  /** Container disk size for every pod in GB (15). */
  containerDiskGb: number;
  /** Volume disk size for every pod in GB (0). */
  volumeDiskGb: number;
  /** Optional RunPod template used to create extra pods (RUNPOD_POD_TEMPLATE_ID / RUNPOD_TEMPLATE_ID). */
  podTemplateId?: string;
  /** Optional GPU type ids for extra pods (RUNPOD_GPU_TYPE_IDS). */
  gpuTypeIds?: string[];
}

export interface AiWorkerPodStatus {
  id: string;
  slot: number;
  role: 'primary' | 'scale';
  pod_id: string | null;
  status: string;
  health_url: string | null;
  matches_per_pod: number;
  container_disk_gb: number;
  volume_disk_gb: number;
  desired: boolean;
  last_error: string | null;
}
export const TERMINAL_MATCH_STATUSES = ['completed', 'voided', 'cancelled', 'expired'];

export type AiWorkerState = 'awake' | 'sleeping' | 'waking' | 'stopping' | 'unknown' | 'unconfigured' | 'offline';
export type AiWorkerProvider = 'runpod' | 'direct';
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type GetEnv = (name: string) => string | undefined;

export interface DirectWorkerConfig {
  url: string;
  healthUrl: string;
  workerSecret?: string;
}

export interface PublicAiWorkerStatus {
  configured: boolean;
  provider: AiWorkerProvider;
  direct: boolean;
  state: AiWorkerState;
  label: string;
  waking_label: string;
  awake: boolean;
  sleeping: boolean;
  waking: boolean;
  stopping: boolean;
  health_ok: boolean;
  hourly_cost_usd: number | null;
  pod_status: string | null;
  active_matches: number;
  idle_since: string | null;
  idle_seconds: number | null;
  grace_period_seconds: number;
  grace_seconds_remaining: number | null;
  wake_requested_at: string | null;
  awake_since: string | null;
  sleeping_since: string | null;
  last_health_ok_at: string | null;
  last_checked_at: string | null;
  last_wake_at: string | null;
  last_active_at: string | null;
  last_sleep_at: string | null;
  last_error: string | null;
  /** Multi-pod autoscaler capacity fields. */
  desired_pods: number;
  active_pods: number;
  total_capacity_matches: number;
  matches_per_pod: number;
  max_pods: number;
  container_disk_gb: number;
  volume_disk_gb: number;
  autoscaling_enabled: boolean;
  autoscaler_error: string | null;
  pods: AiWorkerPodStatus[];
}

export interface ControllerRow {
  id: boolean;
  desired_state: string;
  observed_state: string;
  pod_status: string | null;
  wake_requested_at: string | null;
  wake_source: string | null;
  wake_match_id: string | null;
  wake_tournament_id: string | null;
  active_matches: number;
  idle_since: string | null;
  awake_since: string | null;
  sleeping_since: string | null;
  last_wake_at: string | null;
  last_active_at: string | null;
  last_sleep_at: string | null;
  last_health_ok_at: string | null;
  last_checked_at: string | null;
  last_error: string | null;
  updated_at?: string;
}

export interface RunPodStateAudit {
  staff: { id: string; username: string | null; role: string };
  actionType: string;
  summary: string;
  reason: string;
  before: unknown;
  after: (row: ControllerRow, nowMs: number) => unknown;
}

export interface RunpodControllerDeps {
  /** Service-role Supabase client. Defaults to the Edge Function service client. */
  supabase?: SupabaseClient;
  /** fetch implementation. Defaults to global fetch. */
  fetch?: FetchLike;
  /** Environment reader. Defaults to Deno.env.get. */
  getEnv?: GetEnv;
  /** Clock. Defaults to Date.now. */
  now?: () => number;
}

export interface WakeRequestInput {
  source: 'h2h' | 'tournament' | 'sandbox' | 'match_start' | 'manual' | 'auto_active_matches';
  matchId?: string | null;
  tournamentId?: string | null;
}

export interface EnsurePodAwakeDeps {
  fetch?: FetchLike;
  getEnv?: GetEnv;
  now?: () => number;
  /** Owner manual Wake Now audit entry, written by patchRunPodState. */
  audit?: RunPodStateAudit;
}

export interface InspectResult {
  ok: boolean;
  error?: string;
  podStatus: string | null;
  healthOk: boolean;
  derived: 'awake' | 'sleeping' | 'waking' | 'stopping' | 'unknown' | null;
}

export interface InternalResult {
  ok: boolean;
  configured: boolean;
  error?: string;
  status: PublicAiWorkerStatus;
  transition?: string;
}

export interface TickResult {
  action: string;
  active_matches: number;
  transition?: string;
  error?: string;
  status: PublicAiWorkerStatus;
}

export type PatchState = 'sleeping' | 'waking' | 'awake' | 'stopping' | 'unknown' | 'heartbeat';

export interface PatchRunPodStateInput {
  row: ControllerRow;
  nowMs: number;
  state: PatchState;
  podStatus?: string | null;
  activeMatches?: number;
  idleSince?: string | null;
  desiredState?: 'awake' | 'sleeping';
  /** startPod was sent (or atomically claimed) this call. */
  startedWake?: boolean;
  /** A wake trigger reset the idle timer / activity timestamp. */
  wakeTriggered?: boolean;
  /** false preserves last_health_ok_at when reusing a recent awake row. */
  healthOk?: boolean;
  lastSleepNow?: boolean;
  wakeSource?: string | null;
  wakeMatchId?: string | null;
  wakeTournamentId?: string | null;
  wakeRequestedAt?: string | null;
  pendingWake?: boolean;
  error?: string | null;
  /** Conditional UPDATE ... WHERE observed_state IN (sleeping, stopping, unknown). */
  claim?: boolean;
  /** Conditional UPDATE ... WHERE snapshot fields still match (atomic stale-row reset). */
  expected?: { observedState: string; lastWakeAt: string | null; lastActiveAt: string | null };
  audit?: RunPodStateAudit;
}

export function defaultGetEnv(name: string): string | undefined {
  try {
    return typeof Deno !== 'undefined' ? Deno.env.get(name) ?? undefined : undefined;
  } catch {
    return undefined;
  }
}

export const defaultFetch: FetchLike = (input, init) => fetch(input, init);

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function parseIso(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function trim(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? 'Unknown error');
}

export function publicStatus(row: ControllerRow | null, cfg: RunpodConfig | null, nowMs: number): PublicAiWorkerStatus {
  const active = Math.max(0, Number(row?.active_matches ?? 0) || 0);
  const base: PublicAiWorkerStatus = {
    configured: Boolean(cfg),
    provider: 'runpod',
    direct: false,
    state: 'unconfigured',
    label: 'NOT CONFIGURED',
    waking_label: 'Waking AI Referee (~15s)...',
    awake: false,
    sleeping: false,
    waking: false,
    stopping: false,
    health_ok: false,
    hourly_cost_usd: null,
    pod_status: row?.pod_status ?? null,
    active_matches: active,
    idle_since: row?.idle_since ?? null,
    idle_seconds: null,
    grace_period_seconds: IDLE_GRACE_SECONDS,
    grace_seconds_remaining: null,
    wake_requested_at: row?.wake_requested_at ?? null,
    awake_since: row?.awake_since ?? null,
    sleeping_since: row?.sleeping_since ?? null,
    last_health_ok_at: row?.last_health_ok_at ?? null,
    last_checked_at: row?.last_checked_at ?? null,
    last_wake_at: row?.last_wake_at ?? null,
    last_active_at: row?.last_active_at ?? null,
    last_sleep_at: row?.last_sleep_at ?? null,
    last_error: row?.last_error ?? null,
    desired_pods: cfg && active > 0 ? Math.min(cfg.maxPods, Math.max(1, Math.ceil(active / cfg.matchesPerPod))) : 0,
    active_pods: 0,
    total_capacity_matches: 0,
    matches_per_pod: cfg?.matchesPerPod ?? MATCHES_PER_POD,
    max_pods: cfg?.maxPods ?? DEFAULT_MAX_PODS,
    container_disk_gb: cfg?.containerDiskGb ?? POD_CONTAINER_DISK_GB,
    volume_disk_gb: cfg?.volumeDiskGb ?? POD_VOLUME_DISK_GB,
    autoscaling_enabled: Boolean(cfg?.podTemplateId),
    autoscaler_error: null,
    pods: [],
  };
  if (!cfg) return base;
  const rawState = String(row?.observed_state ?? 'unknown');
  const state: AiWorkerState = ['awake', 'sleeping', 'waking', 'stopping', 'unknown'].includes(rawState)
    ? (rawState as AiWorkerState)
    : 'unknown';
  const awake = state === 'awake';
  const sleeping = state === 'sleeping';
  const waking = state === 'waking';
  const stopping = state === 'stopping';
  const idleSinceMs = sleeping ? null : parseIso(row?.idle_since);
  const idleSeconds = idleSinceMs !== null ? Math.max(0, Math.floor((nowMs - idleSinceMs) / 1000)) : null;
  const graceRemaining = idleSeconds !== null && !sleeping ? Math.max(0, IDLE_GRACE_SECONDS - idleSeconds) : null;
  const label = awake
    ? 'AWAKE'
    : sleeping
      ? 'SLEEPING ($0/hr)'
      : waking
        ? 'WAKING AI REFEREE (~15s)'
        : stopping
          ? 'STOPPING...'
          : 'UNKNOWN';
  return {
    ...base,
    configured: true,
    state,
    label,
    awake,
    sleeping,
    waking,
    stopping,
    health_ok: awake && Boolean(row?.last_health_ok_at),
    hourly_cost_usd: sleeping ? 0 : null,
    idle_seconds: idleSeconds,
    grace_seconds_remaining: graceRemaining,
    active_pods: awake ? 1 : 0,
    total_capacity_matches: awake ? MATCHES_PER_POD : 0,
  };
}
