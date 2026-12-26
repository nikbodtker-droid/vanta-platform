/**
 * Player Profile + Staff Player Inspector data layer (migration 20261225000009).
 * Public profile data comes only from get_player_profile(), which never returns
 * discipline, wallet, email, device or OAuth token data. Staff calls use the
 * role-gated staff_* RPCs and rely on Supabase RLS + has_permission().
 */
import { supabase } from './supabase';
import type { TermsEsignStaffRecord } from '../types';

/* ------------------------------------------------------------------ */
/* Public player profile                                               */
/* ------------------------------------------------------------------ */

export interface PublicHighlightClip {
  id: string;
  artifact_type: string;
  label: string | null;
  url: string | null;
  playable_url: string | null;
  twitch_clip_id: string | null;
  twitch_video_id: string | null;
  storage_bucket: string | null;
  storage_path: string | null;
  video_seconds: number | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  expires_at: string | null;
}

export interface PublicMatchHistoryItem {
  id: string;
  match_id: string;
  match_type: 'H2H' | 'TOURNAMENT' | string;
  tournament_id: string | null;
  tournament_match_id: string | null;
  tournament_title: string | null;
  opponent_username: string;
  game_id: string | null;
  game_title: string;
  format: string;
  entry_fee: number | null;
  payout: number | null;
  score_own: number | null;
  score_opponent: number | null;
  primary_label: string | null;
  secondary_label: string | null;
  result: 'WIN' | 'LOSS' | 'DRAW' | 'VOID' | string;
  status: string;
  ai_verified: boolean;
  resolution_rule: string | null;
  ai_confidence: number | null;
  occurred_at: string;
  completed_at: string | null;
  clips: PublicHighlightClip[];
}

export interface PublicGameStats {
  game_id: string;
  game_title: string;
  matches: number;
  kills: number;
  damage: number;
  assists: number;
  contracts: number;
  points: number;
}

export interface PublicPlayerProfile {
  id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  created_at: string;
  skill_rating: number;
  mmr_rating: number;
  account_level: number;
  in_game_gamertag: string | null;
  twitch_login: string | null;
  twitch_username: string | null;
  twitch_user_id: string | null;
  twitch_connected: boolean;
  twitch_avatar_url: string | null;
  twitch_broadcaster_type: string | null;
  twitch_account_created_at: string | null;
  vip_active: boolean;
  vip_plan: string | null;
  wins: number;
  losses: number;
  win_rate: number;
  win_streak: number;
  total_earnings: number;
  per_game_stats: PublicGameStats[];
  match_history: PublicMatchHistoryItem[];
}

export interface ProfileLockState {
  gamertag_locked: boolean;
  gamertag_reason: string | null;
  twitch_locked: boolean;
  twitch_reason: string | null;
  reason: string | null;
}

/* ------------------------------------------------------------------ */
/* Staff player inspector                                              */
/* ------------------------------------------------------------------ */

export type BanRiskLevel = 'clean' | 'warning' | 'ban_review';

export interface DisciplineLogItem {
  id: string;
  created_at: string;
  infraction_type: string;
  category: 'strike' | 'flag' | 'manual' | string;
  match_id: string | null;
  h2h_match_id: string | null;
  tournament_id: string | null;
  tournament_match_id: string | null;
  case_id: string | null;
  issued_by_id: string | null;
  issued_by: string;
  notes: string | null;
  status: string;
  counts_toward_total: boolean;
  metadata: Record<string, unknown> | null;
}

export interface PlayerDisciplineSummary {
  total_count: number;
  ban_risk: string;
  ban_risk_level: BanRiskLevel;
  log: DisciplineLogItem[];
}

export interface StaffSearchResult {
  id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  in_game_gamertag: string | null;
  twitch_login: string | null;
  twitch_user_id: string | null;
  email: string | null;
  created_at: string;
  role: string;
  account_status: string;
  skill_rating: number;
  wins: number;
  losses: number;
  vip_active: boolean;
}

export interface WithdrawalBreakdown {
  amount: number;
  legal_name: string | null;
  fee: number;
  net: number;
  min_withdrawal: number;
  extra_withdrawal_fee: number;
  free_monthly_withdrawals: number;
  allowance: number | null;
  free_remaining: number | null;
  used_this_month: number;
  available_balance: number;
  play_credits_balance: number;
  is_vip: boolean;
  tax_year: number;
  w9_threshold: number;
  net_winnings: number;
  /** Standard affiliate + Creator Partner commissions YTD (1099-NEC). */
  affiliate_commissions: number;
  /** Creator Partner 2% cash commission YTD (included in affiliate_commissions). */
  creator_commissions?: number;
  /** Creator Partner 2% cash commission sitting in Available Cash (0x play-through). */
  creator_commission_cash?: number;
  w9_on_file: boolean;
  w9_required: boolean;
  eligible_for_request: boolean;
  block_reason: string | null;
  /** Read-only geo/state gate from request_withdrawal (not part of quote_withdrawal). */
  geo_eligible?: boolean;
  geo_state?: string | null;
  geo_block_reason?: string | null;
}

export interface StaffInspectorProfile extends Omit<PublicPlayerProfile, 'match_history'> {
  email: string | null;
  role: string;
  staff_status: string;
  account_status: string;
  suspended_until: string | null;
  banned_at: string | null;
  false_report_strikes: number;
  fair_play_score: number;
  kyc_status: string;
  state_code: string | null;
  gamertag_history: Array<{ gamertag?: string | null; replaced_at?: string; replaced_by?: string; set_at?: string }>;
  device_fingerprint: string | null;
  multi_account_flags: Array<Record<string, unknown>>;
  linked_accounts_on_device: Array<{ player_id: string; username: string; created_at?: string }>;
  twitch_scopes: string[];
  twitch_token_updated_at: string | null;
  vip_renews_at: string | null;
}

export interface MatchAuditItem {
  id: string;
  match_id: string;
  match_type: 'H2H' | 'TOURNAMENT' | string;
  tournament_id: string | null;
  tournament_match_id: string | null;
  tournament_title: string | null;
  opponent_username: string;
  player1_username?: string | null;
  player2_username?: string | null;
  game_id: string | null;
  game_title: string;
  format: string;
  status: string;
  raw_status?: string | null;
  result: string;
  entry_fee: number | null;
  payout: number | null;
  score_own: number | null;
  score_opponent: number | null;
  primary_label: string | null;
  ai_verified: boolean;
  ai_readings: {
    settlement_id?: string | null;
    settlement_status?: string | null;
    resolution_rule?: string | null;
    ai_confidence?: number | null;
    primary_label?: string | null;
    secondary_label?: string | null;
    player1_primary?: number | null;
    player2_primary?: number | null;
    player1_damage?: number | null;
    player2_damage?: number | null;
    stats?: Record<string, unknown>;
  } | null;
  blind_submissions: Array<{
    player_slot: string;
    round_no: number;
    phase: string;
    claim_1: number | null;
    claim_2: number | null;
    claim_damage: number | null;
    submitted_at: string;
  }>;
  clips: PublicHighlightClip[];
  ledger_entries: Array<{
    id: string;
    type: string;
    amount: number;
    status: string;
    reference: string | null;
    title: string | null;
    detail: string | null;
    metadata: Record<string, unknown> | null;
    created_at: string;
  }>;
  dispute_cases: Array<{
    id: string;
    source: string;
    case_type: string;
    status: string;
    reason: string | null;
    resolution: string | null;
    created_at: string;
  }>;
  created_at: string;
  occurred_at: string;
}

export interface PlayerInspectorData {
  profile: StaffInspectorProfile;
  wallet: {
    available_balance: number;
    play_credits_balance: number;
    pending_ach_balance: number;
    locked_escrow_balance: number;
    currency: string;
    withdrawals_this_month: number;
    withdrawal_month_key: string;
    pending_withdrawals: number;
  };
  totals: {
    total_wagered: number;
    total_won: number;
    total_refunded: number;
    total_lost: number;
    pending_escrow: number;
    available_withdrawable: number;
  };
  withdrawal: WithdrawalBreakdown;
  discipline: PlayerDisciplineSummary;
  match_audit: MatchAuditItem[];
  /** Creator 2% match commission ledger rows for this account (tagged 0x play-through). */
  creator_commission_ledger?: Array<{
    id: string;
    title: string;
    amount: number;
    detail: string;
    created_at: string;
  }>;
  /** Staff-only electronic signature verification record (never returned by player-facing RPCs). */
  terms_esign?: TermsEsignStaffRecord | null;
  audit_log_id: number;
}

export type DisciplineAction = 'warning' | 'strike' | 'suspend' | 'ban' | 'reinstate';

export interface DisciplineActionInput {
  playerId: string;
  action: DisciplineAction;
  reason: string;
  notes?: string | null;
  linkedMatchId?: string | null;
  linkedTournamentMatchId?: string | null;
  linkedCaseId?: string | null;
  suspendDays?: number;
}

/* ------------------------------------------------------------------ */
/* RPC helpers                                                         */
/* ------------------------------------------------------------------ */

function isMissingFunction(error: unknown): boolean {
  const raw = error && typeof error === 'object' && 'message' in error ? String((error as { message?: unknown }).message ?? '') : '';
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  return code === 'PGRST202' || code === '42883' || /could not find the function|function .* does not exist|schema cache/i.test(raw);
}

function rpcMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const raw = String((error as { message?: unknown }).message ?? '');
    return raw.replace(/^[A-Z_]+:\s*/, '').trim() || 'Request failed. Try again.';
  }
  return 'Request failed. Try again.';
}

async function rpcOptional<T>(fn: string, args: Record<string, unknown>): Promise<T | null> {
  if (!supabase) return null;
  const { data, error } = await supabase.rpc(fn, args);
  if (error) {
    if (isMissingFunction(error)) return null;
    throw new Error(rpcMessage(error));
  }
  return (data ?? null) as T | null;
}

export async function fetchPublicPlayerProfile(username: string): Promise<PublicPlayerProfile | null> {
  const clean = username.trim();
  if (!clean) return null;
  return rpcOptional<PublicPlayerProfile>('get_player_profile', { p_username: clean });
}

/** Linked gamertag map for a player profile (read-only, public fields only). */
export async function fetchPlayerLinkedGamertags(
  username: string,
): Promise<Record<string, string | null> | null> {
  const clean = username.trim();
  if (!clean) return null;
  return rpcOptional<Record<string, string | null>>('get_player_linked_gamertags', { p_username: clean });
}

export async function fetchMyProfileLock(): Promise<ProfileLockState> {
  const unlocked: ProfileLockState = {
    gamertag_locked: false,
    gamertag_reason: null,
    twitch_locked: false,
    twitch_reason: null,
    reason: null,
  };
  const data = await rpcOptional<ProfileLockState>('get_my_profile_lock', {});
  return data ?? unlocked;
}

export async function updateMyInGameGamertag(
  gamertag: string,
): Promise<{ ok: boolean; in_game_gamertag: string; gamertag_history?: Array<{ gamertag?: string; replaced_at?: string; replaced_by?: string }> }> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data, error } = await supabase.rpc('update_my_in_game_gamertag', { p_gamertag: gamertag });
  if (error) throw new Error(rpcMessage(error));
  return data;
}

export async function searchStaffPlayers(query: string, limit = 25): Promise<StaffSearchResult[]> {
  const data = await rpcOptional<StaffSearchResult[]>('staff_search_players', { p_query: query, p_limit: limit });
  return Array.isArray(data) ? data : [];
}

export async function fetchStaffPlayerInspector(playerId: string): Promise<PlayerInspectorData | null> {
  return rpcOptional<PlayerInspectorData>('staff_get_player_inspector', { p_player_id: playerId });
}

export interface StaffCreatorCommissionLedgerRow {
  id: string;
  title: string;
  amount: number;
  detail: string;
  created_at: string;
}

/** Tagged Creator 2% Match Commission ledger rows for the live Staff Player Inspector. */
export async function fetchStaffCreatorCommissionLedger(
  playerId: string,
): Promise<StaffCreatorCommissionLedgerRow[]> {
  const data = await rpcOptional<StaffCreatorCommissionLedgerRow[]>('staff_creator_commission_ledger', {
    p_player_id: playerId,
  });
  return Array.isArray(data) ? data : [];
}

export async function issueStaffPlayerDiscipline(
  input: DisciplineActionInput,
): Promise<{ ok: boolean; action: DisciplineAction; account_status: string; discipline: PlayerDisciplineSummary; audit_log_id: number }> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const { data, error } = await supabase.rpc('staff_issue_player_discipline', {
    p_player_id: input.playerId,
    p_action: input.action,
    p_reason: input.reason,
    p_notes: input.notes ?? null,
    p_linked_match_id: input.linkedMatchId ?? null,
    p_linked_tournament_match_id: input.linkedTournamentMatchId ?? null,
    p_linked_case_id: input.linkedCaseId ?? null,
    p_suspend_days: input.suspendDays ?? 7,
  });
  if (error) throw new Error(rpcMessage(error));
  return data as { ok: boolean; action: DisciplineAction; account_status: string; discipline: PlayerDisciplineSummary; audit_log_id: number };
}
