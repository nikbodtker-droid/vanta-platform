import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Gamepad2,
  Plus,
  RotateCcw,
  ShieldAlert,
  Swords,
  Users,
  Wallet,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { Tone } from '../components/ui';
import type { UserMatch } from '../types';
import { NEW_PLAYER_THRESHOLD } from '../data/games';
import { findPlayer } from '../data/seed';
import { pctLabel } from '../lib/fees';
import { captainEscrowAmount } from '../lib/teamMatch';
import { countdownParts, money, timerClock } from '../lib/format';
import { gameArt } from '../lib/platform';
import { useNow } from '../hooks/useNow';
import {
  Avatar,
  NewPlayerBadge,
  PlatformChip,
  ProgressBar,
  SrPill,
} from '../components/ui';
import { WinReceiptButton } from '../components/WinReceiptButton';

type MatchTab = 'all' | 'action' | 'active' | 'completed';

function isActionable(match: UserMatch): boolean {
  return match.status === 'awaiting_confirmation' && match.reportSubmittedBy === 'opponent';
}

function statusInfo(match: UserMatch): { label: string; tone: Tone; icon: LucideIcon } {
  switch (match.status) {
    case 'pending_teammate':
      return { label: 'PENDING_TEAMMATE · INVITE SENT', tone: 'amber', icon: Clock };
    case 'open':
      return { label: 'OPEN · WAITING FOR OPPONENT', tone: 'cyan', icon: Clock };
    case 'in_progress':
      return { label: 'LIVE · IN PROGRESS', tone: 'cyan', icon: Swords };
    case 'awaiting_confirmation':
      return { label: 'AWAITING CONFIRMATION', tone: 'amber', icon: Clock };
    case 'disputed':
      return { label: 'DISPUTED · UNDER REVIEW', tone: 'crimson', icon: ShieldAlert };
    case 'completed':
      return match.result === 'win'
        ? { label: 'VICTORY · PAID', tone: 'emerald', icon: CheckCircle2 }
        : { label: 'DEFEAT', tone: 'crimson', icon: XCircle };
    case 'cancelled':
      if (
        match.team &&
        (match.team.inviteStatus === 'declined' ||
          match.team.inviteStatus === 'expired' ||
          match.team.inviteStatus === 'cancelled')
      ) {
        return {
          label: `INVITE ${match.team.inviteStatus.toUpperCase()} · 100% REFUNDED`,
          tone: 'violet',
          icon: RotateCcw,
        };
      }
      return match.mutualCancel?.cancelledAt
        ? { label: 'MUTUAL CANCEL · 100% REFUNDED', tone: 'violet', icon: RotateCcw }
        : { label: 'CANCELLED · REFUNDED', tone: 'violet', icon: RotateCcw };
    case 'voided':
      return { label: 'VOIDED · REFUNDED', tone: 'violet', icon: RotateCcw };
    case 'expired':
      return { label: 'EXPIRED · 100% REFUNDED', tone: 'amber', icon: Clock };
    default:
      return { label: 'MATCH', tone: 'cyan', icon: Gamepad2 };
  }
}

function matchPriority(match: UserMatch): number {
  if (isActionable(match)) return 0;
  if (match.status === 'pending_teammate') return 1;
  if (match.status === 'in_progress') return 2;
  if (match.status === 'awaiting_confirmation') return 3;
  if (match.status === 'disputed') return 4;
  if (match.status === 'open') return 5;
  if (match.status === 'completed') return 6;
  return 7;
}

function MatchCard({ match, now }: { match: UserMatch; now: number }) {
  const navigate = useNavigate();
  const { gameOf, db } = useApp();
  const game = gameOf(match.game);
  const opponent = findPlayer(match.opponentId);
  const team = match.team ?? null;
  const teammatePlayer = team ? findPlayer(team.teammateId) : undefined;
  const inviteRemainingMs = team ? Math.max(0, team.inviteExpiresAt - now) : 0;
  const showTeammateSlot =
    !opponent &&
    Boolean(team) &&
    match.status !== 'cancelled' &&
    match.status !== 'voided' &&
    match.status !== 'expired';
  const info = statusInfo(match);
  const StatusIcon = info.icon;
  const actionable = isActionable(match);

  const remainingMs =
    match.confirmationDeadline !== null ? Math.max(0, match.confirmationDeadline - now) : 0;
  const confirmWindowMs =
    match.confirmationDeadline !== null && match.reportSubmittedAt !== null
      ? Math.max(60_000, match.confirmationDeadline - match.reportSubmittedAt)
      : db.rules.scoreConfirmMins * 60 * 1000;
  const confirmPct = Math.max(0, Math.min(100, (remainingMs / confirmWindowMs) * 100));

  const deadlineMs = Math.max(0, match.matchDeadline - now);
  const deadline = countdownParts(match.matchDeadline, now);
  const hasScore = match.myScore !== null && match.oppScore !== null;
  const isWin = match.status === 'completed' && match.result === 'win';

  let timerText = '';
  if (match.status === 'pending_teammate' && team) {
    timerText = `${timerClock(inviteRemainingMs)} left for ${team.teammateUsername} to accept · 100% refund if declined or expired`;
  } else if (match.status === 'in_progress') {
    timerText = deadline.expired ? 'Match window ended' : `${timerClock(deadlineMs)} left in match window`;
  } else if (match.status === 'awaiting_confirmation') {
    timerText =
      match.tiebreaker === 'Highest Damage' && match.myScore !== null && match.myScore === match.oppScore
        ? `Tied ${match.myScore}–${match.oppScore} · submit damage to settle`
        : `${timerClock(remainingMs)} left to confirm`;
  } else if (match.status === 'open') {
    timerText = 'Entry reserved · waiting for an opposing duo';
  } else if (match.status === 'disputed') {
    timerText = 'Evidence locked · review within 24h';
  } else if (match.status === 'completed') {
    timerText = `Match completed · ${match.roomCode}`;
  } else if (match.status === 'voided') {
    timerText = 'Match voided by staff · entry refunded';
  } else if (match.status === 'expired') {
    timerText = 'Match expired · no score submitted · 100% refunded ($0 fee, no SR penalty)';
  } else if (match.mutualCancel?.cancelledAt) {
    timerText = 'Mutual cancel · 100% refunded ($0 fee)';
  } else {
    timerText = 'Entry refunded to original wallet buckets';
  }

  return (
    <article
      className={`match-card glass-panel ${actionable ? 'needs-action' : ''} ${
        match.status === 'completed' ? (isWin ? 'won' : 'lost') : ''
      }`}
    >
      <div
        className="mc-art"
        style={{
          backgroundImage: `linear-gradient(90deg, rgba(7,9,14,.95) 0%, rgba(7,9,14,.72) 52%, rgba(7,9,14,.3) 100%), url("${gameArt(game)}")`,
        }}
      >
        <div className="mc-art-top">
          <span className="cc-game-pill">
            <i style={{ background: game.accent }} />
            {game.name}
          </span>
          <span className={`status-pill ${info.tone}`}>
            <StatusIcon size={12} />
            {info.label}
          </span>
        </div>
        <div className="mc-art-bottom">
          <strong>{match.format}</strong>
          <span>
            {match.platform} · {match.roomCode}
          </span>
        </div>
      </div>

      <div className="mc-body">
        <div className="mc-main">
          <div className="mc-opponent">
            {opponent ? (
              <Avatar name={opponent.username} accent={opponent.accent} size={48} />
            ) : showTeammateSlot && teammatePlayer && team ? (
              <Avatar name={team.teammateUsername} accent={teammatePlayer.accent} size={48} />
            ) : (
              <span className="avatar-placeholder">
                <Users size={20} />
              </span>
            )}
            <div className="mc-opponent-copy">
              <span className="field-label">
                {opponent
                  ? team
                    ? 'VS OPPOSING DUO'
                    : 'VS OPPONENT'
                  : showTeammateSlot
                    ? 'YOUR 2V2 TEAMMATE'
                    : 'CUSTOM MATCH'}
              </span>
              <div className="mc-opponent-name">
                <strong>
                  {opponent
                    ? team && team.opponentTeammateUsername
                      ? `${opponent.username} & ${team.opponentTeammateUsername}`
                      : opponent.username
                    : showTeammateSlot && team
                      ? team.teammateUsername
                      : match.status === 'cancelled'
                        ? 'Match cancelled'
                        : match.status === 'voided'
                          ? 'Match voided · entry refunded'
                          : team
                            ? `Waiting for opposing duo`
                            : 'Waiting for an opponent'}
                </strong>
                {opponent && opponent.wins + opponent.losses < NEW_PLAYER_THRESHOLD && (
                  <NewPlayerBadge />
                )}
              </div>
              {opponent ? (
                <div className="mc-opponent-tags">
                  <PlatformChip platform={opponent.platform} showLabel={false} />
                  <SrPill sr={opponent.sr} showTier={false} />
                  {team && team.opponentTeammateUsername && (
                    <span className="mc-opponent-sub">· Duo partner {team.opponentTeammateUsername}</span>
                  )}
                </div>
              ) : showTeammateSlot && teammatePlayer && team ? (
                <>
                  <div className="mc-opponent-tags">
                    <PlatformChip platform={teammatePlayer.platform} showLabel={false} />
                    <SrPill sr={teammatePlayer.sr} showTier={false} />
                  </div>
                  <span className="mc-opponent-sub">
                    {team.inviteStatus === 'pending'
                      ? `Invite pending · 15-min timer · you paid ${money(team.captainEntryPaid)}`
                      : `Teammate locked · Total Prize Pool ${money(team.totalPot)}`}
                  </span>
                </>
              ) : (
                <span className="mc-opponent-sub">
                  {match.status === 'cancelled'
                    ? 'Entry returned to wallet'
                    : match.status === 'expired'
                      ? 'Entry refunded 100% to original wallet buckets'
                      : team
                        ? 'Your 2v2 challenge is live in the open feed'
                        : 'Your challenge is live in the open feed'}
                </span>
              )}
            </div>
          </div>

          <div className="mc-scoreboard">
            {hasScore ? (
              <div className={`mc-score ${isWin ? 'win' : match.status === 'completed' ? 'loss' : ''}`}>
                <span>YOU</span>
                <strong>{match.myScore}</strong>
                <em>–</em>
                <strong>{match.oppScore}</strong>
                <span>OPP</span>
              </div>
            ) : (
              <div className="mc-score pending">
                <Clock size={15} />
                <span>
                  {match.status === 'pending_teammate'
                    ? 'Teammate invite pending'
                    : match.status === 'open'
                      ? team
                        ? 'Waiting for opposing duo'
                        : 'No opponent yet'
                      : 'Score not reported'}
                </span>
              </div>
            )}
            {match.status === 'awaiting_confirmation' && (
              <span className="mc-report-note">
                {match.tiebreaker === 'Highest Damage' && (match.myScore ?? 0) === (match.oppScore ?? 0)
                  ? `Tied ${match.myScore}–${match.oppScore} reported — submit damage`
                  : match.reportSubmittedBy === 'opponent'
                    ? `${opponent?.username ?? 'Opponent'} reported this score`
                    : 'You reported this score'}
              </span>
            )}
            {match.status === 'in_progress' && match.tieRedo && (
              <span className="mc-report-note">
                Tie {match.tieRedo.myScore}–{match.tieRedo.oppScore} reported — redo the match
              </span>
            )}
            {match.status === 'in_progress' && match.tiebreak && match.tiebreak.myDamage == null && (
              <span className="mc-report-note">
                Tied {match.tiebreak.myScore}–{match.tiebreak.oppScore} — submit damage
              </span>
            )}
          </div>

          <div className="mc-stakes">
            {team ? (
              <>
                <div>
                  <span>TOTAL PRIZE POOL</span>
                  <strong>{money(match.pot)}</strong>
                </div>
                <div>
                  <span>
                    {isWin ? 'PAID TO YOU' : `YOUR WIN SHARE · ${team.captainSharePct}%`}
                  </span>
                  <strong className={isWin ? 'emerald' : match.status === 'completed' ? 'muted' : 'emerald'}>
                    {isWin ? `+${money(team.captainPaid ?? team.captainPayout)}` : money(team.captainPayout)}
                  </strong>
                </div>
              </>
            ) : (
              <>
                <div>
                  <span>ENTRY</span>
                  <strong>{money(match.entryFee)}</strong>
                </div>
                <div>
                  <span>{isWin ? 'PAID TO YOU' : 'NET PRIZE'}</span>
                  <strong className={isWin ? 'emerald' : match.status === 'completed' ? 'muted' : 'emerald'}>
                    {isWin ? `+${money(match.netPayout)}` : money(match.netPayout)}
                  </strong>
                </div>
              </>
            )}
          </div>
        </div>

        {actionable && (
          <div className="mc-action-strip">
            <div className="mc-action-copy">
              <span className="live-dot amber" />
              <span>
                <strong>Your confirmation is needed.</strong> Confirm Score or submit the matching
                score to settle instantly — or dispute with evidence before the{' '}
                {db.rules.scoreConfirmMins}-minute fallback timer hits 00:00.
              </span>
            </div>
            <div className="mc-mini-progress">
              <ProgressBar
                value={confirmPct}
                tone={remainingMs < 5 * 60 * 1000 ? 'crimson' : 'amber'}
                height={5}
              />
              <span className="mono">{match.confirmationDeadline === null ? 'PAUSED' : timerClock(remainingMs)}</span>
            </div>
          </div>
        )}

        {match.status === 'awaiting_confirmation' && !actionable && (
          <div className="mc-action-strip passive">
            <div className="mc-action-copy">
              <Clock size={14} />
              <span>
                Waiting for <strong>{opponent?.username ?? 'opponent'}</strong> to confirm. If they confirm or
                submit the same score, funds release instantly. Otherwise the {db.rules.scoreConfirmMins}-minute
                silent-opponent fallback auto-confirms at 00:00.
              </span>
            </div>
            <div className="mc-mini-progress">
              <ProgressBar
                value={confirmPct}
                tone={remainingMs < 5 * 60 * 1000 ? 'crimson' : 'amber'}
                height={5}
              />
              <span className="mono">{match.confirmationDeadline === null ? 'PAUSED' : timerClock(remainingMs)}</span>
            </div>
          </div>
        )}

        <div className="mc-foot">
          <div className="mc-meta">
            <span>
              <Clock size={13} /> {timerText}
            </span>
          </div>
          <div className="mc-actions">
            {match.status === 'completed' && match.result === 'win' && (
              <WinReceiptButton compact matchId={match.id} />
            )}
            {match.status === 'pending_teammate' && (
              <Link to={`/matches/${match.id}?invite=1`} className="btn btn-primary btn-sm">
                View Teammate Invite
                <ArrowUpRight size={15} />
              </Link>
            )}
            {match.status === 'open' && (
              <Link to={`/matches/${match.id}`} className="btn btn-primary btn-sm">
                {team ? 'Open 2v2 Lobby' : 'Open Lobby'}
                <ArrowUpRight size={15} />
              </Link>
            )}
            {match.status === 'in_progress' && (
              <Link to={`/matches/${match.id}`} className="btn btn-primary btn-sm">
                Enter Match Room
                <ArrowUpRight size={15} />
              </Link>
            )}
            {match.status === 'awaiting_confirmation' && actionable && (
              <>
                <Link to={`/matches/${match.id}?dispute=1`} className="btn btn-ghost btn-sm">
                  Dispute
                </Link>
                <button
                  type="button"
                  className="btn btn-cash btn-sm"
                  onClick={() => navigate(`/matches/${match.id}`)}
                >
                  Review &amp; Confirm
                  <ArrowUpRight size={15} />
                </button>
              </>
            )}
            {match.status === 'awaiting_confirmation' && !actionable && (
              <Link to={`/matches/${match.id}`} className="btn btn-ghost btn-sm">
                Open Match Room
                <ArrowUpRight size={15} />
              </Link>
            )}
            {match.status === 'disputed' && (
              <Link to={`/matches/${match.id}`} className="btn btn-ghost btn-sm">
                View Dispute
                <ArrowUpRight size={15} />
              </Link>
            )}
            {match.status === 'completed' && (
              <Link to={`/matches/${match.id}`} className="btn btn-ghost btn-sm">
                Match Summary
                <ArrowUpRight size={15} />
              </Link>
            )}
            {(match.status === 'cancelled' || match.status === 'voided' || match.status === 'expired') && (
              <Link to="/play" className="btn btn-primary btn-sm">
                Find New Match
                <ArrowUpRight size={15} />
              </Link>
            )}
            {match.status === 'voided' && (
              <Link to={`/matches/${match.id}`} className="btn btn-ghost btn-sm">
                Match Summary
                <ArrowUpRight size={15} />
              </Link>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

export function MyMatchesPage() {
  const { db } = useApp();
  const now = useNow(1000);
  const windowHoursLabel =
    db.rules.matchExpirationMins % 60 === 0
      ? `${db.rules.matchExpirationMins / 60} hours`
      : `${db.rules.matchExpirationMins} minutes`;
  const windowAdjective =
    db.rules.matchExpirationMins % 60 === 0
      ? `${db.rules.matchExpirationMins / 60}-hour`
      : `${db.rules.matchExpirationMins}-minute`;
  const windowClock = `${String(Math.floor(db.rules.matchExpirationMins / 60)).padStart(2, '0')}:${String(db.rules.matchExpirationMins % 60).padStart(2, '0')}:00`;
  const matchWindowLabel = `${windowHoursLabel} (${windowClock})`;
  const [tab, setTab] = useState<MatchTab>('all');

  const matches = db.matches;
  const activeStatuses = ['pending_teammate', 'open', 'in_progress', 'awaiting_confirmation', 'disputed'];
  const actionCount = matches.filter(isActionable).length;
  const activeCount = matches.filter((match) => activeStatuses.includes(match.status)).length;
  const completedCount = matches.filter((match) => match.status === 'completed').length;
  const lockedStake = matches
    .filter((match) => activeStatuses.includes(match.status))
    .reduce((sum, match) => sum + captainEscrowAmount(match), 0);
  const netWon = matches
    .filter((match) => match.status === 'completed' && match.result === 'win')
    .reduce(
      (sum, match) =>
        sum + (match.team ? (match.team.captainPaid ?? match.team.captainPayout) : match.netPayout),
      0,
    );

  const visible = useMemo(() => {
    return [...matches]
      .filter((match) => {
        if (tab === 'action') return isActionable(match);
        if (tab === 'active') {
          return ['pending_teammate', 'open', 'in_progress', 'awaiting_confirmation', 'disputed'].includes(
            match.status,
          );
        }
        if (tab === 'completed') return match.status === 'completed';
        return true;
      })
      .sort((a, b) => {
        const diff = matchPriority(a) - matchPriority(b);
        return diff !== 0 ? diff : b.createdAt - a.createdAt;
      });
  }, [matches, tab]);

  const tabs: Array<{ id: MatchTab; label: string; count: number }> = [
    { id: 'all', label: 'All Matches', count: matches.length },
    { id: 'action', label: 'Needs Action', count: actionCount },
    { id: 'active', label: 'Active', count: activeCount },
    { id: 'completed', label: 'Completed', count: completedCount },
  ];

  return (
    <div className="page matches-page">
      <div className="container">
        <header className="matches-head">
          <div>
            <span className="eyebrow">
              <span className="live-dot" /> MATCH CONTROL // YOUR ROOMS
            </span>
            <h1>
              MY MATCHES<span className="grad-cyan">.</span>
            </h1>
            <p>
              Confirm scores, jump into live rooms, and track every prize. Matches must be played and a
              score reported within {matchWindowLabel} of acceptance. If no score is submitted when the{' '}
              {windowAdjective} timer expires, both players automatically receive a 100% full refund ($0
              fee). When both players report or confirm the same score, funds release instantly.
              Otherwise, the opponent has {db.rules.scoreConfirmMins} minutes to confirm or dispute
              before the score auto-confirms.
            </p>
          </div>
          <div className="matches-head-actions">
            <Link to="/wallet" className="btn btn-ghost">
              <Wallet size={16} />
              Wallet
            </Link>
            <Link to="/play" className="btn btn-primary">
              <Plus size={17} />
              Find New Match
            </Link>
          </div>
        </header>

        <div className="matches-stats">
          <div className={`matches-stat glass-panel ${actionCount > 0 ? 'attention' : ''}`}>
            <span className="matches-stat-icon amber">
              <Clock size={18} />
            </span>
            <div>
              <span>NEEDS YOUR ACTION</span>
              <strong>{actionCount}</strong>
              <em>{actionCount > 0 ? 'Confirm or dispute a reported score' : 'You are all caught up'}</em>
            </div>
          </div>
          <div className="matches-stat glass-panel">
            <span className="matches-stat-icon cyan">
              <Swords size={18} />
            </span>
            <div>
              <span>IN LIVE ENTRIES</span>
              <strong>{money(lockedStake)}</strong>
              <em>Locked across active matches</em>
            </div>
          </div>
          <div className="matches-stat glass-panel">
            <span className="matches-stat-icon emerald">
              <CheckCircle2 size={18} />
            </span>
            <div>
              <span>H2H NET PRIZES · DEMO HISTORY</span>
              <strong className="emerald">{money(netWon)}</strong>
              <em>After {pctLabel(db.settings.h2hFeePct)} fees · completed H2H wins</em>
            </div>
          </div>
        </div>

        <div className="match-tabs" role="tablist" aria-label="Filter matches">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={`match-tab ${tab === item.id ? 'active' : ''} ${item.id === 'action' && item.count > 0 ? 'has-action' : ''}`}
              onClick={() => setTab(item.id)}
            >
              {item.label}
              <span className="tab-count">{item.count}</span>
            </button>
          ))}
        </div>

        {visible.length > 0 ? (
          <div className="matches-list">
            {visible.map((match) => (
              <MatchCard key={match.id} match={match} now={now} />
            ))}
          </div>
        ) : (
          <div className="empty-state glass-panel">
            <span className="empty-icon">
              <Gamepad2 size={26} />
            </span>
            <h3>
              {tab === 'action'
                ? 'Nothing needs your confirmation.'
                : tab === 'completed'
                  ? 'No completed matches yet.'
                  : tab === 'active'
                    ? 'No active matches right now.'
                    : 'No matches yet.'}
            </h3>
            <p>Jump into the Head-to-Head lobby and lock in your next match.</p>
            <Link to="/play" className="btn btn-primary">
              <Plus size={16} />
              Find a Match
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
