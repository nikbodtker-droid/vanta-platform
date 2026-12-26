/**
 * Part 4 — live Supabase data layer for the Disputes & Anti-Cheat AI console.
 *
 * Reads the AI referee tables (dispute_cases, match_settlements,
 * blind_submissions, ai_evidence_artifacts, anti_cheat_signals,
 * player_dispute_strikes, match_twitch_review) under existing staff RLS
 * (disputes.view), signs AI Evidence Locker objects from Supabase Storage and
 * calls the Part 4 staff RPCs (1-click AI verdict, staff resolve, anti-cheat
 * signal review, false-report strike).
 */
import { supabase } from './supabase';
import type { AntiCheatFlag, AntiCheatFlagType } from '../types';

export type AiSlot = 'player1' | 'player2';

export interface DisputeCaseRow {
  id: string;
  h2h_match_id: string | null;
  tournament_match_id: string | null;
  tournament_id: string | null;
  legacy_dispute_id: string | null;
  game_id: string | null;
  opened_by: string | null;
  player_a: string | null;
  player_b: string | null;
  case_type: string;
  status: 'open' | 'under_review' | 'escalated' | 'resolved' | 'voided';
  priority: string;
  reason: string;
  details: string | null;
  claimed_score_a: number | null;
  claimed_score_b: number | null;
  resolution: string | null;
  resolution_note: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  escalated_at: string | null;
  ai_summary: string | null;
  ai_confidence: number | null;
  /** Part 5 staff case locking (10-minute auto-release lock). */
  claimed_by?: string | null;
  claimed_at?: string | null;
  claim_expires_at?: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface SettlementRow {
  id: string;
  scope_key: string;
  match_type: 'H2H' | 'TOURNAMENT';
  h2h_match_id: string | null;
  tournament_match_id: string | null;
  tournament_id: string | null;
  game_id: string;
  status: string;
  primary_metric: string;
  primary_label: string;
  secondary_label: string | null;
  tie_breaker_kind: 'none' | 'sports' | 'battle_damage';
  player_1_id: string | null;
  player_2_id: string | null;
  player_1_gamertag: string | null;
  player_2_gamertag: string | null;
  twitch_login_1: string | null;
  twitch_login_2: string | null;
  ai_1_primary: number | null;
  ai_2_primary: number | null;
  ai_1_damage: number | null;
  ai_2_damage: number | null;
  ai_confidence: number | null;
  ai_damage_confidence: number | null;
  round_no: number;
  overtime_round: number;
  escrow_locked: boolean;
  winner_slot: AiSlot | null;
  resolution_rule: string | null;
  dispute_case_id: string | null;
  /** Team match columns added by migration 20261225000008 (2v2 / 3v3 / 4v4). */
  team_size?: number | null;
  team_payment_mode?: string | null;
  team_split?: Record<string, unknown> | null;
  team_roster?: TeamRosterRaw | null;
  team_winner_id?: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface TeamRosterMemberRaw {
  user_id?: string | null;
  slot?: number | null;
  role?: string | null;
  username?: string | null;
  gamertag?: string | null;
  twitch_login?: string | null;
}

export interface TeamRosterRaw {
  player1?: TeamRosterMemberRaw[] | null;
  player2?: TeamRosterMemberRaw[] | null;
  teamA?: TeamRosterMemberRaw[] | null;
  teamB?: TeamRosterMemberRaw[] | null;
}

export interface BlindSubmissionRow {
  id: string;
  settlement_id: string;
  round_no: number;
  phase: 'primary' | 'damage';
  player_slot: AiSlot;
  player_id: string | null;
  claim_1: number | null;
  claim_2: number | null;
  claim_damage: number | null;
  submitted_at: string;
}

export interface EvidenceArtifactRow {
  id: string;
  h2h_match_id: string | null;
  tournament_id: string | null;
  tournament_match_id: string | null;
  dispute_case_id: string | null;
  player_slot: AiSlot | null;
  artifact_type: string;
  source: string;
  storage_bucket: string | null;
  storage_path: string | null;
  url: string | null;
  twitch_video_id: string | null;
  twitch_clip_id: string | null;
  video_seconds: number | null;
  mime_type: string | null;
  byte_size: number | null;
  label: string | null;
  metadata: Record<string, unknown>;
  purge_after: string | null;
  purged_at: string | null;
  created_at: string;
}

export interface AntiCheatSignalRow {
  id: string;
  h2h_match_id: string | null;
  tournament_id: string | null;
  tournament_match_id: string | null;
  dispute_case_id: string | null;
  player_id: string | null;
  player_slot: AiSlot | null;
  signal_type: string;
  severity: string;
  status: 'open' | 'confirmed' | 'dismissed' | 'resolved';
  source: string;
  detail: string;
  evidence: Record<string, unknown>;
  twitch_video_id: string | null;
  video_seconds: number | null;
  observed_at: string;
  resolved_by: string | null;
  resolved_at: string | null;
  resolution_note: string | null;
  created_at: string;
}

export interface StrikeRow {
  id: string;
  player_id: string;
  dispute_case_id: string | null;
  h2h_match_id: string | null;
  tournament_id: string | null;
  tournament_match_id: string | null;
  strike_type: string;
  points: number;
  reason: string;
  status: 'active' | 'expired' | 'overturned';
  issued_by: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface TwitchReviewRow {
  id: string;
  p1_twitch_username: string | null;
  p2_twitch_username: string | null;
  p1_vod_url: string | null;
  p2_vod_url: string | null;
  p1_vod_start_timestamp: string | null;
  p2_vod_start_timestamp: string | null;
  p1_vod_end_timestamp: string | null;
  p2_vod_end_timestamp: string | null;
  p1_disconnected_at: string | null;
  p2_disconnected_at: string | null;
  dispute_reason: string | null;
  dispute_status: string | null;
  dispute_id: string | null;
  stream_id?: string | null;
}

export interface EvidenceArtifactView extends EvidenceArtifactRow {
  signed_url: string | null;
  kind: 'png' | 'mp4' | 'clip' | 'other';
  highlight: { left: number; top: number; width: number; height: number } | null;
}

export interface AiSquadMember {
  userId: string | null;
  slot: number;
  role: string;
  username: string;
  gamertag: string;
  twitchLogin: string | null;
}

export interface AiParty {
  id: string | null;
  username: string;
  gamertag: string;
  twitchLogin: string | null;
  vodUrl: string | null;
  vodStart: string | null;
  vodDisconnected: boolean;
  /** Registered team roster for this side (captain first); one captain row for 1v1. */
  squad: AiSquadMember[];
}

export interface AiMessage {
  id: string;
  senderName: string;
  sender: 'player_a' | 'player_b' | 'system' | 'support';
  body: string;
  at: string;
}

export interface AiDisputeItem {
  caseRow: DisputeCaseRow;
  settlement: SettlementRow | null;
  submissions: {
    primary: { player1: BlindSubmissionRow | null; player2: BlindSubmissionRow | null };
    damage: { player1: BlindSubmissionRow | null; player2: BlindSubmissionRow | null };
  };
  artifacts: EvidenceArtifactView[];
  signals: AntiCheatSignalRow[];
  strikes: StrikeRow[];
  review: TwitchReviewRow | null;
  playerA: AiParty;
  playerB: AiParty;
  gameTitle: string;
  gameId: string;
  formatLabel: string;
  entryFee: number | null;
  pot: number | null;
  /** 2/3/4 for team matches, 0 for 1v1. */
  teamSize: number;
  teamPaymentMode: 'captain_covers' | 'split_entry' | null;
  teamPaymentModeLabel: string;
  teamSplit: Record<string, unknown> | null;
  winningTeamId: string | null;
  winningTeamSide: 'A' | 'B' | null;
  winningTeamName: string | null;
  messages: AiMessage[];
  legacyFlagged: string[];
  disputeDeletedVod: boolean;
}

export interface AiConsoleData {
  cases: AiDisputeItem[];
  signals: AntiCheatSignalRow[];
  strikes: StrikeRow[];
  artifacts: EvidenceArtifactView[];
  usernames: Record<string, string>;
  loadedAt: number;
}

export interface QueueEntry {
  id: string;
  type: AntiCheatFlagType | 'false_report' | 'vod_disabled' | 'hud_mismatch' | 'other';
  label: string;
  username: string;
  detail: string;
  sourceLabel: string;
  severity: string;
  url: string | null;
  resolved: boolean;
  statusLabel: string | null;
  createdAt: number;
  realSignalId: string | null;
  localFlagId: string | null;
  caseId: string | null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function strOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s || null;
}

function normalizeTeamSize(...values: unknown[]): number {
  let size = 0;
  for (const value of values) {
    const n = numOrNull(value);
    if (n !== null && n >= 2) size = Math.max(size, Math.min(4, Math.trunc(n)));
    if (typeof value === 'string') {
      const match = value.trim().toLowerCase().match(/^([234])v[234]$/);
      if (match) size = Math.max(size, Number(match[1]));
    }
  }
  return size;
}

function rosterList(raw: unknown, side: AiSlot): unknown[] {
  const obj = record(raw);
  const list = side === 'player1' ? (obj.player1 ?? obj.teamA) : (obj.player2 ?? obj.teamB);
  return Array.isArray(list) ? list : [];
}

function buildSquad(
  rawList: unknown[],
  fallback: { id: string | null; username: string; gamertag: string; twitchLogin: string | null },
  lookup: Record<string, string>,
): AiSquadMember[] {
  const mapped: AiSquadMember[] = rawList.map((item, index) => {
    const m = record(item);
    const uid = strOrNull(m.user_id ?? m.userId ?? m.id);
    const username =
      strOrNull(m.username) ??
      (uid ? lookup[uid] ?? null : null) ??
      (index === 0 ? fallback.username : `Teammate ${index + 1}`);
    return {
      userId: uid,
      slot: numOrNull(m.slot) ?? index + 1,
      role: String(m.role ?? (index === 0 ? 'captain' : 'teammate')),
      username,
      gamertag: strOrNull(m.gamertag) ?? (index === 0 ? fallback.gamertag : username),
      twitchLogin: strOrNull(m.twitch_login ?? m.twitchLogin) ?? (index === 0 ? fallback.twitchLogin : null),
    };
  });
  if (mapped.length > 0) return mapped.sort((a, b) => a.slot - b.slot);
  return [
    {
      userId: fallback.id,
      slot: 1,
      role: 'captain',
      username: fallback.username,
      gamertag: fallback.gamertag,
      twitchLogin: fallback.twitchLogin,
    },
  ];
}

export function errorMessage(err: unknown): string {
  if (!err) return 'Unknown error.';
  if (typeof err === 'string') return err;
  if (typeof err === 'object') {
    const e = err as { message?: unknown; details?: unknown; hint?: unknown; error?: unknown };
    if (typeof e.error === 'string') return e.error;
    if (typeof e.message === 'string') return e.message;
    if (typeof e.details === 'string') return e.details;
  }
  return 'Unexpected error.';
}

export function isMigrationError(message: string): boolean {
  return /relation .* does not exist|schema cache|could not find the table|does not exist/i.test(message);
}

function classifyArtifact(row: EvidenceArtifactRow): EvidenceArtifactView['kind'] {
  const mime = (row.mime_type ?? '').toLowerCase();
  const path = `${row.storage_path ?? ''} ${row.url ?? ''}`.toLowerCase();
  const type = (row.artifact_type ?? '').toLowerCase();
  if (row.twitch_clip_id) return 'clip';
  if (mime.includes('mp4') || path.includes('.mp4') || type === 'clip') return 'mp4';
  if (mime.includes('png') || path.includes('.png') || type === 'screenshot' || type === 'ocr_crop' || type === 'hud_capture' || type === 'frame') {
    return 'png';
  }
  if (mime.startsWith('video/') || mime.startsWith('image/')) return mime.startsWith('video/') ? 'mp4' : 'png';
  return 'other';
}

function highlightFromMetadata(meta: Record<string, unknown>): EvidenceArtifactView['highlight'] {
  const candidates = ['highlight_box', 'gamertag_box', 'row_box', 'row_bbox', 'bbox', 'highlight'];
  for (const key of candidates) {
    const raw = record(meta[key]);
    if (!raw || Object.keys(raw).length === 0) continue;
    const isPct = 'x_pct' in raw || 'w_pct' in raw;
    const x = isPct ? numOrNull(raw.x_pct) : numOrNull(raw.x);
    const y = isPct ? numOrNull(raw.y_pct) : numOrNull(raw.y);
    const w = isPct ? numOrNull(raw.w_pct) : numOrNull(raw.w);
    const h = isPct ? numOrNull(raw.h_pct) : numOrNull(raw.h);
    if (x === null || y === null || w === null || h === null) continue;
    if (isPct) {
      if (x >= 0 && x <= 100 && y >= 0 && y <= 100 && w > 0 && h > 0) {
        return { left: x, top: y, width: w, height: h };
      }
    } else if (x >= 0 && x <= 1 && y >= 0 && y <= 1 && w > 0 && h > 0) {
      return { left: x * 100, top: y * 100, width: w * 100, height: h * 100 };
    }
  }
  return null;
}

const signedUrlCache = new Map<string, { url: string; expiresAt: number }>();

function stableNumber(value: unknown, fallback = 54): number {
  const n = numOrNull(value);
  return n === null ? fallback : n;
}

async function signArtifact(row: EvidenceArtifactRow): Promise<EvidenceArtifactView> {
  const kind = classifyArtifact(row);
  const bucket = row.storage_bucket || 'vision-evidence';
  let signedUrl: string | null = null;
  if (supabase && row.storage_path && !row.purged_at) {
    const cacheKey = `${bucket}:${row.storage_path}`;
    const cached = signedUrlCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 120_000) {
      signedUrl = cached.url;
    } else {
      try {
        const res = await supabase.storage.from(bucket).createSignedUrl(row.storage_path, 3600);
        if (!res.error && res.data?.signedUrl) {
          signedUrl = res.data.signedUrl;
          // Reuse signed URLs across the 12 s polls; refresh five minutes before expiry.
          signedUrlCache.set(cacheKey, { url: signedUrl, expiresAt: Date.now() + 55 * 60 * 1000 });
        }
      } catch {
        signedUrl = null;
      }
    }
  }
  if (!signedUrl) signedUrl = row.url;
  const meta = record(row.metadata);
  const highlight = kind === 'png' ? highlightFromMetadata(meta) : null;
  const fallback = kind === 'png' && meta.gamertag_row_pct !== undefined
    ? { left: 4, top: stableNumber(meta.gamertag_row_pct, 54), width: 92, height: 13 }
    : null;
  return {
    ...row,
    metadata: meta,
    signed_url: signedUrl,
    kind,
    highlight: highlight ?? fallback,
  };
}

interface OptionalResult<T> {
  data: T;
  errorMessage: string | null;
}

async function optionalSelect<T>(run: () => PromiseLike<{ data: T | null; error: unknown }>, fallback: T): Promise<OptionalResult<T>> {
  try {
    const res = await run();
    if (res.error) return { data: fallback, errorMessage: errorMessage(res.error) };
    return { data: (res.data ?? fallback) as T, errorMessage: null };
  } catch (err) {
    return { data: fallback, errorMessage: errorMessage(err) };
  }
}

const REQUIRED_TABLES = ['dispute_cases', 'match_settlements', 'blind_submissions'];

export async function fetchAiDisputeConsoleData(): Promise<AiConsoleData> {
  if (!supabase) throw new Error('Supabase is not configured. Add VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY.');
  const sb = supabase;

  for (const table of REQUIRED_TABLES) {
    const probe = await sb.from(table).select('id').limit(1);
    if (probe.error) {
      const message = errorMessage(probe.error);
      throw new Error(
        isMigrationError(message)
          ? `AI referee tables are missing (${table}). Apply migrations 20261225000001–20261225000006. ${message}`
          : message,
      );
    }
  }

  const [casesRes, settlementsRes] = await Promise.all([
    sb.from('dispute_cases').select('*').order('created_at', { ascending: false }).limit(120),
    sb.from('match_settlements').select('*').order('created_at', { ascending: false }).limit(250),
  ]);
  if (casesRes.error) throw new Error(errorMessage(casesRes.error));
  if (settlementsRes.error) throw new Error(errorMessage(settlementsRes.error));
  const casesRaw = (casesRes.data ?? []) as unknown as DisputeCaseRow[];
  const settlements = (settlementsRes.data ?? []) as unknown as SettlementRow[];

  const [signalsOpt, strikesOpt, reviewOpt, artifactsOpt] = await Promise.all([
    optionalSelect<AntiCheatSignalRow[]>(
      () => sb.from('anti_cheat_signals').select('*').order('created_at', { ascending: false }).limit(250) as unknown as PromiseLike<{ data: AntiCheatSignalRow[] | null; error: unknown }>,
      [],
    ),
    optionalSelect<StrikeRow[]>(
      () => sb.from('player_dispute_strikes').select('*').order('created_at', { ascending: false }).limit(250) as unknown as PromiseLike<{ data: StrikeRow[] | null; error: unknown }>,
      [],
    ),
    optionalSelect<TwitchReviewRow[]>(
      () => sb.from('match_twitch_review').select('*').limit(300) as unknown as PromiseLike<{ data: TwitchReviewRow[] | null; error: unknown }>,
      [],
    ),
    optionalSelect<EvidenceArtifactRow[]>(
      () => sb.from('ai_evidence_artifacts').select('*').order('created_at', { ascending: false }).limit(400) as unknown as PromiseLike<{ data: EvidenceArtifactRow[] | null; error: unknown }>,
      [],
    ),
  ]);

  const signals = signalsOpt.data;
  const strikes = strikesOpt.data;
  const reviewRows = reviewOpt.data;
  const artifactViews = await Promise.all(artifactsOpt.data.map((row) => signArtifact(row)));

  const profileIds = new Set<string>();
  casesRaw.forEach((c) => {
    if (c.player_a) profileIds.add(c.player_a);
    if (c.player_b) profileIds.add(c.player_b);
    if (c.claimed_by) profileIds.add(c.claimed_by);
  });
  settlements.forEach((s) => {
    if (s.player_1_id) profileIds.add(s.player_1_id);
    if (s.player_2_id) profileIds.add(s.player_2_id);
  });
  const tournamentIds = Array.from(new Set(casesRaw.map((c) => c.tournament_id).filter((v): v is string => Boolean(v))));
  const h2hIds = Array.from(new Set(casesRaw.map((c) => c.h2h_match_id).filter((v): v is string => Boolean(v))));
  const legacyIds = Array.from(new Set(casesRaw.map((c) => c.legacy_dispute_id).filter((v): v is string => Boolean(v))));
  const settlementIds = settlements.map((s) => s.id);

  const [profilesOpt, tournamentsOpt, matchesOpt, legacyOpt, submissionsOpt] = await Promise.all([
    profileIds.size
      ? optionalSelect<Array<{ id: string; username: string | null; display_name?: string | null }>>(
          () => sb.from('profiles').select('id, username, display_name').in('id', Array.from(profileIds)) as unknown as PromiseLike<{ data: Array<{ id: string; username: string | null; display_name?: string | null }> | null; error: unknown }>,
          [],
        )
      : Promise.resolve({ data: [], errorMessage: null }),
    tournamentIds.length
      ? optionalSelect<Array<{ id: string; title: string | null; game_id: string | null; entry_fee: number | null }>>(
          () => sb.from('tournaments').select('id, title, game_id, entry_fee').in('id', tournamentIds) as unknown as PromiseLike<{ data: Array<{ id: string; title: string | null; game_id: string | null; entry_fee: number | null }> | null; error: unknown }>,
          [],
        )
      : Promise.resolve({ data: [], errorMessage: null }),
    h2hIds.length
      ? optionalSelect<Array<Record<string, unknown>>>(
          () => sb.from('matches').select('*').in('id', h2hIds) as unknown as PromiseLike<{ data: Array<Record<string, unknown>> | null; error: unknown }>,
          [],
        )
      : Promise.resolve({ data: [], errorMessage: null }),
    legacyIds.length
      ? optionalSelect<Array<Record<string, unknown>>>(
          () => sb.from('disputes').select('*').in('id', legacyIds) as unknown as PromiseLike<{ data: Array<Record<string, unknown>> | null; error: unknown }>,
          [],
        )
      : Promise.resolve({ data: [], errorMessage: null }),
    settlementIds.length
      ? optionalSelect<BlindSubmissionRow[]>(
          () => sb.from('blind_submissions').select('*').in('settlement_id', settlementIds) as unknown as PromiseLike<{ data: BlindSubmissionRow[] | null; error: unknown }>,
          [],
        )
      : Promise.resolve({ data: [], errorMessage: null }),
  ]);

  const usernameById: Record<string, string> = {};
  (profilesOpt.data ?? []).forEach((p) => {
    usernameById[p.id] = p.username || p.display_name || 'player';
  });
  const usernames: Record<string, string> = { ...usernameById };
  const tournamentById = new Map((tournamentsOpt.data ?? []).map((t) => [t.id, t]));
  const matchById = new Map((matchesOpt.data ?? []).map((m) => [String(m.id), m]));
  const legacyById = new Map((legacyOpt.data ?? []).map((d) => [String(d.id), d]));
  const submissions = submissionsOpt.data ?? [];
  const settlementById = new Map(settlements.map((s) => [s.id, s]));

  const cases: AiDisputeItem[] = casesRaw.map((caseRow) => {
    const meta = record(caseRow.metadata);
    const metaSettlementId = strOrNull(meta.settlement_id);
    const settlement =
      (metaSettlementId ? settlementById.get(metaSettlementId) : null) ??
      settlements.find((s) =>
        caseRow.h2h_match_id
          ? s.h2h_match_id === caseRow.h2h_match_id
          : s.tournament_id === caseRow.tournament_id && s.tournament_match_id === caseRow.tournament_match_id,
      ) ??
      null;
    const caseSubs = settlement ? submissions.filter((b) => b.settlement_id === settlement.id) : [];
    const rounds = Array.from(new Set(caseSubs.map((b) => b.round_no))).sort((a, b) => b - a);
    const targetRound = settlement && rounds.includes(settlement.round_no) ? settlement.round_no : rounds[0];
    const pick = (phase: 'primary' | 'damage', slot: AiSlot): BlindSubmissionRow | null => {
      if (targetRound === undefined) return null;
      const rows = caseSubs.filter((b) => b.round_no === targetRound && b.phase === phase && b.player_slot === slot);
      return rows.sort((a, b) => String(b.submitted_at).localeCompare(String(a.submitted_at)))[0] ?? null;
    };
    const sameScope = (row: { h2h_match_id?: string | null; tournament_id?: string | null; tournament_match_id?: string | null }) =>
      caseRow.h2h_match_id
        ? row.h2h_match_id === caseRow.h2h_match_id
        : row.tournament_id === caseRow.tournament_id && row.tournament_match_id === caseRow.tournament_match_id;

    const artifacts = artifactViews.filter((a) => a.dispute_case_id === caseRow.id || sameScope(a));
    const linkedSignals = signals.filter((s) => s.dispute_case_id === caseRow.id || sameScope(s));
    const linkedStrikes = strikes.filter((st) => st.dispute_case_id === caseRow.id || sameScope(st));
    const review = caseRow.h2h_match_id
      ? reviewRows.find((r) => {
          if (caseRow.legacy_dispute_id && r.dispute_id === caseRow.legacy_dispute_id) return true;
          const raw = r as unknown as Record<string, unknown>;
          return raw.h2h_match_id === caseRow.h2h_match_id || raw.match_id === caseRow.h2h_match_id || r.id === caseRow.h2h_match_id;
        }) ?? null
      : null;
    const vodArtifactFor = (slot: AiSlot): string | null => {
      const found = artifacts.find(
        (a) => a.player_slot === slot && typeof a.url === 'string' && /twitch\.tv\/videos\/\d+/i.test(a.url),
      );
      return found?.url ?? null;
    };
    const matchRow = caseRow.h2h_match_id ? matchById.get(caseRow.h2h_match_id) : undefined;
    const legacyRow = caseRow.legacy_dispute_id ? legacyById.get(caseRow.legacy_dispute_id) : undefined;
    const legacyMeta = record(legacyRow);
    const legacyMessages = Array.isArray(legacyMeta.messages) ? legacyMeta.messages : [];

    const playerAId = caseRow.player_a ?? settlement?.player_1_id ?? null;
    const playerBId = caseRow.player_b ?? settlement?.player_2_id ?? null;
    const nameFor = (id: string | null, fallback: string) => (id ? usernameById[id] ?? fallback : fallback);
    const matchMeta = record(matchRow?.rules_json);
    const settlementMeta = record(settlement?.metadata);
    const teamSize = normalizeTeamSize(
      settlement?.team_size,
      matchRow?.team_size,
      settlementMeta.team_size,
      matchMeta.team_size,
      matchRow?.format,
    );
    const rawRoster =
      (Object.keys(record(settlement?.team_roster)).length > 0 ? settlement?.team_roster : null) ??
      (Object.keys(record(matchRow?.team_roster)).length > 0 ? matchRow?.team_roster : null) ??
      (Object.keys(record(settlementMeta.team_roster)).length > 0 ? settlementMeta.team_roster : null) ??
      (Object.keys(record(matchMeta.team_roster)).length > 0 ? matchMeta.team_roster : null) ??
      null;
    const rawPaymentMode =
      settlement?.team_payment_mode ??
      matchRow?.team_payment_mode ??
      settlementMeta.team_payment_mode ??
      matchMeta.team_payment_mode ??
      matchMeta.payment_mode ??
      null;
    const teamPaymentMode: AiDisputeItem['teamPaymentMode'] = teamSize >= 2
      ? rawPaymentMode === 'split_entry' ? 'split_entry' : 'captain_covers'
      : null;
    const teamPaymentModeLabel = teamPaymentMode === 'split_entry'
      ? 'Mode B · Equal Split / Individual Buy-In'
      : teamPaymentMode === 'captain_covers'
        ? 'Mode A · Captain-Pay + Custom Percentage Split'
        : '';
    const rawSplit = settlement?.team_split ?? matchRow?.team_split ?? settlementMeta.team_split ?? matchMeta.team_split ?? null;
    const splitRecord = record(rawSplit);
    const teamSplit = Object.keys(splitRecord).length > 0 ? splitRecord : null;

    const playerAFallback = {
      id: playerAId,
      username: nameFor(playerAId, 'Player A'),
      gamertag: settlement?.player_1_gamertag || nameFor(playerAId, 'Player A'),
      twitchLogin: settlement?.twitch_login_1 || review?.p1_twitch_username || null,
    };
    const playerBFallback = {
      id: playerBId,
      username: nameFor(playerBId, 'Player B'),
      gamertag: settlement?.player_2_gamertag || nameFor(playerBId, 'Player B'),
      twitchLogin: settlement?.twitch_login_2 || review?.p2_twitch_username || null,
    };
    const playerA: AiParty = {
      ...playerAFallback,
      vodUrl: review?.p1_vod_url || vodArtifactFor('player1'),
      vodStart: review?.p1_vod_start_timestamp || null,
      vodDisconnected: Boolean(review?.p1_disconnected_at),
      squad: buildSquad(rosterList(rawRoster, 'player1'), playerAFallback, usernameById),
    };
    const playerB: AiParty = {
      ...playerBFallback,
      vodUrl: review?.p2_vod_url || vodArtifactFor('player2'),
      vodStart: review?.p2_vod_start_timestamp || null,
      vodDisconnected: Boolean(review?.p2_disconnected_at),
      squad: buildSquad(rosterList(rawRoster, 'player2'), playerBFallback, usernameById),
    };
    if (playerAId && !usernames[playerAId]) usernames[playerAId] = playerA.username;
    if (playerBId && !usernames[playerBId]) usernames[playerBId] = playerB.username;
    for (const member of [...playerA.squad, ...playerB.squad]) {
      if (member.userId && !usernames[member.userId]) usernames[member.userId] = member.username;
    }

    const gameId = caseRow.game_id || settlement?.game_id || (typeof matchRow?.game_id === 'string' ? matchRow.game_id : '') || '';
    const tournament = caseRow.tournament_id ? tournamentById.get(caseRow.tournament_id) : undefined;
    const entryFee = numOrNull(matchRow?.entry_fee) ?? numOrNull(tournament?.entry_fee) ?? numOrNull(meta.entry_fee);
    const teamSlots = teamSize >= 2 ? teamSize : 1;
    const pot =
      numOrNull(settlement?.metadata?.prize_pool) ??
      numOrNull(matchRow?.prize_pool) ??
      numOrNull(legacyMeta.pot) ??
      numOrNull(settlementMeta.pot) ??
      (entryFee !== null ? Math.round(entryFee * teamSlots * 2 * 100) / 100 : null);
    const baseFormatLabel = settlement?.match_type === 'TOURNAMENT' || caseRow.tournament_match_id
      ? `BRACKET TOURNAMENT${caseRow.tournament_match_id ? ` · ${caseRow.tournament_match_id}` : ''}`
      : 'H2H MATCHUP';
    const formatLabel = teamSize >= 2 ? `${teamSize}v${teamSize} TEAM · ${baseFormatLabel}` : baseFormatLabel;
    const rawWinningTeamId = strOrNull(settlement?.team_winner_id);
    const winningTeamSide: AiDisputeItem['winningTeamSide'] = rawWinningTeamId
      ? rawWinningTeamId === playerAId ? 'A' : rawWinningTeamId === playerBId ? 'B' : null
      : teamSize >= 2 && settlement?.winner_slot
        ? settlement.winner_slot === 'player1' ? 'A' : 'B'
        : null;
    const winningTeamId = rawWinningTeamId ?? (winningTeamSide === 'A' ? playerAId : winningTeamSide === 'B' ? playerBId : null);
    const winningTeamName = winningTeamSide === 'A' ? playerA.username : winningTeamSide === 'B' ? playerB.username : null;

    const messages: AiMessage[] = legacyMessages
      .map((raw, index) => {
        const m = record(raw);
        const senderRaw = String(m.sender ?? 'system');
        const sender: AiMessage['sender'] =
          senderRaw === 'player_a' || senderRaw === 'player_b' || senderRaw === 'support' ? senderRaw : 'system';
        return {
          id: String(m.id ?? `legacy-${index}`),
          senderName: String(m.senderName ?? m.sender_name ?? (sender === 'system' ? 'System' : nameFor(sender === 'player_a' ? playerAId : playerBId, 'Player'))),
          sender,
          body: String(m.body ?? m.text ?? ''),
          at: String(m.at ?? m.created_at ?? caseRow.created_at),
        };
      })
      .reverse();
    const systemMessages: AiMessage[] = [
      {
        id: `sys-open-${caseRow.id}`,
        senderName: 'AI Referee',
        sender: 'system',
        body: `Case opened: ${caseRow.reason}`,
        at: caseRow.created_at,
      },
    ];
    if (settlement) {
      systemMessages.push({
        id: `sys-ai-${caseRow.id}`,
        senderName: 'AI Vision Referee',
        sender: 'system',
        body: `AI OCR reading: ${playerA.username} ${settlement.ai_1_primary ?? '—'} – ${settlement.ai_2_primary ?? '—'} ${playerB.username} · confidence ${settlement.ai_confidence !== null ? `${Math.round(Number(settlement.ai_confidence) * 100)}%` : '—'} · settlement ${settlement.status}.`,
        at: settlement.created_at,
      });
    }
    const flagged: string[] = Array.isArray(legacyMeta.flagged_signals)
      ? (legacyMeta.flagged_signals as unknown[]).map((v) => String(v))
      : [];
    const deletedVod = linkedSignals.some(
      (s) => s.signal_type === 'vod_disabled' || /deleted|404/.test(`${s.signal_type} ${s.detail}`.toLowerCase()),
    ) || artifacts.some((a) => /deleted|404/.test(`${a.label ?? ''} ${a.metadata?.status ?? ''} ${a.metadata?.error ?? ''}`.toLowerCase()));

    return {
      caseRow,
      settlement,
      submissions: {
        primary: { player1: pick('primary', 'player1'), player2: pick('primary', 'player2') },
        damage: { player1: pick('damage', 'player1'), player2: pick('damage', 'player2') },
      },
      artifacts,
      signals: linkedSignals,
      strikes: linkedStrikes,
      review,
      playerA,
      playerB,
      gameTitle: gameId || 'Unknown game',
      gameId,
      formatLabel,
      entryFee,
      pot,
      teamSize,
      teamPaymentMode,
      teamPaymentModeLabel,
      teamSplit,
      winningTeamId,
      winningTeamSide,
      winningTeamName,
      messages: [...messages, ...systemMessages].sort((a, b) => String(a.at).localeCompare(String(b.at))),
      legacyFlagged: flagged,
      disputeDeletedVod: deletedVod,
    };
  });

  return { cases, signals, strikes, artifacts: artifactViews, usernames, loadedAt: Date.now() };
}

/* ------------------------------------------------------------------ */
/* Verdict preview (mirrors staff_apply_ai_verdict rules)              */
/* ------------------------------------------------------------------ */

export interface AiVerdictPreview {
  available: boolean;
  winnerSlot: AiSlot | null;
  winnerLabel: string;
  liarSlot: AiSlot | null;
  liarLabel: string | null;
  rule: 'AI_VERDICT' | 'AI_VERDICT_DAMAGE' | null;
  primaryAiMatchesP1: boolean | null;
  primaryAiMatchesP2: boolean | null;
  p1AgreesWithAi: boolean;
  p2AgreesWithAi: boolean;
  reason: string;
  headline: string;
  detail: string;
}

export function previewAiVerdict(item: AiDisputeItem): AiVerdictPreview {
  const s = item.settlement;
  const p1 = item.submissions.primary.player1;
  const p2 = item.submissions.primary.player2;
  const d1 = item.submissions.damage.player1;
  const d2 = item.submissions.damage.player2;
  const nameA = item.playerA.username;
  const nameB = item.playerB.username;
  const base: AiVerdictPreview = {
    available: false,
    winnerSlot: null,
    winnerLabel: '—',
    liarSlot: null,
    liarLabel: null,
    rule: null,
    primaryAiMatchesP1: null,
    primaryAiMatchesP2: null,
    p1AgreesWithAi: false,
    p2AgreesWithAi: false,
    reason: '',
    headline: 'AI verdict unavailable',
    detail: '',
  };
  if (!s) {
    return { ...base, reason: 'This case has no linked match settlement yet. Use the manual resolution buttons or wait for the AI Vision Worker to open a settlement.' };
  }
  if (s.status !== 'DISPUTED') {
    return { ...base, reason: `Settlement ${s.status} is not DISPUTED. The 1-click verdict is available only while the case is open for review.` };
  }
  const ai1 = numOrNull(s.ai_1_primary);
  const ai2 = numOrNull(s.ai_2_primary);
  const conf = numOrNull(s.ai_confidence) ?? 0;
  const dai1 = numOrNull(s.ai_1_damage);
  const dai2 = numOrNull(s.ai_2_damage);
  const dconf = numOrNull(s.ai_damage_confidence) ?? conf;
  const p1MatchesAi = ai1 !== null && ai2 !== null && p1?.claim_1 === ai1 && p1?.claim_2 === ai2;
  const p2MatchesAi = ai1 !== null && ai2 !== null && p2?.claim_1 === ai1 && p2?.claim_2 === ai2;

  let winner: AiSlot | null = null;
  let liar: AiSlot | null = null;
  let tied = false;
  let damageTie = false;
  const pct = Math.round(conf * 100);

  if (p1 && p2) {
    if (p1.claim_1 === p2.claim_1 && p1.claim_2 === p2.claim_2) {
      if (p1.claim_1 === p1.claim_2) {
        tied = true;
      } else {
        winner = (p1.claim_1 ?? 0) > (p1.claim_2 ?? 0) ? 'player1' : 'player2';
        if (conf >= 0.92 && ai1 !== null && ai2 !== null && (ai1 !== p1.claim_1 || ai2 !== p1.claim_2) && ai1 !== ai2) {
          winner = ai1 > ai2 ? 'player1' : 'player2';
          liar = winner === 'player1' ? 'player2' : 'player1';
        }
      }
    } else {
      if (conf < 0.92 || ai1 === null || ai2 === null || ai1 === ai2) {
        return {
          ...base,
          primaryAiMatchesP1: p1MatchesAi,
          primaryAiMatchesP2: p2MatchesAi,
          p1AgreesWithAi: p1MatchesAi,
          p2AgreesWithAi: p2MatchesAi,
          reason: conf < 0.92
            ? `Players disagree and AI confidence is ${pct}% (below the 92% 2-of-3 threshold). Rule manually.`
            : 'Players disagree and the AI reading is tied. Rule manually.',
        };
      }
      winner = ai1 > ai2 ? 'player1' : 'player2';
      if (winner === 'player1') {
        if (!p2MatchesAi) liar = 'player2';
      } else if (!p1MatchesAi) {
        liar = 'player1';
      }
    }
  } else if (p1 || p2) {
    if (conf < 0.92 || ai1 === null || ai2 === null || ai1 === ai2) {
      return { ...base, primaryAiMatchesP1: p1MatchesAi, primaryAiMatchesP2: p2MatchesAi, p1AgreesWithAi: p1MatchesAi, p2AgreesWithAi: p2MatchesAi, reason: 'Only one submission with low or tied AI confidence. Rule manually.' };
    }
    winner = ai1 > ai2 ? 'player1' : 'player2';
    if (p1 && (p1.claim_1 ?? 0) > (p1.claim_2 ?? 0) && winner === 'player2') liar = 'player1';
    if (p2 && (p2.claim_2 ?? 0) > (p2.claim_1 ?? 0) && winner === 'player1') liar = 'player2';
  } else {
    if (conf < 0.95 || ai1 === null || ai2 === null || ai1 === ai2) {
      return { ...base, reason: 'No player submissions and AI confidence is below 95% (or tied). Rule manually.' };
    }
    winner = ai1 > ai2 ? 'player1' : 'player2';
  }

  if (tied) {
    if (s.tie_breaker_kind === 'sports') {
      return { ...base, primaryAiMatchesP1: p1MatchesAi, primaryAiMatchesP2: p2MatchesAi, p1AgreesWithAi: p1MatchesAi, p2AgreesWithAi: p2MatchesAi, reason: 'Tied primary score in a sports game routes to OVERTIME_REPLAY. No winner can be applied.' };
    }
    if (s.tie_breaker_kind !== 'battle_damage' || dconf < 0.92 || dai1 === null || dai2 === null || dai1 === dai2) {
      return { ...base, primaryAiMatchesP1: p1MatchesAi, primaryAiMatchesP2: p2MatchesAi, p1AgreesWithAi: p1MatchesAi, p2AgreesWithAi: p2MatchesAi, reason: 'Tied primary score and the damage tie-breaker AI reading is missing, tied or below 92%. Rule manually.' };
    }
    winner = dai1 > dai2 ? 'player1' : 'player2';
    liar = null;
    damageTie = true;
    if (d1 && d2) {
      if (winner === 'player1' && d2.claim_damage !== dai2) liar = 'player2';
      else if (winner === 'player2' && d1.claim_damage !== dai1) liar = 'player1';
    } else if (d1 && winner === 'player2' && d1.claim_damage !== dai1) liar = 'player1';
    else if (d2 && winner === 'player1' && d2.claim_damage !== dai2) liar = 'player2';
  }

  if (!winner) return { ...base, reason: 'No deterministic winner. Rule manually.' };
  const rawWinnerName = winner === 'player1' ? nameA : nameB;
  const winnerName = item.teamSize >= 2 ? `Team ${winner === 'player1' ? 'A' : 'B'} (${rawWinnerName})` : rawWinnerName;
  const liarName = liar === 'player1' ? nameA : liar === 'player2' ? nameB : null;
  const line = damageTie
    ? `Damage tie-breaker: ${nameA} ${dai1 ?? '—'} vs ${nameB} ${dai2 ?? '—'} (${Math.round(dconf * 100)}% conf.)`
    : `AI OCR reading: ${nameA} ${ai1 ?? '—'} – ${ai2 ?? '—'} ${nameB} (${pct}% conf.)`;
  const teamNote = item.teamSize >= 2
    ? ` Winning Team ID (${rawWinnerName}) is passed to the team payout split: ${item.teamPaymentModeLabel || 'team payout mode'}.`
    : '';
  return {
    available: true,
    winnerSlot: winner,
    winnerLabel: winnerName,
    liarSlot: liar,
    liarLabel: liarName,
    rule: damageTie ? 'AI_VERDICT_DAMAGE' : 'AI_VERDICT',
    primaryAiMatchesP1: p1MatchesAi,
    primaryAiMatchesP2: p2MatchesAi,
    p1AgreesWithAi: p1MatchesAi,
    p2AgreesWithAi: p2MatchesAi,
    reason: 'Ready to apply',
    headline: `${winnerName} wins${liarName ? ` · false-report strike to ${liarName}` : ' · no strike'}`,
    detail: `${line}.${teamNote} The win is awarded, escrow settles or the bracket advances, the case closes and an audit entry is written.`,
  };
}

/* ------------------------------------------------------------------ */
/* Queue mapping                                                        */
/* ------------------------------------------------------------------ */

export const SIGNAL_LABELS: Record<string, string> = {
  stream_offline: 'Twitch stream.offline',
  stream_interrupted: 'Twitch stream.offline',
  vod_disabled: 'Deleted VOD (404)',
  clips_disabled: 'Clips disabled',
  low_bitrate: 'Low bitrate',
  low_resolution: 'Low resolution',
  wrong_fps: 'Wrong FPS',
  hud_blocked: 'HUD blocked',
  gamertag_mismatch: 'Gamertag mismatch',
  hud_mismatch: 'HUD mismatch',
  pre_recorded_feed: 'Pre-recorded feed',
  no_frame_heartbeat: 'No frame heartbeat',
  audio_blocked: 'Audio blocked',
  viewer_brigading: 'Viewer brigading',
  account_sharing: 'Account sharing',
  impossible_score: 'Impossible score',
  score_mismatch: 'Score mismatch',
  other: 'Other signal',
};

export function signalLabel(signal: AntiCheatSignalRow): string {
  const text = `${signal.signal_type} ${signal.detail}`.toLowerCase();
  if (/deleted|404|gone/.test(text) && /vod|video/.test(text)) return 'Deleted VOD (404)';
  return SIGNAL_LABELS[signal.signal_type] ?? signal.signal_type.replace(/_/g, ' ');
}

export function queueTypeForSignal(signal: AntiCheatSignalRow): QueueEntry['type'] {
  const text = `${signal.signal_type} ${signal.detail}`.toLowerCase();
  if (/deleted|404|gone/.test(text) && /vod|video/.test(text)) return 'deleted_vod';
  if (signal.signal_type === 'stream_offline' || signal.signal_type === 'stream_interrupted' || signal.signal_type === 'no_frame_heartbeat') return 'stream_offline';
  if (signal.signal_type === 'hud_blocked' || signal.signal_type === 'hud_mismatch' || signal.signal_type === 'score_mismatch' || signal.signal_type === 'impossible_score' || signal.signal_type === 'gamertag_mismatch') return 'hud_mismatch';
  return 'other';
}

export function sourceLabel(source: string): string {
  if (source === 'twitch_helix') return 'Twitch Helix API';
  if (source === 'gatekeeper') return 'Gatekeeper';
  if (source === 'hud_ocr') return 'HUD OCR';
  if (source === 'staff_report' || source === 'staff') return 'Staff report';
  if (source === 'ffprobe') return 'FFprobe';
  if (source === 'streamlink') return 'Streamlink';
  if (source === 'system') return 'System';
  if (source === 'ai_referee') return 'AI Referee';
  return source || 'System';
}

export function buildAntiCheatQueue(data: AiConsoleData, localFlags: AntiCheatFlag[]): QueueEntry[] {
  const entries: QueueEntry[] = [];
  for (const s of data.signals) {
    entries.push({
      id: `sig:${s.id}`,
      type: queueTypeForSignal(s),
      label: signalLabel(s),
      username: (s.player_id && data.usernames[s.player_id]) || s.player_slot || 'Unknown player',
      detail: s.detail,
      sourceLabel: sourceLabel(s.source),
      severity: s.severity,
      url: null,
      resolved: s.status !== 'open',
      statusLabel: s.status === 'open' ? null : s.status.toUpperCase(),
      createdAt: Date.parse(s.created_at) || Date.now(),
      realSignalId: s.id,
      localFlagId: null,
      caseId: s.dispute_case_id,
    });
  }
  for (const st of data.strikes) {
    if (st.strike_type !== 'false_report') continue;
    entries.push({
      id: `strike:${st.id}`,
      type: 'false_report',
      label: 'False-report strike',
      username: data.usernames[st.player_id] || 'Player',
      detail: st.reason,
      sourceLabel: 'Staff verdict',
      severity: 'high',
      url: null,
      resolved: st.status !== 'active',
      statusLabel: st.status === 'active' ? null : st.status.toUpperCase(),
      createdAt: Date.parse(st.created_at) || Date.now(),
      realSignalId: null,
      localFlagId: null,
      caseId: st.dispute_case_id,
    });
  }
  for (const a of data.artifacts) {
    if (!a.twitch_clip_id) continue;
    const clipRef = a.twitch_clip_id;
    entries.push({
      id: `clip:${a.id}`,
      type: 'clip_created',
      label: 'POST /helix/clips',
      username: (a.player_slot && a.player_slot === 'player1' ? 'Player 1' : a.player_slot === 'player2' ? 'Player 2' : 'Match') + ' clip',
      detail: `${a.label || 'Twitch clip created'} · clip ${clipRef}${a.video_seconds ? ` · ${Math.round(Number(a.video_seconds))}s` : ''}`,
      sourceLabel: 'Twitch Helix API',
      severity: 'info',
      url: a.url || (clipRef ? `https://clips.twitch.tv/${clipRef}` : null),
      resolved: true,
      statusLabel: 'LOGGED',
      createdAt: Date.parse(a.created_at) || Date.now(),
      realSignalId: null,
      localFlagId: null,
      caseId: a.dispute_case_id,
    });
  }
  for (const flag of localFlags) {
    entries.push({
      id: `local:${flag.id}`,
      type: flag.type,
      label: flag.type === 'duplicate_device' ? 'Duplicate device' : flag.type === 'new_account' ? 'New-account warning' : flag.type.replace(/_/g, ' '),
      username: flag.username,
      detail: flag.detail,
      sourceLabel: flag.source === 'twitch_eventsub' ? 'Twitch EventSub' : flag.source === 'helix_api' ? 'Twitch Helix API' : 'Local demo signal',
      severity: flag.type === 'duplicate_device' || flag.type === 'stream_offline' || flag.type === 'deleted_vod' || flag.type === 'clip_missing' ? 'high' : 'medium',
      url: flag.url ?? null,
      resolved: flag.resolved,
      statusLabel: flag.resolved ? 'RESOLVED' : null,
      createdAt: flag.createdAt,
      realSignalId: null,
      localFlagId: flag.id,
      caseId: flag.disputeId ?? null,
    });
  }
  return entries.sort((a, b) => Number(a.resolved) - Number(b.resolved) || b.createdAt - a.createdAt);
}

/* ------------------------------------------------------------------ */
/* Staff RPCs                                                           */
/* ------------------------------------------------------------------ */

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const res = await supabase.rpc(name, args);
  if (res.error) throw new Error(errorMessage(res.error));
  return res.data as T;
}

export interface ApplyVerdictResult {
  settlement_id: string;
  status: string;
  winner_slot: AiSlot;
  winner_username?: string | null;
  resolution_rule: string;
  ai_verdict_rule?: string;
  liar_slot: AiSlot | null;
  liar_username?: string | null;
  strike_issued: boolean;
  audit_log_id: number | null;
  dispute_case_id: string | null;
}

export function applyAiVerdict(settlementId: string, reason: string): Promise<ApplyVerdictResult> {
  return rpc<ApplyVerdictResult>('staff_apply_ai_verdict', { p_settlement_id: settlementId, p_reason: reason });
}

export function staffResolveSettlement(settlementId: string, winnerSlot: AiSlot, reason: string): Promise<Record<string, unknown>> {
  return rpc<Record<string, unknown>>('staff_resolve_blind_settlement', { p_settlement_id: settlementId, p_winner_slot: winnerSlot, p_reason: reason });
}

export function staffResolveHostStallCase(caseId: string, winnerSlot: AiSlot, reason: string): Promise<Record<string, unknown>> {
  return rpc<Record<string, unknown>>('staff_resolve_host_stall_case', { p_case_id: caseId, p_winner_slot: winnerSlot, p_reason: reason });
}

export function staffReviewSignal(signalId: string, status: 'confirmed' | 'dismissed' | 'resolved', note: string): Promise<Record<string, unknown>> {
  return rpc<Record<string, unknown>>('staff_review_anti_cheat_signal', { p_signal_id: signalId, p_status: status, p_note: note });
}

export function staffIssueStrike(caseId: string, playerId: string, reason: string): Promise<Record<string, unknown>> {
  return rpc<Record<string, unknown>>('staff_issue_false_report_strike', { p_case_id: caseId, p_player_id: playerId, p_reason: reason });
}

/* ------------------------------------------------------------------ */
/* Part 5 — staff dispute case locking (10-minute claim + takeover)     */
/* ------------------------------------------------------------------ */

export interface CaseLockInfo {
  case_id?: string;
  status?: string;
  claimed_by: string | null;
  claimed_by_username: string | null;
  claimed_at: string | null;
  claim_expires_at: string | null;
  lock_active: boolean;
  locked_by_me: boolean;
  lock_seconds_remaining: number;
  acquired?: boolean;
  reason?: string;
  heartbeat?: boolean;
  extended?: boolean;
  released?: boolean;
  taken_over?: boolean;
  taken_over_by_username?: string;
  audit_log_id?: number | null;
}

/** Open a case: claim/lock it for 10 minutes for the signed-in staff member. */
export function claimDisputeCase(caseId: string): Promise<CaseLockInfo> {
  return rpc<CaseLockInfo>('staff_claim_dispute_case', { p_case_id: caseId });
}

/** Extend the caller's lock by another 10 minutes while the tab stays open. */
export function heartbeatDisputeCase(caseId: string): Promise<CaseLockInfo> {
  return rpc<CaseLockInfo>('staff_heartbeat_dispute_case', { p_case_id: caseId });
}

/** Release the caller's lock (leaving the case / closing the tab). */
export function releaseDisputeCase(caseId: string): Promise<CaseLockInfo> {
  return rpc<CaseLockInfo>('staff_release_dispute_case', { p_case_id: caseId });
}

/** Manager/Owner override: take over a case locked by another staff member (audit logged). */
export function staffTakeoverDisputeCase(caseId: string, reason: string): Promise<CaseLockInfo> {
  return rpc<CaseLockInfo>('staff_takeover_dispute_case', { p_case_id: caseId, p_reason: reason });
}

export function twitchEmbedForVod(url: string | null, startTimestamp?: string | null): string | null {
  if (typeof window === 'undefined' || !url) return null;
  const parent = window.location.hostname;
  const video = url.match(/videos\/(\d+)/);
  if (video) {
    let t = '';
    const timeMatch = (startTimestamp || url).match(/[?&]t=(\d+)h(\d+)m(\d+)s/);
    if (timeMatch) {
      const seconds = Number(timeMatch[1]) * 3600 + Number(timeMatch[2]) * 60 + Number(timeMatch[3]);
      if (seconds > 0) t = `&time=${seconds}`;
    }
    return `https://player.twitch.tv/?video=${video[1]}&parent=${parent}&autoplay=false${t}`;
  }
  const clip = url.match(/clips\.twitch\.tv\/([\w-]+)/) ?? url.match(/twitch\.tv\/\w+\/clip\/([\w-]+)/);
  if (clip) return `https://clips.twitch.tv/embed?clip=${clip[1]}&parent=${parent}&autoplay=false`;
  return null;
}

export function twitchChannelLink(login: string | null): string | null {
  return login ? `https://www.twitch.tv/${login.replace(/^@/, '')}` : null;
}
