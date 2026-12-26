import { useEffect, useRef, useState } from 'react';
import {
  fetchMatchById,
  fetchWatchMatches,
  fetchWatchStates,
  isBackendReady,
  subscribeMatches,
  subscribeWatchStates,
  type AppMatch,
} from './backend';
import { leaderOf, type WatchMatch, type WatchScoreState, type WatchSlot } from './watch';
import {
  isLiveWatchStatus,
  watchLiveFromRow,
  watchMatchFromLive,
  watchStateFromLive,
  type WatchLiveInfo,
} from './watchLive';
import { formatNameLabel } from './terminology';

/**
 * Bridges Supabase match rows into the /watch card shapes so the public feed
 * shows real backend matches only.
 */

const LIVE_WATCH_STATUSES = new Set(['locked', 'live', 'score_reported', 'disputed']);

function scoreStateFromRow(row: AppMatch, now = Date.now()): WatchScoreState {
  const score1 = row.player1_score ?? 0;
  const score2 = row.player2_score ?? 0;
  const completed = row.status === 'completed';
  let winnerSlot: WatchSlot | null = null;
  if (completed) {
    if (row.winner_id && row.winner_id === row.player1_id) winnerSlot = 'player1';
    else if (row.winner_id && row.winner_id === row.player2_id) winnerSlot = 'player2';
    else winnerSlot = leaderOf(score1, score2) ?? 'player1';
  }
  return {
    score1,
    score2,
    status: completed ? 'final' : 'live',
    winnerSlot,
    leaderSlot: winnerSlot ?? leaderOf(score1, score2),
    source: 'supabase',
    updatedAt: now,
  };
}

export function watchMatchFromBackend(row: AppMatch): WatchMatch {
  const initialState = scoreStateFromRow(row);
  const completed = row.status === 'completed';
  const wager = row.prize_pool > 0 ? row.prize_pool / 2 : row.entry_fee;
  // Legacy backend format labels such as "1v1 Wager" display as "1v1 Match".
  const formatLabel = formatNameLabel(row.format_name, row.format === '2v2' ? '2v2 Match' : '1v1 Match');
  return {
    id: row.id,
    gameId: row.game_id,
    gameName: row.game_title,
    gameIcon: row.game_icon || '🎮',
    accent: row.game_accent || '#22d3ee',
    platform: row.format === '2v2' ? '2v2 · ONLINE' : '1v1 · ONLINE',
    formatLabel,
    wagerRule: formatLabel,
    metric: 'pts',
    metricLabel: 'PTS',
    aiMetric: 'score',
    target: null,
    wager,
    status: completed ? 'completed' : 'live',
    player1: {
      username: row.player1_username || 'Player 1',
      accent: row.game_accent || '#22d3ee',
      twitchHandle: row.twitch_stream_p1 || row.player1_username || 'vanta',
      entryGameId: row.game_id,
    },
    player2: {
      username: row.player2_username || 'Player 2',
      accent: '#f472b6',
      twitchHandle: row.twitch_stream_p2 || row.player2_username || 'vanta',
      entryGameId: row.game_id,
    },
    final: completed
      ? {
          score1: initialState.score1,
          score2: initialState.score2,
          winnerSlot: initialState.winnerSlot ?? 'player1',
          completedAt: Date.parse(row.completed_at ?? row.created_at) || Date.now(),
        }
      : undefined,
    source: 'supabase',
    initialState,
  };
}

function listSignature(rows: AppMatch[], live: WatchLiveInfo[]): string {
  const matchPart = rows
    .map((row) =>
      [
        row.id,
        row.status,
        row.player1_score,
        row.player2_score,
        row.winner_id,
        row.twitch_stream_p1,
        row.twitch_stream_p2,
        row.format_name,
        row.prize_pool,
      ].join(':'),
    )
    .join('|');
  const livePart = live
    .map((info) =>
      [
        info.scopeKey,
        info.status,
        info.masked ? 'm' : 'v',
        info.winnerSlot ?? '-',
        info.resolutionRule ?? '-',
        info.roundNo,
        info.overtimeRound,
        info.syncLatencySec,
        info.blindDeadline ?? '-',
        info.primaryLabel,
        info.player1.gamertag,
        info.player1.twitchLogin ?? '-',
        info.player1.primaryStat ?? '-',
        info.player1.isLive ? '1' : '0',
        info.player1.ocrConfidence ?? '-',
        JSON.stringify(info.player1.secondaryStats),
        info.player2.gamertag,
        info.player2.twitchLogin ?? '-',
        info.player2.primaryStat ?? '-',
        info.player2.isLive ? '1' : '0',
        info.player2.ocrConfidence ?? '-',
        JSON.stringify(info.player2.secondaryStats),
        info.updatedAt ?? '-',
      ].join(':'),
    )
    .join('|');
  return `${matchPart}#${livePart}`;
}

/** Merge the Module D AI Vision projection into a backend H2H match card. */
function applyLiveToMatch(card: WatchMatch, live: WatchLiveInfo): WatchMatch {
  const completed = live.status === 'COMPLETED';
  const score1 = live.player1.pointsCalculated ?? live.player1.primaryStat ?? 0;
  const score2 = live.player2.pointsCalculated ?? live.player2.primaryStat ?? 0;
  const otSuffix = live.overtimeRound > 0 ? ` · OT Round ${live.overtimeRound}` : '';
  const tournament = live.matchType === 'TOURNAMENT';
  return {
    ...card,
    gameId: live.gameId || card.gameId,
    gameName: live.gameTitle || card.gameName,
    gameIcon: live.gameIcon || card.gameIcon,
    accent: live.gameAccent || card.accent,
    platform: tournament ? 'TOURNAMENT · BRACKET' : card.platform,
    formatLabel: tournament ? `Bracket Tournament${otSuffix}` : `${card.formatLabel}${otSuffix}`,
    wagerRule: tournament ? 'Bracket Tournament Match' : card.wagerRule,
    metricLabel: live.primaryLabel || card.metricLabel,
    status: completed ? 'completed' : 'live',
    player1: {
      ...card.player1,
      username: live.player1.gamertag || card.player1.username,
      twitchHandle: live.player1.twitchLogin || card.player1.twitchHandle,
      entryGameId: live.gameId || card.player1.entryGameId,
    },
    player2: {
      ...card.player2,
      username: live.player2.gamertag || card.player2.username,
      twitchHandle: live.player2.twitchLogin || card.player2.twitchHandle,
      entryGameId: live.gameId || card.player2.entryGameId,
    },
    final:
      completed && live.winnerSlot
        ? {
            score1,
            score2,
            winnerSlot: live.winnerSlot,
            completedAt: Date.parse(live.updatedAt ?? '') || card.final?.completedAt || Date.now(),
          }
        : completed
          ? card.final
          : undefined,
    initialState: watchStateFromLive(live),
    live,
  };
}

/** Live + recently completed matches (backend rows + AI Vision watch projection). */
export function useBackendWatchMatches(): WatchMatch[] {
  const [matches, setMatches] = useState<WatchMatch[]>([]);
  const signatureRef = useRef('');

  useEffect(() => {
    if (!isBackendReady()) return undefined;
    let stopped = false;

    const load = async () => {
      const [rows, stateRows] = await Promise.all([
        fetchWatchMatches().catch(() => [] as AppMatch[]),
        fetchWatchStates().catch(() => []),
      ]);
      if (stopped) return;
      const liveInfos = stateRows.map(watchLiveFromRow);
      const liveByH2h = new Map<string, WatchLiveInfo>();
      const standalone: WatchLiveInfo[] = [];
      liveInfos.forEach((info) => {
        if (info.matchType === 'H2H') liveByH2h.set(info.matchId, info);
        else standalone.push(info);
      });

      const sorted = [...rows].sort((a, b) => {
        const liveDiff = Number(LIVE_WATCH_STATUSES.has(b.status)) - Number(LIVE_WATCH_STATUSES.has(a.status));
        if (liveDiff !== 0) return liveDiff;
        const aTime = Date.parse(a.completed_at ?? a.created_at) || 0;
        const bTime = Date.parse(b.completed_at ?? b.created_at) || 0;
        return bTime - aTime;
      });
      const cards: WatchMatch[] = sorted.map((row) => {
        const card = watchMatchFromBackend(row);
        const live = liveByH2h.get(row.id);
        if (!live) return card;
        liveByH2h.delete(row.id);
        return applyLiveToMatch(card, live);
      });
      // Watch settlements whose match row is not in the public app_matches feed
      // (e.g. a freshly opened H2H match) plus every bracket tournament match.
      const extra: WatchLiveInfo[] = [...liveByH2h.values(), ...standalone];
      extra.forEach((info) => cards.push(watchMatchFromLive(info)));
      cards.sort((a, b) => {
        const rank = (card: WatchMatch) =>
          card.live ? Number(isLiveWatchStatus(card.live.status)) : Number(LIVE_WATCH_STATUSES.has(card.status ?? ''));
        const liveDiff = rank(b) - rank(a);
        if (liveDiff !== 0) return liveDiff;
        const aTime = Date.parse(a.final ? String(a.final.completedAt) : '') || Date.parse(a.live?.updatedAt ?? '') || 0;
        const bTime = Date.parse(b.final ? String(b.final.completedAt) : '') || Date.parse(b.live?.updatedAt ?? '') || 0;
        return bTime - aTime;
      });
      const signature = listSignature(sorted, liveInfos);
      if (signature === signatureRef.current) return;
      signatureRef.current = signature;
      setMatches(cards);
    };

    void load();
    const unsubscribeMatches = subscribeMatches(() => {
      void load();
    });
    const unsubscribeWatch = subscribeWatchStates(() => {
      void load();
    });
    const poll = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void load();
    }, 4000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      stopped = true;
      unsubscribeMatches();
      unsubscribeWatch();
      window.clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  return matches;
}

/**
 * Score state for a Supabase-backed /watch card. Returns null for other cards.
 * Polls only while the card is the active one in view.
 */
export function useBackendWatchState(match: WatchMatch, active: boolean): WatchScoreState | null {
  const isSupabase = match.source === 'supabase';
  const [state, setState] = useState<WatchScoreState | null>(() =>
    isSupabase ? match.initialState ?? null : null,
  );

  useEffect(() => {
    if (!isSupabase) return undefined;
    let stopped = false;

    const load = async () => {
      if (document.visibilityState === 'hidden') return;
      const row = await fetchMatchById(match.id);
      if (stopped || !row) return;
      setState(scoreStateFromRow(row));
    };

    void load();
    let timer: number | undefined;
    if (active) {
      timer = window.setInterval(() => void load(), 3500);
    }
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [isSupabase, active, match.id]);

  if (match.live) return watchStateFromLive(match.live);
  if (!isSupabase) return null;
  return state ?? match.initialState ?? null;
}
