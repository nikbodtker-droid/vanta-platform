// The 2-minute idle tick: active holds, tournament prewarm/launch wakes and 10-minute auto-sleep.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import {
  findPendingLaunchWake,
  findTournamentStartingSoon,
  markLaunchWakeConsumed,
} from './tournamentScheduler.ts';
import {
  errorMessage,
  IDLE_GRACE_SECONDS,
  iso,
  parseIso,
  publicStatus,
  type FetchLike,
  type GetEnv,
  type InternalResult,
  type RunpodConfig,
  type TickResult,
  type WakeRequestInput,
} from './runpodCore.ts';
import { getActiveMatchCount, patchRunPodState, readRow } from './runpodState.ts';
import { inspectPod } from './runpodApi.ts';
import { reconcileInput } from './runpodStatus.ts';
import { ensurePodAwake, stopPodAndPatch } from './runpodLifecycle.ts';
import { cleanupStaleMatchRoutes, reconcileWorkerPods, mergePodStatus } from './runpodAutoscaler.ts';

function tickWakeSource(value: string | null): WakeRequestInput['source'] {
  return ['h2h', 'tournament', 'sandbox', 'match_start', 'manual', 'auto_active_matches'].includes(value ?? '')
    ? (value as WakeRequestInput['source'])
    : 'auto_active_matches';
}

function tickFromEnsure(
  res: InternalResult,
  mode: 'active' | 'pending' | 'launch' | 'prewarm',
  active: number,
): TickResult {
  const tournamentTransition =
    mode === 'launch' ? 'tournament_launch' : mode === 'prewarm' ? 'tournament_prewarm' : undefined;
  let action = 'inspect_failed';
  let transition = tournamentTransition;
  if (res.ok) {
    switch (res.transition) {
      case 'started':
        action = 'wake';
        transition =
          mode === 'active' ? 'started' : mode === 'pending' ? 'started_after_stop' : tournamentTransition;
        break;
      case 'already_awake':
        action =
          mode === 'launch' ? 'tournament_launch' : mode === 'prewarm' ? 'tournament_prewarm' : 'active_awake';
        break;
      case 'already_starting':
      case 'already_waking':
        action = 'already_waking';
        break;
      case 'wait_for_stop':
        action = 'wait_stop';
        break;
      default:
        transition = undefined;
    }
  } else {
    transition = undefined;
    if (res.transition === 'start_failed') action = 'wake_failed';
  }
  return {
    action,
    active_matches: Math.max(0, Number(res.status.active_matches ?? active) || 0),
    ...(transition ? { transition } : {}),
    ...(res.error ? { error: res.error } : {}),
    status: res.status,
  };
}

async function tickPrimaryInternal(
  supabase: SupabaseClient,
  cfg: RunpodConfig | null,
  fetchImpl: FetchLike,
  nowMs: number,
  getEnv: GetEnv,
): Promise<TickResult> {
  const nowIso = iso(nowMs);
  let row = await readRow(supabase);
  let active = Math.max(0, Number(row.active_matches ?? 0) || 0);
  try {
    active = await getActiveMatchCount(supabase);
  } catch (error) {
    return {
      action: 'count_failed',
      active_matches: active,
      error: errorMessage(error),
      status: publicStatus(row, cfg, nowMs),
    };
  }
  if (!cfg) {
    const patched = await patchRunPodState(supabase, {
      row,
      nowMs,
      state: 'heartbeat',
      activeMatches: active,
    });
    return { action: 'unconfigured', active_matches: active, status: publicStatus(patched.row, null, nowMs) };
  }

  const ensureDeps = { fetch: fetchImpl, getEnv, now: () => nowMs };

  // Active matches hold the worker awake: every tick refreshes ensurePodAwake.
  if (active > 0) {
    const res = await ensurePodAwake(supabase, { source: 'auto_active_matches' }, ensureDeps);
    if (!res) {
      return { action: 'unconfigured', active_matches: active, status: publicStatus(row, null, nowMs) };
    }
    return tickFromEnsure(res, 'active', active);
  }

  // From here on there are zero active matches.
  // Staff Console launch mirror: a live schedule with launch_wake_pending true triggers
  // the backend ensurePodAwake for Tournament Launch / Round 1 bracket generation.
  const launchId = await findPendingLaunchWake(supabase, nowMs);
  if (launchId) {
    const res = await ensurePodAwake(supabase, { source: 'tournament', tournamentId: launchId }, ensureDeps);
    if (res) {
      if (res.ok) await markLaunchWakeConsumed(supabase, launchId);
      return tickFromEnsure(res, 'launch', active);
    }
  }

  const pendingWake = row.desired_state === 'awake' && parseIso(row.wake_requested_at) !== null;
  const prewarmId = await findTournamentStartingSoon(supabase, nowMs);

  // Round 1 prewarm (no pending wake): the backend cron triggers ensurePodAwake.
  if (!pendingWake && prewarmId) {
    const res = await ensurePodAwake(supabase, { source: 'tournament', tournamentId: prewarmId }, ensureDeps);
    if (res) return tickFromEnsure(res, 'prewarm', active);
  }

  const inspect = await inspectPod(cfg, fetchImpl, row);
  if (!inspect.ok || inspect.derived === null) {
    const message = inspect.error ?? 'RunPod pod status was not returned.';
    const patched = await patchRunPodState(supabase, {
      row,
      nowMs,
      state: 'heartbeat',
      activeMatches: active,
      error: message,
    });
    return {
      action: 'inspect_failed',
      active_matches: active,
      error: message,
      status: publicStatus(patched.row, cfg, nowMs),
    };
  }

  // A wake request arrived while the pod was stopping; start it once it is EXITED.
  if (pendingWake && inspect.derived === 'sleeping') {
    const res = await ensurePodAwake(
      supabase,
      {
        source: tickWakeSource(row.wake_source),
        matchId: row.wake_match_id,
        tournamentId: row.wake_tournament_id,
      },
      ensureDeps,
    );
    if (res) return tickFromEnsure(res, 'pending', active);
  }

  // Pending wake on an awake/waking/stopping pod with a due tournament: run the
  // tournament prewarm ensure so the idle timer refreshes and wake attribution updates.
  if (pendingWake && prewarmId) {
    const res = await ensurePodAwake(supabase, { source: 'tournament', tournamentId: prewarmId }, ensureDeps);
    if (res) return tickFromEnsure(res, 'prewarm', active);
  }

  if (inspect.derived === 'unknown') {
    const patched = await patchRunPodState(
      supabase,
      reconcileInput(row, inspect, nowMs, { activeMatches: active, error: null }),
    );
    return { action: 'none', active_matches: active, status: publicStatus(patched.row, cfg, nowMs) };
  }

  if (inspect.derived === 'sleeping') {
    const patched = await patchRunPodState(
      supabase,
      reconcileInput(row, inspect, nowMs, { activeMatches: active, idleSince: null, error: null }),
    );
    return { action: 'already_sleeping', active_matches: active, status: publicStatus(patched.row, cfg, nowMs) };
  }

  if (inspect.derived === 'stopping') {
    const patched = await patchRunPodState(
      supabase,
      reconcileInput(row, inspect, nowMs, { activeMatches: active, error: null }),
    );
    return { action: 'stopping', active_matches: active, status: publicStatus(patched.row, cfg, nowMs) };
  }

  // Pod is AWAKE or WAKING with zero active matches: idle wait or 10-minute auto-sleep.
  const idleSince = parseIso(row.idle_since) !== null ? (row.idle_since as string) : nowIso;
  const idleForMs = nowMs - (parseIso(idleSince) ?? nowMs);
  const healthy = inspect.derived === 'awake';
  if (idleForMs >= IDLE_GRACE_SECONDS * 1000) {
    const stopped = await stopPodAndPatch(supabase, cfg, fetchImpl, row, nowMs, {
      activeMatches: active,
      idleSince,
      podStatus: inspect.podStatus,
      restore: { state: inspect.derived === 'awake' ? 'awake' : 'waking', podStatus: inspect.podStatus, healthOk: inspect.healthOk },
    });
    return {
      action: stopped.ok ? (stopped.transition === 'sleep_superseded' ? 'sleep_superseded' : 'sleep') : 'sleep_failed',
      active_matches: active,
      ...(stopped.ok && stopped.transition ? { transition: stopped.transition } : {}),
      ...(stopped.error ? { error: stopped.error } : {}),
      status: stopped.status,
    };
  }

  const patched = await patchRunPodState(
    supabase,
    reconcileInput(row, inspect, nowMs, {
      activeMatches: active,
      idleSince,
      error: null,
      ...(healthy ? { wakeTriggered: false } : {}),
    }),
  );
  return { action: 'idle_wait', active_matches: active, status: publicStatus(patched.row, cfg, nowMs) };
}

export async function tickInternal(
  supabase: SupabaseClient,
  cfg: RunpodConfig | null,
  fetchImpl: FetchLike,
  nowMs: number,
  getEnv: GetEnv,
): Promise<TickResult> {
  let routeCleanupError: string | null = null;
  try {
    await cleanupStaleMatchRoutes(supabase, nowMs);
  } catch (error) {
    routeCleanupError = errorMessage(error);
  }
  const withCleanup = (tick: TickResult): TickResult =>
    routeCleanupError
      ? { ...tick, status: { ...tick.status, autoscaler_error: tick.status.autoscaler_error ?? routeCleanupError } }
      : tick;

  const result = await tickPrimaryInternal(supabase, cfg, fetchImpl, nowMs, getEnv);
  if (!cfg || result.action === 'unconfigured' || result.action === 'count_failed') {
    return withCleanup(result);
  }
  try {
    const row = await readRow(supabase);
    const summary = await reconcileWorkerPods(supabase, cfg, fetchImpl, nowMs, result.active_matches, row);
    return withCleanup({ ...result, status: mergePodStatus(result.status, summary, cfg) });
  } catch (error) {
    return withCleanup({
      ...result,
      status: {
        ...result.status,
        autoscaler_error: routeCleanupError ?? errorMessage(error),
      },
    });
  }
}
