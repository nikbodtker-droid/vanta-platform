import type { AppDatabase, BracketMatch, Tournament, UserMatch } from '../types';
import { findPlayer } from '../data/seed';

/** After a cash match settles, the Win Receipt unlocks only after this grace window closes. */
export const RECEIPT_GRACE_WINDOW_MS = 10 * 60 * 1000;
export const DEFAULT_AI_CONFIDENCE = 0.986;

export interface WinReceipt {
  /** Route key used in /receipt/:receiptKey (demo H2H id, tour:<id>, or live UUID / tournament:match id). */
  receiptKey: string;
  matchId: string;
  matchType: 'H2H' | 'TOURNAMENT';
  gameTitle: string;
  formatLabel: string | null;
  scoreLabel: string | null;
  winnerGamertag: string;
  winnerScore: number | string | null;
  loserScore: number | string | null;
  netPayout: number;
  settledAt: number;
  /** Optical consensus 0–1. */
  aiConfidence: number;
  /** Active Creator Partner code linked to the winner (or the winner's referrer), else null. */
  creatorCode: string | null;
}

export type WinReceiptState = 'eligible' | 'grace' | 'unavailable' | 'not_found';

export interface WinReceiptEligibility {
  state: WinReceiptState;
  eligibleAt: number | null;
  reason: string | null;
}

function round2(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function clampConfidence(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return DEFAULT_AI_CONFIDENCE;
  return value > 1 ? Math.min(1, value / 100) : Math.min(1, value);
}

/** Active Creator Partner code for the winner, or the code of the creator who referred the winner. */
export function activeCreatorCodeForWinner(db: AppDatabase, winnerUserId: string): string | null {
  const program = db.creatorProgram;
  if (!program) return null;
  const activeCode = (userId: string) =>
    program.partners.find((partner) => partner.userId === userId && partner.status === 'active')?.code ?? null;
  const direct = activeCode(winnerUserId);
  if (direct) return direct;
  const referral = program.referrals.find((item) => item.referredUserId === winnerUserId);
  if (!referral) return null;
  return activeCode(referral.creatorUserId);
}

function isOverturnedMatch(db: AppDatabase, match: UserMatch): boolean {
  if (match.status !== 'completed') return true;
  if (match.result !== 'win') return true;
  const disputes = db.disputes.filter((item) => item.matchId === match.id);
  if (
    disputes.some(
      (item) =>
        item.status === 'open' ||
        item.status === 'escalated' ||
        item.status === 'voided' ||
        item.resolution === 'void_refund',
    )
  ) {
    return true;
  }
  return false;
}

/** Fallback settlement time for older saved demo matches that predate settledAt. */
export function demoSettledAt(match: UserMatch): number {
  if (typeof match.settledAt === 'number') return match.settledAt;
  return match.confirmationDeadline ?? match.matchDeadline ?? match.createdAt;
}

/** Strict demo guard: cash H2H win, final settled status, no open dispute or overturn, grace window closed. */
export function demoWinReceiptEligibility(
  db: AppDatabase,
  matchId: string,
  now = Date.now(),
): WinReceiptEligibility {
  if (matchId.startsWith('tour:')) {
    const tournamentId = matchId.slice(5);
    const tournament = db.tournaments.find((item) => item.id === tournamentId);
    if (!tournament) return { state: 'not_found', eligibleAt: null, reason: 'Tournament not found.' };
    const payout = tournament.payouts?.find((item) => item.isUser && item.place === 1);
    const eligibleAt = payout ? payout.paidAt + RECEIPT_GRACE_WINDOW_MS : null;
    // Run every non-time guard (champion, cash entry, open/voided/overturned dispute)
    // using a timestamp at or past the grace deadline.
    const guardNow = eligibleAt !== null ? Math.max(now, eligibleAt) : now;
    if (!buildDemoTournamentReceipt(db, tournamentId, guardNow)) {
      return {
        state: 'unavailable',
        eligibleAt: null,
        reason: 'This tournament win is not a final settled cash win with no open disputes.',
      };
    }
    if (eligibleAt !== null && now < eligibleAt) {
      return {
        state: 'grace',
        eligibleAt,
        reason: 'The 10-minute AI Auto-Settled Grace Window is still open.',
      };
    }
    return { state: 'eligible', eligibleAt, reason: null };
  }
  const match = db.matches.find((item) => item.id === matchId);
  if (!match) return { state: 'not_found', eligibleAt: null, reason: 'Match not found.' };
  if (isOverturnedMatch(db, match)) {
    return {
      state: 'unavailable',
      eligibleAt: null,
      reason: 'This match is not a final settled cash win.',
    };
  }
  if (match.entryFee <= 0 || round2(match.netPayout) <= 0) {
    return { state: 'unavailable', eligibleAt: null, reason: 'Win Receipts are available for cash matches only.' };
  }
  const settledAt = demoSettledAt(match);
  const eligibleAt = settledAt + RECEIPT_GRACE_WINDOW_MS;
  if (now < eligibleAt) {
    return {
      state: 'grace',
      eligibleAt,
      reason: 'The 10-minute AI Auto-Settled Grace Window is still open.',
    };
  }
  return { state: 'eligible', eligibleAt, reason: null };
}

/** Build the public demo Win Receipt. Returns null unless the match is eligible right now. */
export function buildDemoWinReceipt(db: AppDatabase, matchId: string, now = Date.now()): WinReceipt | null {
  if (matchId.startsWith('tour:')) return buildDemoTournamentReceipt(db, matchId.slice(5), now);
  if (demoWinReceiptEligibility(db, matchId, now).state !== 'eligible') return null;
  const match = db.matches.find((item) => item.id === matchId) as UserMatch;
  const game = db.games.find((item) => item.id === match.game);
  const team = match.team ?? null;
  const netPayout = team ? team.captainPaid ?? team.captainPayout : match.netPayout;
  return {
    receiptKey: match.id,
    matchId: match.id,
    matchType: 'H2H',
    gameTitle: game?.name ?? match.game,
    formatLabel: match.format,
    scoreLabel: 'Score',
    winnerGamertag: db.profile.gamertag || db.profile.username,
    winnerScore: match.myScore,
    loserScore: match.oppScore,
    netPayout: round2(netPayout),
    settledAt: demoSettledAt(match),
    aiConfidence: clampConfidence(match.aiConfidence),
    creatorCode: activeCreatorCodeForWinner(db, db.profile.id),
  };
}

function tournamentFinalMatch(tournament: Tournament): BracketMatch | null {
  const bracket = tournament.bracket ?? [];
  if (bracket.length === 0) return null;
  const finals = bracket.filter((match) => match.status === 'completed' && !match.feederA && !match.feederB);
  return finals[finals.length - 1] ?? bracket[bracket.length - 1] ?? null;
}

function finalScoresForUser(match: BracketMatch): { own: number | null; opp: number | null } {
  const a = match.playerAScore ?? null;
  const b = match.playerBScore ?? null;
  if (match.playerAIsUser) return { own: a, opp: b };
  if (match.playerBIsUser) return { own: b, opp: a };
  const winnerA = match.winner === match.playerA;
  return winnerA ? { own: a, opp: b } : { own: b, opp: a };
}

/** Demo Tournament win receipt: champion's paid final with a verified winner and closed grace window. */
export function buildDemoTournamentReceipt(db: AppDatabase, tournamentId: string, now = Date.now()): WinReceipt | null {
  const tournament = db.tournaments.find((item) => item.id === tournamentId);
  if (!tournament || tournament.status !== 'completed' || tournament.entryFee <= 0) return null;
  const userPayout = tournament.payouts?.find((item) => item.isUser && item.place === 1);
  if (!userPayout || userPayout.amount <= 0) return null;
  const isChampion = tournament.champion === db.profile.username;
  if (!isChampion) return null;
  // Mirror the H2H guard: any open, escalated, voided or void-refunded dispute tied
  // to this tournament (including legacy bracket disputes) invalidates the receipt.
  if (
    db.disputes.some(
      (item) =>
        item.tournamentId === tournamentId &&
        (item.status === 'open' ||
          item.status === 'escalated' ||
          item.status === 'voided' ||
          item.resolution === 'void_refund'),
    )
  ) {
    return null;
  }
  const settledAt = userPayout.paidAt;
  if (now < settledAt + RECEIPT_GRACE_WINDOW_MS) return null;
  const game = db.games.find((item) => item.id === tournament.game);
  const final = tournamentFinalMatch(tournament);
  const scores = final ? finalScoresForUser(final) : { own: null, opp: null };
  return {
    receiptKey: `tour:${tournament.id}`,
    matchId: final?.id ?? tournament.id,
    matchType: 'TOURNAMENT',
    gameTitle: game?.name ?? tournament.game,
    formatLabel: `${tournament.title} · ${tournament.division} Final`,
    scoreLabel: final ? 'Final Score' : null,
    winnerGamertag: db.profile.gamertag || db.profile.username,
    winnerScore: scores.own,
    loserScore: scores.opp,
    netPayout: round2(userPayout.amount),
    settledAt,
    aiConfidence: DEFAULT_AI_CONFIDENCE,
    creatorCode: activeCreatorCodeForWinner(db, db.profile.id),
  };
}

/** Map the public live RPC payload (snake_case) into the shared WinReceipt shape. */
export function mapLiveWinReceipt(raw: unknown): WinReceipt | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const key = typeof row.receipt_key === 'string' ? row.receipt_key : '';
  if (!key) return null;
  const timestampRaw = row.settled_at;
  const settledMs = typeof timestampRaw === 'string' ? Date.parse(timestampRaw) : Number(timestampRaw);
  if (!Number.isFinite(settledMs)) return null;
  const confidence = Number(row.ai_confidence);
  return {
    receiptKey: key,
    matchId: typeof row.match_id === 'string' ? row.match_id : key,
    matchType: row.match_type === 'TOURNAMENT' ? 'TOURNAMENT' : 'H2H',
    gameTitle: typeof row.game_title === 'string' ? row.game_title : 'VANTA Match',
    formatLabel: typeof row.format_label === 'string' ? row.format_label : null,
    scoreLabel: typeof row.score_label === 'string' ? row.score_label : null,
    winnerGamertag: typeof row.winner_gamertag === 'string' ? row.winner_gamertag : 'VANTA Champion',
    winnerScore: row.winner_score === null || row.winner_score === undefined ? null : Number(row.winner_score),
    loserScore: row.loser_score === null || row.loser_score === undefined ? null : Number(row.loser_score),
    netPayout: round2(Number(row.net_payout)),
    settledAt: settledMs,
    aiConfidence: clampConfidence(Number.isFinite(confidence) ? confidence : null),
    creatorCode: typeof row.creator_code === 'string' && row.creator_code.trim() ? row.creator_code.trim() : null,
  };
}

export function receiptConfidenceLabel(confidence: number): string {
  return `${(clampConfidence(confidence) * 100).toFixed(1)}% Optical Consensus`;
}

export function receiptFinalScore(receipt: WinReceipt): string {
  if (receipt.winnerScore === null || receipt.winnerScore === undefined) return '—';
  const loser = receipt.loserScore === null || receipt.loserScore === undefined ? '—' : receipt.loserScore;
  return `${receipt.winnerScore} – ${loser}`;
}

const APP_ORIGIN = 'https://vanta.gg';

export function receiptShareUrl(receiptKey: string, origin?: string, demo = false): string {
  const base =
    origin ??
    (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : APP_ORIGIN);
  // Demo receipts carry an explicit marker so the public route can show them even
  // when a Supabase backend is configured for the live site.
  return `${base.replace(/\/$/, '')}/receipt/${encodeURIComponent(receiptKey)}${demo ? '?demo=1' : ''}`;
}

export function receiptShareText(receipt: WinReceipt, origin?: string, demo = false): string {
  const score = receiptFinalScore(receipt);
  const scorePart = score !== '—' ? ` ${score}` : '';
  const codeLine = receipt.creatorCode ? ` Join VANTA with code ${receipt.creatorCode}.` : '';
  return `I just won on VANTA: ${receipt.gameTitle}${scorePart}. Verified by VANTA AI Watcher — ${receiptConfidenceLabel(receipt.aiConfidence)}. Net payout: $${receipt.netPayout.toFixed(2)}. See the public receipt: ${receiptShareUrl(receipt.receiptKey, origin, demo)}.${codeLine}`;
}

/** Text pre-filled for X/Twitter intent (URL is attached separately). */
export function receiptXShareText(receipt: WinReceipt): string {
  const score = receiptFinalScore(receipt);
  const scorePart = score !== '—' ? ` ${score}` : '';
  return `I just won on @VANTAgg: ${receipt.gameTitle}${scorePart} — verified by VANTA AI Watcher (${receiptConfidenceLabel(receipt.aiConfidence)}). Net payout: $${receipt.netPayout.toFixed(2)}.`;
}

/** Demo opponent helper for profile/history display if needed. */
export function demoOpponentName(match: UserMatch): string {
  return findPlayer(match.opponentId)?.username ?? 'Opponent';
}

/** Minimal live match-history row shape needed for receipt eligibility (from get_public_player_profile). */
export interface LiveHistoryReceiptLike {
  id: string;
  match_id: string;
  match_type: string;
  tournament_id?: string | null;
  tournament_match_id?: string | null;
  result: string;
  status: string;
  entry_fee?: number | null;
  payout?: number | null;
  resolution_rule?: string | null;
  completed_at?: string | null;
  occurred_at?: string | null;
  ai_verified?: boolean;
}

export interface LiveHistoryReceiptCheck {
  state: 'eligible' | 'grace' | 'unavailable';
  key: string | null;
  eligibleAt: number | null;
}

/**
 * Client-side gate for live match-history receipt actions. It mirrors the
 * server RPC guard: cash WIN + COMPLETED + no VOID resolution + 10-minute
 * grace window closed. The RPC remains the source of truth for open disputes.
 */
export function liveHistoryReceiptEligibility(
  item: LiveHistoryReceiptLike,
  now = Date.now(),
): LiveHistoryReceiptCheck {
  const unavailable: LiveHistoryReceiptCheck = { state: 'unavailable', key: null, eligibleAt: null };
  if (String(item.result).toUpperCase() !== 'WIN') return unavailable;
  if (String(item.status).toUpperCase() !== 'COMPLETED') return unavailable;
  if (String(item.resolution_rule ?? '').toUpperCase() === 'VOID') return unavailable;
  if (!Number.isFinite(Number(item.entry_fee)) || Number(item.entry_fee) <= 0) return unavailable;
  if (!Number.isFinite(Number(item.payout)) || Number(item.payout) <= 0) return unavailable;
  const tournamentKey =
    String(item.match_type).toUpperCase() === 'TOURNAMENT' && item.tournament_id && item.tournament_match_id
      ? `tour:${item.tournament_id}:${item.tournament_match_id}`
      : null;
  const key = tournamentKey ?? (item.match_id || item.id);
  if (!key) return unavailable;
  const settledMs = Date.parse(String(item.completed_at ?? item.occurred_at ?? ''));
  if (!Number.isFinite(settledMs)) return { state: 'grace', key, eligibleAt: null };
  const eligibleAt = settledMs + RECEIPT_GRACE_WINDOW_MS;
  if (now < eligibleAt) return { state: 'grace', key, eligibleAt };
  return { state: 'eligible', key, eligibleAt };
}
