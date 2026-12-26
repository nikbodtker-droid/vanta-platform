/**
 * Client helpers + live status hook for the RunPod AI worker controller
 * (Edge Function `runpod-controller`, migration 20261225000010).
 *
 * This module never talks to RunPod directly. It calls the Edge Function, which
 * owns RUNPOD_API_KEY / RUNPOD_POD_ID and returns only public worker state.
 * When RunPod keys are blank, the backend reports direct `AI_VISION_WORKER_URL` mode.
 */
import { useEffect, useState } from 'react';
import { supabase, supabaseConfigured } from './supabase';

export type AiWorkerState = 'awake' | 'sleeping' | 'waking' | 'stopping' | 'unknown' | 'unconfigured' | 'offline';

export interface AiWorkerStatus {
  configured: boolean;
  provider: 'runpod' | 'direct';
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
}

export const AI_WAKING_LABEL = 'Waking AI Referee (~15s)...';
export const AI_SLEEPING_LABEL = 'SLEEPING ($0/hr)';
export const AI_AWAKE_LABEL = 'AWAKE';

export class AiWorkerError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'AiWorkerError';
    this.code = code;
  }
}

export function liveAiWorkerReady(): boolean {
  return Boolean(supabaseConfigured && supabase);
}

export function unconfiguredAiWorkerStatus(): AiWorkerStatus {
  return {
    configured: false,
    provider: 'runpod',
    direct: false,
    state: 'unconfigured',
    label: 'NOT CONFIGURED',
    waking_label: AI_WAKING_LABEL,
    awake: false,
    sleeping: false,
    waking: false,
    stopping: false,
    health_ok: false,
    hourly_cost_usd: null,
    pod_status: null,
    active_matches: 0,
    idle_since: null,
    idle_seconds: null,
    grace_period_seconds: 600,
    grace_seconds_remaining: null,
    wake_requested_at: null,
    awake_since: null,
    sleeping_since: null,
    last_health_ok_at: null,
    last_checked_at: null,
    last_wake_at: null,
    last_active_at: null,
    last_sleep_at: null,
    last_error: null,
  };
}

interface RunpodResponse {
  ok?: boolean;
  status?: Partial<AiWorkerStatus>;
  message?: string | null;
  tick?: Record<string, unknown>;
}

let cachedStatus: AiWorkerStatus | null = null;
let cachedAt = 0;
let inflight: Promise<AiWorkerStatus> | null = null;
const listeners = new Set<(status: AiWorkerStatus) => void>();

function normalizeStatus(raw: unknown): AiWorkerStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Partial<AiWorkerStatus>;
  if (typeof value.state !== 'string') return null;
  const base = unconfiguredAiWorkerStatus();
  const state = (['awake', 'sleeping', 'waking', 'stopping', 'unknown', 'unconfigured', 'offline'].includes(value.state)
    ? value.state
    : 'unknown') as AiWorkerState;
  return {
    ...base,
    ...value,
    configured: value.configured === true,
    provider: value.provider === 'direct' ? 'direct' : 'runpod',
    direct: value.direct === true,
    state,
    label: typeof value.label === 'string' ? value.label : base.label,
    waking_label: typeof value.waking_label === 'string' ? value.waking_label : AI_WAKING_LABEL,
    awake: value.awake === true,
    sleeping: value.sleeping === true,
    waking: value.waking === true,
    stopping: value.stopping === true,
    health_ok: value.health_ok === true,
    grace_period_seconds: Number(value.grace_period_seconds) || 600,
  };
}

export function getCachedAiWorkerStatus(): AiWorkerStatus | null {
  return cachedStatus;
}

export function publishAiWorkerStatus(next: AiWorkerStatus | null | undefined): void {
  if (!next) return;
  cachedStatus = next;
  cachedAt = Date.now();
  for (const listener of listeners) listener(next);
}

export function subscribeAiWorkerStatus(listener: (status: AiWorkerStatus) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True while RunPod is configured and the worker has not answered /healthz 200 yet. */
export function isAiWorkerWaking(status: AiWorkerStatus | null | undefined): boolean {
  return Boolean(status?.configured && status.state === 'waking');
}

async function invokeRunpodController(body: Record<string, unknown>): Promise<RunpodResponse> {
  if (!supabase) throw new AiWorkerError('NOT_CONFIGURED', 'Supabase is not configured.');
  const res = await supabase.functions.invoke('runpod-controller', { body });
  if (res.error) {
    let code = 'FUNCTION_FAILED';
    let message = 'The AI worker controller did not answer. Try again.';
    let edgeStatus: AiWorkerStatus | null = null;
    try {
      const context = (res.error as { context?: Response }).context;
      if (context) {
        const parsed = (await context.clone().json()) as Record<string, unknown>;
        if (typeof parsed.error === 'string') code = parsed.error;
        if (typeof parsed.message === 'string' && parsed.message.trim()) message = parsed.message;
        edgeStatus = normalizeStatus(parsed.status);
      }
    } catch {
      // Keep the generic message if the error body cannot be read.
    }
    if (edgeStatus) publishAiWorkerStatus(edgeStatus);
    throw new AiWorkerError(code, message);
  }
  const data = (res.data ?? {}) as RunpodResponse;
  const next = normalizeStatus(data.status);
  if (next) publishAiWorkerStatus(next);
  if (data.ok === false && typeof data.message === 'string' && data.message.trim()) {
    throw new AiWorkerError('RUNPOD_ACTION_FAILED', data.message.trim());
  }
  return data;
}

export async function fetchAiWorkerStatus(opts: { probe?: boolean; force?: boolean } = {}): Promise<AiWorkerStatus> {
  if (!liveAiWorkerReady()) {
    const unconfigured = unconfiguredAiWorkerStatus();
    publishAiWorkerStatus(unconfigured);
    return unconfigured;
  }
  if (!opts.force && cachedStatus && Date.now() - cachedAt < 1200) return cachedStatus;
  if (inflight) return inflight;
  inflight = (async () => {
    const data = await invokeRunpodController({
      action: 'status',
      ...(opts.probe === true ? { probe: true } : {}),
    });
    const status = normalizeStatus(data.status);
    if (!status) throw new AiWorkerError('INVALID_RESPONSE', 'The AI worker controller returned no status.');
    publishAiWorkerStatus(status);
    return status;
  })();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

/**
 * Auto-wake trigger fired after a new H2H match, bracket tournament launch /
 * Round 1 prewarm, or AI Stream Sandbox start. Best effort and silent:
 * failures never block the match/sandbox flow and never show an error.
 */
export async function notifyAiWorkerAwake(
  source: 'h2h' | 'tournament' | 'sandbox',
  ids: { matchId?: string | null; tournamentId?: string | null } = {},
): Promise<AiWorkerStatus | null> {
  if (!liveAiWorkerReady()) return null;
  try {
    const data = await invokeRunpodController({
      action: 'wake',
      source,
      ...(ids.matchId ? { match_id: ids.matchId } : {}),
      ...(ids.tournamentId ? { tournament_id: ids.tournamentId } : {}),
    });
    return normalizeStatus(data.status);
  } catch {
    return null;
  }
}

/** Owner manual Wake / Sleep toggle from Platform Settings. */
export async function setAiWorkerPower(power: 'wake' | 'sleep'): Promise<AiWorkerStatus> {
  const data =
    power === 'wake'
      ? await invokeRunpodController({ action: 'wake', source: 'manual' })
      : await invokeRunpodController({ action: 'sleep' });
  const status = normalizeStatus(data.status) ?? (await fetchAiWorkerStatus({ probe: true, force: true }));
  publishAiWorkerStatus(status);
  return status;
}

/**
 * Live status hook. Polls every 2.5s while waking/stopping so the badge clears
 * only after /healthz returns 200; slower otherwise. Owner settings pass
 * `probe: true` for a live RunPod pod + health check on each poll.
 */
export function useAiWorkerStatus(enabled = true, opts: { probe?: boolean } = {}): AiWorkerStatus | null {
  const probe = opts.probe === true;
  const [status, setStatus] = useState<AiWorkerStatus | null>(() => getCachedAiWorkerStatus());

  useEffect(() => {
    if (!enabled) return undefined;
    if (!liveAiWorkerReady()) {
      const unconfigured = unconfiguredAiWorkerStatus();
      setStatus(unconfigured);
      return undefined;
    }
    let alive = true;
    let timer: number | undefined;
    const unsubscribe = subscribeAiWorkerStatus((next) => {
      if (alive) setStatus(next);
    });

    const run = async () => {
      let next: AiWorkerStatus | null = null;
      try {
        next = await fetchAiWorkerStatus({ probe, force: true });
      } catch {
        next = getCachedAiWorkerStatus();
      }
      if (!alive) return;
      if (next) setStatus(next);
      const current = next ?? getCachedAiWorkerStatus();
      const transient = Boolean(current?.configured && (current.state === 'waking' || current.state === 'stopping'));
      const delay = transient ? 2500 : current?.configured && probe ? 15000 : current?.configured ? 20000 : 60000;
      timer = window.setTimeout(() => {
        void run();
      }, delay);
    };

    void run();
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
      unsubscribe();
    };
  }, [enabled, probe]);

  return status;
}
