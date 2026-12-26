import type { WatchMatch, WatchScoreState, WatchSlot } from './watch';

/**
 * Module D — public real-time /watch protocol fed by the `watch_match_states`
 * projection (Supabase Realtime + poll fallback). Rows in BLIND_SUBMISSION,
 * TIEBREAKER_DAMAGE and DISPUTED are masked by the server (`masked = true`)
 * until both players submit or the 10-minute timer expires.
 */

export type WatchLiveStatus =
  | 'PRE_MATCH'
  | 'LIVE'
  | 'BLIND_SUBMISSION'
  | 'AI_AUTO_SETTLED_GRACE'
  | 'OVERTIME_REPLAY'
  | 'TIEBREAKER_DAMAGE'
  | 'COMPLETED'
  | 'DISPUTED';

export type WatchMatchType = 'H2H' | 'TOURNAMENT';

export interface WatchLivePlayer {
  gamertag: string;
  twitchLogin: string | null;
  isLive: boolean;
  primaryStat: number | null;
  pointsCalculated: number | null;
  statLabel: string;
  secondaryStats: Record<string, number | string>;
  ocrConfidence: number | null;
}

export interface WatchLiveInfo {
  scopeKey: string;
  settlementId: string;
  matchId: string;
  matchType: WatchMatchType;
  status: WatchLiveStatus;
  syncLatencySec: number;
  player1: WatchLivePlayer;
  player2: WatchLivePlayer;
  masked: boolean;
  winnerSlot: WatchSlot | null;
  resolutionRule: string | null;
  roundNo: number;
  overtimeRound: number;
  gameId: string;
  gameTitle: string;
  gameIcon: string;
  gameAccent: string;
  primaryLabel: string;
  secondaryLabel: string | null;
  tieBreakerKind: 'none' | 'sports' | 'battle_damage';
  blindDeadline: string | null;
  escrowLocked: boolean;
  tournamentId: string | null;
  updatedAt: string | null;
}

/** Raw row shape of `public.watch_match_states`. */
export interface WatchStateRow {
  scope_key: string;
  settlement_id: string;
  match_id: string;
  match_type: string;
  status: string;
  sync_latency_sec: number | string;
  player_1: Record<string, unknown> | null;
  player_2: Record<string, unknown> | null;
  masked: boolean;
  winner_slot: string | null;
  resolution_rule: string | null;
  round_no: number;
  overtime_round: number;
  game_id: string | null;
  game_title: string | null;
  game_icon: string | null;
  game_accent: string | null;
  primary_label: string | null;
  secondary_label: string | null;
  tie_breaker_kind: string | null;
  blind_deadline: string | null;
  escrow_locked: boolean;
  tournament_id: string | null;
  updated_at: string | null;
}

const LIVE_STATUSES = new Set<WatchLiveStatus>([
  'PRE_MATCH',
  'LIVE',
  'BLIND_SUBMISSION',
  'AI_AUTO_SETTLED_GRACE',
  'OVERTIME_REPLAY',
  'TIEBREAKER_DAMAGE',
  'DISPUTED',
]);

export function isLiveWatchStatus(status: WatchLiveStatus): boolean {
  return LIVE_STATUSES.has(status);
}

export function isMaskedStatus(status: WatchLiveStatus): boolean {
  return status === 'BLIND_SUBMISSION' || status === 'TIEBREAKER_DAMAGE' || status === 'DISPUTED';
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toSecondary(value: unknown): Record<string, number | string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, number | string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === 'number' && Number.isFinite(raw)) out[key] = raw;
    else if (typeof raw === 'string' && raw.trim()) out[key] = raw;
  }
  return out;
}

function toLivePlayer(raw: Record<string, unknown> | null, fallbackLabel: string, slotLabel: string): WatchLivePlayer {
  const row = raw ?? {};
  return {
    gamertag: typeof row.gamertag === 'string' && row.gamertag.trim() ? row.gamertag : slotLabel,
    twitchLogin: typeof row.twitch_login === 'string' && row.twitch_login.trim() ? row.twitch_login : null,
    isLive: row.is_live === true,
    primaryStat: toNumber(row.primary_stat),
    pointsCalculated: toNumber(row.points_calculated),
    statLabel: typeof row.stat_label === 'string' && row.stat_label ? row.stat_label : fallbackLabel,
    secondaryStats: toSecondary(row.secondary_stats),
    ocrConfidence: toNumber(row.ocr_confidence),
  };
}

export function watchLiveFromRow(row: WatchStateRow): WatchLiveInfo {
  const status = (row.status as WatchLiveStatus) ?? 'PRE_MATCH';
  const label = row.primary_label || 'SCORE';
  const tieKind = row.tie_breaker_kind === 'sports' || row.tie_breaker_kind === 'battle_damage' ? row.tie_breaker_kind : 'none';
  return {
    scopeKey: row.scope_key,
    settlementId: row.settlement_id,
    matchId: row.match_id,
    matchType: row.match_type === 'TOURNAMENT' ? 'TOURNAMENT' : 'H2H',
    status,
    syncLatencySec: toNumber(row.sync_latency_sec) ?? 0,
    player1: toLivePlayer(row.player_1, label, 'Player 1'),
    player2: toLivePlayer(row.player_2, label, 'Player 2'),
    masked: row.masked === true,
    winnerSlot: row.winner_slot === 'player1' || row.winner_slot === 'player2' ? row.winner_slot : null,
    resolutionRule: row.resolution_rule ?? null,
    roundNo: row.round_no ?? 0,
    overtimeRound: row.overtime_round ?? 0,
    gameId: row.game_id ?? '',
    gameTitle: row.game_title || row.game_id || 'Match',
    gameIcon: row.game_icon || '🎮',
    gameAccent: row.game_accent || '#22d3ee',
    primaryLabel: label,
    secondaryLabel: row.secondary_label ?? null,
    tieBreakerKind: tieKind,
    blindDeadline: row.blind_deadline ?? null,
    escrowLocked: row.escrow_locked === true,
    tournamentId: row.tournament_id ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

export function liveStatusLabel(status: WatchLiveStatus, masked = false): string {
  switch (status) {
    case 'PRE_MATCH':
      return 'PRE-MATCH';
    case 'LIVE':
      return 'LIVE';
    case 'BLIND_SUBMISSION':
      return masked ? 'PENDING VERIFICATION' : '10:00 BLIND SUBMISSION';
    case 'AI_AUTO_SETTLED_GRACE':
      return 'AI SCORE DISPUTE WINDOW';
    case 'OVERTIME_REPLAY':
      return 'OVERTIME REPLAY';
    case 'TIEBREAKER_DAMAGE':
      return 'DAMAGE TIE-BREAKER';
    case 'COMPLETED':
      return 'FINAL';
    case 'DISPUTED':
      return 'UNDER REVIEW';
    default:
      return status;
  }
}

export function liveStatusTone(status: WatchLiveStatus): 'live' | 'final' | 'warn' | 'danger' | 'idle' {
  switch (status) {
    case 'LIVE':
      return 'live';
    case 'COMPLETED':
      return 'final';
    case 'BLIND_SUBMISSION':
    case 'AI_AUTO_SETTLED_GRACE':
    case 'TIEBREAKER_DAMAGE':
    case 'OVERTIME_REPLAY':
      return 'warn';
    case 'DISPUTED':
      return 'danger';
    default:
      return 'idle';
  }
}

export function liveStatusNote(live: WatchLiveInfo): string {
  switch (live.status) {
    case 'PRE_MATCH':
      return 'AI referee is waiting for both streams to go live.';
    case 'LIVE':
      return `Active gameplay window — no countdown cutoff. AI Vision is reading the ${live.primaryLabel.toLowerCase()} live from Twitch; the 10:00 blind timer starts at the Victory / Defeat / Squad Summary screen.`;
    case 'BLIND_SUBMISSION':
      return 'Match ended. Submit your score in 10:00 — final numbers stay hidden until both players submit or the timer expires.';
    case 'AI_AUTO_SETTLED_GRACE':
      return 'Neither player submitted in the blind window. The AI score is posted for 10:00 — press Dispute AI Score before 00:00 or the match finalizes and pays automatically.';
    case 'OVERTIME_REPLAY':
      return 'Tied verified score — escrow stays locked. Both players start a replay; the blind modal reopens when it ends.';
    case 'TIEBREAKER_DAMAGE':
      return 'Primary stat is tied — both players submit Total Match Damage. Higher verified damage wins.';
    case 'DISPUTED':
      return 'Escrow and bracket advancement are frozen. Staff are reviewing the evidence locker.';
    case 'COMPLETED':
      return live.resolutionRule ? `Settled by ${resolutionLabel(live.resolutionRule)}.` : 'Match settled.';
    default:
      return '';
  }
}

export function resolutionLabel(rule: string | null): string {
  switch (rule) {
    case 'THREE_WAY_MATCH':
      return '3-way match (players + AI)';
    case 'TWO_OF_THREE_AI':
      return '2-of-3 AI consensus';
    case 'TIMEOUT_ONE_SUBMITTER':
      return '10-minute timeout (one submitter)';
    case 'TIMEOUT_AI_ONLY':
      return '10-minute blind timeout (AI auto-submitted score)';
    case 'STAFF':
      return 'staff ruling';
    case 'VOID':
      return 'void';
    default:
      return rule ?? '';
  }
}

export function formatSecondaryStats(stats: Record<string, number | string>): Array<{ label: string; value: string }> {
  return Object.entries(stats).map(([key, raw]) => ({
    label: key.replace(/_/g, ' ').toUpperCase(),
    value: typeof raw === 'number' ? raw.toLocaleString('en-US') : raw,
  }));
}

/** Convert a watch row into the legacy scoreboard state shape (scores masked to 0 until revealed). */
export function watchStateFromLive(live: WatchLiveInfo, now = Date.now()): WatchScoreState {
  const s1 = live.masked ? null : (live.player1.pointsCalculated ?? live.player1.primaryStat);
  const s2 = live.masked ? null : (live.player2.pointsCalculated ?? live.player2.primaryStat);
  const final = live.status === 'COMPLETED';
  const winnerSlot = final ? live.winnerSlot : null;
  const leaderSlot =
    !live.masked && s1 !== null && s2 !== null && s1 !== s2 ? (s1 > s2 ? 'player1' : 'player2') : null;
  return {
    score1: s1 ?? 0,
    score2: s2 ?? 0,
    status: final ? 'final' : 'live',
    winnerSlot,
    leaderSlot,
    source: 'supabase',
    updatedAt: Date.parse(live.updatedAt ?? '') || now,
    live,
  };
}

function livePlayerAccent(slot: WatchSlot, accent: string): string {
  return slot === 'player1' ? accent : '#f472b6';
}

/** Build a /watch card for a match that exists only in the AI settlement projection (e.g. a bracket match). */
export function watchMatchFromLive(live: WatchLiveInfo): WatchMatch {
  const final = live.status === 'COMPLETED';
  const score1 = live.player1.pointsCalculated ?? live.player1.primaryStat ?? 0;
  const score2 = live.player2.pointsCalculated ?? live.player2.primaryStat ?? 0;
  const tournament = live.matchType === 'TOURNAMENT';
  const override = live.overtimeRound > 0 ? ` · OT Round ${live.overtimeRound}` : '';
  return {
    id: tournament ? `tournament:${live.tournamentId ?? 'bracket'}:${live.matchId}` : live.matchId,
    gameId: live.gameId,
    gameName: live.gameTitle,
    gameIcon: live.gameIcon,
    accent: live.gameAccent,
    platform: tournament ? 'TOURNAMENT · BRACKET' : '1v1 · ONLINE',
    formatLabel: tournament ? `Bracket Tournament${override}` : `AI Referee${override}`,
    wagerRule: tournament ? 'Bracket Tournament Match' : 'AI Referee H2H Match',
    metric: live.primaryLabel === 'POINTS' ? 'pts' : 'kills',
    metricLabel: live.primaryLabel,
    aiMetric: 'score',
    target: null,
    wager: 0,
    status: final ? 'completed' : 'live',
    player1: {
      username: live.player1.gamertag,
      accent: livePlayerAccent('player1', live.gameAccent),
      twitchHandle: live.player1.twitchLogin || live.player1.gamertag,
      entryGameId: live.gameId,
    },
    player2: {
      username: live.player2.gamertag,
      accent: livePlayerAccent('player2', live.gameAccent),
      twitchHandle: live.player2.twitchLogin || live.player2.gamertag,
      entryGameId: live.gameId,
    },
    final:
      final && live.winnerSlot
        ? {
            score1,
            score2,
            winnerSlot: live.winnerSlot,
            completedAt: Date.parse(live.updatedAt ?? '') || Date.now(),
          }
        : undefined,
    source: tournament ? undefined : 'supabase',
    initialState: watchStateFromLive(live),
    live,
  };
}
