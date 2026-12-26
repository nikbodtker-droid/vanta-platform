import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  CheckCircle2,
  Play,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Swords,
  Trophy,
  Tv,
  Users,
  WifiOff,
  XCircle,
} from 'lucide-react';
import { useBackend } from '../context/BackendContext';
import { useApp } from '../context/AppContext';
import {
  cancelH2hMatch,
  confirmMatchScore,
  disputeAiScore,
  disputeMatch,
  fetchMatchById,
  getMyBlindSettlement,
  generateMatchVods,
  joinH2hMatch,
  subscribeMatches,
  submitMatchScore,
  verifyLiveReady,
  type AppMatch,
  type BlindSettlementView,
} from '../lib/backend';
import { AI_WAKING_LABEL, isAiWorkerWaking, useAiWorkerStatus } from '../lib/aiWorker';
import { startAiMatchWorker } from '../lib/aiMatchFlow';
import { formatDateTime, money, round2 } from '../lib/format';
import { formatNameLabel } from '../lib/terminology';
import { WinReceiptButton } from './WinReceiptButton';
import { liveHistoryReceiptEligibility } from '../lib/winReceipts';
import { Badge } from './ui';
import { BackendMatchChat } from './BackendMatchChat';
import { BlindSubmissionModal } from './BlindSubmissionModal';

const STATUS_LABEL: Record<string, string> = {
  open: 'Open',
  locked: 'Locked',
  ready_check: 'Ready check',
  live: 'Live',
  score_reported: 'Score reported',
  disputed: 'Disputed',
  completed: 'Completed',
  voided: 'Voided',
  cancelled: 'Cancelled',
  expired: 'Expired',
};

function fmtBlindScore(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '—';
}

function blindClock(deadline: string | null | undefined, nowMs: number): { text: string; seconds: number } | null {
  if (!deadline) return null;
  const end = Date.parse(deadline);
  if (!Number.isFinite(end)) return null;
  const seconds = Math.max(0, Math.ceil((end - nowMs) / 1000));
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return { text: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`, seconds };
}

function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status.replace(/_/g, ' ');
}

function statusTone(status: string): 'neutral' | 'cyan' | 'emerald' | 'amber' | 'crimson' | 'violet' {
  switch (status) {
    case 'open':
      return 'cyan';
    case 'locked':
      return 'violet';
    case 'ready_check':
    case 'score_reported':
      return 'amber';
    case 'live':
    case 'completed':
      return 'emerald';
    case 'disputed':
      return 'crimson';
    default:
      return 'neutral';
  }
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function formatLabel(format: string): string {
  if (format === '2v2') return '2v2 Duo';
  if (format === 'tournament') return 'Tournament';
  return '1v1';
}

/** One player's Twitch live-guard status: verified link, live stream, disconnect alert. */
function LiveStatusRow({
  label,
  username,
  verified,
  twitchUsername,
  streamId,
  gameName,
  streamTitle,
  disconnectedAt,
}: {
  label: string;
  username: string | null;
  verified: boolean;
  twitchUsername: string | null;
  streamId: string | null;
  gameName: string | null;
  streamTitle: string | null;
  disconnectedAt: string | null;
}) {
  const disconnectMs = disconnectedAt ? Date.parse(disconnectedAt) : NaN;
  return (
    <div className={`be-live-row ${verified ? 'is-verified' : ''} ${disconnectedAt ? 'is-offline' : ''}`}>
      <span className="be-live-who">
        <strong>{label}</strong> @{username ?? 'open slot'}
      </span>
      <span className="be-live-tags">
        {verified ? (
          <span className="be-tag ok">
            <ShieldCheck size={11} /> Twitch verified
            {twitchUsername ? ` · @${twitchUsername}` : ''}
          </span>
        ) : (
          <span className="be-tag warn">
            <Tv size={11} /> Twitch not connected
          </span>
        )}
        {streamId && (
          <span className="be-tag live">
            <Radio size={11} /> LIVE
            {gameName ? ` · ${gameName}` : ''}
          </span>
        )}
        {disconnectedAt && (
          <span className="be-tag danger">
            <WifiOff size={11} /> Stream offline {Number.isFinite(disconnectMs) ? formatDateTime(disconnectMs) : ''}
          </span>
        )}
      </span>
      {streamTitle && <span className="be-live-title">{streamTitle}</span>}
    </div>
  );
}

/** Display label for backend format names; normalizes a legacy first word to "Match". */
/**
 * Live match room for real Supabase matches (`/live-match/:id`). The public
 * `app_matches` view feeds the scoreboard, base-table realtime + a slow poll
 * keep it fresh, and every action (join, start, report score, confirm, dispute,
 * cancel) goes through a SECURITY DEFINER RPC that handles the escrow and prizes.
 */
export function BackendMatchRoomPage() {
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { ready, signedIn, user, wallet, openAuth, refresh } = useBackend();
  const { ensurePrePlayOnboarding } = useApp();
  const aiWorker = useAiWorkerStatus();
  const aiWaking = isAiWorkerWaking(aiWorker);

  const [match, setMatch] = useState<AppMatch | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [joinTeammate, setJoinTeammate] = useState('');
  const [myScore, setMyScore] = useState('');
  const [oppScore, setOppScore] = useState('');
  const [showDispute, setShowDispute] = useState(false);
  const [disputeReason, setDisputeReason] = useState('');
  const [blind, setBlind] = useState<BlindSettlementView | null>(null);
  const [blindOpen, setBlindOpen] = useState(false);
  const [clockMs, setClockMs] = useState(() => Date.now());

  const idRef = useRef(id);
  idRef.current = id;
  const busyRef = useRef(false);
  const vodRequestedRef = useRef<string | null>(null);
  const aiStartDoneRef = useRef<string | null>(null);

  const loadMatch = useCallback(
    async (quiet = false) => {
      if (!ready || !id) {
        if (!quiet) {
          setLoading(false);
          setMatch(null);
          setNotFound(true);
        }
        return;
      }
      if (!quiet) {
        setLoading(true);
        setNotFound(false);
      }
      try {
        const next = await fetchMatchById(id);
        if (idRef.current !== id) return;
        if (next) {
          setMatch(next);
          setNotFound(false);
        } else if (!quiet) {
          setMatch(null);
          setNotFound(true);
        }
      } catch {
        if (!quiet && idRef.current === id) {
          setMatch(null);
          setNotFound(true);
        }
      } finally {
        if (!quiet && idRef.current === id) setLoading(false);
      }
    },
    [id, ready],
  );

  // Reset local form + status state whenever the room id changes, then load.
  useEffect(() => {
    setMatch(null);
    setNotFound(false);
    setLoading(true);
    setActionError(null);
    setNotice(null);
    setBusy(null);
    busyRef.current = false;
    vodRequestedRef.current = null;
    aiStartDoneRef.current = null;
    setJoinTeammate('');
    setMyScore('');
    setOppScore('');
    setShowDispute(false);
    setDisputeReason('');
    setBlind(null);
    setBlindOpen(false);
    void loadMatch(false);
  }, [loadMatch]);

  // Module E: load the AI blind-settlement state for participants (H2H only).
  // Matches without a settlement leave the legacy score flow untouched.
  const h2hId = match?.id ?? '';
  const p1Id = match?.player1_id ?? '';
  const p2Id = match?.player2_id ?? '';
  const myUserId = user?.id ?? '';
  useEffect(() => {
    if (!ready || !signedIn || !myUserId || !h2hId || (myUserId !== p1Id && myUserId !== p2Id)) {
      setBlind(null);
      return undefined;
    }
    let stopped = false;
    const loadBlind = async () => {
      try {
        const next = await getMyBlindSettlement({ h2hMatchId: h2hId });
        if (stopped) return;
        setBlind((prev) => {
          if (JSON.stringify(prev) === JSON.stringify(next)) return prev;
          return next;
        });
      } catch {
        /* no AI settlement yet or transient error — legacy flow continues */
      }
    };
    void loadBlind();
    const poll = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void loadBlind();
    }, 4000);
    return () => {
      stopped = true;
      window.clearInterval(poll);
    };
  }, [ready, signedIn, myUserId, h2hId, p1Id, p2Id]);

  // Auto-open the blind modal for every active window (and again after a replay round).
  const blindKey = blind ? `${blind.settlement_id}:${blind.round_no}:${blind.status}` : '';
  useEffect(() => {
    if (!blind) return;
    if (
      blind.status === 'BLIND_SUBMISSION' ||
      blind.status === 'AI_AUTO_SETTLED_GRACE' ||
      blind.status === 'TIEBREAKER_DAMAGE' ||
      blind.status === 'OVERTIME_REPLAY'
    ) {
      setBlindOpen(true);
    }
    // blindKey tracks settlement + round + status transitions only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blindKey]);

  // 1-second clock for the Timer #2 blind countdown and Timer #3 dispute window.
  const blindDeadline = blind?.blind_deadline ?? null;
  const blindTimed = Boolean(
    blindDeadline && blind && ['BLIND_SUBMISSION', 'AI_AUTO_SETTLED_GRACE', 'TIEBREAKER_DAMAGE'].includes(blind.status),
  );
  useEffect(() => {
    if (!blindTimed) return undefined;
    setClockMs(Date.now());
    const id = window.setInterval(() => setClockMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [blindTimed, blindDeadline]);

  // Realtime for signed-in users (RLS scopes rows to open/live + own matches) + a quiet poll fallback.
  useEffect(() => {
    if (!ready) return undefined;
    const unsubscribe = signedIn
      ? subscribeMatches(() => {
          void loadMatch(true);
        })
      : () => undefined;
    const poll = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void loadMatch(true);
    }, 5000);
    return () => {
      unsubscribe();
      window.clearInterval(poll);
    };
  }, [ready, signedIn, loadMatch]);

  // Finished or disputed matches: participants ask the server to clean up EventSub
  // subscriptions and generate Twitch VOD jump links once per match status.
  useEffect(() => {
    if (!match || !signedIn || !user?.id) return;
    const participantIds = [match.player1_id, match.player2_id, match.teammate1_id, match.teammate2_id];
    if (!participantIds.includes(user.id)) return;
    const ended = match.status === 'completed' || match.status === 'disputed';
    if (!ended) return;
    const needsVod = Boolean(match.p1_stream_id || match.p2_stream_id);
    if (!needsVod) return;
    const key = `${match.id}:${match.status}`;
    if (vodRequestedRef.current === key) return;
    vodRequestedRef.current = key;
    void generateMatchVods(match.id)
      .then(() => loadMatch(true))
      .catch(() => undefined);
  }, [match, signedIn, user?.id, loadMatch]);

  /** Run one server action, then refresh this match and the shared wallet/matches state. */
  const runAction = async (
    label: string,
    action: () => Promise<void>,
    successNotice?: string,
  ): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(label);
    setActionError(null);
    setNotice(null);
    try {
      await action();
      const [next] = await Promise.all([fetchMatchById(id), refresh()]);
      if (idRef.current === id) {
        if (next) setMatch(next);
        if (successNotice) setNotice(successNotice);
      }
      return true;
    } catch (error) {
      if (idRef.current === id) {
        setActionError(errorText(error, 'That action failed. Try again.'));
      }
      return false;
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const handleJoin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!match) return;
    if (match.format === '2v2' && !joinTeammate.trim()) {
      setActionError('Enter a teammate username for this 2v2 match.');
      return;
    }
    if (!ensurePrePlayOnboarding()) return;
    await runAction(
      'join',
      () => joinH2hMatch(id, null, match.format === '2v2' ? joinTeammate.trim() : null),
      'You joined the match. Your entry fee is locked in escrow.',
    );
  };

  // Live match start: ensure the RunPod AI referee is started through /start-wager.
  // This effect is the single start owner: it runs when the room loads a live match
  // and retries until the worker starts (or the game is unsupported by the AI worker).
  useEffect(() => {
    if (!match || !ready || !signedIn || !user?.id) return undefined;
    if (match.status !== 'live') return undefined;
    if (match.player1_id !== user.id && match.player2_id !== user.id) return undefined;
    const key = `${match.id}:${match.match_started_at ?? ''}`;
    if (aiStartDoneRef.current === key) return undefined;
    let cancelled = false;
    const ensureStarted = async () => {
      if (aiStartDoneRef.current === key) return;
      const result = await startAiMatchWorker(match);
      const complete =
        result.status === 'started' ||
        result.status === 'already_started' ||
        result.status === 'deferred' ||
        (result.status === 'skipped' && result.reason === 'UNSUPPORTED_GAME');
      if (!cancelled && complete) aiStartDoneRef.current = key;
    };
    void ensureStarted();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void ensureStarted();
    }, 15000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // Match fields used by the start payload are stable once the match is live.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    match?.id,
    match?.status,
    match?.match_started_at,
    match?.twitch_stream_p1,
    match?.twitch_stream_p2,
    match?.p1_twitch_username,
    match?.p2_twitch_username,
    ready,
    signedIn,
    user?.id,
  ]);

  const handleReady = () =>
    runAction('ready', async () => {
      const result = await verifyLiveReady(id);
      // The live-room effect starts the worker once the refreshed match row is live.
      setNotice(
        result.both_live
          ? 'Both players are live. Match started. Stream disconnect monitoring is active.'
          : result.message ?? 'You are live. Waiting for your opponent to pass the live check.',
      );
    });

  const handleSubmitScore = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const mine = Number.parseInt(myScore, 10);
    const theirs = Number.parseInt(oppScore, 10);
    if (!Number.isFinite(mine) || !Number.isFinite(theirs) || mine < 0 || theirs < 0) {
      setActionError('Enter both scores as whole numbers of 0 or more.');
      return;
    }
    const ok = await runAction(
      'score',
      () => submitMatchScore(id, mine, theirs),
      'Score reported. Waiting for your opponent to confirm.',
    );
    if (ok) {
      setMyScore('');
      setOppScore('');
    }
  };

  const handleConfirm = () =>
    runAction('confirm', () => confirmMatchScore(id), 'Final score confirmed. Prizes settled.');

  const handleDispute = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const reason = disputeReason.trim();
    if (reason.length < 3) {
      setActionError('Describe the problem with the score (at least 3 characters).');
      return;
    }
    const ok = await runAction(
      'dispute',
      () => disputeMatch(id, reason),
      'Match disputed. Support will review the result.',
    );
    if (ok) {
      setDisputeReason('');
      setShowDispute(false);
    }
  };

  const handleCancel = () =>
    runAction('cancel', () => cancelH2hMatch(id), 'Match cancelled. Your entry fee was refunded.');

  const handleDisputeAiScore = () => {
    if (!blind || blind.status !== 'AI_AUTO_SETTLED_GRACE') return;
    void runAction(
      'dispute-ai',
      async () => {
        await disputeAiScore(blind.settlement_id, 'Player disputed the AI auto-submitted score.');
        const nextBlind = await getMyBlindSettlement({ h2hMatchId: id });
        if (idRef.current === id) setBlind(nextBlind);
      },
      'Dispute sent to staff. Escrow is frozen and a staff case is open in the Disputes & Anti-Cheat Active Queue.',
    );
  };

  /* ----------------------------- render ----------------------------- */

  const backButton = (
    <button type="button" className="back-link be-back" onClick={() => navigate('/play')}>
      <ArrowLeft size={15} /> Back to Play
    </button>
  );

  if (!ready) {
    return (
      <div className="page be-room">
        <div className="container be-room-wrap">
          {backButton}
          <div className="be-empty">
            <h2>Online matches are unavailable</h2>
            <p>Supabase is not configured for this build.</p>
          </div>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="page be-room">
        <div className="container be-room-wrap">
          {backButton}
          <div className="be-empty">
            <p>Loading match…</p>
          </div>
        </div>
      </div>
    );
  }

  if (notFound || !match) {
    return (
      <div className="page be-room">
        <div className="container be-room-wrap">
          {backButton}
          <div className="be-empty be-signin-cta">
            <h2>This match is not available</h2>
            <p>The match may have been removed, or the link is not valid.</p>
            <div className="be-cta-row">
              <button type="button" className="btn btn-primary" onClick={() => navigate('/play')}>
                Browse online matches
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const userId = user?.id ?? '';
  const isP1 = Boolean(userId) && match.player1_id === userId;
  const isP2 = Boolean(userId) && match.player2_id === userId;
  const isT1 = Boolean(userId) && match.teammate1_id === userId;
  const isT2 = Boolean(userId) && match.teammate2_id === userId;
  const isCaptain = isP1 || isP2;
  const isParticipant = isCaptain || isT1 || isT2;

  const isOpen = match.status === 'open';
  const isLocked = match.status === 'locked';
  const isReadyCheck = match.status === 'ready_check';
  const isLiveNow = match.status === 'live';
  const isLive = isLiveNow || isReadyCheck;
  const isScoreReported = match.status === 'score_reported';
  const isCompleted = match.status === 'completed';
  const isDisputed = match.status === 'disputed';
  const isClosedOther = match.status === 'cancelled' || match.status === 'voided' || match.status === 'expired';

  const iReportedScore = isScoreReported && match.score_reported_by === userId;
  const bothTwitchVerified = match.p1_twitch_verified && match.p2_twitch_verified;
  const isFlaggedDisconnect = match.dispute_status === 'flagged_disconnect';
  // When the AI referee owns this match, blind submission replaces the legacy
  // score report / confirm / dispute buttons. VIP + non-AI matches are unchanged.
  const hasAiSettlement = Boolean(blind);
  const canReady = isCaptain && (isLocked || isReadyCheck) && bothTwitchVerified;
  const canReportScore = isCaptain && match.status === 'live' && !hasAiSettlement;
  const canConfirmScore = isCaptain && isScoreReported && !iReportedScore && !hasAiSettlement;
  // dispute_match accepts live or score_reported only (a locked match has not started yet).
  const canDispute = isParticipant && (match.status === 'live' || isScoreReported) && !hasAiSettlement;

  const mySide = isP1 || isT1 ? 1 : 2;
  const myTwitchVerified = mySide === 1 ? match.p1_twitch_verified : match.p2_twitch_verified;
  const iAmReadyLive = mySide === 1 ? Boolean(match.p1_stream_id) : Boolean(match.p2_stream_id);
  const blindIsGrace = blind?.status === 'AI_AUTO_SETTLED_GRACE';
  const blindIsTimed = blind?.status === 'BLIND_SUBMISSION' || blindIsGrace || blind?.status === 'TIEBREAKER_DAMAGE';
  const blindCountdown = blindClock(blind?.blind_deadline, clockMs);
  const graceOpen = Boolean(blindIsGrace && (!blindCountdown || blindCountdown.seconds > 0));
  const graceAi1 = blindIsGrace ? blind?.ai_reading?.player_1?.primary ?? null : null;
  const graceAi2 = blindIsGrace ? blind?.ai_reading?.player_2?.primary ?? null : null;
  const p1Handle = match.player1_username ? `@${match.player1_username}` : 'P1';
  const p2Handle = match.player2_username ? `@${match.player2_username}` : 'P2';
  const showScore =
    Boolean(match.player1_id && match.player2_id) &&
    (isLiveNow || isScoreReported || isDisputed || isCompleted || blindIsGrace || match.player1_score !== null || match.player2_score !== null);
  const p1Score = showScore ? (graceAi1 ?? match.player1_score ?? 0) : null;
  const p2Score = showScore ? (graceAi2 ?? match.player2_score ?? 0) : null;
  const winnerPayout = round2(match.prize_pool * (1 - match.platform_fee_pct / 100));
  // Verified Win Receipt: only after settled win + closed 10-minute grace window; server RPC re-checks.
  const liveReceipt =
    isCompleted && userId && match.winner_id === userId
      ? liveHistoryReceiptEligibility({
          id: match.id,
          match_id: match.id,
          match_type: 'H2H',
          result: 'WIN',
          status: 'COMPLETED',
          entry_fee: match.entry_fee,
          payout: winnerPayout,
          resolution_rule: null,
          completed_at: match.completed_at,
          occurred_at: match.created_at,
        })
      : null;
  const myStake = match.entry_fee * (match.format === '2v2' ? 2 : 1);
  const showAiWaking = aiWaking && !['completed', 'voided', 'cancelled', 'expired'].includes(match.status);

  return (
    <div className="page be-room">
      <div className="container be-room-wrap">
        {backButton}

        <header className="be-room-head">
          <div className="be-room-title">
            <span className="be-game-icon is-lg" aria-hidden="true">
              {match.game_icon || '🎮'}
            </span>
            <div>
              <span className="eyebrow">
                <Radio size={12} /> LIVE SUPABASE MATCH
              </span>
              <h1>{match.game_title}</h1>
              <p className="be-room-sub">
                {formatLabel(match.format)} · {formatNameLabel(match.format_name)} ·{' '}
                <Badge tone={showAiWaking ? 'amber' : statusTone(match.status)}>
                  {showAiWaking ? AI_WAKING_LABEL : statusLabel(match.status)}
                </Badge>
              </p>
            </div>
          </div>
          <div className="be-room-meta">
            <span className="be-pot-chip">
              Entry <strong>{money(match.entry_fee)}</strong> / player
            </span>
            <span className="be-pot-chip">
              Prize pool <strong>{money(match.prize_pool)}</strong>
            </span>
            <span className="be-pot-chip">
              Winner keeps prize pool − {match.platform_fee_pct}% fee · <strong>{money(winnerPayout)}</strong>
            </span>
          </div>
        </header>

        {blind && (
          <section
            className={`be-blind-banner status-${blind.status.toLowerCase()} ${blindIsGrace ? 'is-grace' : ''}`}
            aria-label="AI referee settlement status"
          >
            <div className="be-blind-copy">
              <span className="be-blind-eyebrow">
                {blind.status === 'LIVE' || blind.status === 'PRE_MATCH'
                  ? 'AI REFEREE · TIMER #1 · ACTIVE GAMEPLAY WINDOW'
                  : blind.status === 'BLIND_SUBMISSION'
                    ? 'AI REFEREE · TIMER #2 · BLIND SUBMISSION'
                    : blind.status === 'AI_AUTO_SETTLED_GRACE'
                      ? 'AI REFEREE · TIMER #3 · AI SCORE DISPUTE WINDOW'
                      : 'AI REFEREE · 3-WAY SETTLEMENT'}
              </span>
              {blind.status === 'BLIND_SUBMISSION' ? (
                <>
                  <strong>
                    10:00 BLIND SUBMISSION COUNTDOWN{' '}
                    <em className="be-blind-clock">
                      {blindIsTimed && blindCountdown ? blindCountdown.text : '10:00'}
                    </em>
                  </strong>
                  <span>
                    Match Ended — Submit Your Score. Both players&apos; entered numbers stay hidden from
                    each other and from /watch until both submit or the timer expires.
                  </span>
                </>
              ) : blindIsGrace ? (
                <>
                  <strong>
                    10:00 AI SCORE DISPUTE WINDOW{' '}
                    <em className="be-blind-clock">
                      {blindCountdown ? blindCountdown.text : '10:00'}
                    </em>
                  </strong>
                  <span className="be-blind-ai-score">
                    AI-SUBMITTED SCORE: {p1Handle} {fmtBlindScore(graceAi1)} –{' '}
                    {fmtBlindScore(graceAi2)} {p2Handle}
                  </span>
                  <span>
                    Neither player submitted in the blind window. Escrow stays locked. If no player clicks
                    Dispute AI Score before 00:00, the match finalizes and pays the winner automatically.
                  </span>
                </>
              ) : (
                <>
                  <strong>
                    {blind.status === 'TIEBREAKER_DAMAGE'
                      ? 'Total Match Damage tie-breaker open'
                      : blind.status === 'OVERTIME_REPLAY'
                        ? 'Overtime replay required'
                        : blind.status === 'DISPUTED'
                          ? 'Under staff review — escrow frozen'
                          : blind.status === 'COMPLETED'
                            ? 'Match settled by AI referee'
                            : 'Active gameplay window — LIVE'}
                  </strong>
                  <span>
                    {blind.status === 'COMPLETED'
                      ? 'Open the settlement panel to see both submissions and the AI reading.'
                      : blind.status === 'DISPUTED'
                        ? 'The case is in the staff queue with both submissions, AI reading and evidence.'
                        : blind.status === 'LIVE'
                          ? 'No 10:00 cutoff while LIVE. The exact second the AI detects the Victory / Defeat / Squad Summary screen on Twitch, gameplay stops and Timer #2 starts: 10:00 BLIND SUBMISSION COUNTDOWN.'
                          : 'Scores stay hidden until both players submit or the 10:00 blind timer expires.'}
                  </span>
                </>
              )}
            </div>
            <div className="be-blind-actions">
              {blindIsGrace && (
                <button
                  type="button"
                  className="btn btn-primary be-blind-dispute"
                  onClick={handleDisputeAiScore}
                  disabled={Boolean(busy) || !graceOpen}
                >
                  {busy === 'dispute-ai'
                    ? 'Submitting dispute…'
                    : graceOpen
                      ? 'Dispute AI Score'
                      : 'Dispute Window Closed'}
                </button>
              )}
              <button type="button" className="btn btn-ghost" onClick={() => setBlindOpen(true)}>
                {blind.status === 'BLIND_SUBMISSION'
                  ? 'Open Blind Submission'
                  : blindIsGrace
                    ? 'View AI Score'
                    : blind.status === 'TIEBREAKER_DAMAGE'
                      ? 'Enter Total Damage'
                      : blind.status === 'OVERTIME_REPLAY'
                        ? 'View Overtime Replay'
                        : 'View Settlement'}
              </button>
            </div>
          </section>
        )}

        {isFlaggedDisconnect && (
          <section className="be-disconnect-banner" role="alert">
            <WifiOff size={20} />
            <div>
              <strong>Twitch stream disconnect detected — match held for admin review</strong>
              {match.p1_disconnected_at && (
                <span>
                  Player 1{match.player1_username ? ` (@${match.player1_username})` : ''} went offline at{' '}
                  {formatDateTime(Date.parse(match.p1_disconnected_at))}.
                </span>
              )}
              {match.p2_disconnected_at && (
                <span>
                  Player 2{match.player2_username ? ` (@${match.player2_username})` : ''} went offline at{' '}
                  {formatDateTime(Date.parse(match.p2_disconnected_at))}.
                </span>
              )}
              <span>
                Scores and prize payments are frozen until support reviews the Twitch VOD evidence.
              </span>
            </div>
          </section>
        )}

        <section className="be-scoreboard" aria-label="Live scoreboard">
          <div
            className={`be-side${isCompleted && match.winner_id === match.player1_id ? ' is-winner' : ''}`}
          >
            <span className="be-side-label">Player 1</span>
            <strong className="be-side-name">
              {match.player1_username ? `@${match.player1_username}` : 'Player 1'}
              {isP1 ? ' (you)' : ''}
            </strong>
            {match.teammate1_username && (
              <span className="be-side-team">with @{match.teammate1_username}</span>
            )}
            {!match.twitch_stream_p1 && <span className="be-side-team">No stream linked</span>}
            {match.p1_twitch_verified && (
              <span className="be-verified-chip">
                <ShieldCheck size={11} /> Twitch verified
                {match.p1_twitch_username ? ` · @${match.p1_twitch_username}` : ''}
              </span>
            )}
            {match.p1_stream_id && (isLive || isScoreReported || isDisputed) && (
              <span className="be-live-chip">
                <Radio size={11} /> LIVE{match.p1_game_name ? ` · ${match.p1_game_name}` : ''}
              </span>
            )}
            {match.p1_disconnected_at && (
              <span className="be-offline-chip">
                <WifiOff size={11} /> Stream offline{' '}
                {formatDateTime(Date.parse(match.p1_disconnected_at))}
              </span>
            )}
          </div>

          <div className="be-score-mid">
            <div className="be-score-nums">
              <span>{p1Score === null ? '—' : p1Score}</span>
              <em>:</em>
              <span>{p2Score === null ? '—' : p2Score}</span>
            </div>
            <span className="be-score-status">
              {isCompleted ? 'Final' : blindIsGrace ? 'AI score · dispute window' : statusLabel(match.status)}
            </span>
            {isCompleted && match.winner_username && (
              <span className="be-winner-note">
                <Trophy size={14} /> Winner: @{match.winner_username} — prize paid
              </span>
            )}
          </div>

          <div
            className={`be-side is-right${isCompleted && match.winner_id === match.player2_id ? ' is-winner' : ''}`}
          >
            <span className="be-side-label">Player 2</span>
            <strong className="be-side-name">
              {match.player2_username ? `@${match.player2_username}` : 'Open slot'}
              {isP2 ? ' (you)' : ''}
            </strong>
            {match.teammate2_username ? (
              <span className="be-side-team">with @{match.teammate2_username}</span>
            ) : match.format === '2v2' && match.player2_id ? (
              <span className="be-side-team">No teammate listed</span>
            ) : null}
            {!match.twitch_stream_p2 &&
              (match.player2_id ? (
                <span className="be-side-team">No stream linked</span>
              ) : (
                <span className="be-side-team">Waiting for a challenger</span>
              ))}
            {match.p2_twitch_verified && (
              <span className="be-verified-chip">
                <ShieldCheck size={11} /> Twitch verified
                {match.p2_twitch_username ? ` · @${match.p2_twitch_username}` : ''}
              </span>
            )}
            {match.p2_stream_id && (isLive || isScoreReported || isDisputed) && (
              <span className="be-live-chip">
                <Radio size={11} /> LIVE{match.p2_game_name ? ` · ${match.p2_game_name}` : ''}
              </span>
            )}
            {match.p2_disconnected_at && (
              <span className="be-offline-chip">
                <WifiOff size={11} /> Stream offline{' '}
                {formatDateTime(Date.parse(match.p2_disconnected_at))}
              </span>
            )}
          </div>
        </section>

        {!signedIn && (
          <section className="be-actions be-signin-cta">
            <h2>Sign in to play, report scores, or chat</h2>
            <p>
              Sign in or create an account to join this match. Your profile and $0 wallet are created
              automatically.
            </p>
            <div className="be-cta-row">
              <button type="button" className="btn btn-primary" onClick={() => openAuth('signin')}>
                Sign in
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => openAuth('signup')}>
                Create account
              </button>
            </div>
          </section>
        )}

        {signedIn && (
          <section className="be-actions" aria-label="Match actions">
            <h2>Match controls</h2>

            {actionError && (
              <p className="field-hint danger" role="alert">
                {actionError}
              </p>
            )}
            {notice && (
              <p className="be-notice" role="status">
                {notice}
              </p>
            )}
            {wallet && (
              <p className="be-balance-line">
                Play credits <strong>{money(wallet.play_credits_balance)}</strong> · Locked escrow{' '}
                <strong>{money(wallet.locked_escrow_balance)}</strong> · Cash{' '}
                <strong>{money(wallet.available_balance)}</strong>
              </p>
            )}

            {isOpen && isP1 && (
              <div className="be-action-block">
                <p>
                  This is your open match. Cancel it before anyone joins for a full refund of your
                  locked entry fee.
                </p>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => {
                    void handleCancel();
                  }}
                  disabled={busy !== null}
                >
                  {busy === 'cancel' ? 'Cancelling…' : 'Cancel match & refund'}
                </button>
              </div>
            )}

            {isOpen && !isParticipant && (
              <form className="be-action-block" onSubmit={handleJoin}>
                <h3>
                  <Swords size={15} /> Join this match
                </h3>
                <p>
                  Joining locks {money(myStake)} from your play credits in escrow. The prize pool is{' '}
                  {money(match.prize_pool)}; the winner is paid {money(winnerPayout)} after the{' '}
                  {match.platform_fee_pct}% fee.
                </p>
                <div className="be-inline-fields">
                  {match.format === '2v2' && (
                    <label className="field-block">
                      <span className="field-label">Your duo teammate</span>
                      <input
                        className="field-input"
                        type="text"
                        maxLength={30}
                        placeholder="Teammate's username"
                        autoComplete="off"
                        value={joinTeammate}
                        onChange={(event) => setJoinTeammate(event.target.value)}
                      />
                    </label>
                  )}
                </div>
                <button type="submit" className="btn btn-primary" disabled={busy !== null}>
                  {busy === 'join' ? 'Locking entry fee…' : `Join match · ${money(match.entry_fee)}`}
                </button>
              </form>
            )}

            {(isLocked || isLive) && isCaptain && (
              <div className="be-action-block">
                <h3>
                  <Play size={15} />{' '}
                  {isReadyCheck
                    ? 'Ready check — go live on Twitch'
                    : isLocked
                      ? 'Ready check before the match'
                      : 'Match in progress'}
                </h3>
                {(isLocked || isReadyCheck) && (
                  <>
                    <p className="be-muted">
                      Both players must be live on Twitch. Press Ready and Twitch confirms your live
                      stream, game category and title. The match starts only when both players pass.
                    </p>
                    <div className="be-live-guard">
                      <LiveStatusRow
                        label="Player 1"
                        username={match.player1_username}
                        verified={match.p1_twitch_verified}
                        twitchUsername={match.p1_twitch_username}
                        streamId={match.p1_stream_id}
                        gameName={match.p1_game_name}
                        streamTitle={match.p1_stream_title}
                        disconnectedAt={match.p1_disconnected_at}
                      />
                      <LiveStatusRow
                        label="Player 2"
                        username={match.player2_username}
                        verified={match.p2_twitch_verified}
                        twitchUsername={match.p2_twitch_username}
                        streamId={match.p2_stream_id}
                        gameName={match.p2_game_name}
                        streamTitle={match.p2_stream_title}
                        disconnectedAt={match.p2_disconnected_at}
                      />
                    </div>
                    {!bothTwitchVerified && (
                      <p className="be-muted">
                        <ShieldAlert size={14} /> Both players must connect Twitch in their profile
                        before Ready unlocks.
                      </p>
                    )}
                    <div className="be-cta-row">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => {
                          void handleReady();
                        }}
                        disabled={busy !== null || !canReady}
                      >
                        {busy === 'ready'
                          ? 'Checking Twitch live status…'
                          : iAmReadyLive
                            ? 'Re-check live status'
                            : 'Ready — live check'}
                      </button>
                      {myTwitchVerified && (
                        <a
                          className="btn btn-ghost btn-sm"
                          href="https://dashboard.twitch.tv/broadcast"
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <Tv size={13} /> Go live on Twitch
                        </a>
                      )}
                    </div>
                    {isReadyCheck && (
                      <p className="be-live-wait" role="status">
                        <Radio size={13} /> Player 1 {match.p1_stream_id ? 'is live and ready' : 'is not ready yet'} · Player 2{' '}
                        {match.p2_stream_id ? ' is live and ready' : ' is not ready yet'}
                      </p>
                    )}
                  </>
                )}
                {canReportScore && (
                  <form className="be-score-form" onSubmit={handleSubmitScore}>
                    <h4>Report final score</h4>
                    <p className="be-muted">
                      {mySide === 1
                        ? 'Your score is Player 1; your opponent is Player 2.'
                        : 'Your score is Player 2; your opponent is Player 1.'}{' '}
                      Your opponent confirms before the prize is paid.
                    </p>
                    <div className="be-score-inputs">
                      <label className="field-block">
                        <span className="field-label">Your score</span>
                        <input
                          className="field-input"
                          type="number"
                          min={0}
                          step={1}
                          inputMode="numeric"
                          value={myScore}
                          onChange={(event) => setMyScore(event.target.value)}
                        />
                      </label>
                      <label className="field-block">
                        <span className="field-label">Opponent score</span>
                        <input
                          className="field-input"
                          type="number"
                          min={0}
                          step={1}
                          inputMode="numeric"
                          value={oppScore}
                          onChange={(event) => setOppScore(event.target.value)}
                        />
                      </label>
                    </div>
                    <button type="submit" className="btn btn-primary" disabled={busy !== null}>
                      {busy === 'score' ? 'Reporting…' : 'Report score'}
                    </button>
                  </form>
                )}
              </div>
            )}

            {(isLocked || isLive) && isParticipant && !isCaptain && (
              <p className="be-muted">
                <Users size={14} /> You are on the duo roster. Your captain starts the match and
                reports the score.
              </p>
            )}

            {isScoreReported && isCaptain && iReportedScore && (
              <div className="be-action-block be-waiting">
                <p>
                  <CheckCircle2 size={15} /> Score reported ({match.player1_score}–
                  {match.player2_score}). Waiting for your opponent to confirm.
                </p>
              </div>
            )}

            {canConfirmScore && (
              <div className="be-action-block">
                <h3>
                  <CheckCircle2 size={15} /> Confirm final score
                </h3>
                <p>
                  Your opponent reported {match.player1_score}–{match.player2_score}. Confirming
                  settles the prize: the winner receives {money(winnerPayout)} after the{' '}
                  {match.platform_fee_pct}% fee, and the match is completed.
                </p>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    void handleConfirm();
                  }}
                  disabled={busy !== null}
                >
                  {busy === 'confirm'
                    ? 'Settling…'
                    : `Confirm final score (${match.player1_score}–${match.player2_score})`}
                </button>
              </div>
            )}

            {isScoreReported && isParticipant && !isCaptain && (
              <p className="be-muted">
                Score reported ({match.player1_score}–{match.player2_score}). Waiting for the captains
                to confirm.
              </p>
            )}

            {canDispute && (
              <div className="be-action-block be-dispute">
                {!showDispute ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      setShowDispute(true);
                      setActionError(null);
                    }}
                  >
                    <ShieldAlert size={14} /> Dispute match
                  </button>
                ) : (
                  <form onSubmit={handleDispute}>
                    <label className="field-block">
                      <span className="field-label">What is wrong?</span>
                      <input
                        className="field-input"
                        type="text"
                        maxLength={500}
                        placeholder="Describe the score problem or rule issue"
                        value={disputeReason}
                        onChange={(event) => setDisputeReason(event.target.value)}
                      />
                    </label>
                    <div className="be-cta-row">
                      <button type="submit" className="btn btn-danger btn-sm" disabled={busy !== null}>
                        {busy === 'dispute' ? 'Sending…' : 'Submit dispute'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          setShowDispute(false);
                          setDisputeReason('');
                        }}
                        disabled={busy !== null}
                      >
                        Close
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}

            {isDisputed && (
              <p className="be-muted">
                <ShieldAlert size={14} /> This match is in dispute. Support will review the result
                and settle the prize.
              </p>
            )}

            {isCompleted && (
              <div className="be-action-block be-complete">
                <Trophy size={18} />
                <div className="be-complete-copy">
                  <p>
                    {match.winner_id === userId ? 'You won this match! ' : ''}
                    Match completed. Winner:{' '}
                    {match.winner_username ? `@${match.winner_username}` : 'declared'}. Prizes
                    settled.
                  </p>
                  {liveReceipt && liveReceipt.state !== 'unavailable' && (
                    <WinReceiptButton
                      compact
                      liveKey={liveReceipt.key}
                      liveGraceUntil={liveReceipt.state === 'grace' ? liveReceipt.eligibleAt : null}
                    />
                  )}
                </div>
              </div>
            )}

            {isClosedOther && (
              <p className="be-muted">
                <XCircle size={14} /> This match was {match.status}.
              </p>
            )}

            {!isParticipant && !isOpen && (
              <p className="be-muted">
                Only the players in this match can act on it. Scores update live for spectators.
              </p>
            )}
          </section>
        )}

        <BackendMatchChat match={match} />
      </div>
      {blind && blindOpen && (
        <BlindSubmissionModal
          settlement={blind}
          onUpdated={(next) => {
            setBlind(next);
            void loadMatch(true);
          }}
          onClose={() => setBlindOpen(false)}
        />
      )}
    </div>
  );
}
