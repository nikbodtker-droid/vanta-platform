import { ArrowRight, Swords } from 'lucide-react';
import type { WatchMatch, WatchScoreState, WatchSlot } from '../lib/watch';
import { WATCH_POLL_MS, watchMoney, watchPot, watchWinnerTakes } from '../lib/watch';
import { money, relativeTime } from '../lib/format';
import { Avatar } from './ui';

const POLL_LABEL = `${(WATCH_POLL_MS / 1000).toFixed(1)}s`;

function PlayerScore({
  slot,
  match,
  score,
  leader,
  final,
}: {
  slot: WatchSlot;
  match: WatchMatch;
  score: number;
  /** True for the current leader (live) or the winner (final): highlighted green/gold. */
  leader: boolean;
  final: boolean;
}) {
  const player = match[slot];
  const progress =
    match.target && match.target > 0 ? Math.max(0, Math.min(100, (score / match.target) * 100)) : null;
  return (
    <div className={`watch-score ${slot} ${leader ? 'is-leader' : ''} ${leader && final ? 'is-winner' : ''}`}>
      <div className="watch-score-top">
        <Avatar name={player.username} accent={player.accent} size={34} />
        <div className="watch-score-id">
          <span className="watch-score-slot">{slot === 'player1' ? 'Player 1' : 'Player 2'}</span>
          <strong className="watch-score-name" title={player.username}>
            {player.username}
          </strong>
        </div>
      </div>
      <div className="watch-score-bottom">
        <strong className="watch-score-num">{score}</strong>
        <span className="watch-score-unit">{match.metricLabel}</span>
        {leader && <span className="watch-lead-chip">{final ? 'WINNER' : 'LEAD'}</span>}
      </div>
      {progress !== null && (
        <div className="watch-score-progress" aria-hidden="true">
          <span style={{ width: `${progress}%` }} />
        </div>
      )}
    </div>
  );
}

/**
 * High-contrast Live AI Match Scoreboard Bar shown directly underneath the two
 * stacked Twitch players (never over the gameplay).
 */
export function WatchScoreboard({
  match,
  state,
  feePct,
  onChallenge,
}: {
  match: WatchMatch;
  state: WatchScoreState;
  /** Platform H2H fee percentage (existing setting, default 10). */
  feePct: number;
  onChallenge: () => void;
}) {
  const pot = watchPot(match.wager);
  const payout = watchWinnerTakes(match.wager, feePct);
  const isFinal = state.status === 'final' && state.winnerSlot !== null;
  const leader = isFinal ? state.winnerSlot : state.leaderSlot;
  const winner = isFinal && state.winnerSlot ? match[state.winnerSlot] : null;
  const isAi = state.source === 'ai';
  const isSupabase = state.source === 'supabase';
  const isSandbox = state.source === 'sandbox';
  const finalMeta = match.final ? ` · ${relativeTime(match.final.completedAt)}` : '';
  const winnerLabel =
    isFinal && state.winnerSlot ? `Winner: ${match[state.winnerSlot].username}, plus ${money(payout)}` : undefined;

  return (
    <section
      className={`watch-board ${isFinal ? 'is-final' : 'is-live'}`}
      aria-label={`AI match scoreboard: ${match.player1.username} versus ${match.player2.username}`}
    >
      <header className="watch-board-head">
        <div className="watch-board-title">
          <span className="watch-board-gameicon" aria-hidden="true">
            {match.gameIcon}
          </span>
          <div className="watch-board-titlecopy">
            <strong>{match.gameName}</strong>
            <span className="watch-board-sub">
              {match.formatLabel}
              <span className="watch-board-platform"> · {match.platform}</span>
            </span>
          </div>
        </div>
        {isFinal ? (
          <span className="watch-status final">FINAL{finalMeta}</span>
        ) : (
          <span className="watch-status live">
            <i className="watch-red-dot" aria-hidden="true" /> LIVE
          </span>
        )}
      </header>

      <div className="watch-board-meta">
        <span className="watch-rule">
          <Swords size={12} aria-hidden="true" /> {match.wagerRule}
        </span>
        <span
          className="watch-stake"
          title={`Total prize pool ${money(pot)} from both entries · ${feePct}% platform fee included`}
        >
          <strong>{watchMoney(match.wager)} Entry Fee</strong>
          <i aria-hidden="true">•</i>
          <span>
            Winner Takes <strong>{watchMoney(payout)}</strong>
          </span>
        </span>
      </div>

      <div className="watch-board-scores">
        <PlayerScore
          slot="player1"
          match={match}
          score={state.score1}
          leader={leader === 'player1'}
          final={isFinal}
        />
        <div className="watch-board-mid" aria-hidden="true">
          <span className="watch-vs">VS</span>
          <span className={`watch-mid-tag ${isFinal ? 'is-final' : ''}`}>
            {isFinal ? 'FINAL' : isSupabase ? 'LIVE' : isSandbox ? 'PREVIEW' : isAi ? 'AI LIVE' : 'WAITING'}
          </span>
        </div>
        <PlayerScore
          slot="player2"
          match={match}
          score={state.score2}
          leader={leader === 'player2'}
          final={isFinal}
        />
      </div>

      {isFinal && winner ? (
        <div className="watch-winner" role="status" aria-label={winnerLabel}>
          <span className="watch-winner-line">
            <span className="watch-trophy" aria-hidden="true">
              🏆
            </span>
            <span className="watch-winner-text" aria-hidden="true">
              WINNER: <strong>{winner.username}</strong>{' '}
              <span className="watch-winner-pay">(+{watchMoney(payout)})</span>
            </span>
          </span>
          <button type="button" className="btn btn-primary watch-challenge" onClick={onChallenge}>
            Challenge / Start Match
            <ArrowRight size={14} aria-hidden="true" />
          </button>
        </div>
      ) : (
        <footer
          className="watch-board-foot is-ai"
          title={
            isSupabase
              ? 'Live score from the Supabase match record. Updates in real time as players report and confirm.'
              : isSandbox
                ? 'Read-only sandbox preview. No match, wallet or prize is connected.'
                : `Polls the AI referee match feed every ${POLL_LABEL} while this match is in view.`
          }
        >
          <span className="watch-ai">
            <i className="watch-ai-dot" aria-hidden="true" />
            {isSupabase
              ? 'LIVE SCOREBOARD · SUPABASE'
              : isSandbox
                ? 'SANDBOX PREVIEW'
                : isAi
                  ? 'AI SCOREBOARD · LIVE'
                  : 'AI SCOREBOARD · WAITING'}
          </span>
          <span className="watch-foot-note">
            {isSupabase
              ? 'Realtime match sync'
              : isSandbox
                ? 'No real match or funds'
                : isAi
                  ? `Referee sync · ${POLL_LABEL}`
                  : 'Waiting for referee feed'}
          </span>
        </footer>
      )}
    </section>
  );
}
