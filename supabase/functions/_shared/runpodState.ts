// Atomic ai_worker_controller state writes and Owner Audit Log entries.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import {
  ACTIVE_SETTLEMENT_STATUSES,
  iso,
  publicStatus,
  type ControllerRow,
  type PatchRunPodStateInput,
  type PublicAiWorkerStatus,
  type RunPodStateAudit,
  type RunpodConfig,
} from './runpodCore.ts';

export async function readRow(supabase: SupabaseClient): Promise<ControllerRow> {
  const { data, error } = await supabase.from('ai_worker_controller').select('*').eq('id', true).maybeSingle();
  if (error) throw new Error(`controller_read_failed: ${error.message}`);
  if (data) return data as unknown as ControllerRow;
  const inserted = await supabase.from('ai_worker_controller').insert({ id: true }).select('*').single();
  if (inserted.error) throw new Error(`controller_seed_failed: ${inserted.error.message}`);
  return inserted.data as unknown as ControllerRow;
}

export async function getActiveMatchCount(supabase: SupabaseClient): Promise<number> {
  const { data, error } = await supabase
    .from('match_settlements')
    .select('id')
    .in('status', [...ACTIVE_SETTLEMENT_STATUSES])
    .limit(500);
  if (error) throw new Error(`active_match_count_failed: ${error.message}`);
  return Array.isArray(data) ? data.length : 0;
}

/** Conditional-write guard snapshot for the current row. */
export function rowGuard(row: ControllerRow) {
  return {
    observedState: row.observed_state,
    lastWakeAt: row.last_wake_at ?? null,
    lastActiveAt: row.last_active_at ?? null,
  };
}

function applyWakeMetadata(patch: Record<string, unknown>, input: PatchRunPodStateInput): void {
  if (input.wakeSource !== undefined) patch.wake_source = input.wakeSource;
  if (input.wakeMatchId !== undefined) patch.wake_match_id = input.wakeMatchId;
  if (input.wakeTournamentId !== undefined) patch.wake_tournament_id = input.wakeTournamentId;
}

/**
 * Single atomic writer for every ai_worker_controller state transition.
 *
 * It computes the full transition patch (observed/desired state, pod status,
 * wake metadata, last_wake_at, last_active_at, last_sleep_at, idle_since,
 * last_health_ok_at, last_error, updated_at) and writes it in one UPDATE.
 * With `claim: true` the UPDATE only applies while observed_state is
 * sleeping/stopping/unknown, so concurrent wake requests cannot both startPod.
 * Owner Audit Log entries are written here too, after the row update succeeds.
 */
export async function patchRunPodState(
  supabase: SupabaseClient,
  input: PatchRunPodStateInput,
): Promise<{ row: ControllerRow; applied: boolean }> {
  const nowIso = iso(input.nowMs);
  const row = input.row;
  const patch: Record<string, unknown> = {
    updated_at: nowIso,
    last_checked_at: nowIso,
  };
  if (input.podStatus !== undefined) patch.pod_status = input.podStatus;
  if (input.activeMatches !== undefined) {
    patch.active_matches = Math.max(0, Math.round(Number(input.activeMatches) || 0));
  }

  if (input.state === 'heartbeat') {
    if (input.idleSince !== undefined) patch.idle_since = input.idleSince;
    if (input.desiredState !== undefined) patch.desired_state = input.desiredState;
    if (input.pendingWake !== undefined && !input.pendingWake) patch.wake_requested_at = null;
    if (input.wakeRequestedAt !== undefined) patch.wake_requested_at = input.wakeRequestedAt;
    applyWakeMetadata(patch, input);
    if (input.error !== undefined) patch.last_error = input.error;
    if (input.wakeTriggered) patch.last_active_at = nowIso;
  } else {
    patch.last_error = input.error ?? null;
    if (input.idleSince !== undefined) patch.idle_since = input.idleSince;

    if (input.state === 'sleeping') {
      // A stop that finishes while a wake is pending keeps the wake request so the
      // next tick can start the pod again instead of losing it.
      const keepPending = input.pendingWake === true;
      patch.desired_state = keepPending ? 'awake' : input.desiredState ?? 'sleeping';
      patch.observed_state = 'sleeping';
      patch.awake_since = null;
      patch.wake_requested_at = keepPending
        ? input.wakeRequestedAt ?? row.wake_requested_at ?? nowIso
        : null;
      patch.idle_since = null;
      patch.sleeping_since = row.observed_state === 'sleeping' && row.sleeping_since ? row.sleeping_since : nowIso;
      if (input.lastSleepNow || row.observed_state !== 'sleeping') patch.last_sleep_at = nowIso;
      if (keepPending) applyWakeMetadata(patch, input);
    } else if (input.state === 'waking') {
      const wakeAt = input.startedWake
        ? nowIso
        : input.wakeRequestedAt !== undefined && input.wakeRequestedAt !== null
          ? input.wakeRequestedAt
          : row.observed_state === 'waking' && row.wake_requested_at
            ? row.wake_requested_at
            : nowIso;
      patch.desired_state = 'awake';
      patch.observed_state = 'waking';
      patch.pod_status =
        input.podStatus !== undefined ? input.podStatus : row.observed_state === 'waking' ? row.pod_status : 'STARTING';
      patch.awake_since = null;
      patch.sleeping_since = null;
      patch.wake_requested_at = wakeAt;
      patch.last_wake_at = input.startedWake ? nowIso : row.last_wake_at ?? wakeAt;
      if (input.idleSince === undefined) patch.idle_since = row.idle_since ?? null;
      applyWakeMetadata(patch, input);
    } else if (input.state === 'awake') {
      patch.desired_state = 'awake';
      patch.observed_state = 'awake';
      patch.sleeping_since = null;
      patch.awake_since = row.awake_since ?? nowIso;
      patch.wake_requested_at = null;
      patch.last_health_ok_at = input.healthOk === false ? row.last_health_ok_at : nowIso;
      if (input.idleSince === undefined) patch.idle_since = row.idle_since;
      applyWakeMetadata(patch, input);
    } else if (input.state === 'stopping') {
      const rowPending = row.desired_state === 'awake' && row.wake_requested_at !== null;
      const pending = input.pendingWake ?? rowPending;
      patch.observed_state = 'stopping';
      patch.desired_state = input.desiredState ?? (pending ? 'awake' : row.desired_state);
      patch.awake_since = null;
      patch.sleeping_since = null;
      patch.wake_requested_at = pending
        ? input.wakeRequestedAt !== undefined
          ? input.wakeRequestedAt
          : row.wake_requested_at ?? nowIso
        : null;
      if (input.lastSleepNow) patch.last_sleep_at = nowIso;
      if (input.idleSince === undefined) patch.idle_since = row.idle_since;
      applyWakeMetadata(patch, input);
    } else {
      // unknown: keep wake metadata and timestamps unless explicitly supplied.
      patch.observed_state = 'unknown';
      if (input.desiredState !== undefined) patch.desired_state = input.desiredState;
      if (input.wakeRequestedAt !== undefined) patch.wake_requested_at = input.wakeRequestedAt;
      applyWakeMetadata(patch, input);
    }

    // Activity timestamp: wake triggers and waking transitions count as activity.
    // Passive awake probes and idle ticks update last_health_ok_at, not last_active_at.
    if (input.wakeTriggered || input.state === 'waking') {
      patch.last_active_at = nowIso;
    }
  }

  let query = supabase.from('ai_worker_controller').update(patch).eq('id', true);
  if (input.claim) query = query.in('observed_state', ['sleeping', 'stopping', 'unknown']);
  else if (input.expected) {
    query = query.eq('observed_state', input.expected.observedState);
    query = input.expected.lastWakeAt === null
      ? query.is('last_wake_at', null)
      : query.eq('last_wake_at', input.expected.lastWakeAt);
    query = input.expected.lastActiveAt === null
      ? query.is('last_active_at', null)
      : query.eq('last_active_at', input.expected.lastActiveAt);
  }
  const { data, error } = await query.select('*').maybeSingle();
  if (error) throw new Error(`controller_write_failed: ${error.message}`);
  if (!data) {
    if (input.claim || input.expected) {
      const latest = await readRow(supabase);
      return { row: latest, applied: false };
    }
    throw new Error('controller_write_failed: row missing');
  }
  const updatedRow = data as unknown as ControllerRow;
  if (input.audit) {
    const audit = input.audit;
    await safeWriteOwnerAudit(supabase, audit.staff, {
      actionType: audit.actionType,
      summary: audit.summary,
      reason: audit.reason,
      before: audit.before,
      after: audit.after(updatedRow, input.nowMs),
    });
  }
  return { row: updatedRow, applied: true };
}

function statusSnapshot(status: PublicAiWorkerStatus) {
  return {
    configured: status.configured,
    state: status.state,
    label: status.label,
    pod_status: status.pod_status,
    active_matches: status.active_matches,
    idle_since: status.idle_since,
    wake_requested_at: status.wake_requested_at,
    last_health_ok_at: status.last_health_ok_at,
    last_wake_at: status.last_wake_at,
    last_active_at: status.last_active_at,
    last_error: status.last_error,
  };
}

export function ownerAudit(
  staff: { id: string; username: string | null; role: string },
  cfg: RunpodConfig,
  nowMs: number,
  entry: { actionType: string; summary: string; reason: string; before: ControllerRow | null },
): RunPodStateAudit {
  return {
    staff,
    actionType: entry.actionType,
    summary: entry.summary,
    reason: entry.reason,
    before: entry.before ? statusSnapshot(publicStatus(entry.before, cfg, nowMs)) : null,
    after: (row, at) => statusSnapshot(publicStatus(row, cfg, at)),
  };
}

async function safeWriteOwnerAudit(
  supabase: SupabaseClient,
  staff: { id: string; username: string | null; role: string },
  entry: { actionType: string; summary: string; reason: string; before: unknown; after: unknown },
): Promise<void> {
  try {
    const { error } = await supabase.from('staff_audit_logs').insert({
      actor_id: staff.id,
      actor_name: staff.username,
      actor_role: staff.role,
      action_type: entry.actionType,
      target_table: 'ai_worker_controller',
      target_id: 'runpod',
      summary: entry.summary,
      reason: entry.reason,
      before_state: entry.before ?? null,
      after_state: entry.after ?? null,
    });
    if (error) throw new Error(`audit_write_failed: ${error.message}`);
  } catch (error) {
    console.error(`[runpod-controller] ${entry.actionType} audit failed`, error);
  }
}
