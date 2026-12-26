import { useEffect, useState } from 'react';
import { round2 } from './format';
import { aiWorkerBaseUrl } from './workerUrl';

/**
 * Public /watch feed: active-card scoreboard polling for real matches only.
 *
 * Each card is backed by a Supabase match row (useBackendWatchState) or the
 * self-hosted AI referee endpoint `GET /wager/{match_id}?view=spectator`
 * (sanitized public feed: no gamertags, stream URLs or proof paths). Scores are
 * never simulated: a card waits at 0–0 until real data arrives.
 */

/** Active-card scoreboard refresh interval (3–5 s window). */
export const WATCH_POLL_MS = 3500;
/** Abort one slow referee poll so the cadence stays predictable. */
const WATCH_FETCH_TIMEOUT_MS = 2600;

export type WatchSlot = 'player1' | 'player2';
export type WatchMetric = 'kills' | 'rounds' | 'pts';

export interface WatchPlayer {
  username: string;
  accent: string;
  /** Public Twitch channel loaded in this player's stacked stream. */
  twitchHandle: string;
  /** Catalog game preselected when the viewer taps "Challenge / Start Match". */
  entryGameId?: string | null;
}

export interface WatchMatch {
  /** AI referee match_id — polled with GET /wager/{match_id}. */
  id: string;
  gameId: string;
  gameName: string;
  gameIcon: string;
  accent: string;
  platform: string;
  formatLabel: string;
  /** Match rule shown in the scoreboard, e.g. "First to 15 Kills". */
  wagerRule: string;
  metric: WatchMetric;
  metricLabel: string;
  /** Metric key read from the AI referee spectator payload. */
  aiMetric: string;
  /** Points needed to win (null = judged on the final score, e.g. NBA 2K). */
  target: number | null;
  /** Entry fee each player pays; the prize pool is 2× this amount and the existing H2H fee applies. */
  wager: number;
  status: 'live' | 'completed';
  player1: WatchPlayer;
  player2: WatchPlayer;
  /** Final result for a completed match (winner footer + completion time). */
  final?: { score1: number; score2: number; winnerSlot: WatchSlot; completedAt: number };
  /** 'supabase' = real match row from the backend (scores come from the match record). */
  source?: 'supabase';
  /** Opening scoreboard state for a Supabase-backed card before its first refresh lands. */
  initialState?: WatchScoreState;
  /** Module D AI Vision live projection when a settlement exists for this match. */
  live?: import('./watchLive').WatchLiveInfo;
}

/** Where the scoreboard numbers came from: the AI referee, a Supabase match row, the sandbox preview, or no data yet. */
export type WatchScoreSource = 'ai' | 'supabase' | 'sandbox' | 'idle';

export interface WatchScoreState {
  score1: number;
  score2: number;
  status: 'live' | 'final';
  winnerSlot: WatchSlot | null;
  leaderSlot: WatchSlot | null;
  source: WatchScoreSource;
  updatedAt: number;
  /** Module D AI Vision live projection (real-time scoreboard, masked states). */
  live?: import('./watchLive').WatchLiveInfo;
}

export interface WatchFeedState extends WatchScoreState {
  /** True while this card is the one in view (it owns the poll and the Twitch players). */
  active: boolean;
  /** True while a poll is in flight. */
  refreshing: boolean;
}

/* ------------------------------------------------------------------ */
/* Entry-fee math (same 10% H2H fee the rest of the arena uses)        */
/* ------------------------------------------------------------------ */

/** Total prize pool = both players' entry fees. */
export function watchPot(wager: number): number {
  return round2(wager * 2);
}

/** Net prize the winner takes after the platform H2H fee. */
export function watchWinnerTakes(wager: number, feePct: number): number {
  const pot = watchPot(wager);
  const fee = round2(pot * (feePct / 100));
  return round2(pot - fee);
}

const WATCH_MONEY = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

/** Compact money label for the scoreboard ($50, $90, $45.50). */
export function watchMoney(value: number): string {
  return WATCH_MONEY.format(value);
}

export function leaderOf(score1: number, score2: number): WatchSlot | null {
  if (score1 === score2) return null;
  return score1 > score2 ? 'player1' : 'player2';
}

/** Opening state before real scoreboard data arrives: 0–0, no simulated scores. */
export function initialWatchState(match: WatchMatch, now = Date.now()): WatchScoreState {
  if (match.initialState) return match.initialState;
  return {
    score1: 0,
    score2: 0,
    status: 'live',
    winnerSlot: null,
    leaderSlot: null,
    source: 'idle',
    updatedAt: now,
  };
}

/* ------------------------------------------------------------------ */
/* AI referee backend: GET /wager/{match_id}?view=spectator            */
/* ------------------------------------------------------------------ */

/** AI referee origin. Always same-origin; server-side proxies forward to the worker. */
export function watchApiBase(): string {
  return aiWorkerBaseUrl();
}

/** Public feed endpoint for one match (sanitized spectator view). */
export function wagerEndpoint(matchId: string): string {
  return `${watchApiBase()}/wager/${encodeURIComponent(matchId)}?view=spectator`;
}

/** Fetch the sanitized spectator snapshot; returns null on any network, timeout or HTTP error. */
export async function fetchWagerSpectator(matchId: string, signal?: AbortSignal): Promise<unknown | null> {
  if (signal?.aborted) return null;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), WATCH_FETCH_TIMEOUT_MS);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const res = await fetch(wagerEndpoint(matchId), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('json')) return null;
    const data: unknown = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.round(parsed);
  }
  return null;
}

function readSlotScore(entry: unknown, match: WatchMatch): number | null {
  if (entry && typeof entry === 'object') {
    const record = entry as Record<string, unknown>;
    for (const key of [match.aiMetric, match.metric, 'total']) {
      const value = readNumber(record[key]);
      if (value !== null) return value;
    }
    for (const value of Object.values(record)) {
      const parsed = readNumber(value);
      if (parsed !== null) return parsed;
    }
    return null;
  }
  return readNumber(entry);
}

const REFEREE_FINAL_STATUSES = ['ai_completed', 'confirmed_by_players', 'resolved_by_ai_referee'];

/**
 * Convert a GET /wager/{match_id}?view=spectator payload into scoreboard state.
 * Returns null when the payload has no usable scores (the card keeps its last real state).
 */
export function parseSpectatorWager(payload: unknown, match: WatchMatch, now = Date.now()): WatchScoreState | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload as Record<string, unknown>;
  const scores = (data.scores && typeof data.scores === 'object' ? data.scores : {}) as Record<string, unknown>;
  const players = (data.players && typeof data.players === 'object' ? data.players : {}) as Record<string, unknown>;

  const scoreFor = (slot: WatchSlot): number | null => {
    const fromScores = readSlotScore(scores[slot], match);
    if (fromScores !== null) return fromScores;
    const player = players[slot];
    if (player && typeof player === 'object') {
      const metrics = (player as Record<string, unknown>).metrics;
      if (metrics && typeof metrics === 'object') return readSlotScore(metrics, match);
    }
    return null;
  };

  const score1 = scoreFor('player1');
  const score2 = scoreFor('player2');
  if (score1 === null || score2 === null) return null;

  const rawWinner = data.winner_slot;
  const winnerSlot: WatchSlot | null = rawWinner === 'player1' || rawWinner === 'player2' ? rawWinner : null;
  const rawLeader = data.leader;
  const leaderSlot: WatchSlot | null = rawLeader === 'player1' || rawLeader === 'player2' ? rawLeader : null;
  const statusText = String(data.status ?? '');
  const isFinal = Boolean(data.final) || winnerSlot !== null || REFEREE_FINAL_STATUSES.includes(statusText);

  if (isFinal) {
    const decided = winnerSlot ?? leaderSlot ?? leaderOf(score1, score2) ?? 'player1';
    return {
      score1,
      score2,
      status: 'final',
      winnerSlot: decided,
      leaderSlot: decided,
      source: 'ai',
      updatedAt: now,
    };
  }
  return {
    score1,
    score2,
    status: 'live',
    winnerSlot: null,
    leaderSlot: leaderOf(score1, score2),
    source: 'ai',
    updatedAt: now,
  };
}

/* ------------------------------------------------------------------ */
/* Active-card polling hook                                            */
/* ------------------------------------------------------------------ */

/** Last known scoreboard per match so a card shows its previous numbers the instant it scrolls back in. */
const WATCH_STATE_CACHE = new Map<string, WatchScoreState>();

/**
 * Polls GET /wager/{match_id} every WATCH_POLL_MS while `active` is true.
 * When the backend is unreachable the card keeps its last real state and keeps
 * polling. Off-screen cards do not poll.
 */
export function useWagerFeed(match: WatchMatch, active: boolean): WatchFeedState {
  const [state, setState] = useState<WatchScoreState>(
    () => WATCH_STATE_CACHE.get(match.id) ?? initialWatchState(match),
  );
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!active) return undefined;
    // Supabase-backed cards read real match rows (useBackendWatchState) and never simulate.
    if (match.source === 'supabase') return undefined;
    let stopped = false;
    let timer: number | undefined;
    const controller = new AbortController();

    const apply = (next: WatchScoreState) => {
      WATCH_STATE_CACHE.set(match.id, next);
      if (!stopped) setState(next);
    };

    const poll = async () => {
      if (stopped) return;
      // Pause network work while the tab is hidden; resume on the next tick.
      if (typeof document !== 'undefined' && document.hidden) {
        timer = window.setTimeout(() => void poll(), WATCH_POLL_MS);
        return;
      }
      const startedAt = Date.now();
      setRefreshing(true);
      const payload = await fetchWagerSpectator(match.id, controller.signal);
      if (stopped) return;
      const now = Date.now();
      const fromReferee = parseSpectatorWager(payload, match, now);
      if (fromReferee) apply(fromReferee);
      setRefreshing(false);
      if (!stopped) {
        // Keep the 3.5s cadence even when a poll was slow or timed out.
        timer = window.setTimeout(() => void poll(), Math.max(0, WATCH_POLL_MS - (Date.now() - startedAt)));
      }
    };

    // Swipe-in: fetch immediately so the scoreboard is current the moment the card lands.
    void poll();

    return () => {
      stopped = true;
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [active, match]);

  return { ...state, active, refreshing };
}
