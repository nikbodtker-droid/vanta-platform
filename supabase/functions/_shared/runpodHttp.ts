// HTTP routing, caller authentication and per-action permissions for runpod-controller.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { json, preflight } from './httpLite.ts';
import { TOURNAMENT_PREWARM_MS } from './tournamentScheduler.ts';
import {
  defaultFetch,
  defaultGetEnv,
  errorMessage,
  publicStatus,
  TERMINAL_MATCH_STATUSES,
  trim,
  type GetEnv,
  type PublicAiWorkerStatus,
  type RunpodControllerDeps,
  type WakeRequestInput,
} from './runpodCore.ts';
import { ownerAudit, readRow } from './runpodState.ts';
import { readDirectWorkerConfig, readRunpodConfig } from './runpodApi.ts';
import { ensurePodAwake, sleepInternal } from './runpodLifecycle.ts';
import { getWorkerPodsSummary, mergePodStatus, scaleInAllWorkerPods } from './runpodAutoscaler.ts';
import { statusInternal } from './runpodStatus.ts';
import { tickInternal } from './runpodTick.ts';

type Caller =
  | { kind: 'service' }
  | { kind: 'user'; id: string; username: string | null; role: string; staff_status: string | null };

function isOwner(caller: Caller): caller is Extract<Caller, { kind: 'user' }> {
  return caller.kind === 'user' && caller.role === 'owner' && caller.staff_status === 'active';
}

function isActiveStaff(caller: Caller): boolean {
  return (
    caller.kind === 'user' &&
    caller.staff_status === 'active' &&
    ['support', 'hr', 'manager', 'owner'].includes(caller.role)
  );
}

/** Matches the tournaments.manage staff permission (Owner + Manager). */
function canManageTournaments(caller: Caller): boolean {
  return (
    caller.kind === 'user' &&
    caller.staff_status === 'active' &&
    (caller.role === 'owner' || caller.role === 'manager')
  );
}

/** Staff Console -> AI Stream Sandbox is visible to Support, Manager and Owner. */
function canUseSandbox(caller: Caller): boolean {
  return (
    caller.kind === 'user' &&
    caller.staff_status === 'active' &&
    ['support', 'manager', 'owner'].includes(caller.role)
  );
}

function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function resolveCaller(
  req: Request,
  supabase: SupabaseClient,
  getEnv: GetEnv,
): Promise<Caller | null> {
  const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const apiKeyHeader = (req.headers.get('apikey') ?? '').trim();
  const cronHeader = (req.headers.get('x-runpod-cron-secret') ?? '').trim();
  const serviceKey = trim(getEnv('SUPABASE_SERVICE_ROLE_KEY'));
  const cronSecret = trim(getEnv('RUNPOD_CRON_SECRET'));
  if (serviceKey && ((bearer && constantTimeEqual(bearer, serviceKey)) || (apiKeyHeader && constantTimeEqual(apiKeyHeader, serviceKey)))) {
    return { kind: 'service' };
  }
  if (
    cronSecret &&
    ((bearer && constantTimeEqual(bearer, cronSecret)) ||
      (apiKeyHeader && constantTimeEqual(apiKeyHeader, cronSecret)) ||
      (cronHeader && constantTimeEqual(cronHeader, cronSecret)))
  ) {
    return { kind: 'service' };
  }
  if (!bearer) return null;
  const { data: userData, error: userError } = await supabase.auth.getUser(bearer);
  const user = userData?.user;
  if (userError || !user) return null;
  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('id, username, role, staff_status')
    .eq('id', user.id)
    .maybeSingle();
  if (profileError || !profile) return null;
  const row = profile as Record<string, unknown>;
  return {
    kind: 'user',
    id: String(row.id ?? user.id),
    username: typeof row.username === 'string' ? row.username : null,
    role: String(row.role ?? 'player'),
    staff_status: typeof row.staff_status === 'string' ? row.staff_status : null,
  };
}

let cronSecretsSeeded = false;

/**
 * Best effort: hand the controller URL + service key to Vault so the 2-minute
 * pg_cron tick can reach this function without manual secret setup. The SQL RPC
 * stores the values only when missing and installs the cron schedule when
 * pg_cron + pg_net are enabled.
 */
async function seedCronSetup(supabase: SupabaseClient, getEnv: GetEnv): Promise<void> {
  if (cronSecretsSeeded) return;
  const base = trim(getEnv('SUPABASE_URL')).replace(/\/+$/, '');
  const key = trim(getEnv('SUPABASE_SERVICE_ROLE_KEY'));
  if (!base || !key) return;
  try {
    const { error } = await supabase.rpc('ai_worker_ensure_cron_secrets', {
      p_url: `${base}/functions/v1/runpod-controller`,
      p_key: key,
    });
    if (error) {
      console.warn('[runpod-controller] cron secret seed skipped', error.message);
      return;
    }
    cronSecretsSeeded = true;
  } catch (error) {
    console.warn('[runpod-controller] cron secret seed failed', error);
  }
}

export async function handleRunpodController(
  req: Request,
  deps: RunpodControllerDeps = {},
): Promise<Response> {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED', message: 'Use POST.' }, 405);

  const fetchImpl = deps.fetch ?? defaultFetch;
  const getEnv = deps.getEnv ?? defaultGetEnv;
  const nowMs = (deps.now ?? Date.now)();

  let rawBody = '';
  try {
    rawBody = await req.text();
  } catch {
    rawBody = '';
  }
  let body: Record<string, unknown> = {};
  if (rawBody.trim()) {
    try {
      const parsed = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return json({ error: 'BAD_REQUEST', message: 'Send a JSON object.' }, 400);
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return json({ error: 'BAD_REQUEST', message: 'Send valid JSON.' }, 400);
    }
  }

  try {
    const supabase: SupabaseClient = deps.supabase ?? (await import('./http.ts')).serviceClient();
    const caller = await resolveCaller(req, supabase, getEnv);
    const action = trim(body.action).toLowerCase();
    const cfg = readRunpodConfig(getEnv);
    const direct = readDirectWorkerConfig(getEnv);
    // In direct mode (blank RunPod keys + AI_VISION_WORKER_URL), always answer with
    // the direct worker's health status so automatic wakes cannot overwrite it.
    const resolveStatus = async (fallback: PublicAiWorkerStatus): Promise<PublicAiWorkerStatus> =>
      !cfg && direct
        ? statusInternal(supabase, null, fetchImpl, nowMs, { probe: false, direct })
        : fallback;
    const wakeWithStatus = async (input: WakeRequestInput): Promise<Response> => {
      const result = await ensurePodAwake(supabase, input, { fetch: fetchImpl, getEnv, now: () => nowMs });
      const resolved = result ?? { ok: true, configured: false, status: publicStatus(null, null, nowMs) };
      return json({ ok: resolved.ok, status: await resolveStatus(resolved.status), message: resolved.error ?? null });
    };
    if (caller) await seedCronSetup(supabase, getEnv);

    // Public read-only status: lets the match status badge show the waking state
    // for signed-out viewers too. No secrets or error details are returned.
    if (action === 'status') {
      const probe = body.probe === true && caller !== null && (isOwner(caller) || caller.kind === 'service');
      const status = await statusInternal(supabase, cfg, fetchImpl, nowMs, { probe, direct });
      if (!caller) {
        return json({
          ok: true,
          status: { ...status, pod_status: null, wake_requested_at: null, wake_source: undefined, last_error: null },
        });
      }
      return json({ ok: true, status });
    }

    if (!caller) return json({ error: 'AUTH_REQUIRED', message: 'Sign in to continue.' }, 401);

    if (action === 'wake') {
      const sourceRaw = trim(body.source).toLowerCase();
      const matchId = trim(body.match_id) || null;
      const tournamentId = trim(body.tournament_id) || null;
      const source = sourceRaw || (matchId ? 'h2h' : '');

      if (source === 'manual') {
        if (!isOwner(caller)) return json({ error: 'FORBIDDEN', message: 'Only the Owner can toggle the AI worker.' }, 403);
        const before = cfg ? await readRow(supabase) : null;
        const audit = cfg
          ? ownerAudit(
              { id: caller.id, username: caller.username, role: caller.role },
              cfg,
              nowMs,
              {
                actionType: 'ai_worker.wake',
                summary: 'Owner pressed Wake Now and woke the AI worker (RunPod).',
                reason: 'Owner Wake Now control in Platform Settings.',
                before,
              },
            )
          : undefined;
        const result = await ensurePodAwake(
          supabase,
          { source: 'manual' },
          { fetch: fetchImpl, getEnv, now: () => nowMs, ...(audit ? { audit } : {}) },
        );
        if (!result || !result.configured) {
          return json(
            {
              error: 'RUNPOD_NOT_CONFIGURED',
              message: 'Set RUNPOD_API_KEY and RUNPOD_POD_ID first.',
              status: await resolveStatus(result?.status ?? publicStatus(null, null, nowMs)),
            },
            400,
          );
        }
        if (!result.ok) {
          return json({ error: 'RUNPOD_ACTION_FAILED', message: result.error ?? 'RunPod wake failed.', status: result.status }, 502);
        }
        return json({ ok: true, status: result.status });
      }

      if (source === 'sandbox') {
        if (!canUseSandbox(caller)) {
          return json({ error: 'FORBIDDEN', message: 'Only Support, Manager or Owner staff can start the AI Stream Sandbox.' }, 403);
        }
        return wakeWithStatus({ source: 'sandbox' });
      }

      if (source === 'h2h') {
        if (!matchId) return json({ error: 'INVALID_MATCH', message: 'match_id is required.' }, 400);
        const { data: matchData, error: matchError } = await supabase
          .from('matches')
          .select('id, status, player_a, player_b, teammate1_id, teammate2_id')
          .eq('id', matchId)
          .maybeSingle();
        if (matchError) return json({ error: 'MATCH_LOOKUP_FAILED', message: 'Could not load this match.' }, 500);
        if (!matchData) return json({ error: 'MATCH_NOT_FOUND', message: 'This match no longer exists.' }, 404);
        const match = matchData as Record<string, unknown>;
        if (caller.kind === 'user' && !isActiveStaff(caller)) {
          const uid = caller.id;
          const participant = [match.player_a, match.player_b, match.teammate1_id, match.teammate2_id].some(
            (id) => typeof id === 'string' && id === uid,
          );
          if (!participant) {
            return json({ error: 'NOT_PARTICIPANT', message: 'Only players in this match can wake the AI referee.' }, 403);
          }
        }
        if (TERMINAL_MATCH_STATUSES.includes(String(match.status ?? '').toLowerCase())) {
          return json({ error: 'MATCH_FINISHED', message: 'This match is already finished.' }, 409);
        }
        return wakeWithStatus({ source: 'h2h', matchId });
      }

      if (source === 'tournament') {
        // Service, Owner and Manager (tournaments.manage) may wake on launch. Other
        // signed-in players may wake only inside a real tournament's Round 1 window.
        if (!(caller.kind === 'service' || canManageTournaments(caller))) {
          if (caller.kind !== 'user') {
            return json({ error: 'FORBIDDEN', message: 'Not allowed to wake the AI worker for a tournament.' }, 403);
          }
          if (!tournamentId) {
            return json({ error: 'INVALID_TOURNAMENT', message: 'tournament_id is required.' }, 400);
          }
          const { data: tournamentData, error: tournamentError } = await supabase
            .from('tournaments')
            .select('id, status, starts_at')
            .eq('id', tournamentId)
            .maybeSingle();
          if (tournamentError) {
            return json({ error: 'TOURNAMENT_LOOKUP_FAILED', message: 'Could not load this tournament.' }, 500);
          }
          if (!tournamentData) {
            return json({ error: 'TOURNAMENT_NOT_FOUND', message: 'This tournament no longer exists.' }, 404);
          }
          const tournament = tournamentData as Record<string, unknown>;
          const status = String(tournament.status ?? '').toLowerCase();
          if (status === 'completed' || status === 'cancelled') {
            return json({ error: 'TOURNAMENT_FINISHED', message: 'This tournament is already finished.' }, 409);
          }
          const startsMs = Date.parse(String(tournament.starts_at ?? ''));
          const inRound1Window =
            (status === 'scheduled' || status === 'live') &&
            Number.isFinite(startsMs) &&
            startsMs >= nowMs - TOURNAMENT_PREWARM_MS &&
            startsMs <= nowMs + TOURNAMENT_PREWARM_MS;
          if (!inRound1Window) {
            return json(
              { error: 'TOURNAMENT_NOT_STARTING', message: 'The AI worker wakes only for a tournament launch or its Round 1 start window.' },
              409,
            );
          }
        }
        return wakeWithStatus({ source: 'tournament', tournamentId });
      }

      return json({ error: 'INVALID_SOURCE', message: 'Unknown wake source.' }, 400);
    }

    if (action === 'sleep') {
      if (!isOwner(caller)) return json({ error: 'FORBIDDEN', message: 'Only the Owner can toggle the AI worker.' }, 403);
      const before = cfg ? await readRow(supabase) : null;
      const audit = cfg
        ? ownerAudit(
            { id: caller.id, username: caller.username, role: caller.role },
            cfg,
            nowMs,
            {
              actionType: 'ai_worker.sleep',
              summary: 'Owner pressed Force Sleep and put the AI worker to sleep (RunPod stopPod, $0/hr).',
              reason: 'Owner Force Sleep control in Platform Settings.',
              before,
            },
          )
        : undefined;
      const result = await sleepInternal(supabase, cfg, fetchImpl, nowMs, audit);
      if (!result.configured) {
        return json(
          {
            error: 'RUNPOD_NOT_CONFIGURED',
            message: 'Set RUNPOD_API_KEY and RUNPOD_POD_ID first.',
            status: await resolveStatus(result.status),
          },
          400,
        );
      }
      if (!result.ok) {
        return json({ error: 'RUNPOD_ACTION_FAILED', message: result.error ?? 'RunPod sleep failed.', status: result.status }, 502);
      }
      if (cfg) {
        await scaleInAllWorkerPods(supabase, cfg, fetchImpl, nowMs);
        try {
          const summary = await getWorkerPodsSummary(supabase, cfg, 0);
          result.status = mergePodStatus(result.status, summary, cfg);
        } catch {
          // Keep the primary sleep response even if the pod summary read fails.
        }
      }
      return json({ ok: true, status: result.status });
    }

    if (action === 'tick') {
      if (caller.kind !== 'service') {
        return json({ error: 'FORBIDDEN', message: 'The idle tick is server-only.' }, 403);
      }
      const tick = await tickInternal(supabase, cfg, fetchImpl, nowMs, getEnv);
      return json({
        ok: true,
        tick: { action: tick.action, active_matches: tick.active_matches, transition: tick.transition ?? null, error: tick.error ?? null },
        status: await resolveStatus(tick.status),
      });
    }

    return json({ error: 'INVALID_ACTION', message: 'Use status, wake, sleep or tick.' }, 400);
  } catch (error) {
    console.error('[runpod-controller]', error);
    return json({ error: 'CONTROLLER_FAILED', message: errorMessage(error) }, 500);
  }
}
