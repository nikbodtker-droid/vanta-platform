/**
 * Live match flow for the RunPod AI referee through the same-origin worker proxy.
 *
 * - A live match starts the worker with POST /start-wager (match id = Supabase match id).
 * - Player score reports and confirmations post to POST /wager/{id}/submit-scores.
 * Both calls are best effort: a worker wake/outage never blocks match start, score
 * reporting or prize confirmation in Supabase.
 */
import type { AiLinkedGamertagMaps, AiWorkerMatchInput } from './aiMatchPayload.ts';
import {
  buildScoreConfirmPayload,
  buildScoreReportPayload,
  buildStartWagerPayload,
  startWagerIssue,
} from './aiMatchPayload.ts';

export type { AiLinkedGamertagMaps, AiWorkerMatchInput } from './aiMatchPayload.ts';

export interface AiFlowResult {
  status: 'started' | 'already_started' | 'deferred' | 'skipped' | 'submitted' | 'error';
  ok: boolean;
  httpStatus?: number;
  reason?: string;
  matchId?: string;
  body?: Record<string, unknown> | null;
}

export interface AiFlowDeps {
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  authHeaders?: () => Promise<Record<string, string>>;
  loadMatch?: (matchId: string) => Promise<AiWorkerMatchInput | null>;
  loadLinkedGamertags?: (match: AiWorkerMatchInput) => Promise<AiLinkedGamertagMaps>;
  linkedGamertags?: AiLinkedGamertagMaps;
  getUserId?: () => Promise<string | null>;
  baseUrl?: string;
}

const AI_FLOW_TIMEOUT_MS = 10_000;

async function defaultAuthHeaders(): Promise<Record<string, string>> {
  const { aiWorkerAuthHeaders } = await import('./workerUrl.ts');
  return aiWorkerAuthHeaders();
}

async function defaultUserId(): Promise<string | null> {
  try {
    const { supabase } = await import('./supabase.ts');
    if (!supabase) return null;
    const { data } = await supabase.auth.getSession();
    return data.session?.user?.id ?? null;
  } catch {
    return null;
  }
}

async function defaultLoadMatch(matchId: string): Promise<AiWorkerMatchInput | null> {
  try {
    const { supabase } = await import('./supabase.ts');
    if (!supabase) return null;
    const { data, error } = await supabase.from('app_matches').select('*').eq('id', matchId).maybeSingle();
    if (error || !data) return null;
    return data as unknown as AiWorkerMatchInput;
  } catch {
    return null;
  }
}

async function defaultLoadLinkedGamertags(match: AiWorkerMatchInput): Promise<AiLinkedGamertagMaps> {
  try {
    const { supabase } = await import('./supabase.ts');
    if (!supabase) return {};
    const loadOne = async (username: string | null | undefined): Promise<Record<string, string | null> | null> => {
      const clean = String(username ?? '').trim();
      if (!clean) return null;
      const { data, error } = await supabase.rpc('get_player_linked_gamertags', { p_username: clean });
      if (error || !data || typeof data !== 'object' || Array.isArray(data)) return null;
      const out: Record<string, string | null> = {};
      for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
        if (typeof value === 'string' && value.trim()) out[key] = value.trim();
      }
      return out;
    };
    const [player1, player2] = await Promise.all([
      loadOne(match.player1_username),
      loadOne(match.player2_username),
    ]);
    return { player1, player2 };
  } catch {
    return {};
  }
}

function readErrorCode(body: Record<string, unknown> | null): string | undefined {
  if (!body) return undefined;
  const detail = body.detail;
  if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
    const code = (detail as Record<string, unknown>).error;
    if (typeof code === 'string' && code.trim()) return code.trim();
  }
  if (typeof body.error === 'string' && body.error.trim()) return body.error.trim();
  return undefined;
}

async function postWorker(
  path: string,
  payload: Record<string, unknown>,
  deps: AiFlowDeps,
): Promise<{ ok: boolean; status: number; body: Record<string, unknown> | null }> {
  let auth: Record<string, string> = {};
  try {
    auth = await (deps.authHeaders ?? defaultAuthHeaders)();
  } catch {
    auth = {};
  }
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...auth,
  };
  const fetchImpl = deps.fetchImpl ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(AI_FLOW_TIMEOUT_MS)
      : undefined;
  const response = await fetchImpl(`${deps.baseUrl ?? ''}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    cache: 'no-store',
    signal,
  });
  let body: Record<string, unknown> | null = null;
  try {
    const value = (await response.json()) as unknown;
    body = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    body = null;
  }
  return { ok: response.ok, status: response.status, body };
}

export async function startAiMatchWorker(
  match: AiWorkerMatchInput,
  deps: AiFlowDeps = {},
): Promise<AiFlowResult> {
  const issue = startWagerIssue(match);
  if (issue) return { status: 'skipped', ok: false, reason: issue };
  let linked: AiLinkedGamertagMaps = deps.linkedGamertags ?? {};
  if (!deps.linkedGamertags) {
    try {
      linked = await (deps.loadLinkedGamertags ?? defaultLoadLinkedGamertags)(match);
    } catch {
      linked = {};
    }
  }
  const payload = buildStartWagerPayload(match, linked);
  if (!payload) return { status: 'skipped', ok: false, reason: 'MISSING_STREAM' };
  try {
    const result = await postWorker('/start-wager', payload, deps);
    const errorCode = readErrorCode(result.body);
    if (result.ok) {
      if (result.body?.accepted === false || result.body?.status === 'queue_full_manual_review') {
        return { status: 'deferred', ok: true, httpStatus: result.status, reason: 'QUEUE_FULL', body: result.body };
      }
      const matchId = typeof result.body?.match_id === 'string' && result.body.match_id.trim()
        ? result.body.match_id.trim()
        : match.id;
      return { status: 'started', ok: true, httpStatus: result.status, matchId, body: result.body };
    }
    if (result.status === 409 || errorCode === 'MATCH_ID_EXISTS') {
      return { status: 'already_started', ok: true, httpStatus: result.status, matchId: match.id, body: result.body };
    }
    return {
      status: 'error',
      ok: false,
      httpStatus: result.status,
      reason: errorCode ?? 'START_FAILED',
      body: result.body,
    };
  } catch {
    return { status: 'error', ok: false, reason: 'NETWORK_ERROR' };
  }
}

async function submitWorkerScore(
  matchId: string,
  payload: Record<string, unknown>,
  deps: AiFlowDeps,
): Promise<AiFlowResult> {
  try {
    const result = await postWorker(`/wager/${encodeURIComponent(matchId)}/submit-scores`, payload, deps);
    if (result.ok) {
      return { status: 'submitted', ok: true, httpStatus: result.status, matchId, body: result.body };
    }
    return {
      status: 'error',
      ok: false,
      httpStatus: result.status,
      reason: readErrorCode(result.body) ?? 'SCORE_SUBMIT_FAILED',
      matchId,
      body: result.body,
    };
  } catch {
    return { status: 'error', ok: false, reason: 'NETWORK_ERROR', matchId };
  }
}

/** Report one player's live score to the AI referee (called after the Supabase score RPC). */
export async function reportAiMatchScore(
  matchId: string,
  myScore: number,
  oppScore: number,
  deps: AiFlowDeps = {},
): Promise<AiFlowResult> {
  let match: AiWorkerMatchInput | null = null;
  try {
    match = await (deps.loadMatch ?? defaultLoadMatch)(matchId);
  } catch {
    match = null;
  }
  if (!match) return { status: 'skipped', ok: false, reason: 'MATCH_NOT_FOUND', matchId };
  let userId: string | null = null;
  try {
    userId = await (deps.getUserId ?? defaultUserId)();
  } catch {
    userId = null;
  }
  const payload = buildScoreReportPayload(match, userId, myScore, oppScore);
  if (!payload) return { status: 'skipped', ok: false, reason: 'UNSUPPORTED_OR_NOT_PARTICIPANT', matchId };
  return submitWorkerScore(matchId, payload, deps);
}

/** Send both players' agreed score to the AI referee (called after confirm_match_score succeeds). */
export async function confirmAiMatchScore(
  matchId: string,
  deps: AiFlowDeps = {},
): Promise<AiFlowResult> {
  let match: AiWorkerMatchInput | null = null;
  try {
    match = await (deps.loadMatch ?? defaultLoadMatch)(matchId);
  } catch {
    match = null;
  }
  if (!match) return { status: 'skipped', ok: false, reason: 'MATCH_NOT_FOUND', matchId };
  const payload = buildScoreConfirmPayload(match);
  if (!payload) return { status: 'skipped', ok: false, reason: 'UNSUPPORTED_OR_TIED_SCORE', matchId };
  return submitWorkerScore(matchId, payload, deps);
}
