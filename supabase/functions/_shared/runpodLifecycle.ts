// RunPod wake/stop logic: single-flight wake, startPod rollback, guarded stop and manual sleep.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import {
  defaultFetch,
  defaultGetEnv,
  iso,
  parseIso,
  publicStatus,
  WAKE_LOCK_WINDOW_MS,
  type ControllerRow,
  type EnsurePodAwakeDeps,
  type FetchLike,
  type InternalResult,
  type PatchRunPodStateInput,
  type PatchState,
  type RunpodConfig,
  type RunPodStateAudit,
  type WakeRequestInput,
} from './runpodCore.ts';
import { getActiveMatchCount, patchRunPodState, readRow, rowGuard } from './runpodState.ts';
import { inspectPod, normalizePodStatus, podAction, readRunpodConfig } from './runpodApi.ts';

function recentWithin(ts: string | null | undefined, nowMs: number): boolean {
  const at = parseIso(ts);
  return at !== null && nowMs >= at && nowMs - at < WAKE_LOCK_WINDOW_MS;
}

/** True when the pod is already WAKING or AWAKE within the 30-second wake lock. */
function anyRecent(times: Array<string | null | undefined>, nowMs: number): boolean {
  const parsed = times.map(parseIso).filter((value): value is number => value !== null);
  return parsed.length > 0 && recentWithin(iso(Math.max(...parsed)), nowMs);
}

function isDuplicateWake(row: ControllerRow, nowMs: number): 'waking' | 'awake' | null {
  if (row.observed_state === 'waking') {
    if (anyRecent([row.last_wake_at, row.wake_requested_at, row.last_active_at], nowMs)) return 'waking';
  }
  if (row.observed_state === 'awake') {
    if (anyRecent([row.last_active_at, row.last_health_ok_at, row.awake_since], nowMs)) return 'awake';
  }
  return null;
}

/**
 * Ensure the RunPod GPU pod is awake for one of the allowed triggers.
 * Never throws on missing RunPod config: returns null in direct AI_VISION_WORKER_URL mode.
 */
async function ensureAwake(
  supabase: SupabaseClient,
  cfg: RunpodConfig | null,
  fetchImpl: FetchLike,
  nowMs: number,
  input: WakeRequestInput,
  opts: { audit?: RunPodStateAudit } = {},
  attempt = 0,
): Promise<InternalResult> {
  if (!cfg) {
    return { ok: true, configured: false, status: publicStatus(null, null, nowMs) };
  }
  const nowIso = iso(nowMs);
  const auditOpt = opts.audit ? { audit: opts.audit } : {};
  let row = await readRow(supabase);
  let active = Math.max(0, Number(row.active_matches ?? 0) || 0);
  try {
    active = await getActiveMatchCount(supabase);
  } catch {
    // Use the cached active count when the read fails.
  }
  // Every wake trigger starts a fresh 10-minute idle grace window (unless matches are active).
  const idleForTrigger = active > 0 ? null : nowIso;
  const triggerMeta = {
    wakeSource: input.source,
    wakeMatchId: input.matchId ?? null,
    wakeTournamentId: input.tournamentId ?? null,
    activeMatches: active,
    wakeTriggered: true,
  };
  const writeWake = (
    current: ControllerRow,
    fields: Partial<PatchRunPodStateInput> & { state: PatchState },
  ) =>
    patchRunPodState(supabase, {
      ...triggerMeta,
      ...auditOpt,
      ...fields,
      state: fields.state,
      row: current,
      nowMs,
      idleSince: fields.idleSince !== undefined ? fields.idleSince : idleForTrigger,
      error: fields.error ?? null,
    });

  const retry = async (latest: ControllerRow): Promise<InternalResult> => {
    if (attempt >= 2) {
      return {
        ok: false,
        configured: true,
        error: 'RunPod wake conflicted with a concurrent state change. Retry the wake.',
        status: publicStatus(latest, cfg, nowMs),
        transition: 'start_failed',
      };
    }
    return ensureAwake(supabase, cfg, fetchImpl, nowMs, input, opts, attempt + 1);
  };

  const duplicateResult = async (kind: 'waking' | 'awake', current: ControllerRow): Promise<InternalResult> => {
    const patched = await writeWake(current, {
      state: kind,
      ...(kind === 'waking'
        ? { startedWake: false, wakeRequestedAt: current.wake_requested_at ?? nowIso }
        : { healthOk: false }),
      expected: rowGuard(current),
    });
    if (!patched.applied) return retry(patched.row);
    return {
      ok: true,
      configured: true,
      status: publicStatus(patched.row, cfg, nowMs),
      transition: kind === 'waking' ? 'already_waking' : 'already_awake',
    };
  };

  // Single-flight duplicate guard: ignore startPod if already WAKING or AWAKE
  // within the last 30 seconds. This also skips all RunPod API calls.
  const duplicate = isDuplicateWake(row, nowMs);
  if (duplicate) return duplicateResult(duplicate, row);

  const inspect = await inspectPod(cfg, fetchImpl, row);
  if (!inspect.ok) {
    const patched = await patchRunPodState(supabase, {
      ...auditOpt,
      row,
      nowMs,
      state: 'heartbeat',
      activeMatches: active,
      desiredState: 'awake',
      wakeSource: input.source,
      wakeMatchId: input.matchId ?? null,
      wakeTournamentId: input.tournamentId ?? null,
      error: inspect.error ?? 'RunPod status check failed.',
    });
    return {
      ok: false,
      configured: true,
      error: inspect.error ?? 'RunPod status check failed.',
      status: publicStatus(patched.row, cfg, nowMs),
    };
  }

  if (inspect.derived === 'awake') {
    const patched = await writeWake(row, {
      state: 'awake',
      healthOk: true,
      podStatus: inspect.podStatus,
      expected: rowGuard(row),
    });
    if (!patched.applied) return retry(patched.row);
    return { ok: true, configured: true, status: publicStatus(patched.row, cfg, nowMs), transition: 'already_awake' };
  }

  if (inspect.derived === 'waking') {
    const patched = await writeWake(row, {
      state: 'waking',
      startedWake: false,
      podStatus: inspect.podStatus,
      wakeRequestedAt: row.wake_requested_at ?? nowIso,
      expected: rowGuard(row),
    });
    if (!patched.applied) return retry(patched.row);
    return { ok: true, configured: true, status: publicStatus(patched.row, cfg, nowMs), transition: 'already_starting' };
  }

  if (inspect.derived === 'stopping') {
    // A stop is still in progress. Remember the wake request; the tick starts the
    // pod as soon as the stop finishes (even when no settlement is active yet).
    const patched = await writeWake(row, {
      state: 'stopping',
      pendingWake: true,
      desiredState: 'awake',
      podStatus: inspect.podStatus,
      wakeRequestedAt: nowIso,
      idleSince: null,
      expected: rowGuard(row),
    });
    if (!patched.applied) return retry(patched.row);
    return { ok: true, configured: true, status: publicStatus(patched.row, cfg, nowMs), transition: 'wait_for_stop' };
  }

  // Pod is EXITED / ERROR / TERMINATED (or an unknown state): call startPod.
  // Stale >30s waking/awake rows are reset with a guarded compare-and-set, then
  // claimed with the atomic state guard. If another request claims first, this
  // request re-reads the row, sees recent WAKING/AWAKE, and skips startPod.
  let claimedApplied = false;
  for (let attempt = 0; attempt < 3 && !claimedApplied; attempt += 1) {
    const recent = isDuplicateWake(row, nowMs);
    if (recent) return duplicateResult(recent, row);
    if (row.observed_state === 'waking' || row.observed_state === 'awake') {
      const reset = await patchRunPodState(supabase, {
        row,
        nowMs,
        state: 'unknown',
        podStatus: inspect.podStatus,
        activeMatches: active,
        error: row.last_error ?? null,
        expected: rowGuard(row),
      });
      row = reset.row;
      if (!reset.applied) continue;
    }
    const claim = await patchRunPodState(supabase, {
      row,
      nowMs,
      state: 'waking',
      startedWake: true,
      wakeRequestedAt: nowIso,
      wakeSource: input.source,
      wakeMatchId: input.matchId ?? null,
      wakeTournamentId: input.tournamentId ?? null,
      podStatus: 'STARTING',
      activeMatches: active,
      idleSince: idleForTrigger,
      claim: true,
    });
    row = claim.row;
    if (claim.applied) claimedApplied = true;
  }
  if (!claimedApplied) {
    const recent = isDuplicateWake(row, nowMs);
    if (recent) return duplicateResult(recent, row);
    return {
      ok: false,
      configured: true,
      error: 'RunPod wake claim conflicted with a concurrent update. Retry the wake.',
      status: publicStatus(row, cfg, nowMs),
      transition: 'start_failed',
    };
  }

  const started = await podAction(cfg, 'start', fetchImpl);
  if (!started.ok) {
    const message = started.error ?? 'RunPod startPod request failed.';
    const fallbackState = inspect.derived === 'sleeping' ? 'sleeping' : 'unknown';
    const patched = await patchRunPodState(supabase, {
      ...auditOpt,
      row,
      nowMs,
      state: fallbackState,
      desiredState: 'sleeping',
      wakeRequestedAt: null,
      podStatus: inspect.podStatus,
      activeMatches: active,
      idleSince: null,
      error: message,
    });
    return {
      ok: false,
      configured: true,
      error: message,
      status: publicStatus(patched.row, cfg, nowMs),
      transition: 'start_failed',
    };
  }

  const patched = await writeWake(row, {
    state: 'waking',
    startedWake: false,
    wakeRequestedAt: row.wake_requested_at ?? nowIso,
    podStatus: normalizePodStatus(started.data) ?? 'STARTING',
  });
  return { ok: true, configured: true, status: publicStatus(patched.row, cfg, nowMs), transition: 'started' };
}

/**
 * Atomically claim a stop, call stopPod once, and persist sleeping / stopping.
 * The claim is guarded by the inspected row snapshot, so a concurrent wake cancels
 * the stop before any RunPod request. A wake that arrives while stopPod is in flight
 * is preserved as a pending wake through the final guarded patch.
 */
export async function stopPodAndPatch(
  supabase: SupabaseClient,
  cfg: RunpodConfig,
  fetchImpl: FetchLike,
  snapshotRow: ControllerRow,
  nowMs: number,
  opts: {
    audit?: RunPodStateAudit;
    activeMatches?: number;
    idleSince?: string | null;
    podStatus?: string | null;
    restore?: { state: 'awake' | 'waking'; podStatus: string | null; healthOk: boolean };
  } = {},
): Promise<InternalResult> {
  const nowIso = iso(nowMs);
  const auditOpt = opts.audit ? { audit: opts.audit } : {};
  const countOpt = opts.activeMatches !== undefined ? { activeMatches: opts.activeMatches } : {};
  const idleOpt = opts.idleSince !== undefined ? { idleSince: opts.idleSince } : {};
  const claim = await patchRunPodState(supabase, {
    row: snapshotRow,
    nowMs,
    state: 'stopping',
    desiredState: 'sleeping',
    pendingWake: false,
    wakeRequestedAt: null,
    ...(opts.podStatus !== undefined ? { podStatus: opts.podStatus } : {}),
    ...countOpt,
    ...idleOpt,
    error: null,
    expected: rowGuard(snapshotRow),
  });
  if (!claim.applied) {
    return {
      ok: false,
      configured: true,
      error: 'RunPod sleep was cancelled by a concurrent update.',
      status: publicStatus(claim.row, cfg, nowMs),
      transition: 'sleep_conflict',
    };
  }

  const stopped = await podAction(cfg, 'stop', fetchImpl);
  if (!stopped.ok) {
    const message = stopped.error ?? 'RunPod stopPod request failed.';
    let latest = await readRow(supabase);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (latest.observed_state !== 'stopping') {
        return {
          ok: false,
          configured: true,
          error: message,
          status: publicStatus(latest, cfg, nowMs),
          transition: 'stop_failed',
        };
      }
      const restore = opts.restore ?? { state: 'awake' as const, podStatus: opts.podStatus ?? null, healthOk: false };
      const patched = await patchRunPodState(supabase, {
        ...auditOpt,
        row: latest,
        nowMs,
        state: restore.state,
        ...(restore.state === 'waking'
          ? { startedWake: false, wakeRequestedAt: latest.wake_requested_at ?? nowIso }
          : { healthOk: restore.healthOk }),
        podStatus: opts.podStatus ?? restore.podStatus,
        ...countOpt,
        ...idleOpt,
        error: message,
        expected: rowGuard(latest),
      });
      if (patched.applied) {
        return {
          ok: false,
          configured: true,
          error: message,
          status: publicStatus(patched.row, cfg, nowMs),
          transition: 'stop_failed',
        };
      }
      latest = patched.row;
    }
    return {
      ok: false,
      configured: true,
      error: message,
      status: publicStatus(latest, cfg, nowMs),
      transition: 'stop_failed',
    };
  }

  const stoppedStatus = normalizePodStatus(stopped.data) ?? 'EXITED';
  const terminal = ['EXITED', 'ERROR', 'TERMINATED'].includes(stoppedStatus);
  let latest = claim.row;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    latest = await readRow(supabase);
    // Another request already claimed the wake and called startPod; never overwrite it.
    if (latest.observed_state === 'waking') {
      return {
        ok: true,
        configured: true,
        status: publicStatus(latest, cfg, nowMs),
        transition: 'sleep_superseded',
      };
    }
    const pending =
      latest.desired_state === 'awake' &&
      (latest.wake_requested_at !== null || latest.observed_state === 'awake');
    const wakeRequestedAt = pending ? latest.wake_requested_at ?? nowIso : null;
    const wakeMeta = pending
      ? {
          wakeSource: latest.wake_source,
          wakeMatchId: latest.wake_match_id,
          wakeTournamentId: latest.wake_tournament_id,
        }
      : {};
    const patched = await patchRunPodState(supabase, {
      ...auditOpt,
      row: latest,
      nowMs,
      state: terminal ? 'sleeping' : 'stopping',
      desiredState: pending ? 'awake' : 'sleeping',
      pendingWake: pending,
      wakeRequestedAt,
      ...wakeMeta,
      podStatus: stoppedStatus,
      ...countOpt,
      ...(terminal ? { idleSince: null } : idleOpt),
      lastSleepNow: true,
      error: null,
      expected: rowGuard(latest),
    });
    if (patched.applied) {
      return {
        ok: true,
        configured: true,
        status: publicStatus(patched.row, cfg, nowMs),
        transition: terminal ? 'stopped' : 'stopping',
      };
    }
  }
  return {
    ok: false,
    configured: true,
    error: 'RunPod stop finished but the controller row changed concurrently.',
    status: publicStatus(latest, cfg, nowMs),
    transition: 'sleep_conflict',
  };
}

export async function sleepInternal(
  supabase: SupabaseClient,
  cfg: RunpodConfig | null,
  fetchImpl: FetchLike,
  nowMs: number,
  audit?: RunPodStateAudit,
): Promise<InternalResult> {
  if (!cfg) {
    return { ok: false, configured: false, error: 'RUNPOD_NOT_CONFIGURED', status: publicStatus(null, null, nowMs) };
  }
  const auditOpt = audit ? { audit } : {};
  const row = await readRow(supabase);
  const inspect = await inspectPod(cfg, fetchImpl, row);
  if (!inspect.ok) {
    const patched = await patchRunPodState(supabase, {
      ...auditOpt,
      row,
      nowMs,
      state: 'heartbeat',
      error: inspect.error ?? 'RunPod status check failed.',
    });
    return {
      ok: false,
      configured: true,
      error: inspect.error ?? 'RunPod status check failed.',
      status: publicStatus(patched.row, cfg, nowMs),
    };
  }

  if (inspect.derived === 'sleeping') {
    const patched = await patchRunPodState(supabase, {
      ...auditOpt,
      row,
      nowMs,
      state: 'sleeping',
      desiredState: 'sleeping',
      podStatus: inspect.podStatus,
      idleSince: null,
      error: null,
    });
    return { ok: true, configured: true, status: publicStatus(patched.row, cfg, nowMs), transition: 'already_sleeping' };
  }

  if (inspect.derived === 'stopping') {
    const patched = await patchRunPodState(supabase, {
      ...auditOpt,
      row,
      nowMs,
      state: 'stopping',
      desiredState: 'sleeping',
      pendingWake: false,
      podStatus: inspect.podStatus,
      wakeRequestedAt: null,
      error: null,
    });
    return { ok: true, configured: true, status: publicStatus(patched.row, cfg, nowMs), transition: 'already_stopping' };
  }

  return stopPodAndPatch(supabase, cfg, fetchImpl, row, nowMs, {
    ...(audit ? { audit } : {}),
    podStatus: inspect.podStatus,
    restore: { state: inspect.derived === 'awake' ? 'awake' : 'waking', podStatus: inspect.podStatus, healthOk: inspect.healthOk },
  });
}

/** Backend wake entry point used by H2H match start, tournament launch, prewarm cron and sandbox. */
export async function ensurePodAwake(
  supabase: SupabaseClient,
  input: WakeRequestInput,
  deps: EnsurePodAwakeDeps = {},
): Promise<InternalResult | null> {
  const cfg = readRunpodConfig(deps.getEnv ?? defaultGetEnv);
  if (!cfg) return null;
  return ensureAwake(supabase, cfg, deps.fetch ?? defaultFetch, (deps.now ?? Date.now)(), input, {
    ...(deps.audit ? { audit: deps.audit } : {}),
  });
}

/** Backward-compatible alias for callers from the previous controller version. */
export const notifyRunpodAwake = ensurePodAwake;
