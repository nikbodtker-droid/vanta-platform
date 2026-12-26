import { useEffect, useState } from 'react';
import type { WatchMatch } from '../lib/watch';
import { useBackend } from '../context/BackendContext';
import { disputeAiScore } from '../lib/backend';
import {
  formatSecondaryStats,
  liveStatusLabel,
  liveStatusNote,
  liveStatusTone,
  resolutionLabel,
  type WatchLiveInfo,
  type WatchLivePlayer,
} from '../lib/watchLive';

function useCountdown(deadline: string | null, active: boolean): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || !deadline) return undefined;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [deadline, active]);
  if (!deadline) return null;
  const end = Date.parse(deadline);
  if (!Number.isFinite(end)) return null;
  return Math.max(0, Math.ceil((end - now) / 1000));
}

function formatCountdown(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatUpdated(iso: string | null): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  return new Date(ts).toLocaleTimeString('en-US', { hour12: false });
}

function PlayerCell({
  player,
  side,
  live,
  won,
}: {
  player: WatchLivePlayer;
  side: 1 | 2;
  live: WatchLiveInfo;
  won: boolean;
}) {
  const masked = live.masked;
  const hasPrimary = player.primaryStat !== null || player.pointsCalculated !== null;
  const primaryValue = masked
    ? 'Pending Verification'
    : player.pointsCalculated ?? player.primaryStat;
  const secondary = formatSecondaryStats(player.secondaryStats);
  return (
    <div className={`watch-live-player p${side} ${won ? 'is-winner' : ''}`}>
      <div className="watch-live-player-top">
        <span className={`watch-stage-p p${side}`}>P{side}</span>
        <span className="watch-live-gamertag" title={player.gamertag}>
          {player.gamertag}
        </span>
        <span className={`watch-live-online ${player.isLive ? 'is-live' : ''}`}>
          <i aria-hidden="true" /> {player.isLive ? 'LIVE' : 'OFFLINE'}
        </span>
        {won && <span className="watch-live-winner-chip">WINNER</span>}
      </div>
      <div className="watch-live-primary">
        <span className="watch-live-stat-label">
          {live.status === 'AI_AUTO_SETTLED_GRACE'
            ? `AI-SUBMITTED ${player.statLabel || live.primaryLabel}`
            : player.statLabel || live.primaryLabel}
        </span>
        {masked ? (
          <strong className="watch-live-masked">
            <span aria-hidden="true">🔒</span> Pending Verification
          </strong>
        ) : hasPrimary ? (
          <strong className="watch-live-value">{Number(primaryValue).toLocaleString('en-US')}</strong>
        ) : (
          <strong className="watch-live-value is-empty">—</strong>
        )}
      </div>
      <div className="watch-live-meta">
        {secondary.length > 0 ? (
          secondary.map((item) => (
            <span key={item.label} className="watch-live-secondary">
              {item.label} <b>{masked ? '•••' : item.value}</b>
            </span>
          ))
        ) : (
          <span className="watch-live-secondary is-muted">No secondary stat yet</span>
        )}
        <span className="watch-live-ocr">
          OCR {player.ocrConfidence !== null ? `${Math.round(player.ocrConfidence * 100)}%` : '—'}
        </span>
      </div>
    </div>
  );
}

/**
 * Module D — real-time AI Vision scoreboard used on /watch whenever a
 * `watch_match_states` row exists for the match (H2H or bracket tournament).
 */
export function WatchLiveBoard({
  match,
  live,
  onChallenge,
}: {
  match: WatchMatch;
  live: WatchLiveInfo;
  onChallenge: () => void;
}) {
  const { signedIn, openAuth } = useBackend();
  const [disputeBusy, setDisputeBusy] = useState(false);
  const [disputeMsg, setDisputeMsg] = useState('');
  const isGrace = live.status === 'AI_AUTO_SETTLED_GRACE';
  const counting =
    live.status === 'BLIND_SUBMISSION' || live.status === 'TIEBREAKER_DAMAGE' || isGrace;
  const secondsLeft = useCountdown(live.blindDeadline, counting);
  const graceOpen = isGrace && (secondsLeft === null || secondsLeft > 0);
  const graceScore1 = live.player1.pointsCalculated ?? live.player1.primaryStat;
  const graceScore2 = live.player2.pointsCalculated ?? live.player2.primaryStat;
  const tone = liveStatusTone(live.status);
  const completed = live.status === 'COMPLETED';

  const handleDisputeAiScore = async () => {
    if (disputeBusy || !graceOpen) return;
    setDisputeMsg('');
    if (!signedIn) {
      setDisputeMsg('Sign in as a player in this match to dispute the AI score.');
      openAuth('signin');
      return;
    }
    setDisputeBusy(true);
    try {
      await disputeAiScore(live.settlementId, 'Player disputed the AI auto-submitted score from /watch.');
      setDisputeMsg('Dispute submitted — escrow frozen and staff case opened.');
    } catch (error) {
      setDisputeMsg(error instanceof Error ? error.message : String(error));
    } finally {
      setDisputeBusy(false);
    }
  };
  const finalScores =
    completed && live.winnerSlot
      ? {
          player1: live.player1.pointsCalculated ?? live.player1.primaryStat ?? 0,
          player2: live.player2.pointsCalculated ?? live.player2.primaryStat ?? 0,
        }
      : null;
  const winnerName =
    live.winnerSlot === 'player1'
      ? live.player1.gamertag
      : live.winnerSlot === 'player2'
        ? live.player2.gamertag
        : null;

  return (
    <section
      className={`watch-live-board tone-${tone}`}
      aria-label={`AI Vision realtime scoreboard: ${live.gameTitle}`}
      style={{ '--live-accent': live.gameAccent } as React.CSSProperties}
    >
      <header className="watch-live-head">
        <div className="watch-live-title">
          <span className="watch-live-game-icon" aria-hidden="true">
            {live.gameIcon}
          </span>
          <div>
            <strong>{live.gameTitle}</strong>
            <span>
              {live.matchType === 'TOURNAMENT' ? 'BRACKET TOURNAMENT' : 'HEAD-TO-HEAD'}
              {live.roundNo > 0 ? ` · ROUND ${live.roundNo}` : ''}
              {live.overtimeRound > 0 ? ` · OVERTIME ${live.overtimeRound}` : ''}
            </span>
          </div>
        </div>
        <div className="watch-live-chips">
          <span className={`watch-live-status is-${tone}`}>
            <i aria-hidden="true" /> {liveStatusLabel(live.status, live.masked)}
          </span>
          {live.escrowLocked && <span className="watch-live-chip">ESCROW LOCKED</span>}
          <span className="watch-live-chip is-mono">{live.matchType}</span>
        </div>
      </header>

      <div className="watch-live-grid">
        <PlayerCell
          player={live.player1}
          side={1}
          live={live}
          won={completed && live.winnerSlot === 'player1'}
        />
        <div className="watch-live-center" aria-hidden={false}>
          {finalScores ? (
            <div className="watch-live-final">
              <span className="watch-live-final-label">FINAL</span>
              <strong>
                {finalScores.player1.toLocaleString('en-US')} – {finalScores.player2.toLocaleString('en-US')}
              </strong>
              {winnerName ? (
                <span className="watch-live-final-winner">{winnerName} wins</span>
              ) : (
                <span className="watch-live-final-winner">No winner</span>
              )}
            </div>
          ) : isGrace ? (
            <div className="watch-live-countdown is-grace">
              <span>10:00 AI SCORE DISPUTE WINDOW</span>
              <strong>{secondsLeft !== null && secondsLeft > 0 ? formatCountdown(secondsLeft) : '00:00'}</strong>
              <small>{secondsLeft !== null && secondsLeft > 0 ? 'until auto-finalize' : 'finalizing…'}</small>
            </div>
          ) : counting && secondsLeft !== null ? (
            <div className="watch-live-countdown">
              <span>{live.status === 'TIEBREAKER_DAMAGE' ? 'DAMAGE WINDOW' : '10:00 BLIND SUBMISSION COUNTDOWN'}</span>
              <strong>{secondsLeft > 0 ? formatCountdown(secondsLeft) : '00:00'}</strong>
              <small>
                {secondsLeft > 0
                  ? live.status === 'TIEBREAKER_DAMAGE'
                    ? 'until tie-break settlement'
                    : 'until blind timer ends'
                  : 'auto-settling…'}
              </small>
            </div>
          ) : live.status === 'OVERTIME_REPLAY' ? (
            <div className="watch-live-countdown is-overtime">
              <span>OVERTIME</span>
              <strong>REPLAY</strong>
              <small>Blind window reopens after the replay</small>
            </div>
          ) : (
            <div className="watch-live-countdown is-idle">
              <span>AI VISION</span>
              <strong>{live.status === 'PRE_MATCH' ? 'STANDBY' : live.status === 'DISPUTED' ? 'REVIEW' : 'TRACKING'}</strong>
              <small>{live.primaryLabel}</small>
            </div>
          )}
        </div>
        <PlayerCell
          player={live.player2}
          side={2}
          live={live}
          won={completed && live.winnerSlot === 'player2'}
        />
      </div>

      {isGrace && (
        <div className="watch-live-grace-bar">
          <div className="watch-live-grace-score">
            <span>AI-SUBMITTED SCORE</span>
            <strong>
              {live.player1.gamertag} {graceScore1 ?? '—'} – {graceScore2 ?? '—'} {live.player2.gamertag}
            </strong>
            <small>Official AI result unless a player presses Dispute AI Score before 00:00.</small>
          </div>
          <button
            type="button"
            className="watch-live-dispute-btn"
            onClick={handleDisputeAiScore}
            disabled={disputeBusy || !graceOpen}
          >
            {disputeBusy ? 'Submitting dispute…' : graceOpen ? 'Dispute AI Score' : 'Dispute Window Closed'}
          </button>
          {disputeMsg && (
            <span className="watch-live-dispute-msg" role="status">
              {disputeMsg}
            </span>
          )}
        </div>
      )}

      <p className="watch-live-note">{liveStatusNote(live)}</p>

      <footer className="watch-live-foot">
        <span className="watch-live-ai-tag">
          <i aria-hidden="true" /> AI VISION · SUPABASE REALTIME
        </span>
        <span className={`watch-live-latency ${live.syncLatencySec > 8 ? 'is-slow' : ''}`}>
          SYNC LATENCY {live.syncLatencySec.toFixed(1)}s
        </span>
        {live.tieBreakerKind !== 'none' && (
          <span className="watch-live-chip">
            {live.tieBreakerKind === 'sports' ? 'OT REPLAY RULE' : 'TOTAL DAMAGE TIE-BREAK'}
          </span>
        )}
        {completed && live.resolutionRule && (
          <span className="watch-live-chip">{resolutionLabel(live.resolutionRule)}</span>
        )}
        <span className="watch-live-updated">Updated {formatUpdated(live.updatedAt)}</span>
        {completed && (match.source === 'supabase' || live.matchType === 'TOURNAMENT') && (
          <button type="button" className="watch-live-cta" onClick={onChallenge}>
            {live.matchType === 'TOURNAMENT' ? 'View Tournament' : 'Match Room'}
          </button>
        )}
      </footer>
    </section>
  );
}
