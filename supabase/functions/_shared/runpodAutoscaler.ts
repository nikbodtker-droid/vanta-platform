// Multi-pod RunPod autoscaler: 4 matches (8 streams) per pod, 15 GB container disk,
// 0 GB volume disk. The primary pod stays in ai_worker_controller; extra pods are
// tracked in ai_worker_pods (slot 2..maxPods). Every action is idempotent per tick.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import {
  iso,
  MATCHES_PER_POD,
  POD_CONTAINER_DISK_GB,
  POD_VOLUME_DISK_GB,
  type AiWorkerPodStatus,
  type ControllerRow,
  type FetchLike,
  type PublicAiWorkerStatus,
  type RunpodConfig,
} from './runpodCore.ts';
import { createWorkerPod, extractPodId, podActionForPod, probeHealthUrl, workerHealthUrl } from './runpodApi.ts';
import { readRow } from './runpodState.ts';

interface WorkerPodRow {
  id: string;
  slot: number;
  pod_id: string | null;
  health_url: string | null;
  status: string;
  desired: boolean;
  matches_per_pod: number;
  container_disk_gb: number;
  volume_disk_gb: number;
  last_error: string | null;
  created_at?: string;
  updated_at?: string;
  stopped_at?: string | null;
}

export interface PodsSummary {
  pods: AiWorkerPodStatus[];
  desiredPods: number;
  activePods: number;
  totalCapacityMatches: number;
  autoscalingEnabled: boolean;
  autoscalerError: string | null;
}

const TERMINAL_POD_STATUSES = new Set(['stopped']);
// Keep a scaled pod running while it owns a sticky match route updated in the
// last 2 hours. The proxy writes the route on accepted start/failover, so this
// avoids stopping the pod that still holds an active in-memory wager.
const ROUTE_PROTECT_WINDOW_MS = 2 * 60 * 60 * 1000;
// Stale match routes are deleted after 24 hours, matching the worker's
// completed in-memory record retention, so the table stays bounded.
export const STALE_MATCH_ROUTE_HOURS = 24;

function normalizeRouteBase(value: string): string {
  let base = value.trim().replace(/\/+$/, '');
  if (/\/healthz$/i.test(base)) base = base.replace(/\/healthz$/i, '');
  else if (/\/health$/i.test(base)) base = base.replace(/\/health$/i, '');
  return base.replace(/\/+$/, '');
}

export async function cleanupStaleMatchRoutes(
  supabase: SupabaseClient,
  nowMs: number,
  maxAgeHours: number = STALE_MATCH_ROUTE_HOURS,
): Promise<number> {
  const cutoff = iso(nowMs - Math.max(1, maxAgeHours) * 60 * 60 * 1000);
  const { data, error } = await supabase
    .from('ai_worker_match_routes')
    .delete()
    .lt('updated_at', cutoff)
    .select('match_id');
  if (error) throw new Error(`ai_worker_match_routes cleanup failed: ${error.message ?? 'unknown error'}`);
  return Array.isArray(data) ? data.length : 0;
}

async function readProtectedRouteBases(supabase: SupabaseClient, nowMs: number): Promise<Set<string>> {
  const cutoff = iso(nowMs - ROUTE_PROTECT_WINDOW_MS);
  const { data, error } = await supabase
    .from('ai_worker_match_routes')
    .select('target_base')
    .gte('updated_at', cutoff);
  if (error) throw new Error(`ai_worker_match_routes read failed: ${error.message ?? 'unknown error'}`);
  const bases = new Set<string>();
  if (Array.isArray(data)) {
    for (const row of data as Array<{ target_base?: unknown }>) {
      if (typeof row?.target_base === 'string' && row.target_base.trim()) {
        bases.add(normalizeRouteBase(row.target_base));
      }
    }
  }
  return bases;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? 'unknown error');
}

function desiredTotalPods(cfg: RunpodConfig, active: number): number {
  if (active <= 0) return 0;
  return Math.min(cfg.maxPods, Math.max(1, Math.ceil(active / MATCHES_PER_POD)));
}

async function readWorkerPods(supabase: SupabaseClient): Promise<WorkerPodRow[]> {
  const { data, error } = await supabase.from('ai_worker_pods').select('*');
  if (error) throw new Error(`ai_worker_pods read failed: ${error.message ?? 'unknown error'}`);
  return Array.isArray(data) ? (data as unknown as WorkerPodRow[]) : [];
}

async function updatePodRow(
  supabase: SupabaseClient,
  slot: number,
  patch: Record<string, unknown>,
): Promise<void> {
  const { error } = await supabase.from('ai_worker_pods').update(patch).eq('slot', slot).select('*').maybeSingle();
  if (error) throw new Error(`ai_worker_pods update failed: ${error.message ?? 'unknown error'}`);
}

async function insertPodRow(supabase: SupabaseClient, row: Record<string, unknown>): Promise<void> {
  const { error } = await supabase.from('ai_worker_pods').insert(row).select('*').single();
  if (error) throw new Error(`ai_worker_pods insert failed: ${error.message ?? 'unknown error'}`);
}

async function tryUpdatePodRow(
  supabase: SupabaseClient,
  slot: number,
  patch: Record<string, unknown>,
): Promise<string | null> {
  try {
    await updatePodRow(supabase, slot, patch);
    return null;
  } catch (error) {
    return errorMessage(error);
  }
}

function primaryPod(row: ControllerRow, cfg: RunpodConfig, active: number): AiWorkerPodStatus {
  const primaryStatus =
    row.observed_state === 'awake'
      ? 'running'
      : row.observed_state === 'waking'
        ? 'waking'
        : row.observed_state === 'stopping'
          ? 'stopping'
          : row.observed_state === 'sleeping'
            ? 'stopped'
            : 'unknown';
  return {
    id: 'primary',
    slot: 1,
    role: 'primary',
    pod_id: cfg.podId,
    status: primaryStatus,
    health_url: cfg.healthUrl,
    matches_per_pod: cfg.matchesPerPod,
    container_disk_gb: cfg.containerDiskGb,
    volume_disk_gb: cfg.volumeDiskGb,
    desired: active > 0 || row.desired_state === 'awake',
    last_error: row.last_error ?? null,
  };
}

function summarize(
  cfg: RunpodConfig | null,
  row: ControllerRow | null,
  rows: WorkerPodRow[],
  active: number,
  autoscalerError: string | null = null,
): PodsSummary {
  const primary = row && cfg ? [primaryPod(row, cfg, active)] : [];
  const extra: AiWorkerPodStatus[] = [...rows]
    .sort((a, b) => a.slot - b.slot)
    .map((pod) => ({
      id: String(pod.id),
      slot: Number(pod.slot),
      role: 'scale',
      pod_id: pod.pod_id ?? null,
      status: String(pod.status ?? 'unknown'),
      health_url: pod.health_url ?? null,
      matches_per_pod: Number(pod.matches_per_pod ?? MATCHES_PER_POD),
      container_disk_gb: Number(pod.container_disk_gb ?? POD_CONTAINER_DISK_GB),
      volume_disk_gb: Number(pod.volume_disk_gb ?? POD_VOLUME_DISK_GB),
      desired: pod.desired !== false,
      last_error: pod.last_error ?? null,
    }));
  const pods = [...primary, ...extra];
  const primaryAwake = row?.observed_state === 'awake';
  const activePods =
    (primaryAwake ? 1 : 0) + extra.filter((pod) => pod.status === 'running').length;
  const total = cfg ? desiredTotalPods(cfg, active) : 0;
  const desiredPods = cfg?.podTemplateId ? total : active > 0 ? 1 : 0;
  return {
    pods,
    desiredPods,
    activePods,
    totalCapacityMatches: activePods * MATCHES_PER_POD,
    autoscalingEnabled: Boolean(cfg?.podTemplateId),
    autoscalerError,
  };
}

function templateMissingMessage(): string {
  return 'Scale-out needs RUNPOD_POD_TEMPLATE_ID (or RUNPOD_TEMPLATE_ID). Only the primary pod is running.';
}

function syntheticErrorPod(slot: number, message: string): WorkerPodRow {
  return {
    id: `error-${slot}`,
    slot,
    pod_id: null,
    health_url: null,
    status: 'error',
    desired: true,
    matches_per_pod: MATCHES_PER_POD,
    container_disk_gb: POD_CONTAINER_DISK_GB,
    volume_disk_gb: POD_VOLUME_DISK_GB,
    last_error: message,
  };
}

async function createDesiredPod(
  supabase: SupabaseClient,
  cfg: RunpodConfig,
  fetchImpl: FetchLike,
  slot: number,
  existing: WorkerPodRow | undefined,
  nowMs: number,
): Promise<WorkerPodRow | null> {
  if (!cfg.podTemplateId) return null;
  const env: Record<string, string> = {};
  if (cfg.workerSecret) env.AI_WORKER_SECRET = cfg.workerSecret;
  const created = await createWorkerPod(cfg, fetchImpl, {
    name: `vanta-ai-referee-${slot}-${nowMs}`,
    env,
  });
  const podId = created.ok ? extractPodId(created.data) : null;
  if (!created.ok || !podId) {
    const message = created.error ?? 'RunPod create pod response did not include an id.';
    try {
      if (existing) {
        await updatePodRow(supabase, slot, {
          status: 'error',
          desired: true,
          last_error: message,
          updated_at: iso(nowMs),
        });
      } else {
        await insertPodRow(supabase, {
          slot,
          pod_id: null,
          health_url: null,
          status: 'error',
          desired: true,
          matches_per_pod: MATCHES_PER_POD,
          container_disk_gb: POD_CONTAINER_DISK_GB,
          volume_disk_gb: POD_VOLUME_DISK_GB,
          last_error: message,
        });
      }
    } catch (error) {
      throw new Error(`${message} (${errorMessage(error)})`);
    }
    if (existing) {
      existing.status = 'error';
      existing.desired = true;
      existing.last_error = message;
    }
    return null;
  }
  const healthUrl = workerHealthUrl(podId, cfg.workerPort);
  const patch = {
    pod_id: podId,
    health_url: healthUrl,
    status: 'provisioning',
    desired: true,
    matches_per_pod: MATCHES_PER_POD,
    container_disk_gb: POD_CONTAINER_DISK_GB,
    volume_disk_gb: POD_VOLUME_DISK_GB,
    last_error: null,
    stopped_at: null,
    updated_at: iso(nowMs),
  };
  try {
    if (existing) {
      await updatePodRow(supabase, slot, patch);
    } else {
      await insertPodRow(supabase, { slot, ...patch });
    }
  } catch (error) {
    // Never leave a billed RunPod pod untracked if the registry write fails.
    const stopped = await podActionForPod(cfg, podId, 'stop', fetchImpl);
    throw new Error(
      `Pod registry write failed for slot ${slot}: ${errorMessage(error)}. ` +
        (stopped.ok
          ? `Stopped untracked pod ${podId}.`
          : `Could not stop untracked pod ${podId}; stop it manually.`),
    );
  }
  return {
    id: existing?.id ?? `pending-${slot}`,
    slot,
    pod_id: podId,
    health_url: healthUrl,
    status: 'provisioning',
    desired: true,
    matches_per_pod: MATCHES_PER_POD,
    container_disk_gb: POD_CONTAINER_DISK_GB,
    volume_disk_gb: POD_VOLUME_DISK_GB,
    last_error: null,
    stopped_at: null,
  };
}

/**
 * Reconcile scaled worker pods with the active match count.
 * Desired pods = active > 0 ? min(maxPods, ceil(active / 4)) : 0.
 * Extra pods are created from RUNPOD_POD_TEMPLATE_ID with MAX_CONCURRENT_MATCHES=4,
 * 15 GB container disk and 0 GB volume disk, and stopped when surplus unless a
 * sticky match route updated in the last 2 hours still owns that pod.
 * Registry read errors fail closed: no RunPod pod is created without registry state.
 */
export async function reconcileWorkerPods(
  supabase: SupabaseClient,
  cfg: RunpodConfig,
  fetchImpl: FetchLike,
  nowMs: number,
  active: number,
  controllerRow?: ControllerRow | null,
): Promise<PodsSummary> {
  const row = controllerRow === undefined ? await readRow(supabase) : controllerRow;
  const desiredTotal = desiredTotalPods(cfg, active);
  const desiredExtra = Math.max(0, Math.min(cfg.maxPods, desiredTotal) - 1);
  let existingRows: WorkerPodRow[];
  try {
    existingRows = await readWorkerPods(supabase);
  } catch (error) {
    return summarize(cfg, row, [], active, `Pod registry unavailable: ${errorMessage(error)}`);
  }
  const bySlot = new Map<number, WorkerPodRow>(existingRows.map((pod) => [Number(pod.slot), pod]));
  let autoscalerError: string | null = null;
  if (desiredExtra > 0 && !cfg.podTemplateId) autoscalerError = templateMissingMessage();

  let protectedRouteBases = new Set<string>();
  let routeReadError: string | null = null;
  try {
    protectedRouteBases = await readProtectedRouteBases(supabase, nowMs);
  } catch (error) {
    // Do not stop pods when route ownership cannot be checked.
    routeReadError = `Match routes unavailable: ${errorMessage(error)}`;
    if (!autoscalerError) autoscalerError = routeReadError;
  }

  for (let slot = 2; slot <= 1 + desiredExtra; slot += 1) {
    const existing = bySlot.get(slot);
    if (existing?.pod_id && !TERMINAL_POD_STATUSES.has(existing.status)) {
      const canProbe =
        existing.status === 'provisioning' || existing.status === 'running' || existing.status === 'error';
      const healthOk = canProbe
        ? await probeHealthUrl(
            existing.health_url ?? workerHealthUrl(existing.pod_id, cfg.workerPort),
            fetchImpl,
            cfg.workerSecret,
          )
        : false;
      if (healthOk) {
        if (existing.status !== 'running') {
          const writeError = await tryUpdatePodRow(supabase, slot, {
            status: 'running',
            desired: true,
            last_error: null,
            updated_at: iso(nowMs),
          });
          if (writeError) autoscalerError = writeError;
          bySlot.set(slot, { ...existing, status: 'running', desired: true, last_error: null });
        }
        continue;
      }
      if (existing.status === 'running' || existing.status === 'error') {
        // Recover pods that were stopped outside the controller by starting them again.
        const restarted = await podActionForPod(cfg, existing.pod_id, 'start', fetchImpl);
        const patch = restarted.ok
          ? { status: 'provisioning', desired: true, last_error: null, updated_at: iso(nowMs) }
          : {
              status: 'error',
              desired: true,
              last_error: restarted.error ?? 'RunPod start request failed.',
              updated_at: iso(nowMs),
            };
        const writeError = await tryUpdatePodRow(supabase, slot, patch);
        if (writeError) autoscalerError = writeError;
        bySlot.set(slot, { ...existing, ...patch });
      }
      continue;
    }
    if (!cfg.podTemplateId) continue;
    try {
      const created = await createDesiredPod(supabase, cfg, fetchImpl, slot, existing, nowMs);
      if (created) bySlot.set(slot, created);
      else if (!existing) {
        const failed = syntheticErrorPod(slot, 'RunPod pod creation failed.');
        bySlot.set(slot, failed);
        autoscalerError = failed.last_error;
      } else {
        bySlot.set(slot, existing);
      }
    } catch (error) {
      autoscalerError = errorMessage(error);
      if (!existing) bySlot.set(slot, syntheticErrorPod(slot, autoscalerError));
    }
  }

  for (const pod of existingRows) {
    const slot = Number(pod.slot);
    if (slot <= 1 + desiredExtra) continue;
    if (pod.status === 'stopped' && pod.desired === false) continue;
    if (routeReadError) continue;
    const podBase = normalizeRouteBase(
      pod.health_url ?? (pod.pod_id ? workerHealthUrl(pod.pod_id, cfg.workerPort) : ''),
    );
    if (podBase && protectedRouteBases.has(podBase)) continue;
    if (!pod.pod_id) {
      const writeError = await tryUpdatePodRow(supabase, slot, {
        status: 'stopped',
        desired: false,
        stopped_at: iso(nowMs),
        updated_at: iso(nowMs),
      });
      if (writeError) autoscalerError = writeError;
      pod.status = 'stopped';
      pod.desired = false;
      continue;
    }
    const stopped = await podActionForPod(cfg, pod.pod_id, 'stop', fetchImpl);
    if (stopped.ok) {
      const writeError = await tryUpdatePodRow(supabase, slot, {
        status: 'stopped',
        desired: false,
        last_error: null,
        stopped_at: iso(nowMs),
        updated_at: iso(nowMs),
      });
      if (writeError) autoscalerError = writeError;
      pod.status = 'stopped';
      pod.desired = false;
      pod.last_error = null;
    } else {
      const message = stopped.error ?? 'RunPod stop request failed.';
      const writeError = await tryUpdatePodRow(supabase, slot, {
        status: 'error',
        desired: false,
        last_error: message,
        updated_at: iso(nowMs),
      });
      if (writeError) autoscalerError = writeError;
      pod.status = 'error';
      pod.desired = false;
      pod.last_error = message;
    }
  }

  const finalRows = [...bySlot.values()].sort((a, b) => a.slot - b.slot);
  return summarize(cfg, row, finalRows, active, autoscalerError);
}

/** Read-only pod summary for status responses (no RunPod calls). */
export async function getWorkerPodsSummary(
  supabase: SupabaseClient,
  cfg: RunpodConfig | null,
  active: number,
  controllerRow?: ControllerRow | null,
): Promise<PodsSummary> {
  const row = controllerRow === undefined ? (cfg ? await readRow(supabase) : null) : controllerRow;
  let rows: WorkerPodRow[] = [];
  let readError: string | null = null;
  if (cfg) {
    try {
      rows = await readWorkerPods(supabase);
    } catch (error) {
      readError = `Pod registry unavailable: ${errorMessage(error)}`;
    }
  }
  const error =
    readError ?? (cfg && active > 4 && !cfg.podTemplateId ? templateMissingMessage() : null);
  return summarize(cfg, row, rows, active, error);
}

export function mergePodStatus(
  status: PublicAiWorkerStatus,
  summary: PodsSummary,
  cfg: RunpodConfig | null,
): PublicAiWorkerStatus {
  return {
    ...status,
    desired_pods: summary.desiredPods,
    active_pods: summary.activePods,
    total_capacity_matches: summary.totalCapacityMatches,
    matches_per_pod: cfg?.matchesPerPod ?? MATCHES_PER_POD,
    max_pods: cfg?.maxPods ?? status.max_pods,
    container_disk_gb: cfg?.containerDiskGb ?? POD_CONTAINER_DISK_GB,
    volume_disk_gb: cfg?.volumeDiskGb ?? POD_VOLUME_DISK_GB,
    autoscaling_enabled: summary.autoscalingEnabled,
    autoscaler_error: summary.autoscalerError,
    pods: summary.pods,
  };
}

/** Stop every scaled pod (Owner Force Sleep / full shutdown). Best effort. */
export async function scaleInAllWorkerPods(
  supabase: SupabaseClient,
  cfg: RunpodConfig,
  fetchImpl: FetchLike,
  nowMs: number,
): Promise<void> {
  let rows: WorkerPodRow[] = [];
  try {
    rows = await readWorkerPods(supabase);
  } catch (error) {
    console.error('[runpod-autoscaler] scale-in could not read pods', errorMessage(error));
    return;
  }
  for (const pod of rows) {
    if (!pod.pod_id || pod.status === 'stopped') continue;
    const stopped = await podActionForPod(cfg, pod.pod_id, 'stop', fetchImpl);
    const writeError = await tryUpdatePodRow(supabase, Number(pod.slot), {
      status: stopped.ok ? 'stopped' : 'error',
      desired: false,
      last_error: stopped.ok ? null : stopped.error ?? 'RunPod stop request failed.',
      ...(stopped.ok ? { stopped_at: iso(nowMs) } : {}),
      updated_at: iso(nowMs),
    });
    if (writeError) console.error('[runpod-autoscaler] scale-in update failed', writeError);
  }
}
