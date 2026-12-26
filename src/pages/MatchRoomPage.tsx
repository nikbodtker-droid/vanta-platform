import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  FileVideo,
  Handshake,
  Info,
  Link2,
  MessageSquareLock,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Swords,
  Trophy,
  UserCheck,
  UserPlus,
  Users,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { GameRulesPanel } from '../components/GameRulesPanel';
import { MatchChat } from '../components/MatchChat';
import { TeammateInviteModal } from '../components/TeammateInviteModal';
import { WinReceiptButton } from '../components/WinReceiptButton';
import { h2hRoomKey } from '../lib/chat';
import { gamertagRequirement, linkedGamertag } from '../lib/gamertags';
import { pctLabel } from '../lib/fees';
import { captainEscrowAmount, teammateLinkedGamertag } from '../lib/teamMatch';
import { bucketLabel, h2hVipCashback, splitSentence } from '../lib/monetization';
import type { AccountKey, UserMatch } from '../types';
import { findPlayer } from '../data/seed';
import {
  formatBadge,
  formatMetaOf,
  formatRulePills,
  gameHeroArt,
  officialTiebreaker as officialTiebreakerOf,
} from '../lib/platform';
import { isSportsGame } from '../lib/rulebooks';
import {
  MODERATE_RISK_LABEL,
  RESTRICTED_TEAMS_LABEL,
  disclaimerFor,
  isModerateRisk,
  restrictedTeamsSummary,
} from '../data/gameCatalog';
import {
  countdownParts,
  formatBytes,
  formatDateTime,
  money,
  relativeTime,
  timerClock,
} from '../lib/format';
import { useNow } from '../hooks/useNow';
import { DisputeModal } from '../components/DisputeModal';
import { ScoutingCard } from '../components/ScoutingCard';
import { isTiebreakPending } from '../lib/settlement';
import type { Tone } from '../components/ui';
import {
  Avatar,
  CopyButton,
  PlatformChip,
  ProgressBar,
  SrPill,
  StepIndicator,
} from '../components/ui';

const PROGRESS_STEPS = ['Entry Locked', 'Play Match', 'Report Score', 'Confirm & Get Paid'];

function windowMinsAdjective(mins: number): string {
  return mins % 60 === 0 ? `${mins / 60}-hour` : `${mins}-minute`;
}

function statusInfo(match: UserMatch): { label: string; tone: Tone; icon: LucideIcon } {
  switch (match.status) {
    case 'pending_teammate':
      return { label: 'PENDING_TEAMMATE · INVITE SENT', tone: 'amber', icon: Clock };
    case 'open':
      return {
        label: match.team ? 'OPEN · WAITING FOR OPPOSING DUO' : 'OPEN · WAITING FOR OPPONENT',
        tone: 'cyan',
        icon: Clock,
      };
    case 'in_progress':
      return { label: 'LIVE · IN PROGRESS', tone: 'cyan', icon: Swords };
    case 'awaiting_confirmation':
      return { label: 'AWAITING CONFIRMATION', tone: 'amber', icon: Clock };
    case 'disputed':
      return { label: 'DISPUTED · UNDER REVIEW', tone: 'crimson', icon: ShieldAlert };
    case 'completed':
      return match.result === 'win'
        ? { label: 'VICTORY · PAID', tone: 'emerald', icon: CheckCircle2 }
        : { label: 'DEFEAT', tone: 'crimson', icon: Swords };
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
        ? { label: 'MUTUAL CANCEL · 100% REFUNDED', tone: 'violet', icon: Handshake }
        : { label: 'CANCELLED · REFUNDED', tone: 'violet', icon: RotateCcw };
    case 'voided':
      return { label: 'VOIDED · REFUNDED', tone: 'violet', icon: RotateCcw };
    case 'expired':
      return { label: 'EXPIRED · 100% REFUNDED', tone: 'amber', icon: Clock };
    default:
      return { label: 'MATCH', tone: 'cyan', icon: Swords };
  }
}

function progressIndex(match: UserMatch): number {
  if (match.status === 'pending_teammate') return 0;
  if (match.status === 'open') return 0;
  if (match.status === 'in_progress') return 1;
  if (match.status === 'awaiting_confirmation') return 2;
  if (match.status === 'disputed') return 3;
  if (match.status === 'completed') return 4;
  if (match.status === 'expired') return 1;
  return 0;
}

function signedSr(delta: number): string {
  return `${delta > 0 ? '+' : '−'}${Math.abs(delta)} SR`;
}

function settlementLabel(method: NonNullable<UserMatch['settledBy']>): string {
  switch (method) {
    case 'confirm':
      return 'Confirmed by both players · instant release';
    case 'matching_score':
      return 'Matching scores agreed · instant release';
    case 'auto':
      return 'Auto-confirmed at 00:00 · silent-opponent fallback';
    case 'sandbox':
      return 'Opponent confirmed · sandbox instant release';
    case 'tiebreak':
      return 'Resolved by Highest Damage tiebreaker';
    case 'staff':
      return 'Settled by staff dispute ruling';
  }
}

function progressCaption(match: UserMatch, opponentName: string, windowLabel: string): string {
  if (match.tiebreak && match.tiebreak.myDamage == null && match.tiebreaker === 'Highest Damage') {
    return `Tied ${match.tiebreak.myScore}–${match.tiebreak.oppScore} reported. Submit the damage for both players — the higher damage wins the match.`;
  }
  if (
    match.status === 'awaiting_confirmation' &&
    match.tiebreaker === 'Highest Damage' &&
    match.myScore !== null &&
    match.myScore === match.oppScore
  ) {
    return `${opponentName} reported a tied score ${match.myScore}–${match.oppScore}. Submit the damage for both players — the higher damage wins the match. The tiebreaker settles the match; the confirmation timer does not auto-confirm a tie.`;
  }
  switch (match.status) {
    case 'pending_teammate':
      return `Team entry escrowed for your ${match.team?.teammateUsername ?? 'teammate'} invite. They have 15 minutes to accept — decline or expiry cancels the match and refunds the Captain 100% ($0 fee).`;
    case 'open':
      return match.team
        ? `Teammate locked. Your 2v2 challenge is live in the open feed. Play starts when an opposing duo accepts.`
        : 'Entry reserved. Your custom match is live in the open feed. Play starts when an opponent accepts.';
    case 'in_progress':
      return `Entry locked. Party up with ${opponentName} and report a score within ${windowLabel}.`;
    case 'awaiting_confirmation':
      return match.reportSubmittedBy === 'opponent'
        ? `${opponentName} reported the score. Confirm or submit the matching score for instant release, or dispute with evidence before 00:00.`
        : `Score reported. If ${opponentName} confirms or submits the same score, funds release instantly. Otherwise 00:00 auto-confirms.`;
    case 'disputed':
      return 'Evidence is locked. The Fair Play team reviews both sides within 24 hours.';
    case 'completed':
      return 'Match settled. Prizes and fees are posted to your wallet ledger.';
    case 'voided':
      return 'Match voided by staff. Both entry fees were refunded.';
    case 'expired':
      return 'Match expired: no score was submitted before 00:00:00. Both players received a 100% full refund ($0 fee, no SR penalty).';
    default:
      if (
        match.team &&
        (match.team.inviteStatus === 'declined' ||
          match.team.inviteStatus === 'expired' ||
          match.team.inviteStatus === 'cancelled')
      ) {
        return `Teammate invite ${match.team.inviteStatus}. Match cancelled and the Captain was refunded ${money(captainEscrowAmount(match))} (100%, $0 fee).${match.team.teammateEntryPaid > 0 ? ` ${match.team.teammateUsername}'s Split Entry share ${money(match.team.teammateEntryPaid)} was also returned to their wallet.` : ''}`;
      }
      return match.mutualCancel?.cancelledAt
        ? 'Mutual cancel agreed by both players. 100% refunded — $0 fee.'
        : 'Match cancelled. Your entry fee was refunded to its original wallet buckets.';
  }
}

export function MatchRoomPage() {
  const { id } = useParams<{ id: string }>();
  const {
    db,
    profile,
    submitScore,
    submitTiebreakDamage,
    confirmScore,
    simulateOpponentConfirm,
    fastForwardMatchTimer,
    toggleStreamReady,
    cancelOpenMatch,
    cancelTeamInvite,
    expireTeammateInviteNow,
    simulateOpponentAccept,
    simulateOpponentJoinRequest,
    approveJoinRequest,
    declineJoinRequest,
    requestMutualCancel,
    withdrawMutualCancel,
    simulateOpponentMutualCancel,
    approveMutualCancel,
    declineMutualCancel,
    gameOf,
    formatOf,
  } = useApp();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const chatRef = useRef<HTMLElement>(null);
  const now = useNow(1000);
  const h2hPctLabel = pctLabel(db.settings.h2hFeePct);

  const match = db.matches.find((item) => item.id === id);
  const [searchParamsApplied, setSearchParamsApplied] = useState(false);
  const [disputeOpen, setDisputeOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteCancelArmed, setInviteCancelArmed] = useState(false);
  const [myScoreStr, setMyScoreStr] = useState('');
  const [oppScoreStr, setOppScoreStr] = useState('');
  const [scoreError, setScoreError] = useState('');
  const [confirmError, setConfirmError] = useState('');
  const [damageStr, setDamageStr] = useState('');
  const [oppDamageStr, setOppDamageStr] = useState('');
  const [damageError, setDamageError] = useState('');
  const [cancelArmed, setCancelArmed] = useState(false);
  const [disputePrefill, setDisputePrefill] = useState<{ details: string; reason: string } | null>(null);

  const canDispute =
    Boolean(match) &&
    (match!.status === 'in_progress' ||
      (match!.status === 'awaiting_confirmation' && match!.reportSubmittedBy === 'opponent'));

  useEffect(() => {
    if (searchParams.get('dispute') === '1' && match && !searchParamsApplied) {
      if (
        match.status === 'in_progress' ||
        (match.status === 'awaiting_confirmation' && match.reportSubmittedBy === 'opponent')
      ) {
        setDisputeOpen(true);
      }
      setSearchParamsApplied(true);
    }
  }, [searchParams, match, searchParamsApplied, setSearchParams]);

  useEffect(() => {
    setMyScoreStr('');
    setOppScoreStr('');
    setScoreError('');
    setConfirmError('');
    setDamageStr('');
    setOppDamageStr('');
    setDamageError('');
    setCancelArmed(false);
    setInviteOpen(false);
    setInviteCancelArmed(false);
    setDisputeOpen(false);
    setDisputePrefill(null);
  }, [id]);

  // Arriving from the 2v2 Match Creation Modal: open the teammate invite card immediately.
  // Declared AFTER the per-match reset so the reset cannot close it on the first mount.
  useEffect(() => {
    if (searchParams.get('invite') !== '1' || !match?.team) return;
    setInviteOpen(true);
    const next = new URLSearchParams(searchParams);
    next.delete('invite');
    setSearchParams(next, { replace: true });
  }, [searchParams, match, setSearchParams]);

  const game = match ? gameOf(match.game) : null;
  const opponent = match ? findPlayer(match.opponentId) : undefined;

  // Gamertag type comes from the game config (Fortnite → Epic, CoD → Activision, EA titles → EA ID, NBA → 2K, MLB → MLB/PSN/Xbox).
  const accountKey: AccountKey = game?.gamertagType ?? 'epic';
  const accountRequirement = gamertagRequirement({ gamertagType: accountKey });

  if (!match || !game) {
    // AI-monitored backend matches live in the live Match Room. Visitors using
    // /matches/<id> are sent there so the three-stage AI timers render.
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id ?? '')) {
      return <Navigate to={`/live-match/${id}`} replace />;
    }
    return (
      <div className="page">
        <div className="container">
          <div className="empty-state glass-panel">
            <span className="empty-icon">
              <Swords size={26} />
            </span>
            <h3>Match room not found.</h3>
            <p>This match may have been removed, or the room link is incorrect.</p>
            <Link to="/matches" className="btn btn-primary">
              <ArrowLeft size={16} />
              Back to My Matches
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const formatConfig = formatOf(match.game, match.format);
  const isKillRace = formatConfig.scoreType === 'kill-race';
  // Official game-level tiebreaker comes straight from the Owner's rulebook (never a player choice).
  const officialTiebreaker = officialTiebreakerOf(formatConfig);
  const formatMeta = formatMetaOf(formatConfig);
  // Live Owner badge pill wins so size/team updates show at once; stored badge is the fallback.
  const matchBadge = formatBadge(formatConfig) || match.formatBadge || '';
  const matchRules = match.formatRules?.length
    ? match.formatRules
    : formatRulePills(formatConfig);
  const matchRestrictedTeams = match.restrictedTeams ?? [];
  const hasRestrictedTeams = matchRestrictedTeams.length > 0;
  const pendingJoinRequest =
    match.status === 'open'
      ? db.joinRequests.find((req) => req.matchId === match.id && req.status === 'pending')
      : undefined;
  const pendingRequester = pendingJoinRequest
    ? findPlayer(pendingJoinRequest.requesterId)
    : undefined;
  const rules = db.rules;
  const matchWindowLabel =
    rules.matchExpirationMins % 60 === 0
      ? `${rules.matchExpirationMins / 60}-hour match window`
      : `${rules.matchExpirationMins}-minute match window`;
  const windowHoursLabel =
    rules.matchExpirationMins % 60 === 0
      ? `${rules.matchExpirationMins / 60} hours`
      : `${rules.matchExpirationMins} minutes`;
  const openClock = `${String(Math.floor(rules.matchExpirationMins / 60)).padStart(2, '0')}:${String(rules.matchExpirationMins % 60).padStart(2, '0')}:00`;
  const windowRuleLabel = `${windowHoursLabel} (${openClock})`;
  const windowAdjective = windowMinsAdjective(rules.matchExpirationMins);
  const countdownTitle =
    rules.matchExpirationMins % 60 === 0
      ? `${rules.matchExpirationMins / 60}-HOUR MATCH COUNTDOWN`
      : `${rules.matchExpirationMins}-MINUTE MATCH COUNTDOWN`;
  const h2hRuleLine = `Matches must be played and a score reported within ${windowRuleLabel} of acceptance. If no score is submitted when the ${windowAdjective} timer expires, both players automatically receive a 100% full refund ($0 fee).`;
  const info = statusInfo(match);
  const StatusIcon = info.icon;
  const team = match.team ?? null;
  const isTeam = Boolean(team);
  const teammate = team ? findPlayer(team.teammateId) : undefined;
  const teammateTag = team ? teammateLinkedGamertag(teammate, match.game) : null;
  const inviteRemainingMs = team ? Math.max(0, team.inviteExpiresAt - now) : 0;
  const inviteClock = timerClock(inviteRemainingMs);
  const myEscrow = captainEscrowAmount(match);
  const mySpend = team ? team.captainSpend : (match.spend ?? null);
  const opponentName =
    opponent && team?.opponentTeammateUsername
      ? `${opponent.username} & ${team.opponentTeammateUsername}`
      : (opponent?.username ?? 'Opponent');
  const teamInviteClosed = Boolean(
    team &&
      (team.inviteStatus === 'declined' ||
        team.inviteStatus === 'expired' ||
        team.inviteStatus === 'cancelled'),
  );
  const hasScoreReport = match.myScore !== null || match.oppScore !== null || match.reportSubmittedBy !== null;
  const canFastForwardTimer = match.status === 'in_progress' && !hasScoreReport;
  const opponentSanction = opponent
    ? db.playerSanctions.find((item) => item.playerId === opponent.id)
    : undefined;
  const opponentEffectiveSr = Math.max(0, (opponent?.sr ?? 0) + (opponentSanction?.srDelta ?? 0));
  const mySrDelta = match.mySrDelta ?? (match.result === 'win' ? 24 : -18);
  const opponentSrDelta = match.opponentSrDelta ?? (match.result === 'win' ? -18 : 24);
  const myGamertag = linkedGamertag(profile, { gamertagType: accountKey });
  const deadline = countdownParts(match.matchDeadline, now);
  const deadlineUrgent = deadline.total < 30 * 60 * 1000;
  const currentStep = progressIndex(match);

  const remainingMs =
    match.confirmationDeadline !== null ? Math.max(0, match.confirmationDeadline - now) : 0;
  const confirmWindowMs =
    match.confirmationDeadline !== null && match.reportSubmittedAt !== null
      ? Math.max(60_000, match.confirmationDeadline - match.reportSubmittedAt)
      : Math.max(60_000, rules.scoreConfirmMins * 60_000);
  const confirmPct = Math.max(0, Math.min(100, (remainingMs / confirmWindowMs) * 100));
  const confirmUrgent = remainingMs < 5 * 60 * 1000;
  const mutual = match.mutualCancel;
  const mutualRequestedByMe = Boolean(mutual?.requestedByMe && !mutual?.cancelledAt);
  const mutualRequestedByOpponent = Boolean(mutual?.requestedByOpponent && !mutual?.cancelledAt);

  const myScoreNum = myScoreStr === '' ? NaN : Number(myScoreStr);
  const oppScoreNum = oppScoreStr === '' ? NaN : Number(oppScoreStr);
  const scoresEntered = Number.isFinite(myScoreNum) && Number.isFinite(oppScoreNum);
  // Sports games can end a game in a tie: submit the tied score, the system records the tie and both
  // players redo the match, then submit the new final score. Kill-race games whose official tiebreaker
  // is Highest Damage accept the tied score first, then ask both players to submit their damage.
  // Other games must enter the resolved score.
  const sportsTieRule = isSportsGame(match.game);
  const damageTieRule = !sportsTieRule && match.tiebreaker === 'Highest Damage';
  const scoresTied = scoresEntered && myScoreNum === oppScoreNum;
  const tieBlocked = scoresTied && !sportsTieRule && !damageTieRule;
  const canReport = scoresEntered && !tieBlocked;
  // Active Highest Damage tiebreak: a recorded tie waiting for damage, or a tied report from the opponent.
  const tiebreakPending = isTiebreakPending(match);
  const pendingTiebreak = tiebreakPending
    ? match.tiebreak && match.tiebreak.myDamage == null
      ? { myScore: match.tiebreak.myScore, oppScore: match.tiebreak.oppScore }
      : { myScore: match.myScore ?? 0, oppScore: match.oppScore ?? 0 }
    : null;

  const sanitizeScore = (value: string) => value.replace(/[^0-9]/g, '').slice(0, 4);

  const handleReportScore = () => {
    if (!scoresEntered) {
      setScoreError('Enter whole numbers for both scores before reporting.');
      return;
    }
    if (tieBlocked) {
      setScoreError(`Tied scores go to ${officialTiebreaker}. Enter the final resolved score.`);
      return;
    }
    const result = submitScore(match.id, myScoreNum, oppScoreNum);
    if (!result.ok) {
      if (result.reason === 'conflict') {
        // Conflicting scores → immediately open the 10-minute Dispute Evidence Modal.
        setScoreError('');
        setDisputePrefill({
          reason: 'Opponent score misreported',
          details: `I disagree with the reported score. I entered ${myScoreNum}–${oppScoreNum} (${profile.username}–${opponentName}) while ${opponentName} reported ${match.myScore ?? 0}–${match.oppScore ?? 0}. Please review the match footage.`,
        });
        setDisputeOpen(true);
        return;
      }
      setScoreError(
        result.blocked ??
          (result.reason === 'unavailable'
            ? 'The match deadline has passed or this match is no longer open for score reports.'
            : 'Could not report the score. Refresh the room and try again.'),
      );
      return;
    }
    if (result.tie || result.tiebreak) {
      // Tied score recorded (redo or damage tiebreak): clear the score inputs.
      setMyScoreStr('');
      setOppScoreStr('');
      setDamageStr('');
      setOppDamageStr('');
      setDamageError('');
    }
    setScoreError('');
  };

  const handleSubmitDamage = () => {
    if (damageStr === '' || oppDamageStr === '') {
      setDamageError('Enter whole numbers for both damage values.');
      return;
    }
    const result = submitTiebreakDamage(match.id, Number(damageStr), Number(oppDamageStr));
    if (!result.ok) {
      setDamageError(
        result.message ??
          result.blocked ??
          (result.reason === 'unavailable'
            ? 'The damage tiebreaker is no longer open for this match.'
            : 'Could not submit the damage. Refresh the room and try again.'),
      );
      return;
    }
    setDamageError('');
    setDamageStr('');
    setOppDamageStr('');
  };

  const handleMatchingScore = () => {
    if (!scoresEntered) {
      setConfirmError('Enter whole numbers for both scores to submit your matching scorecard.');
      return;
    }
    if (tieBlocked) {
      setConfirmError(`Tied scores go to ${officialTiebreaker}. Enter the final resolved score.`);
      return;
    }
    const result = submitScore(match.id, myScoreNum, oppScoreNum);
    if (!result.ok) {
      if (result.reason === 'conflict') {
        // Exact score mismatch → conflict: immediately open the 10-minute Dispute Evidence Modal.
        setConfirmError('');
        setDisputePrefill({
          reason: 'Opponent score misreported',
          details: `I disagree with the reported score. I entered ${myScoreNum}–${oppScoreNum} (${profile.username}–${opponentName}) while ${opponentName} reported ${match.myScore ?? 0}–${match.oppScore ?? 0}. Please review the match footage.`,
        });
        setDisputeOpen(true);
        return;
      }
      setConfirmError(
        result.blocked ??
          (result.reason === 'unavailable'
            ? 'This score is no longer awaiting confirmation.'
            : 'Could not submit the score. Refresh the room and try again.'),
      );
      return;
    }
    if (result.tie) {
      setMyScoreStr('');
      setOppScoreStr('');
    }
    setConfirmError('');
  };

  const handleConfirm = () => {
    const result = confirmScore(match.id);
    if (!result.ok) {
      setConfirmError('Could not confirm this score. It may already be settled.');
    }
  };

  const openDisputeModal = () => {
    setDisputePrefill(null);
    setDisputeOpen(true);
  };

  const handleSimulateConfirm = () => {
    const result = simulateOpponentConfirm(match.id);
    if (!result.ok) {
      setConfirmError('This score is no longer awaiting confirmation.');
    }
  };

  const handleCloseDispute = () => {
    setDisputeOpen(false);
    if (searchParams.get('dispute') === '1') {
      setSearchParams({}, { replace: true });
    }
  };

  const handleCancelMatch = () => {
    if (!cancelArmed) {
      setCancelArmed(true);
      return;
    }
    cancelOpenMatch(match.id);
    navigate('/matches');
  };

  const handleCancelTeamInvite = () => {
    if (!inviteCancelArmed) {
      setInviteCancelArmed(true);
      return;
    }
    cancelTeamInvite(match.id);
  };

  return (
    <div className="page match-room-page">
      <h1 className="sr-only">
        Match room: {profile.username} vs {opponentName} — {game.name}, {match.format}
      </h1>
      <div className="container">
        <div className="room-topline">
          <Link to="/matches" className="back-link inline">
            <ArrowLeft size={15} />
            My Matches
          </Link>
          <div className="room-topline-right">
            <span className="mono-muted">ROOM {match.roomCode}</span>
            <CopyButton value={match.roomCode} label="Copy code" />
          </div>
        </div>

        <div className="wrong-lobby-banner" role="alert">
          <AlertTriangle size={20} />
          <div>
            <strong>WRONG LOBBY SETTINGS RULE</strong>
            <p>
              Verify lobby settings BEFORE starting. Playing out a match with wrong settings waives your right to dispute the result.
            </p>
          </div>
        </div>

        <section className="room-hero">
          <div className="room-hero-bg" style={{ backgroundImage: `url("${gameHeroArt(game)}")` }} />
          <div className="room-hero-shade" />
          <div className="room-hero-content">
            <div className="room-hero-top">
              <span className="eyebrow">
                <span className="live-dot" /> LIVE MATCH ROOM // {game.name.toUpperCase()}
              </span>
              <div className="room-hero-top-actions">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm room-chat-jump"
                  onClick={() => chatRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                >
                  <MessageSquareLock size={14} /> Private Match Chat
                </button>
                <span className={`status-pill ${info.tone}`}>
                  <StatusIcon size={12} />
                  {info.label}
                </span>
              </div>
            </div>

            <div className="vs-board">
              <div className="vs-player me">
                <span className="vs-tag">{isTeam ? 'CAPTAIN · YOU' : 'YOU'}</span>
                <Avatar name={profile.username} accent={profile.accent} size={78} />
                <div className="vs-player-copy">
                  <h2>{profile.username}</h2>
                  <div className="vs-gamertag">
                    {myGamertag ? (
                      <>
                        <code>{myGamertag}</code>
                        <CopyButton value={myGamertag} label="Copy tag" />
                      </>
                    ) : (
                      <button type="button" className="btn btn-ghost vs-link-btn" onClick={() => navigate('/profile')}>
                        <Link2 size={14} />
                        Link {accountRequirement.label}
                      </button>
                    )}
                  </div>
                  <div className="vs-player-tags">
                    <SrPill sr={profile.sr} />
                    <span className="vs-account-label">{accountRequirement.label}</span>
                  </div>
                  {isTeam && team && (
                    <div className={`vs-duo-line ${team.inviteStatus}`}>
                      <Users size={12} /> Duo: <strong>{team.teammateUsername}</strong>
                      <span className="vs-duo-state">
                        {team.inviteStatus === 'pending'
                          ? `invite pending · ${inviteClock}`
                          : team.inviteStatus === 'accepted'
                            ? `locked · ${team.teammateSharePct}% prize share`
                            : `${team.inviteStatus}`}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              <div className="vs-center">
                <span className="vs-format">{match.format}</span>
                <div className="vs-mark" aria-hidden="true">
                  <span>V</span>
                  <em>S</em>
                </div>
                <span className="vs-platform-line">
                  {match.platforms.join(' / ')} · US · Skill-based
                </span>
              </div>

              {opponent ? (
                <div className="vs-player opp">
                  <span className="vs-tag opp">{isTeam ? 'OPPOSING DUO' : 'OPPONENT'}</span>
                  <Avatar name={opponent.username} accent={opponent.accent} size={78} />
                  <div className="vs-player-copy">
                    <h2>{opponent.username}</h2>
                    {isTeam && team?.opponentTeammateUsername && (
                      <div className="vs-duo-line accepted">
                        <Users size={12} /> Duo partner: <strong>{team.opponentTeammateUsername}</strong>
                      </div>
                    )}
                    <div className="vs-gamertag">
                      <code>{opponent.gamertag}</code>
                      <CopyButton value={opponent.gamertag} label="Copy tag" />
                    </div>
                    <div className="vs-player-tags">
                      <SrPill sr={opponentEffectiveSr} />
                      <PlatformChip platform={opponent.platform} />
                    </div>
                  </div>
                </div>
              ) : (
                <div className="vs-player opp vs-empty">
                  <span className="avatar-placeholder big">
                    <Users size={26} />
                  </span>
                  <div className="vs-player-copy">
                    <h2>
                      {isTeam
                        ? match.status === 'pending_teammate'
                          ? 'Teammate invite pending'
                          : match.status === 'cancelled'
                            ? 'Team match cancelled'
                            : 'Waiting for opposing duo'
                        : 'Open slot'}
                    </h2>
                    <p>
                      {match.status === 'cancelled'
                        ? isTeam
                          ? 'This 2v2 match was cancelled and refunded.'
                          : 'This custom match was cancelled and refunded.'
                        : isTeam
                          ? match.status === 'pending_teammate'
                            ? `${team?.teammateUsername ?? 'Your teammate'} must accept the invite before the opposing duo can be matched.`
                            : 'Your 2v2 challenge is live. An opposing duo can accept it from the open feed.'
                          : 'Waiting for an opponent to accept your challenge.'}
                    </p>
                  </div>
                </div>
              )}
            </div>

            {(matchBadge || matchRules.length > 0 || hasRestrictedTeams || officialTiebreaker) && (
              <div className="room-rule-strip" aria-label="Match rules">
                {matchBadge && <span className="room-rule-badge">{matchBadge}</span>}
                <span className="room-rule-pill official-tiebreak">
                  {sportsTieRule
                    ? 'No ties · Redo the match if the game ends tied'
                    : `Official tiebreaker · ${officialTiebreaker}`}
                </span>
                {matchRules.map((rule) => (
                  <span key={rule} className="room-rule-pill">
                    {rule}
                  </span>
                ))}
                {hasRestrictedTeams && (
                  <span
                    className="room-rule-pill restricted"
                    title={`${RESTRICTED_TEAMS_LABEL}: ${restrictedTeamsSummary(matchRestrictedTeams)}`}
                  >
                    <ShieldAlert size={12} /> {RESTRICTED_TEAMS_LABEL}
                  </span>
                )}
              </div>
            )}
            {hasRestrictedTeams && (
              <p className="room-restricted-note">
                <ShieldAlert size={13} /> <strong>{RESTRICTED_TEAMS_LABEL}</strong> —{' '}
                {restrictedTeamsSummary(matchRestrictedTeams)} are banned from this match.
              </p>
            )}
            {isModerateRisk(game) && (
              <p className="room-disclaimer" role="note">
                <ShieldAlert size={13} /> <strong>{MODERATE_RISK_LABEL}</strong> —{' '}
                {disclaimerFor(game)}
              </p>
            )}

            <div className="room-hero-strip">
              <div className="room-clock-box">
                <span>{match.status === 'pending_teammate' ? 'TEAMMATE INVITE TIMER' : countdownTitle}</span>
                <strong
                  className={`mono ${
                    match.status === 'pending_teammate'
                      ? inviteRemainingMs < 3 * 60_000
                        ? 'amber'
                        : 'cyan'
                      : deadlineUrgent && match.status !== 'open'
                        ? 'amber'
                        : 'cyan'
                  }`}
                >
                  {match.status === 'pending_teammate'
                    ? inviteClock
                    : match.status === 'open'
                      ? openClock
                      : deadline.expired
                        ? '00:00:00'
                        : deadline.clock}
                </strong>
                <em>
                  {match.status === 'pending_teammate'
                    ? `Invite to ${team?.teammateUsername ?? 'teammate'} expires in ${inviteClock} · decline or expiry cancels the match and refunds ${money(myEscrow)} 100%`
                    : match.status === 'open'
                      ? `Countdown starts at ${openClock} the moment ${isTeam ? 'an opposing duo accepts' : 'an opponent accepts'} (${rules.matchExpirationMins} min)`
                      : match.status === 'expired'
                        ? 'Deadline reached 00:00:00 — 100% refunded ($0 fee)'
                        : match.status === 'completed' || match.status === 'cancelled' || match.status === 'voided'
                          ? `${matchWindowLabel} · ended ${formatDateTime(match.matchDeadline)}`
                          : `${matchWindowLabel} · ends ${formatDateTime(match.matchDeadline)} · 100% refund if no score is submitted`}
                </em>
              </div>
              <div className="room-strip-item">
                <span>{isTeam ? 'TOTAL PRIZE POOL' : 'ENTRY LOCKED'}</span>
                <strong>{isTeam ? money(match.pot) : money(match.entryFee)}</strong>
              </div>
              <div className="room-strip-item">
                <span>{isTeam ? 'NET TEAM PRIZE' : 'NET WINNER PRIZE'}</span>
                <strong className="emerald">{money(match.netPayout)}</strong>
              </div>
              <div className="room-strip-item">
                <span>{sportsTieRule ? 'TIE RULE' : 'OFFICIAL TIEBREAKER'}</span>
                <strong>{sportsTieRule ? 'Redo the match' : officialTiebreaker}</strong>
              </div>
              <button
                type="button"
                className={`vod-pill ${match.streamReady ? 'ready' : ''}`}
                onClick={() => toggleStreamReady(match.id)}
                aria-pressed={match.streamReady}
              >
                {match.streamReady ? <CheckCircle2 size={17} /> : <FileVideo size={17} />}
                <span>
                  <strong>{match.streamReady ? 'Stream / VOD Ready' : 'Stream / VOD checklist'}</strong>
                  <em>
                    {match.streamReady
                      ? '720p+ capture marked ready'
                      : 'Tap to confirm 720p+ Twitch VOD or local clip'}
                  </em>
                </span>
                <span className="vod-check">{match.streamReady ? <Check size={13} strokeWidth={3} /> : null}</span>
              </button>
            </div>
          </div>
        </section>

        {opponent && ['in_progress', 'awaiting_confirmation', 'disputed'].includes(match.status) && (
          <div className="party-callout glass-panel">
            <span className="party-icon">
              <Zap size={17} />
            </span>
            <div>
              <strong>PARTY-UP INSTRUCTIONS</strong>
              <p>
                {formatMeta.instruction}{' '}
                {sportsTieRule ? (
                  <>Games cannot end in a tie — submit a tied score to redo the match.</>
                ) : (
                  <>
                    Official tiebreaker if needed: <b>{officialTiebreaker}</b>.
                  </>
                )}
              </p>
            </div>
                        <span className="badge badge-cyan">{formatMeta.team.toUpperCase()}</span>
          </div>
        )}

        <div className="glass-panel match-progress-card">
            <div className="match-progress-head">
              <span className="eyebrow">MATCH PROGRESS</span>
              <span className="match-progress-caption">
                {progressCaption(match, opponentName, windowRuleLabel)}
              </span>
            </div>
          <StepIndicator steps={PROGRESS_STEPS} current={currentStep} />
        </div>

        <div className="room-grid">
          <div className="room-main">
            {match.status === 'pending_teammate' && team && (
              <div className="glass-panel tm-pending-panel">
                <div className="tm-pending-head">
                  <div>
                    <span className="eyebrow">
                      <Clock size={12} /> PENDING_TEAMMATE // 15-MINUTE INVITE TIMER
                    </span>
                    <h2>Waiting for {team.teammateUsername} to accept.</h2>
                    <p>
                      Your <strong>{money(team.captainEntryPaid)}</strong> Captain escrow is locked for the{' '}
                      <strong>{money(team.totalPot)}</strong> Total Prize Pool. If {team.teammateUsername}{' '}
                      declines or the timer reaches 00:00, the match is cancelled automatically and your funds
                      are refunded 100% instantly ($0 platform fee).
                    </p>
                  </div>
                  <span className={`badge ${inviteRemainingMs < 3 * 60_000 ? 'badge-crimson' : 'badge-amber'}`}>
                    {inviteRemainingMs <= 0 ? 'INVITE EXPIRING' : `EXPIRES IN ${inviteClock}`}
                  </span>
                </div>

                <div className="tm-pending-grid">
                  <div className="tm-pending-card">
                    <span className="tm-pending-label">TEAMMATE INVITE</span>
                    <div className="tm-pending-player">
                      {teammate ? (
                        <Avatar name={team.teammateUsername} accent={teammate.accent} size={46} />
                      ) : (
                        <span className="avatar-placeholder">
                          <Users size={20} />
                        </span>
                      )}
                      <div>
                        <strong>{team.teammateUsername}</strong>
                        <span>
                          {teammateTag ? (
                            <>
                              <Link2 size={12} /> <code>{teammateTag}</code>
                            </>
                          ) : (
                            <>
                              <ShieldAlert size={12} /> No {accountRequirement.label} linked yet — Accept is disabled
                            </>
                          )}
                        </span>
                      </div>
                    </div>
                    <dl className="tm-pending-list">
                      <div>
                        <dt>Payment mode</dt>
                        <dd>
                          {team.paymentMode === 'split_entry'
                            ? `Split Entry · 50/50 split after ${pctLabel(db.settings.h2hFeePct)} fee`
                            : 'Covered by Captain'}
                        </dd>
                      </div>
                      <div>
                        <dt>Teammate entry cost today</dt>
                        <dd>{money(team.teammateEntryCost)}</dd>
                      </div>
                      <div>
                        <dt>Teammate prize if win</dt>
                        <dd className="emerald">
                          {money(team.teammatePayout)} · {team.teammateSharePct}% share
                        </dd>
                      </div>
                      <div>
                        <dt>Invite status</dt>
                        <dd>
                          <span className="badge badge-amber">PENDING_TEAMMATE</span>
                        </dd>
                      </div>
                    </dl>
                  </div>

                  <div className="tm-pending-card">
                    <span className="tm-pending-label">ESCROW &amp; PRIZE SPLIT</span>
                    <dl className="tm-pending-list">
                      <div>
                        <dt>Total Prize Pool</dt>
                        <dd>{money(team.totalPot)}</dd>
                      </div>
                      <div>
                        <dt>Team Entry · each side (50%)</dt>
                        <dd>{money(team.teamEntry)}</dd>
                      </div>
                      <div>
                        <dt>Per-player share (25%)</dt>
                        <dd>{money(team.playerShare)}</dd>
                      </div>
                      <div>
                        <dt>Captain paid on creation</dt>
                        <dd>{money(team.captainEntryPaid)}</dd>
                      </div>
                      <div>
                        <dt>Platform fee ({pctLabel(db.settings.h2hFeePct)})</dt>
                        <dd className="amber">−{money(match.fee)}</dd>
                      </div>
                      <div>
                        <dt>Net Team Prize after fee</dt>
                        <dd className="emerald">{money(match.netPayout)}</dd>
                      </div>
                      <div>
                        <dt>
                          Locked split · Captain {team.captainSharePct}% / Teammate {team.teammateSharePct}%
                        </dt>
                        <dd>
                          {money(team.captainPayout)} / {money(team.teammatePayout)}
                        </dd>
                      </div>
                    </dl>
                  </div>
                </div>

                <div className="score-actions sandbox-row tm-pending-actions">
                  <span className="sandbox-tool-note">
                    <Sparkles size={14} /> SANDBOX TOOL · open the teammate invite card, accept/decline, or
                    fast-forward the 15-minute invite timer
                  </span>
                  <div className="open-actions">
                    <button
                      type="button"
                      className={`btn btn-lg ${inviteCancelArmed ? 'btn-danger' : 'btn-ghost'}`}
                      onClick={handleCancelTeamInvite}
                    >
                      {inviteCancelArmed
                        ? 'Click again to cancel & refund'
                        : `Cancel Invite & Refund ${money(team.captainEntryPaid)}`}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-lg lobby-fast-forward-btn"
                      onClick={() => expireTeammateInviteNow(match.id)}
                    >
                      <Clock size={17} /> Fast-Forward 15-Min Timer to 00:00
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-lg"
                      onClick={() => setInviteOpen(true)}
                    >
                      <UserPlus size={17} /> Open Teammate Invite Card
                    </button>
                  </div>
                </div>
              </div>
            )}

            {match.status === 'in_progress' && (
              <div className="glass-panel lobby-mutual-card">
                {tiebreakPending && pendingTiebreak ? (
                  <div className="lobby-mutual">
                    <div className="lobby-mutual-copy">
                      <span className="eyebrow">TIEBREAKER PENDING</span>
                      <p>
                        Tied {pendingTiebreak.myScore}–{pendingTiebreak.oppScore} — submit the damage for both
                        players to settle the match. Mutual cancel is closed while the tiebreaker is open.
                      </p>
                    </div>
                  </div>
                ) : (
                <div className="lobby-mutual">
                  <div className="lobby-mutual-copy">
                    <span className="eyebrow">MUTUAL CANCEL // BEFORE PLAY STARTS</span>
                    {!mutualRequestedByMe && !mutualRequestedByOpponent && (
                      <p>Both players can agree to cancel before the match starts for an instant 100% refund — $0 fee.</p>
                    )}
                    {mutualRequestedByMe && !mutualRequestedByOpponent && (
                      <p>
                        <strong>Cancel requested.</strong> Waiting for {opponentName} to agree — both players must accept for
                        the 100% refund.
                      </p>
                    )}
                    {!mutualRequestedByMe && mutualRequestedByOpponent && (
                      <p>
                        <strong>{opponentName} requested a mutual cancel.</strong> Approve to cancel instantly with a 100%
                        refund ($0 fee), or decline to keep playing.
                      </p>
                    )}
                  </div>
                  <div className="lobby-mutual-actions">
                    {!mutualRequestedByMe && !mutualRequestedByOpponent && (
                      <>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => requestMutualCancel(match.id)}>
                          <Handshake size={15} /> Request Mutual Cancel
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm lobby-sandbox-btn"
                          onClick={() => simulateOpponentMutualCancel(match.id)}
                        >
                          <Sparkles size={13} /> Simulate opponent request
                        </button>
                      </>
                    )}
                    {mutualRequestedByMe && !mutualRequestedByOpponent && (
                      <>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => withdrawMutualCancel(match.id)}>
                          Withdraw Request
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => simulateOpponentMutualCancel(match.id)}
                        >
                          <Sparkles size={13} /> Simulate Opponent Approve
                        </button>
                      </>
                    )}
                    {!mutualRequestedByMe && mutualRequestedByOpponent && (
                      <>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => declineMutualCancel(match.id)}>
                          Decline
                        </button>
                        <button type="button" className="btn btn-primary btn-sm" onClick={() => approveMutualCancel(match.id)}>
                          <Handshake size={15} /> Approve Mutual Cancel — 100% Refund
                        </button>
                      </>
                    )}
                  </div>
                </div>
                )}

                {canFastForwardTimer && (
                  <div className="score-actions sandbox-row lobby-sandbox-row">
                    <span className="sandbox-tool-note">
                      <Sparkles size={14} /> SANDBOX TOOL · fast-forward the 2-hour match timer
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-lg lobby-fast-forward-btn"
                      onClick={() => fastForwardMatchTimer(match.id)}
                    >
                      <Clock size={17} /> Fast-Forward 2-Hour Timer to 00:00
                    </button>
                  </div>
                )}
              </div>
            )}

            {match.status === 'in_progress' && !tiebreakPending && (
              <div className="glass-panel score-panel">
                {match.tieRedo && (
                  <div className="mr-warning-banner tie-redo-banner" role="status">
                    <RotateCcw size={20} />
                    <p>
                      <strong>
                        Tie reported {match.tieRedo.myScore}–{match.tieRedo.oppScore} — redo the match.
                      </strong>{' '}
                      Games cannot end in a tie. Play the match again, then submit the new final score
                      below.
                    </p>
                  </div>
                )}
                <div className="score-head">
                  <div>
                    <span className="eyebrow">SCORE REPORTING</span>
                    <h2>Report your final score</h2>
                  </div>
                  <span className="badge badge-cyan">STEP 3 OF 4</span>
                </div>

                <div className="score-inputs">
                  <label className="score-input-card you">
                    <span>{isKillRace ? 'YOUR KILLS' : 'YOUR SCORE'}</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      autoComplete="off"
                      value={myScoreStr}
                      onChange={(event) => {
                        setMyScoreStr(sanitizeScore(event.target.value));
                        setScoreError('');
                      }}
                      placeholder="0"
                      aria-label={isKillRace ? 'Your kills' : 'Your score'}
                    />
                    <em>{profile.username}</em>
                  </label>
                  <span className="score-dash">VS</span>
                  <label className="score-input-card opp">
                    <span>{isKillRace ? "OPPONENT'S KILLS" : "OPPONENT'S SCORE"}</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      autoComplete="off"
                      value={oppScoreStr}
                      onChange={(event) => {
                        setOppScoreStr(sanitizeScore(event.target.value));
                        setScoreError('');
                      }}
                      placeholder="0"
                      aria-label={isKillRace ? "Opponent's kills" : "Opponent's score"}
                    />
                    <em>{opponent?.username ?? 'Opponent'}</em>
                  </label>
                </div>

                <div className="score-hint-row">
                  <Info size={14} />
                  <span>
                    {isKillRace
                      ? 'Kill Race: enter total eliminations for each player.'
                      : 'Direct match: enter the final goals or points.'}{' '}
                    {sportsTieRule ? (
                      <>
                        <b>Games cannot end in a tie.</b> If the game ends tied, submit the tied score.
                        The system records the tie and lets both players redo the match. Then submit the
                        new final score.
                      </>
                    ) : damageTieRule ? (
                      <>
                        Official ties go to <b>{match.tiebreaker}</b>. If the {isKillRace ? 'kills are' : 'score is'}{' '}
                        tied, submit the tied score first. The system then asks both players to submit their
                        damage — the higher damage wins the match.
                      </>
                    ) : (
                      <>
                        Official ties go to <b>{officialTiebreaker}</b> — enter the resolved{' '}
                        {isKillRace ? 'kill count' : 'score'}.
                      </>
                    )}
                  </span>
                </div>
                {scoresTied && sportsTieRule && (
                  <div className="score-hint-row tie-hint-row" role="status">
                    <RotateCcw size={14} />
                    <span>
                      <b>Tied score:</b> submit it to record the tie. The system reopens the match for a
                      redo — then submit the new final score. A game cannot end the match as a tie.
                    </span>
                  </div>
                )}
                {scoresTied && damageTieRule && (
                  <div className="score-hint-row tie-hint-row" role="status">
                    <Info size={14} />
                    <span>
                      <b>Tied {isKillRace ? 'kills' : 'score'}:</b> submit the tied score. The system then asks
                      both players to submit their damage — the higher damage wins the match.
                    </span>
                  </div>
                )}
                {tieBlocked && (
                  <div className="form-error" role="alert">
                    <AlertTriangle size={15} />
                    Tied scores go to {officialTiebreaker}. Apply the tiebreaker and enter the resolved
                    final score.
                  </div>
                )}
                {scoreError && !tieBlocked && (
                  <div className="form-error" role="alert">
                    <AlertTriangle size={15} />
                    {scoreError}
                  </div>
                )}

                <div className="score-actions">
                  <div className="score-payout-hint">
                    If you win:{' '}
                    <strong className="emerald">
                      {money(isTeam && team ? team.captainPayout : match.netPayout)}
                    </strong>{' '}
                    {isTeam && team ? `Captain share (${team.captainSharePct}%)` : 'net prize'}{' '}
                    <em>
                      ({money(match.pot)} {isTeam ? 'Total Prize Pool' : 'prize pool'} − {money(match.fee)} platform fee
                      {isTeam && team
                        ? ` = ${money(match.netPayout)} Net Team Prize · teammate ${team.teammateUsername} ${team.teammateSharePct}% = ${money(team.teammatePayout)}`
                        : ''}
                      )
                    </em>
                  </div>
                  <button
                    type="button"
                    className="btn btn-cash btn-lg"
                    disabled={!canReport}
                    onClick={handleReportScore}
                  >
                    <ShieldCheck size={18} />
                    Report Score
                  </button>
                </div>
              </div>
            )}

            {tiebreakPending && pendingTiebreak && (
              <div className="glass-panel score-panel confirm-panel tiebreak-panel">
                <div className="score-head">
                  <div>
                    <span className="eyebrow">TIEBREAKER // HIGHEST DAMAGE</span>
                    <h2>
                      Tied {pendingTiebreak.myScore}–{pendingTiebreak.oppScore} — submit your damage
                    </h2>
                    <p>
                      The {isKillRace ? 'kills are' : 'scores are'} tied, so the official {match.tiebreaker}{' '}
                      tiebreaker decides the match. Enter the final damage for both players from the
                      scoreboard. The higher damage wins the match and the net prize.
                    </p>
                  </div>
                  <span className="badge badge-amber">TIEBREAKER</span>
                </div>

                <div className="reported-score">
                  <div>
                    <span>YOU</span>
                    <strong>{pendingTiebreak.myScore}</strong>
                  </div>
                  <em>–</em>
                  <div>
                    <span>{opponentName.toUpperCase()}</span>
                    <strong>{pendingTiebreak.oppScore}</strong>
                  </div>
                </div>

                <div className="confirm-match-entry">
                  <div className="confirm-match-head">
                    <span className="eyebrow">SUBMIT DAMAGE</span>
                    <p>
                      Highest Damage decides the tie. Both damage values must be different — if the
                      damage is also tied, check the scoreboard or dispute the result.
                    </p>
                  </div>
                  <div className="score-inputs">
                    <label className="score-input-card you">
                      <span>YOUR DAMAGE</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        autoComplete="off"
                        value={damageStr}
                        onChange={(event) => {
                          setDamageStr(sanitizeScore(event.target.value).slice(0, 7));
                          setDamageError('');
                        }}
                        placeholder="0"
                        aria-label="Your damage"
                      />
                      <em>{profile.username}</em>
                    </label>
                    <span className="score-dash">VS</span>
                    <label className="score-input-card opp">
                      <span>{opponentName.toUpperCase()}'S DAMAGE</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        autoComplete="off"
                        value={oppDamageStr}
                        onChange={(event) => {
                          setOppDamageStr(sanitizeScore(event.target.value).slice(0, 7));
                          setDamageError('');
                        }}
                        placeholder="0"
                        aria-label="Opponent damage"
                      />
                      <em>{opponentName}</em>
                    </label>
                  </div>
                  {damageError && (
                    <div className="form-error" role="alert">
                      <AlertTriangle size={15} />
                      {damageError}
                    </div>
                  )}
                </div>

                <div className="score-actions confirm-actions">
                  <div className="confirm-cta-group">
                    <button
                      type="button"
                      className="btn btn-ghost btn-lg dispute-btn"
                      onClick={openDisputeModal}
                    >
                      <ShieldAlert size={17} />
                      Dispute Result
                    </button>
                    <span className="sandbox-tool-note">
                      <Info size={14} /> Highest Damage wins · {money(match.netPayout)} net prize
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-cash btn-lg"
                    disabled={damageStr === '' || oppDamageStr === ''}
                    onClick={handleSubmitDamage}
                  >
                    <ShieldCheck size={18} /> Submit Damage
                  </button>
                </div>
              </div>
            )}

            {match.status === 'awaiting_confirmation' &&
              match.reportSubmittedBy === 'opponent' &&
              !tiebreakPending && (
              <div className="glass-panel score-panel confirm-panel">
                <div className="score-head">
                  <div>
                    <span className="eyebrow">CONFIRMATION REQUIRED</span>
                    <h2>{opponentName} reported a score</h2>
                    <p>
                      {match.confirmationDeadline === null
                        ? 'The fallback timer is paused because a conflicting score was reported. Confirm Score to settle instantly, or submit dispute evidence.'
                        : `Confirm the score or submit your matching scorecard to settle instantly. A different score opens the ${rules.disputeEvidenceMins}-minute Dispute Evidence Modal. If you do nothing, the score auto-confirms at 00:00.`}
                    </p>
                  </div>
                  <span className="badge badge-amber">ACTION NEEDED</span>
                </div>

                <div className="reported-score">
                  <div>
                    <span>YOU</span>
                    <strong className={(match.myScore ?? 0) > (match.oppScore ?? 0) ? 'win' : ''}>
                      {match.myScore}
                    </strong>
                  </div>
                  <em>–</em>
                  <div>
                    <span>{opponentName.toUpperCase()}</span>
                    <strong className={(match.oppScore ?? 0) > (match.myScore ?? 0) ? 'win' : ''}>
                      {match.oppScore}
                    </strong>
                  </div>
                </div>

                <div className="confirm-window">
                  <div className="confirm-window-top">
                    <span>
                      <Clock size={15} />{' '}
                      {match.confirmationDeadline === null
                        ? 'fallback timer paused — conflicting score reported'
                        : `${rules.scoreConfirmMins}-minute auto-confirm window`}
                    </span>
                    <strong className="mono">
                      {match.confirmationDeadline === null
                        ? 'PAUSED'
                        : `${timerClock(remainingMs)} remaining`}
                    </strong>
                  </div>
                  <ProgressBar
                    value={confirmPct}
                    tone={confirmUrgent ? 'crimson' : 'amber'}
                    height={10}
                    glow
                  />
                  <div className="confirm-marks">
                    <span>
                      Reported{' '}
                      {match.reportSubmittedAt ? relativeTime(match.reportSubmittedAt, now) : 'just now'}
                    </span>
                    <span>
                      {match.confirmationDeadline === null
                        ? 'Submit dispute evidence or Confirm Score — no auto-confirm while paused'
                        : 'Silent-opponent fallback auto-confirms at 00:00'}
                    </span>
                  </div>
                </div>

                <div className="confirm-note">
                  <Info size={15} />
                  <span>
                    Confirm Score or submit the exact same score to settle this result now:{' '}
                    {(match.myScore ?? 0) > (match.oppScore ?? 0) ? (
                      <>
                        <strong>{money(isTeam && team ? team.captainPayout : match.netPayout)}</strong> will be
                        credited to your Available Cash instantly
                        {isTeam && team
                          ? ` and ${money(team.teammatePayout)} will be credited to ${team.teammateUsername}'s wallet.`
                          : '.'}
                      </>
                    ) : (
                      <>the entry stays with {opponentName} and both Skill Ratings update instantly.</>
                    )}{' '}
                    {match.confirmationDeadline === null
                      ? 'The fallback timer stays paused until you Confirm Score or submit a dispute.'
                      : 'Doing nothing lets the fallback timer auto-confirm at 00:00.'}
                  </span>
                </div>

                <div className="confirm-match-entry">
                  <div className="confirm-match-head">
                    <span className="eyebrow">SUBMIT MATCHING SCORE</span>
                    <p>
                      Enter your scorecard for this match. An exact match with the reported score
                      settles instantly with zero wait. Any different score is treated as a conflict
                      and opens the Dispute Evidence Modal.
                    </p>
                  </div>
                  <div className="score-inputs">
                    <label className="score-input-card you">
                      <span>{isKillRace ? 'YOUR KILLS' : 'YOUR SCORE'}</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        autoComplete="off"
                        value={myScoreStr}
                        onChange={(event) => {
                          setMyScoreStr(sanitizeScore(event.target.value));
                          setConfirmError('');
                        }}
                        placeholder="0"
                        aria-label={isKillRace ? 'Your kills' : 'Your score'}
                      />
                      <em>{profile.username}</em>
                    </label>
                    <span className="score-dash">VS</span>
                    <label className="score-input-card opp">
                      <span>{isKillRace ? "OPPONENT'S KILLS" : "OPPONENT'S SCORE"}</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        autoComplete="off"
                        value={oppScoreStr}
                        onChange={(event) => {
                          setOppScoreStr(sanitizeScore(event.target.value));
                          setConfirmError('');
                        }}
                        placeholder="0"
                        aria-label={isKillRace ? "Opponent's kills" : "Opponent's score"}
                      />
                      <em>{opponentName}</em>
                    </label>
                  </div>
                  {scoresTied && sportsTieRule && (
                    <div className="score-hint-row tie-hint-row" role="status">
                      <RotateCcw size={14} />
                      <span>
                        <b>Tied score:</b> if the reported score is also a tie, both players agree to redo
                        the match. A different score is a conflict and opens a dispute.
                      </span>
                    </div>
                  )}
                  {tieBlocked && (
                    <div className="form-error" role="alert">
                      <AlertTriangle size={15} />
                      Tied scores go to {officialTiebreaker}. Enter the final resolved score.
                    </div>
                  )}
                  {confirmError && !tieBlocked && (
                    <div className="form-error" role="alert">
                      <AlertTriangle size={15} />
                      {confirmError}
                    </div>
                  )}
                </div>

                <div className="score-actions confirm-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-lg dispute-btn"
                    onClick={openDisputeModal}
                  >
                    <ShieldAlert size={17} />
                    Dispute Result
                  </button>
                  <div className="confirm-cta-group">
                    <button
                      type="button"
                      className="btn btn-ghost btn-lg"
                      disabled={!canReport}
                      onClick={handleMatchingScore}
                    >
                      <ShieldCheck size={18} />
                      Submit Matching Score
                    </button>
                    <button type="button" className="btn btn-cash btn-lg" onClick={handleConfirm}>
                      <CheckCircle2 size={18} />
                      Confirm Score
                    </button>
                  </div>
                </div>
              </div>
            )}

            {match.status === 'awaiting_confirmation' &&
              match.reportSubmittedBy === 'me' &&
              !tiebreakPending && (
              <div className="glass-panel score-panel confirm-panel">
                <div className="score-head">
                  <div>
                    <span className="eyebrow">SCORE SUBMITTED</span>
                    <h2>Waiting for {opponentName} to confirm</h2>
                    <p>
                      If {opponentName} confirms or submits the same score, funds release instantly.
                      Otherwise, {opponentName} has {rules.scoreConfirmMins} minutes to confirm or
                      dispute before auto-confirming at 00:00.
                    </p>
                  </div>
                  <span className="badge badge-amber">PENDING CONFIRMATION</span>
                </div>

                <div className="reported-score">
                  <div>
                    <span>YOU REPORTED</span>
                    <strong className={(match.myScore ?? 0) > (match.oppScore ?? 0) ? 'win' : ''}>
                      {match.myScore}
                    </strong>
                  </div>
                  <em>–</em>
                  <div>
                    <span>{opponentName.toUpperCase()}</span>
                    <strong className={(match.oppScore ?? 0) > (match.myScore ?? 0) ? 'win' : ''}>
                      {match.oppScore}
                    </strong>
                  </div>
                </div>

                <div className="confirm-window">
                  <div className="confirm-window-top">
                    <span>
                      <Clock size={15} />{' '}
                      {match.confirmationDeadline === null
                        ? 'fallback timer paused — conflicting score reported'
                        : `${rules.scoreConfirmMins}-minute auto-confirm window`}
                    </span>
                    <strong className="mono">
                      {match.confirmationDeadline === null
                        ? 'PAUSED'
                        : `${timerClock(remainingMs)} remaining`}
                    </strong>
                  </div>
                  <ProgressBar
                    value={confirmPct}
                    tone={confirmUrgent ? 'crimson' : 'amber'}
                    height={10}
                    glow
                  />
                  <div className="confirm-marks">
                    <span>
                      Submitted{' '}
                      {match.reportSubmittedAt ? relativeTime(match.reportSubmittedAt, now) : 'just now'}
                    </span>
                    <span>
                      {match.confirmationDeadline === null
                        ? 'Timer paused while the conflict is resolved'
                        : 'Fallback auto-confirm at 00:00'}
                    </span>
                  </div>
                </div>

                <div className="confirm-note">
                  <Info size={15} />
                  <span>
                    Instant release: {opponentName} confirming or submitting the exact same score
                    cancels this timer and releases funds immediately. No response by 00:00 triggers
                    auto-confirm. A dispute freezes the match for Fair Play review.
                  </span>
                </div>

                {confirmError && (
                  <div className="form-error" role="alert">
                    <AlertTriangle size={15} />
                    {confirmError}
                  </div>
                )}

                <div className="score-actions sandbox-row">
                  <span className="sandbox-tool-note">
                    <Sparkles size={14} /> SANDBOX TOOL · fast-forward opponent agreement
                  </span>
                  <button type="button" className="btn btn-primary btn-lg" onClick={handleSimulateConfirm}>
                    <CheckCircle2 size={18} />
                    Simulate Opponent Confirms Score (Instant Release)
                  </button>
                </div>
              </div>
            )}

            {match.status === 'completed' && (
              <div className={`glass-panel score-panel outcome-panel ${match.result === 'win' ? 'win' : 'loss'}`}>
                <div className="outcome-banner">
                  <span className="outcome-icon">
                    {match.result === 'win' ? <Trophy size={28} /> : <Swords size={26} />}
                  </span>
                  <div>
                    <span className="eyebrow">MATCH COMPLETE // {match.roomCode}</span>
                    <h2>{match.result === 'win' ? 'VICTORY SECURED.' : 'DEFEAT — RUN IT BACK.'}</h2>
                    <p>
                      {match.result === 'win'
                        ? isTeam && team
                          ? `You outplayed ${opponentName}. Your Captain share is already in Available Cash and ${team.teammateUsername}'s ${team.teammateSharePct}% share is in their wallet — withdrawable to your linked payout bank account.`
                          : `You outplayed ${opponentName}. The net prize is already in your Available Cash — withdrawable to your linked payout bank account.`
                        : `${opponentName} took this one. Your Skill Rating has been updated — queue up and climb back.`}
                    </p>
                  </div>
                </div>

                <div className="reported-score">
                  <div>
                    <span>YOU</span>
                    <strong className={match.result === 'win' ? 'win' : ''}>{match.myScore}</strong>
                  </div>
                  <em>–</em>
                  <div>
                    <span>{opponentName.toUpperCase()}</span>
                    <strong
                      className={
                        match.result === 'loss' &&
                        (match.tiebreak?.myDamage != null || (match.myScore ?? 0) !== (match.oppScore ?? 0))
                          ? 'win'
                          : ''
                      }
                    >
                      {match.oppScore}
                    </strong>
                  </div>
                </div>

                <div className="payout-breakdown">
                  {match.settledBy && (
                    <div>
                      <span>Score settlement</span>
                      <strong className="emerald">{settlementLabel(match.settledBy)}</strong>
                    </div>
                  )}
                  {match.tiebreak?.myDamage != null && (
                    <div>
                      <span>Highest Damage tiebreaker</span>
                      <strong className="emerald">
                        {match.tiebreak.myDamage} – {match.tiebreak.oppDamage}
                      </strong>
                    </div>
                  )}
                  {match.result === 'win' ? (
                    <>
                      <div>
                        <span>Total prize pool</span>
                        <strong>{money(match.pot)}</strong>
                      </div>
                      <div>
                        <span>{h2hPctLabel} platform software fee</span>
                        <strong className="amber">−{money(match.fee)}</strong>
                      </div>
                      {isTeam && team ? (
                        <>
                          <div>
                            <span>Net Team Prize</span>
                            <strong>{money(match.netPayout)}</strong>
                          </div>
                          <div className="total">
                            <span>Captain {team.captainSharePct}% share credited to Available Cash</span>
                            <strong className="emerald">
                              +{money(team.captainPaid ?? team.captainPayout)}
                            </strong>
                          </div>
                          <div>
                            <span>
                              Teammate {team.teammateSharePct}% share credited to {team.teammateUsername}&apos;s
                              wallet
                            </span>
                            <strong className="emerald">
                              +{money(team.teammatePaid ?? team.teammatePayout)}
                            </strong>
                          </div>
                        </>
                      ) : (
                        <div className="total">
                          <span>Net prize credited to Available Cash</span>
                          <strong className="emerald">+{money(match.netPayout)}</strong>
                        </div>
                      )}
                      {db.membership.active && h2hVipCashback(myEscrow, db.settings, db.monetization) > 0 && (
                        <div>
                          <span>
                            VIP {pctLabel(db.monetization.cashbackPct)} cashback credited to{' '}
                            {bucketLabel(db.monetization.cashbackBucket)}
                          </span>
                          <strong className="gold">+{money(h2hVipCashback(myEscrow, db.settings, db.monetization))}</strong>
                        </div>
                      )}
                      <div>
                        <span>Your Skill Rating</span>
                        <strong className="emerald">{signedSr(mySrDelta)} → {profile.sr} SR</strong>
                      </div>
                      {opponentSrDelta !== 0 && (
                        <div>
                          <span>{opponentName} Skill Rating</span>
                          <strong className="crimson">{signedSr(opponentSrDelta)} → {opponentEffectiveSr} SR</strong>
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      {isTeam && team ? (
                        <>
                          <div>
                            <span>Total Prize Pool</span>
                            <strong>{money(match.pot)}</strong>
                          </div>
                          <div>
                            <span>Captain entry</span>
                            <strong>{money(team.captainEntryPaid)}</strong>
                          </div>
                          <div>
                            <span>Teammate {team.teammateUsername}</span>
                            <strong>
                              {money(team.teammateEntryPaid)} entry · {money(team.teammatePayout)} potential share
                            </strong>
                          </div>
                        </>
                      ) : (
                        <>
                          <div>
                            <span>Entry fee</span>
                            <strong>{money(match.entryFee)}</strong>
                          </div>
                          <div>
                            <span>Net winner prize</span>
                            <strong>{money(match.netPayout)}</strong>
                          </div>
                        </>
                      )}
                      {db.membership.active && h2hVipCashback(myEscrow, db.settings, db.monetization) > 0 && (
                        <div>
                          <span>
                            VIP {pctLabel(db.monetization.cashbackPct)} cashback credited to{' '}
                            {bucketLabel(db.monetization.cashbackBucket)}
                          </span>
                          <strong className="gold">+{money(h2hVipCashback(myEscrow, db.settings, db.monetization))}</strong>
                        </div>
                      )}
                      <div className="total">
                        <span>Your Skill Rating</span>
                        <strong className="crimson">{signedSr(mySrDelta)} → {profile.sr} SR</strong>
                      </div>
                      {opponentSrDelta !== 0 && (
                        <div>
                          <span>{opponentName} Skill Rating</span>
                          <strong className="emerald">{signedSr(opponentSrDelta)} → {opponentEffectiveSr} SR</strong>
                        </div>
                      )}
                    </>
                  )}
                </div>

                <div className="score-actions">
                  {match.result === 'win' && <WinReceiptButton matchId={match.id} />}
                  <Link to="/matches" className="btn btn-ghost btn-lg">
                    Back to My Matches
                  </Link>
                  <Link to="/play" className="btn btn-primary btn-lg">
                    Find Next Match
                    <ArrowRight size={17} />
                  </Link>
                </div>
              </div>
            )}

            {match.status === 'expired' && (
              <div className="glass-panel score-panel expired-panel">
                <div className="outcome-banner">
                  <span className="outcome-icon muted">
                    <Clock size={26} />
                  </span>
                  <div>
                    <span className="eyebrow">MATCH EXPIRED (UNPLAYED) // {match.roomCode}</span>
                    <h2>00:00:00 reached with no score reported. 100% refunded.</h2>
                    <p>{h2hRuleLine}</p>
                    <p>
                      Neither player submitted a score before the {windowRuleLabel} countdown ended (
                      {formatDateTime(match.expiredAt ?? match.matchDeadline)}). The match expired automatically
                      with $0 platform fee and no Skill Rating penalty. Transaction History logs{' '}
                      <strong>Match Expired (Unplayed) — 100% Refund</strong>.
                    </p>
                  </div>
                </div>

                <div className="payout-breakdown">
                  <div>
                    <span>{isTeam ? 'Captain entry paid' : 'Entry fee'}</span>
                    <strong>{money(isTeam ? myEscrow : match.entryFee)}</strong>
                  </div>
                  <div>
                    <span>Refund rule</span>
                    <strong>100% full refund · $0 platform fee</strong>
                  </div>
                  <div>
                    <span>Refunded to you</span>
                    <strong className="emerald">+{money(match.expirationRefund ?? myEscrow)}</strong>
                  </div>
                  {isTeam && team && team.teammateEntryPaid > 0 && (
                    <div>
                      <span>Teammate {team.teammateUsername} Split Entry returned</span>
                      <strong className="emerald">+{money(team.teammateEntryPaid)}</strong>
                    </div>
                  )}
                  <div>
                    <span>Platform fee kept</span>
                    <strong className="emerald">$0.00</strong>
                  </div>
                  <div>
                    <span>Returned to</span>
                    <strong>
                      {mySpend
                        ? splitSentence(mySpend, match.expirationRefund ?? myEscrow)
                        : `Available Cash ${money(match.expirationRefund ?? myEscrow)}`}
                    </strong>
                  </div>
                  <div className="total">
                    <span>Skill Rating</span>
                    <strong className="emerald">No penalty · {profile.sr} SR unchanged</strong>
                  </div>
                </div>

                <div className="score-actions">
                  <Link to="/matches" className="btn btn-ghost btn-lg">
                    Back to My Matches
                  </Link>
                  <Link to="/play" className="btn btn-primary btn-lg">
                    Find Next Match
                    <ArrowRight size={17} />
                  </Link>
                </div>
              </div>
            )}

            {match.status === 'disputed' && (
              <div className="glass-panel score-panel disputed-panel">
                <div className="score-head">
                  <div>
                    <span className="eyebrow">FAIR PLAY REVIEW</span>
                    <h2>Dispute under review</h2>
                    <p>Prize payments are on hold until the Fair Play team makes a final decision.</p>
                  </div>
                  <span className="badge badge-crimson">
                    <ShieldAlert size={12} /> UNDER REVIEW
                  </span>
                </div>

                {match.myScore !== null && match.oppScore !== null && (
                  <div className="reported-score">
                    <div>
                      <span>YOU</span>
                      <strong>{match.myScore}</strong>
                    </div>
                    <em>–</em>
                    <div>
                      <span>{opponentName.toUpperCase()}</span>
                      <strong>{match.oppScore}</strong>
                    </div>
                  </div>
                )}

                {match.dispute && (
                  <div className="dispute-record">
                    <div className="dispute-record-head">
                      <span className="field-label">DISPUTE RECORD</span>
                      <span className="mono-muted">
                        {formatDateTime(match.dispute.submittedAt)} · submitted by{' '}
                        {match.dispute.submittedBy === 'me' ? 'you' : opponentName}
                      </span>
                    </div>
                    <dl className="review-rows">
                      <div>
                        <dt>Reason</dt>
                        <dd>{match.dispute.reason}</dd>
                      </div>
                      <div>
                        <dt>Statement</dt>
                        <dd>{match.dispute.details}</dd>
                      </div>
                      <div>
                        <dt>Uploaded files</dt>
                        <dd>
                          {match.dispute.evidenceFiles.length > 0
                            ? match.dispute.evidenceFiles
                                .map((file) => `${file.name} (${formatBytes(file.size)})`)
                                .join(', ')
                            : 'None'}
                        </dd>
                      </div>
                      <div>
                        <dt>VOD link</dt>
                        <dd className="mono">
                          {match.dispute.vodUrl
                            ? `${match.dispute.vodUrl} @ ${match.dispute.vodTimestamp}`
                            : 'None'}
                        </dd>
                      </div>
                    </dl>
                  </div>
                )}

                <div className="review-timeline">
                  <div className="review-step done">
                    <span>
                      <Check size={13} />
                    </span>
                    <div>
                      <strong>Evidence received</strong>
                      <em>Locked in the {rules.disputeEvidenceMins}-minute dispute window</em>
                    </div>
                  </div>
                  <div className="review-step active">
                    <span>
                      <Clock size={13} />
                    </span>
                    <div>
                      <strong>Fair Play review</strong>
                      <em>Both players&apos; evidence and VODs reviewed within 24 hours</em>
                    </div>
                  </div>
                  <div className="review-step">
                    <span>
                      <Trophy size={13} />
                    </span>
                    <div>
                      <strong>Decision &amp; prize</strong>
                      <em>Winner credited, or entries refunded if voided</em>
                    </div>
                  </div>
                </div>

                <div className="score-actions">
                  <Link to="/matches" className="btn btn-ghost btn-lg">
                    Back to My Matches
                  </Link>
                  <Link to="/play" className="btn btn-primary btn-lg">
                    Find Next Match
                    <ArrowRight size={17} />
                  </Link>
                </div>
              </div>
            )}

            {match.status === 'open' && (
              <div className="glass-panel score-panel open-panel">
                <div className="score-head">
                  <div>
                    <span className="eyebrow">
                      {match.approvalRequired
                        ? isTeam
                          ? '2V2 OPEN CHALLENGE LOBBY // APPROVAL REQUIRED'
                          : 'OPEN CHALLENGE LOBBY // APPROVAL REQUIRED'
                        : isTeam
                          ? '2V2 OPEN CHALLENGE LOBBY // TEAMMATE LOCKED'
                          : 'CUSTOM MATCH LOBBY'}
                    </span>
                    <h2>
                      {match.approvalRequired
                        ? pendingJoinRequest
                          ? 'Review the join request.'
                          : 'Your open challenge is live.'
                        : isTeam
                          ? `${team?.teammateUsername ?? 'Your teammate'} is locked in. Your 2v2 challenge is live.`
                          : 'Your challenge is live.'}
                    </h2>
                    <p>
                      {match.approvalRequired
                        ? isTeam
                          ? `Your team escrow (${money(myEscrow)}) is reserved and your 2v2 challenge is visible in the Open Challenges feed. An opposing duo sends a join request — inspect their Scouting Card and approve before entry fees lock and the ${rules.matchExpirationMins}-minute match clock starts.`
                          : `Your entry is reserved and your open challenge is visible in the Open Challenges feed. Opponents send a join request — inspect their Scouting Card and approve before entry fees lock and the ${rules.matchExpirationMins}-minute match clock starts.`
                        : isTeam
                          ? `Your team escrow (${money(myEscrow)}) is reserved and your 2v2 match is visible in the Open Challenges feed. The ${rules.matchExpirationMins}-minute match clock starts when an opposing duo accepts.`
                          : `Your entry is reserved and your match is visible in the Open Challenges feed. The ${rules.matchExpirationMins}-minute match clock starts when an opponent accepts.`}
                    </p>
                  </div>
                  <span className={`badge ${match.approvalRequired && pendingJoinRequest ? 'badge-amber' : 'badge-cyan'}`}>
                    {match.approvalRequired
                      ? pendingJoinRequest
                        ? 'JOIN REQUEST · PENDING APPROVAL'
                        : 'APPROVAL REQUIRED'
                      : isTeam
                        ? 'WAITING FOR OPPOSING DUO'
                        : 'WAITING FOR OPPONENT'}
                  </span>
                </div>

                <div className="open-lobby-strip">
                  <div>
                    <span>ROOM CODE</span>
                    <strong className="mono">{match.roomCode}</strong>
                  </div>
                  <div>
                    <span>{isTeam ? 'TEAM ESCROW RESERVED' : 'ENTRY RESERVED'}</span>
                    <strong>{money(myEscrow)}</strong>
                  </div>
                  <div>
                    <span>{isTeam ? 'NET TEAM PRIZE' : 'POTENTIAL NET PRIZE'}</span>
                    <strong className="emerald">{money(match.netPayout)}</strong>
                  </div>
                  <CopyButton value={match.roomCode} label="Copy room code" />
                </div>

                {(matchBadge || matchRules.length > 0 || hasRestrictedTeams) && (
                  <div className="open-rule-strip">
                    {matchBadge && <span className="h2h-format-badge">{matchBadge}</span>}
                    {matchRules.map((rule) => (
                      <span key={rule} className="h2h-rule-pill">
                        {rule}
                      </span>
                    ))}
                    {hasRestrictedTeams && (
                      <span className="h2h-rule-pill restricted">
                        <ShieldAlert size={11} /> {RESTRICTED_TEAMS_LABEL}
                      </span>
                    )}
                  </div>
                )}

                <div className="confirm-note">
                  <Info size={15} />
                  <span>
                    {match.approvalRequired ? (
                      <>
                        You must approve the {isTeam ? 'opposing duo' : 'opponent'} who joins before this match
                        starts. Only your <strong>{money(myEscrow)}</strong>{' '}
                        {isTeam ? 'team escrow' : 'entry'} is reserved until then — cancel before you approve
                        for a full refund.
                      </>
                    ) : (
                      <>
                        Your challenge is limited to{' '}
                        <strong>
                          {formatMeta.label} · {match.platforms.join(', ')}
                        </strong>
                        . Cancel before {isTeam ? 'an opposing duo accepts' : 'an opponent accepts'} for a full{' '}
                        {money(myEscrow)} refund.
                      </>
                    )}
                  </span>
                </div>

                {match.approvalRequired && pendingJoinRequest && (
                  <div className="open-join-request">
                    <div className="open-join-head">
                      <div>
                        <span className="eyebrow">JOIN REQUEST // SCOUTING CARD</span>
                        <h3>
                          {pendingRequester?.username ?? 'A player'} wants to join your open challenge
                        </h3>
                        <p>
                          Inspect their Scouting Card. Entry fees lock only if you approve — declining
                          keeps your open challenge live in the feed.
                        </p>
                      </div>
                      <span className="badge badge-amber">PENDING APPROVAL</span>
                    </div>
                    {pendingRequester ? (
                      <ScoutingCard player={pendingRequester} />
                    ) : (
                      <p className="open-join-missing">This player is no longer available.</p>
                    )}
                    <div className="open-actions open-join-actions">
                      <button
                        type="button"
                        className={`btn btn-lg ${cancelArmed ? 'btn-danger' : 'btn-ghost'}`}
                        onClick={handleCancelMatch}
                      >
                        {cancelArmed
                          ? 'Click again to cancel & refund'
                          : `Cancel Challenge & Refund ${money(myEscrow)}`}
                      </button>
                      <div className="open-join-decide">
                        <button
                          type="button"
                          className="btn btn-ghost btn-lg"
                          onClick={() => declineJoinRequest(pendingJoinRequest.id)}
                        >
                          <X size={17} /> Decline Request
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-lg"
                          onClick={() => approveJoinRequest(pendingJoinRequest.id)}
                        >
                          <UserCheck size={17} /> Approve &amp; Lock Entry Fees
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {!(match.approvalRequired && pendingJoinRequest) && (
                  <div className="score-actions sandbox-row">
                    <span className="sandbox-tool-note">
                      <Sparkles size={14} /> SANDBOX TOOL · fast-forward matchmaking
                    </span>
                    <div className="open-actions">
                      <button
                        type="button"
                        className={`btn btn-lg ${cancelArmed ? 'btn-danger' : 'btn-ghost'}`}
                        onClick={handleCancelMatch}
                      >
                        {cancelArmed
                          ? 'Click again to cancel & refund'
                          : `Cancel Match & Refund ${money(myEscrow)}`}
                      </button>
                      {match.approvalRequired ? (
                        <button
                          type="button"
                          className="btn btn-primary btn-lg"
                          onClick={() => simulateOpponentJoinRequest(match.id)}
                        >
                          <Users size={17} />
                          Simulate {isTeam ? 'Duo' : 'Opponent'} Join Request
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-primary btn-lg"
                          onClick={() => simulateOpponentAccept(match.id)}
                        >
                          <Users size={17} />
                          Simulate {isTeam ? 'Opposing Duo' : 'Opponent'} Accept
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {(match.status === 'cancelled' || match.status === 'voided') && (
              <div className="glass-panel score-panel cancelled-panel">
                <div className="outcome-banner">
                  <span className="outcome-icon muted">
                    {match.status === 'cancelled' && match.mutualCancel?.cancelledAt ? (
                      <Handshake size={26} />
                    ) : (
                      <ArrowLeft size={26} />
                    )}
                  </span>
                  <div>
                    <span className="eyebrow">
                      {match.status === 'voided'
                        ? 'MATCH VOIDED'
                        : teamInviteClosed && team
                          ? `TEAMMATE INVITE ${team.inviteStatus.toUpperCase()} // MATCH CANCELLED`
                          : match.mutualCancel?.cancelledAt
                            ? 'MUTUAL CANCEL // BOTH PLAYERS AGREED'
                            : isTeam
                              ? '2V2 MATCH CANCELLED'
                              : 'MATCH CANCELLED'}
                    </span>
                    <h2>
                      {match.mutualCancel?.cancelledAt || teamInviteClosed || (isTeam && match.status === 'cancelled')
                        ? '100% refunded — $0 fee.'
                        : 'Entry refunded.'}
                    </h2>
                    <p>
                      {match.status === 'voided'
                        ? 'Staff voided this match after a dispute. Both entries were refunded.'
                        : match.mutualCancel?.cancelledAt
                          ? `Both players requested a mutual cancel before play started. The match was cancelled instantly with a 100% refund and $0 fee. ${money(myEscrow)} returned — ${mySpend ? splitSentence(mySpend, myEscrow) : `Available Cash ${money(myEscrow)}`}.${team && team.teammateEntryPaid > 0 ? ` ${team.teammateUsername}'s Split Entry share ${money(team.teammateEntryPaid)} was also returned to their wallet.` : ''}`
                          : teamInviteClosed && team
                            ? `Teammate invite ${team.inviteStatus} before accept. Match cancelled instantly with a 100% refund and $0 fee. ${money(team.refundedAmount ?? myEscrow)} returned — ${mySpend ? splitSentence(mySpend, myEscrow) : `Available Cash ${money(myEscrow)}`}.`
                            : isTeam && team
                              ? `This 2v2 match was cancelled before an opposing duo accepted. ${money(team.refundedAmount ?? myEscrow)} returned — ${team.captainSpend ? splitSentence(team.captainSpend, myEscrow) : `Available Cash ${money(myEscrow)}`}${team.teammateEntryPaid > 0 ? ` · ${team.teammateUsername}'s Split Entry share ${money(team.teammateEntryPaid)} returned to their wallet` : ''}.`
                              : `This custom match was cancelled before an opponent accepted. ${money(match.entryFee)} refunded — ${splitSentence(match.spend, match.entryFee)} (each part returned to its original bucket).`}
                    </p>
                  </div>
                </div>
                <div className="score-actions">
                  <Link to="/matches" className="btn btn-ghost btn-lg">
                    Back to My Matches
                  </Link>
                  <Link to="/play" className="btn btn-primary btn-lg">
                    {isTeam
                      ? 'Create New 2v2 Match'
                      : match.mutualCancel?.cancelledAt
                        ? 'Find New Match'
                        : 'Post a New Match'}
                    <ArrowRight size={17} />
                  </Link>
                </div>
              </div>
            )}
          </div>

          <aside className="room-side" ref={chatRef}>
            <MatchChat roomKey={h2hRoomKey(match.id)} variant="sidebar" />

            <div className="glass-panel side-card escrow-card">
              <span className="eyebrow">MATCH ESCROW</span>
              <h3>Prize breakdown</h3>
              {isTeam && team ? (
                <>
                  <div className="escrow-rows">
                    <div>
                      <span>Total Prize Pool (selected entry fee)</span>
                      <strong>{money(team.totalPot)}</strong>
                    </div>
                    <div>
                      <span>Team Entry · each side (50%)</span>
                      <strong>{money(team.teamEntry)}</strong>
                    </div>
                    <div>
                      <span>Per-player entry share (25%)</span>
                      <strong>{money(team.playerShare)}</strong>
                    </div>
                    <div>
                      <span>Captain paid · {team.paymentMode === 'split_entry' ? '1 share' : '2 shares'}</span>
                      <strong>{money(team.captainEntryPaid)}</strong>
                    </div>
                    <div>
                      <span>
                        Teammate entry ·{' '}
                        {team.paymentMode === 'split_entry'
                          ? team.inviteStatus === 'accepted'
                            ? 'paid'
                            : 'unpaid · due on accept'
                          : 'covered by Captain'}
                      </span>
                      <strong>
                        {team.paymentMode === 'split_entry'
                          ? money(team.inviteStatus === 'accepted' ? team.teammateEntryPaid : team.teammateEntryCost)
                          : '$0.00'}
                      </strong>
                    </div>
                    <div>
                      <span>Opposing team entry</span>
                      <strong>{money(team.teamEntry)}</strong>
                    </div>
                    <div className="escrow-total">
                      <span>Total prize pool</span>
                      <strong>{money(match.pot)}</strong>
                    </div>
                    <div>
                      <span>Platform software fee ({h2hPctLabel})</span>
                      <strong className="amber">−{money(match.fee)}</strong>
                    </div>
                    <div className="escrow-total">
                      <span>Net Team Prize</span>
                      <strong>{money(match.netPayout)}</strong>
                    </div>
                    <div>
                      <span>Captain {team.captainSharePct}% share</span>
                      <strong className="emerald">{money(team.captainPaid ?? team.captainPayout)}</strong>
                    </div>
                    <div>
                      <span>
                        Teammate {team.teammateSharePct}% · {team.teammateUsername}
                      </span>
                      <strong className="emerald">{money(team.teammatePaid ?? team.teammatePayout)}</strong>
                    </div>
                  </div>
                  <p className="fee-note">
                    Total Prize Pool minus the flat {h2hPctLabel} fee = Net Team Prize,{' '}
                    {team.paymentMode === 'split_entry'
                      ? 'split 50/50 between the Captain and Teammate after the fee.'
                      : 'distributed automatically by the locked Captain % and Teammate % stored on this match.'}
                    {team.inviteStatus === 'pending'
                      ? ` If the invite is declined or the 15-minute timer expires, the match is cancelled and the Captain's ${money(team.captainEntryPaid)} is refunded 100% ($0 fee).`
                      : ''}
                  </p>
                </>
              ) : (
                <>
                  <div className="escrow-rows">
                    <div>
                      <span>Your entry</span>
                      <strong>{money(match.entryFee)}</strong>
                    </div>
                    <div>
                      <span>Opponent entry</span>
                      <strong>{money(match.entryFee)}</strong>
                    </div>
                    <div className="escrow-sub">
                      <span>Total prize pool</span>
                      <strong>{money(match.pot)}</strong>
                    </div>
                    <div>
                      <span>Platform software fee ({h2hPctLabel})</span>
                      <strong className="amber">−{money(match.fee)}</strong>
                    </div>
                    <div className="escrow-total">
                      <span>Net winner prize</span>
                      <strong>{money(match.netPayout)}</strong>
                    </div>
                  </div>
                  <p className="fee-note">
                    Winner receives the prize pool minus the flat {h2hPctLabel} fee. The losing entry stays in the prize pool.
                  </p>
                </>
              )}
            </div>

            <div className="glass-panel side-card">
              <span className="eyebrow">MATCH INTEL</span>
              <h3>Room details</h3>
              <dl className="intel-list">
                <div>
                  <dt>Room code</dt>
                  <dd className="mono">{match.roomCode}</dd>
                </div>
                <div>
                  <dt>Game</dt>
                  <dd>{game.name}</dd>
                </div>
                <div>
                  <dt>Format</dt>
                  <dd>{match.format}</dd>
                </div>
                <div>
                  <dt>Platforms</dt>
                  <dd>{match.platforms.join(', ')}</dd>
                </div>
                <div>
                  <dt>{sportsTieRule ? 'Tie rule' : 'Official tiebreaker'}</dt>
                  <dd>{sportsTieRule ? 'Redo the match — games cannot end in a tie' : officialTiebreaker}</dd>
                </div>
                <div>
                  <dt>H2H match countdown</dt>
                  <dd>
                    {rules.matchExpirationMins} minutes ({windowRuleLabel}) from acceptance · 100% refund if no
                    score is submitted
                  </dd>
                </div>
                <div>
                  <dt>Match deadline</dt>
                  <dd>
                    {matchWindowLabel} · {formatDateTime(match.matchDeadline)}
                  </dd>
                </div>
                <div>
                  <dt>Score confirmation fallback</dt>
                  <dd>{rules.scoreConfirmMins} minutes (silent opponent only)</dd>
                </div>
                <div>
                  <dt>Dispute evidence window</dt>
                  <dd>{rules.disputeEvidenceMins} minutes</dd>
                </div>
              </dl>
            </div>

          </aside>
        </div>

        {['open', 'in_progress', 'awaiting_confirmation', 'disputed'].includes(match.status) && (
          <GameRulesPanel
            gameId={match.game}
            formatName={match.format}
            officialTiebreaker={officialTiebreaker}
          />
        )}
      </div>

      <TeammateInviteModal
        open={inviteOpen && Boolean(match.team)}
        match={match}
        onClose={() => setInviteOpen(false)}
      />

      <DisputeModal
        open={disputeOpen && (canDispute || match.status === 'disputed')}
        matchId={match.id}
        matchLabel={`${game.name} · vs ${opponentName}`}
        initialDetails={disputePrefill?.details}
        initialReason={disputePrefill?.reason}
        onClose={handleCloseDispute}
      />

    </div>
  );
}
