// Status probes and guarded reconcile patches for the RunPod controller row.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import {
  iso,
  parseIso,
  publicStatus,
  type ControllerRow,
  type DirectWorkerConfig,
  type FetchLike,
  type InspectResult,
  type PatchRunPodStateInput,
  type PublicAiWorkerStatus,
  type RunpodConfig,
} from './runpodCore.ts';
import { getActiveMatchCount, patchRunPodState, readRow } from './runpodState.ts';
import { inspectPod, probeHealthUrl, publicDirectStatus } from './runpodApi.ts';
import { getWorkerPodsSummary, mergePodStatus } from './runpodAutoscaler.ts';

/** Patch fields for reconcile status transitions (probe / stale health inspection). */
export function reconcileInput(
  row: ControllerRow,
  inspect: InspectResult,
  nowMs: number,
  extra: Partial<PatchRunPodStateInput> = {},
): PatchRunPodStateInput {
  const derived = inspect.derived ?? 'unknown';
  const base: PatchRunPodStateInput = {
    row,
    nowMs,
    state: derived,
    podStatus: inspect.podStatus,
    ...extra,
  };
  if (derived === 'awake') {
    base.healthOk = inspect.healthOk;
  }
  return base;
}

async function statusPrimaryInternal(
  supabase: SupabaseClient,
  cfg: RunpodConfig | null,
  fetchImpl: FetchLike,
  nowMs: number,
  opts: { probe: boolean; direct?: DirectWorkerConfig | null },
): Promise<PublicAiWorkerStatus> {
  if (!cfg) {
    if (!opts.direct) return publicStatus(null, null, nowMs);
    let active = 0;
    try {
      active = await getActiveMatchCount(supabase);
    } catch {
      // Direct worker status still renders when the active count query fails.
    }
    return publicDirectStatus(opts.direct, fetchImpl, nowMs, active);
  }
  let row = await readRow(supabase);

  if (opts.probe) {
    const inspect = await inspectPod(cfg, fetchImpl, row);
    if (!inspect.ok) {
      const patched = await patchRunPodState(supabase, {
        row,
        nowMs,
        state: 'heartbeat',
        error: inspect.error ?? 'RunPod status check failed.',
      });
      return publicStatus(patched.row, cfg, nowMs);
    }
    let active = Math.max(0, Number(row.active_matches ?? 0) || 0);
    try {
      active = await getActiveMatchCount(supabase);
    } catch {
      // Keep the cached count when the count read fails.
    }
    const running = inspect.derived === 'awake' || inspect.derived === 'waking';
    const idleSince =
      active > 0 || !running ? null : parseIso(row.idle_since) !== null ? row.idle_since : iso(nowMs);
    const patched = await patchRunPodState(
      supabase,
      reconcileInput(row, inspect, nowMs, {
        activeMatches: active,
        idleSince,
        error: null,
        ...(inspect.derived === 'awake' ? { wakeTriggered: false } : {}),
      }),
    );
    return publicStatus(patched.row, cfg, nowMs);
  }

  if (row.observed_state === 'waking') {
    // While waking, the badge stays "Waking AI Referee (~15s)..." until /healthz is 200.
    const healthOk = await probeHealthUrl(cfg.healthUrl, fetchImpl, cfg.workerSecret);
    if (healthOk) {
      const patched = await patchRunPodState(supabase, {
        row,
        nowMs,
        state: 'awake',
        healthOk: true,
        error: null,
      });
      return publicStatus(patched.row, cfg, nowMs);
    }
    const requested = parseIso(row.wake_requested_at);
    if (requested !== null && nowMs - requested > 90000) {
      const inspect = await inspectPod(cfg, fetchImpl, row);
      if (inspect.ok && inspect.derived !== null && inspect.derived !== 'stopping') {
        const extra: Partial<PatchRunPodStateInput> = {};
        if (inspect.derived === 'sleeping') {
          extra.error = 'RunPod pod is stopped before the AI worker health check returned 200 OK.';
          extra.desiredState = 'sleeping';
        }
        const patched = await patchRunPodState(supabase, reconcileInput(row, inspect, nowMs, extra));
        row = patched.row;
      }
    }
    return publicStatus(row, cfg, nowMs);
  }

  if (row.observed_state === 'stopping') {
    const inspect = await inspectPod(cfg, fetchImpl, row);
    if (inspect.ok && inspect.derived !== null) {
      const patched = await patchRunPodState(supabase, reconcileInput(row, inspect, nowMs));
      return publicStatus(patched.row, cfg, nowMs);
    }
    return publicStatus(row, cfg, nowMs);
  }

  return publicStatus(row, cfg, nowMs);
}

export async function statusInternal(
  supabase: SupabaseClient,
  cfg: RunpodConfig | null,
  fetchImpl: FetchLike,
  nowMs: number,
  opts: { probe: boolean; direct?: DirectWorkerConfig | null },
): Promise<PublicAiWorkerStatus> {
  const base = await statusPrimaryInternal(supabase, cfg, fetchImpl, nowMs, opts);
  if (!cfg || base.direct) return base;
  try {
    const row = await readRow(supabase);
    const summary = await getWorkerPodsSummary(supabase, cfg, base.active_matches, row);
    return mergePodStatus(base, summary, cfg);
  } catch {
    return base;
  }
}
