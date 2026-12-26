/**
 * Final polish add-on data layer: in-website staff notification center,
 * live unclaimed dispute counter, player opt-in match lifecycle alerts and the
 * player "Test My Stream" 5-second dry run.
 */
import { supabase } from './supabase';
import { aiWorkerAuthHeaders, aiWorkerBaseUrl } from './workerUrl';

export type StaffNotificationKind = 'DISPUTED' | 'INTERRUPTED_REVIEW' | 'HOST_STALL_REVIEW';

export interface StaffNotificationRow {
  id: string;
  staff_user_id: string;
  case_id: string;
  kind: StaffNotificationKind;
  title: string;
  body: string;
  case_label: string;
  case_type: string | null;
  game_label: string | null;
  format_label: string | null;
  match_type: string | null;
  player_1_name: string | null;
  player_2_name: string | null;
  ai_confidence: number | null;
  metadata: Record<string, unknown>;
  read_at: string | null;
  created_at: string;
}

export type PlayerAlertMilestone =
  | 'MATCH_READY'
  | 'LIVE'
  | 'BLIND_SUBMISSION'
  | 'OPPONENT_SUBMITTED'
  | 'AI_AUTO_SUBMITTED'
  | 'TIEBREAKER'
  | 'SETTLED'
  | 'ESCALATED';

export interface PlayerMatchAlertRow {
  id: string;
  user_id: string;
  settlement_id: string;
  milestone: PlayerAlertMilestone;
  title: string;
  body: string;
  match_type: string | null;
  game_id: string | null;
  game_label: string | null;
  opponent_name: string | null;
  deadline: string | null;
  case_id: string | null;
  round_no: number;
  metadata: Record<string, unknown>;
  read_at: string | null;
  created_at: string;
}

export type StreamSelfTestCheckId = 'live' | 'quality' | 'vod' | 'clips' | 'hud';

export interface StreamSelfTestCheck {
  id: StreamSelfTestCheckId;
  label: string;
  ready: boolean;
  status: 'pass' | 'fail' | 'skipped' | string;
  code: string | null;
  message: string | null;
  data: Record<string, unknown>;
}

export interface StreamSelfTestResult {
  event: string;
  passed: boolean;
  dry_run: boolean;
  self_test: boolean;
  sample_seconds: number;
  escrow_impact: 'none' | string;
  ready_count: number;
  total_count: number;
  readiness: StreamSelfTestCheck[];
  channel: string | null;
  checked_at: string;
  failed_checks: string[];
  skipped_checks: string[];
}

function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message ?? 'Request failed');
  }
  return 'Request failed';
}

let channelSeq = 0;
function nextChannel(prefix: string): string {
  channelSeq += 1;
  return `${prefix}:${channelSeq}:${Math.random().toString(36).slice(2, 8)}`;
}

/* ------------------------------------------------------------------ */
/* Staff notification center                                           */
/* ------------------------------------------------------------------ */

export async function fetchStaffNotifications(userId: string, limit = 60): Promise<StaffNotificationRow[]> {
  if (!supabase || !userId) return [];
  const { data, error } = await supabase
    .from('staff_notifications')
    .select('*')
    .eq('staff_user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(messageOf(error));
  return (data ?? []) as unknown as StaffNotificationRow[];
}

export function subscribeStaffNotifications(
  userId: string,
  handlers: {
    onInsert?: (row: StaffNotificationRow) => void;
    onUpdate?: (row: StaffNotificationRow) => void;
    onDelete?: (row: StaffNotificationRow) => void;
  },
): () => void {
  if (!supabase || !userId) return () => undefined;
  const sb = supabase;
  const channel = sb
    .channel(nextChannel('staff-notifications'))
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'staff_notifications', filter: `staff_user_id=eq.${userId}` },
      (payload) => {
        const row = (payload.new ?? payload.old) as StaffNotificationRow | undefined;
        if (!row || !row.id) return;
        if (payload.eventType === 'INSERT') handlers.onInsert?.(row);
        else if (payload.eventType === 'UPDATE') handlers.onUpdate?.(row);
        else if (payload.eventType === 'DELETE') handlers.onDelete?.(row);
      },
    )
    .subscribe();
  return () => {
    void sb.removeChannel(channel);
  };
}

export async function markStaffNotificationRead(notificationId: string): Promise<void> {
  if (!supabase) return;
  const { error } = await supabase.rpc('staff_mark_notification_read', { p_notification_id: notificationId });
  if (error) throw new Error(messageOf(error));
}

export async function markAllStaffNotificationsRead(): Promise<number> {
  if (!supabase) return 0;
  const { data, error } = await supabase.rpc('staff_mark_all_notifications_read', {});
  if (error) throw new Error(messageOf(error));
  const row = (data ?? {}) as { marked_read?: number };
  return Number(row.marked_read ?? 0);
}

/** Count active dispute cases that are not currently locked by any staff member. */
export async function fetchUnclaimedCaseCount(): Promise<number> {
  if (!supabase) return 0;
  const nowIso = new Date().toISOString();
  const { count, error } = await supabase
    .from('dispute_cases')
    .select('id', { count: 'exact', head: true })
    .in('status', ['open', 'under_review', 'escalated'])
    .or(`claimed_by.is.null,claim_expires_at.lte.${nowIso}`);
  if (error) throw new Error(messageOf(error));
  return Number(count ?? 0);
}

/** Live updates for any dispute case insert/claim/release/resolution. */
export function subscribeDisputeCases(onChange: () => void): () => void {
  if (!supabase) return () => undefined;
  const sb = supabase;
  const channel = sb
    .channel(nextChannel('staff-dispute-cases'))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'dispute_cases' }, () => onChange())
    .subscribe();
  return () => {
    void sb.removeChannel(channel);
  };
}

/* ------------------------------------------------------------------ */
/* Player opt-in lifecycle alerts                                      */
/* ------------------------------------------------------------------ */

export async function fetchPlayerMatchAlerts(userId: string, limit = 30): Promise<PlayerMatchAlertRow[]> {
  if (!supabase || !userId) return [];
  const { data, error } = await supabase
    .from('player_match_alerts')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(messageOf(error));
  return (data ?? []) as unknown as PlayerMatchAlertRow[];
}

export function subscribePlayerMatchAlerts(
  userId: string,
  onInsert: (row: PlayerMatchAlertRow) => void,
  onUpdate?: (row: PlayerMatchAlertRow) => void,
): () => void {
  if (!supabase || !userId) return () => undefined;
  const sb = supabase;
  const channel = sb
    .channel(nextChannel('player-match-alerts'))
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'player_match_alerts', filter: `user_id=eq.${userId}` },
      (payload) => {
        const row = payload.new as PlayerMatchAlertRow | undefined;
        if (!row?.id) return;
        if (payload.eventType === 'INSERT') onInsert(row);
        else if (payload.eventType === 'UPDATE') onUpdate?.(row);
      },
    )
    .subscribe();
  return () => {
    void sb.removeChannel(channel);
  };
}

export async function markPlayerMatchAlertRead(alertId: string): Promise<void> {
  if (!supabase) return;
  const { error } = await supabase
    .from('player_match_alerts')
    .update({ read_at: new Date().toISOString() })
    .eq('id', alertId);
  if (error) throw new Error(messageOf(error));
}

/* ------------------------------------------------------------------ */
/* Player "Test My Stream" (5-second dry run, zero escrow impact)      */
/* ------------------------------------------------------------------ */

export async function runStreamSelfTest(payload: {
  channel: string;
  in_game_gamertag: string;
  game_id?: string | null;
}): Promise<StreamSelfTestResult> {
  const refereeBase = aiWorkerBaseUrl();
  const auth = await aiWorkerAuthHeaders();
  const timeout = new AbortController();
  const timer = window.setTimeout(() => timeout.abort(), 20000);
  try {
    const response = await fetch(`${refereeBase}/gatekeeper/self-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({
        channel: payload.channel,
        in_game_gamertag: payload.in_game_gamertag,
        game_id: payload.game_id || undefined,
        self_test: true,
      }),
      signal: timeout.signal,
    });
    const body = (await response.json().catch(() => null)) as (StreamSelfTestResult & { detail?: unknown }) | null;
    if (!response.ok) {
      const detail = body?.detail;
      const text =
        typeof detail === 'string'
          ? detail
          : Array.isArray(detail)
            ? detail.map((item) => (item && typeof item === 'object' && 'msg' in item ? String((item as { msg?: unknown }).msg) : String(item))).join('; ')
            : `Stream self-test failed (HTTP ${response.status}).`;
      throw new Error(text);
    }
    if (!body || !Array.isArray(body.readiness)) {
      throw new Error('The AI referee returned an unexpected self-test response.');
    }
    return body;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('The AI referee did not answer in time. Check that it is running and try again.');
    }
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}
