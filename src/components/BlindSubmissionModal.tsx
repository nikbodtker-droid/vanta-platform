import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  disputeAiScore,
  disputeBlindSettlement,
  getMyBlindSettlement,
  submitBlindDamage,
  submitBlindScore,
  type BlindSettlementView,
} from '../lib/backend';
import { resolutionLabel } from '../lib/watchLive';

const ACTIVE_WINDOW_STATUSES = new Set(['BLIND_SUBMISSION', 'AI_AUTO_SETTLED_GRACE', 'TIEBREAKER_DAMAGE']);

function formatCountdown(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,9}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function pct(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value * 100)}%` : '—';
}

function fmtNum(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '—';
}

function AiReadingCard({ view }: { view: BlindSettlementView }) {
  const reading = view.ai_reading;
  if (!reading) return null;
  const p1 = reading.player_1 ?? { primary: null, damage: null, confidence: null };
  const p2 = reading.player_2 ?? { primary: null, damage: null, confidence: null };
  const showDamage = view.status === 'TIEBREAKER_DAMAGE' || view.status === 'COMPLETED';
  const damageConfidence = reading.damage_confidence ?? reading.confidence;
  return (
    <div className="blind-ai-card">
      <div className="blind-ai-head">
        <span>AI VISION READING</span>
        <span className="blind-ai-conf">
          Confidence {pct(showDamage && view.status === 'TIEBREAKER_DAMAGE' ? damageConfidence : reading.confidence)}
        </span>
      </div>
      <div className="blind-ai-rows">
        <div>
          <span className="blind-ai-slot is-mine">
            P{view.my_slot === 'player1' ? 1 : 2} · You
          </span>
          <b>{fmtNum(view.my_slot === 'player1' ? p1.primary : p2.primary)}</b>
          <small>
            OCR {pct(view.my_slot === 'player1' ? p1.confidence : p2.confidence)}
          </small>
        </div>
        <div>
          <span className="blind-ai-slot">P{view.my_slot === 'player1' ? 2 : 1} · Opponent</span>
          <b>{fmtNum(view.my_slot === 'player1' ? p2.primary : p1.primary)}</b>
          <small>
            OCR {pct(view.my_slot === 'player1' ? p2.confidence : p1.confidence)}
          </small>
        </div>
      </div>
      {showDamage && (p1.damage !== null || p2.damage !== null) && (
        <div className="blind-ai-damage">
          <span>AI TOTAL DAMAGE</span>
          <b>
            You {view.my_slot === 'player1' ? p1.damage ?? '—' : p2.damage ?? '—'} · Opponent{' '}
            {view.my_slot === 'player1' ? p2.damage ?? '—' : p1.damage ?? '—'}
          </b>
          <small>Damage confidence {pct(damageConfidence)}</small>
        </div>
      )}
    </div>
  );
}

function RevealedSubmissions({ view }: { view: BlindSettlementView }) {
  const mine = view.my_primary_submission;
  const theirs = view.opponent_primary_submission;
  const damageMine = view.my_damage_submission;
  const damageTheirs = view.opponent_damage_submission;
  if (!mine && !theirs && !damageMine && !damageTheirs) return null;
  return (
    <div className="blind-reveal">
      <span className="blind-reveal-title">REVEALED — BOTH PLAYERS CAN SEE THIS NOW</span>
      {(mine || theirs) && (
        <div className="blind-reveal-grid">
          <div>
            <span>{view.primary_label} · You</span>
            <strong>{mine ? `${mine.my_score} – ${mine.opp_score}` : 'No submission'}</strong>
            <small>{mine ? `Your ${view.primary_label} / opponent ${view.primary_label}` : ''}</small>
          </div>
          <div>
            <span>{view.primary_label} · Opponent</span>
            <strong>
              {theirs
                ? `${view.my_slot === 'player1' ? theirs.player_2_score : theirs.player_1_score} – ${
                    view.my_slot === 'player1' ? theirs.player_1_score : theirs.player_2_score
                  }`
                : 'No submission'}
            </strong>
            <small>{theirs ? 'Opponent score / your score' : ''}</small>
          </div>
        </div>
      )}
      {(damageMine || damageTheirs) && (
        <div className="blind-reveal-grid">
          <div>
            <span>TOTAL DAMAGE · You</span>
            <strong>{damageMine ? damageMine.damage.toLocaleString('en-US') : 'No submission'}</strong>
          </div>
          <div>
            <span>TOTAL DAMAGE · Opponent</span>
            <strong>{damageTheirs ? damageTheirs.damage.toLocaleString('en-US') : 'No submission'}</strong>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Module E — 10-minute blind submission modal. Mounted in the H2H match room
 * whenever an AI settlement exists for the match. Shows primary score entry,
 * battle-royale Total Match Damage tie-breaker, overtime replay notices,
 * disputes and the final settlement result. Opponent data stays hidden until
 * the server reveals it (both submitted or timer expired).
 */
export function BlindSubmissionModal({
  settlement,
  onUpdated,
  onClose,
}: {
  settlement: BlindSettlementView;
  onUpdated: (next: BlindSettlementView) => void;
  onClose?: () => void;
}) {
  const [view, setView] = useState<BlindSettlementView>(settlement);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [myScore, setMyScore] = useState('');
  const [oppScore, setOppScore] = useState('');
  const [damage, setDamage] = useState('');
  const [showDispute, setShowDispute] = useState(false);
  const [disputeReason, setDisputeReason] = useState('');
  const lastJsonRef = useRef(JSON.stringify(settlement));
  const deadlineRef = useRef<string | null>(settlement.blind_deadline);
  const onUpdatedRef = useRef(onUpdated);
  onUpdatedRef.current = onUpdated;

  const accept = useCallback((next: BlindSettlementView) => {
    const json = JSON.stringify(next);
    if (json === lastJsonRef.current) return;
    lastJsonRef.current = json;
    setView(next);
    onUpdatedRef.current(next);
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await getMyBlindSettlement({ settlementId: view.settlement_id });
      if (next) accept(next);
    } catch {
      /* keep last known settlement on transient poll errors */
    }
  }, [accept, view.settlement_id]);

  // Sync when the parent supplies a newer snapshot.
  useEffect(() => {
    const json = JSON.stringify(settlement);
    if (json !== lastJsonRef.current) {
      lastJsonRef.current = json;
      setView(settlement);
    }
  }, [settlement]);

  // Poll while the modal is open so the opponent's submission, the timeout
  // auto-settlement and staff rulings appear without a manual refresh.
  useEffect(() => {
    void load();
    const poll = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void load();
    }, 2500);
    return () => window.clearInterval(poll);
  }, [load]);

  // 1-second countdown tick.
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Refresh right when the blind window hits zero.
  const deadline = view.blind_deadline;
  const endMs = deadline ? Date.parse(deadline) : NaN;
  const secondsLeft = Number.isFinite(endMs) ? Math.max(0, Math.ceil((endMs - now) / 1000)) : null;
  useEffect(() => {
    if (deadlineRef.current !== deadline) deadlineRef.current = deadline;
    if (!deadline || secondsLeft === null) return;
    if (secondsLeft === 0 && ACTIVE_WINDOW_STATUSES.has(view.status)) {
      const id = window.setTimeout(() => void load(), 1200);
      return () => window.clearTimeout(id);
    }
    return undefined;
  }, [deadline, secondsLeft, view.status, load]);

  const applyServerResult = async (result: BlindSettlementView | null) => {
    if (result && result.settlement_id && result.my_slot) {
      accept(result);
    } else {
      await load();
    }
  };

  const handleSubmitScore = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');
    setNotice('');
    const mine = parseNonNegativeInt(myScore);
    const theirs = parseNonNegativeInt(oppScore);
    if (mine === null || theirs === null) {
      setError('Enter whole numbers of 0 or more for both scores.');
      return;
    }
    setBusy(true);
    try {
      const result = await submitBlindScore(view.settlement_id, mine, theirs);
      await applyServerResult(result);
      setNotice('Blind score locked in. It stays hidden from your opponent until the window closes.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitDamage = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');
    setNotice('');
    const value = parseNonNegativeInt(damage);
    if (value === null) {
      setError('Enter Total Match Damage as a whole number of 0 or more.');
      return;
    }
    setBusy(true);
    try {
      const result = await submitBlindDamage(view.settlement_id, value);
      await applyServerResult(result);
      setNotice('Total Match Damage locked in. It stays hidden from your opponent until the window closes.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDispute = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');
    setNotice('');
    const reason = disputeReason.trim();
    if (reason.length < 3) {
      setError('Describe the problem with the score (at least 3 characters).');
      return;
    }
    setBusy(true);
    try {
      await disputeBlindSettlement(view.settlement_id, reason);
      setDisputeReason('');
      setShowDispute(false);
      setNotice('Dispute sent to staff. Escrow and bracket advancement are frozen.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDisputeAiScore = async () => {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await disputeAiScore(view.settlement_id, 'Player disputed the AI auto-submitted score.');
      setNotice('Dispute sent to staff. Escrow is frozen and a staff dispute case is open.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const mySlotNumber = view.my_slot === 'player1' ? 1 : 2;
  const myLabel = view.primary_label || 'SCORE';
  const damageLabel = view.secondary_label || 'TOTAL MATCH DAMAGE';
  const counting = ACTIVE_WINDOW_STATUSES.has(view.status);
  const graceActive = view.status === 'AI_AUTO_SETTLED_GRACE' && (secondsLeft === null || secondsLeft > 0);
  const graceAiP1 = view.ai_reading?.player_1?.primary ?? null;
  const graceAiP2 = view.ai_reading?.player_2?.primary ?? null;
  const won =
    view.status === 'COMPLETED' && view.winner_slot
      ? view.winner_slot === view.my_slot
      : null;
  const revealed = Boolean(view.opponent_primary_submission) || Boolean(view.opponent_damage_submission);
  const prevRound = view.previous_round;

  const titleByStatus: Record<string, string> = {
    PRE_MATCH: 'AI Referee Standing By',
    LIVE: 'AI Referee Watching Live',
    BLIND_SUBMISSION: 'Blind Score Submission',
    AI_AUTO_SETTLED_GRACE: 'AI Score Dispute Window',
    TIEBREAKER_DAMAGE: 'Total Match Damage Tie-Breaker',
    OVERTIME_REPLAY: 'Overtime Replay Required',
    DISPUTED: 'Under Staff Review',
    COMPLETED: 'Match Settled',
  };

  return (
    <div className="blind-modal-overlay" role="presentation">
      <div
        className={`blind-modal status-${view.status.toLowerCase()} ${won === true ? 'is-won' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="blind-modal-title"
      >
        <header className="blind-modal-head">
          <div>
            <span className="blind-eyebrow">AI REFEREE · 3-WAY SETTLEMENT</span>
            <h2 id="blind-modal-title">{titleByStatus[view.status] ?? view.status}</h2>
            <p className="blind-sub">
              {myLabel} · You are P{mySlotNumber}
              {view.round_no > 0 ? ` · Round ${view.round_no}` : ''}
              {view.overtime_round > 0 ? ` · Overtime ${view.overtime_round}` : ''}
            </p>
          </div>
          {onClose && (
            <button type="button" className="blind-close" onClick={onClose} aria-label="Close blind submission">
              ✕
            </button>
          )}
        </header>

        {counting && secondsLeft !== null && (
          <div className={`blind-timer ${secondsLeft <= 60 ? 'is-urgent' : ''} ${view.status === 'AI_AUTO_SETTLED_GRACE' ? 'is-grace' : ''}`}>
            <span>
              {view.status === 'AI_AUTO_SETTLED_GRACE'
                ? '10:00 AI SCORE DISPUTE WINDOW'
                : view.status === 'BLIND_SUBMISSION'
                  ? '10:00 BLIND SUBMISSION COUNTDOWN'
                  : 'TIEBREAKER WINDOW'}
            </span>
            <strong>{formatCountdown(secondsLeft)}</strong>
            <span>
              {secondsLeft > 0
                ? view.status === 'AI_AUTO_SETTLED_GRACE'
                  ? 'until auto-finalize'
                  : 'remaining'
                : 'expired — auto-settling'}
            </span>
          </div>
        )}

        {error && (
          <div className="blind-alert is-error" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div className="blind-alert is-ok" role="status">
            {notice}
          </div>
        )}

        {(view.status === 'PRE_MATCH' || view.status === 'LIVE') && (
          <p className="blind-copy">
            {view.status === 'LIVE'
              ? 'Active gameplay window — no 10:00 cutoff while LIVE. The exact second the AI detects the Victory / Defeat / Squad Summary screen on Twitch, gameplay stops and the 10:00 blind submission timer starts for both players.'
              : 'The AI Vision Worker is standing by on both Twitch streams. When the match ends, the scoreboard locks and opens a 10:00 blind submission window for both players.'}
          </p>
        )}

        {view.status === 'BLIND_SUBMISSION' && (
          <div className="blind-body">
            <p className="blind-copy">
              Enter the final {myLabel.toLowerCase()} for you and your opponent. Your entry stays hidden
              from your opponent and the AI reading stays hidden from both of you until both players
              submit or the 10-minute timer expires.
            </p>

            {view.can_submit_primary && !view.my_primary_submission && (
              <form className="blind-form" onSubmit={handleSubmitScore}>
                <label className="blind-field">
                  <span>Your {myLabel}</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    inputMode="numeric"
                    value={myScore}
                    onChange={(e) => setMyScore(e.target.value)}
                    placeholder="0"
                    disabled={busy}
                    required
                  />
                </label>
                <label className="blind-field">
                  <span>Opponent {myLabel}</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    inputMode="numeric"
                    value={oppScore}
                    onChange={(e) => setOppScore(e.target.value)}
                    placeholder="0"
                    disabled={busy}
                    required
                  />
                </label>
                <button type="submit" className="btn btn-primary blind-submit" disabled={busy}>
                  {busy ? 'Locking in…' : 'Lock In Blind Score'}
                </button>
              </form>
            )}

            {view.my_primary_submission && (
              <div className="blind-locked">
                <span className="blind-locked-badge">✓ SCORE LOCKED IN</span>
                <div className="blind-locked-scores">
                  <div>
                    <span>You</span>
                    <strong>{view.my_primary_submission.my_score}</strong>
                  </div>
                  <div>
                    <span>Opponent</span>
                    <strong>{view.my_primary_submission.opp_score}</strong>
                  </div>
                </div>
                <p>
                  Hidden from your opponent until both submit or the timer expires.{' '}
                  {view.opponent_submitted
                    ? 'Your opponent has submitted — waiting for the reveal / timer.'
                    : 'Your opponent has not submitted yet.'}
                </p>
              </div>
            )}

            {!view.can_submit_primary && !view.my_primary_submission && (
              <div className="blind-locked is-muted">
                <p>The blind window is closed and you did not submit. Waiting for automatic settlement.</p>
              </div>
            )}

            {!view.my_primary_submission && !revealed && (
              <div className="blind-hidden-note">
                <span aria-hidden="true">🔒</span>
                Opponent submission and AI reading stay hidden until the window closes.
              </div>
            )}

            {revealed && (
              <div className="blind-body-reveal">
                <RevealedSubmissions view={view} />
                <AiReadingCard view={view} />
              </div>
            )}
          </div>
        )}

        {view.status === 'TIEBREAKER_DAMAGE' && (
          <div className="blind-body">
            <p className="blind-copy">
              Both verified primary scores are tied. To break the tie, each player submits their{' '}
              <strong>Total Match Damage</strong>. Entries stay hidden until both submit or the 10-minute
              timer expires, then the AI Vision Worker cross-checks them. The higher verified damage wins.
            </p>

            {prevRound && (prevRound.player_1_primary !== undefined || prevRound.player_2_primary !== undefined) && (
              <div className="blind-prev-round">
                Tied primary: {prevRound.player_1_primary ?? '—'} – {prevRound.player_2_primary ?? '—'}
              </div>
            )}

            {view.ai_reading ? (
              <AiReadingCard view={view} />
            ) : (
              <div className="blind-hidden-note">
                <span aria-hidden="true">🔒</span>
                AI reading stays hidden until both submit or the timer expires.
              </div>
            )}

            {view.can_submit_damage && !view.my_damage_submission && (
              <form className="blind-form" onSubmit={handleSubmitDamage}>
                <label className="blind-field">
                  <span>Your {damageLabel}</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    inputMode="numeric"
                    value={damage}
                    onChange={(e) => setDamage(e.target.value)}
                    placeholder="0"
                    disabled={busy}
                    required
                  />
                </label>
                <button type="submit" className="btn btn-primary blind-submit" disabled={busy}>
                  {busy ? 'Locking in…' : 'Lock In Total Damage'}
                </button>
              </form>
            )}

            {view.my_damage_submission && (
              <div className="blind-locked">
                <span className="blind-locked-badge">✓ DAMAGE LOCKED IN</span>
                <div className="blind-locked-scores">
                  <div>
                    <span>Your damage</span>
                    <strong>{view.my_damage_submission.damage.toLocaleString('en-US')}</strong>
                  </div>
                  <div>
                    <span>Opponent</span>
                    <strong>{view.opponent_damage_submitted ? 'Submitted' : 'Pending'}</strong>
                  </div>
                </div>
                <p>Hidden from your opponent until both submit or the timer expires.</p>
              </div>
            )}

            {!view.can_submit_damage && !view.my_damage_submission && (
              <div className="blind-locked is-muted">
                <p>The damage window is closed and you did not submit. Waiting for automatic settlement.</p>
              </div>
            )}

            {revealed && <RevealedSubmissions view={view} />}
          </div>
        )}

        {view.status === 'OVERTIME_REPLAY' && (
          <div className="blind-body">
            <div className="blind-replay-banner">
              <span aria-hidden="true">⏱</span>
              <div>
                <strong>Verified tie — no winner yet</strong>
                <p>
                  Both players submitted tied scores and the AI confirmed the tie. Escrow and your
                  tournament slot stay locked.
                </p>
              </div>
            </div>
            {prevRound && (prevRound.player_1_primary !== undefined || prevRound.player_2_primary !== undefined) && (
              <div className="blind-prev-round">
                Tied score: {prevRound.player_1_primary ?? '—'} – {prevRound.player_2_primary ?? '—'} · Round{' '}
                {prevRound.round_no ?? view.round_no}
              </div>
            )}
            <ol className="blind-steps">
              <li>Both players start a replay game on the same game and format.</li>
              <li>
                AI Twitch Watcher and Stream Markers are re-armed
                {view.armed_at ? ` (armed ${new Date(view.armed_at).toLocaleTimeString()})` : ' — arming now'}.
              </li>
              <li>When the replay ends, this modal reopens with a fresh 10-minute blind window.</li>
            </ol>
            <div className="blind-hidden-note">
              <span aria-hidden="true">🔒</span>
              Replay tracking is live. Keep streaming — no score entry is needed until the replay ends.
            </div>
          </div>
        )}

        {view.status === 'AI_AUTO_SETTLED_GRACE' && (
          <div className="blind-body">
            <div className="blind-grace-banner">
              <span>AI AUTO-SUBMITTED SCORE</span>
              <strong>
                P1 {fmtNum(graceAiP1)} – {fmtNum(graceAiP2)} P2
              </strong>
              <small>
                AI confidence {pct(view.ai_reading?.confidence)} · escrow held for the 10:00 dispute window
              </small>
            </div>
            <p className="blind-copy">
              Neither player submitted before the 10:00 blind window expired. The AI score is the
              official result unless either player presses <strong>Dispute AI Score</strong> before
              00:00. If no player disputes, the match finalizes and pays the winner automatically.
            </p>
            {view.my_primary_submission && <RevealedSubmissions view={view} />}
            <AiReadingCard view={view} />
            {view.can_dispute_ai_score ? (
              <div className="blind-grace-actions">
                <button
                  type="button"
                  className="blind-dispute-btn is-grace"
                  onClick={handleDisputeAiScore}
                  disabled={busy || !graceActive}
                >
                  {busy ? 'Submitting dispute…' : graceActive ? 'Dispute AI Score' : 'Dispute Window Closed'}
                </button>
                <small>
                  Pressing this freezes escrow and opens a staff dispute case with the AI cropped
                  scoreboard PNG and 10-second video clip.
                </small>
              </div>
            ) : (
              <div className="blind-hidden-note">
                <span aria-hidden="true">⏱</span>
                The 10:00 dispute window has ended. The match is finalizing automatically.
              </div>
            )}
          </div>
        )}

        {view.status === 'DISPUTED' && (
          <div className="blind-body">
            <div className="blind-dispute-banner">
              <span aria-hidden="true">⚖</span>
              <div>
                <strong>Case escalated to staff</strong>
                <p>
                  Escrow and bracket advancement are frozen. Staff review both submissions, the AI
                  reading, cropped scoreboard PNGs, 10-second clips and Twitch timestamp links.
                </p>
              </div>
            </div>
            {view.dispute_case_id && (
              <p className="blind-case-id">
                Case ID <code>{view.dispute_case_id}</code>
              </p>
            )}
            <RevealedSubmissions view={view} />
            <AiReadingCard view={view} />
          </div>
        )}

        {view.status === 'COMPLETED' && (
          <div className="blind-body">
            <div className={`blind-result ${won === false ? 'is-loss' : ''}`}>
              <span className="blind-result-label">SETTLED</span>
              <strong>
                {won === true ? 'You win' : won === false ? 'Opponent wins' : 'Match voided'}
              </strong>
              <span className="blind-result-rule">
                {view.resolution_rule ? resolutionLabel(view.resolution_rule) : 'AI referee settlement'}
              </span>
            </div>
            <RevealedSubmissions view={view} />
            <AiReadingCard view={view} />
          </div>
        )}

        {view.can_dispute && view.status !== 'AI_AUTO_SETTLED_GRACE' && (
          <footer className="blind-foot">
            {!showDispute ? (
              <button
                type="button"
                className="blind-dispute-btn"
                onClick={() => setShowDispute(true)}
                disabled={busy}
              >
                Dispute Result → Staff Review
              </button>
            ) : (
              <form className="blind-dispute-form" onSubmit={handleDispute}>
                <label className="blind-field">
                  <span>Why are you disputing the result?</span>
                  <textarea
                    rows={2}
                    value={disputeReason}
                    onChange={(e) => setDisputeReason(e.target.value)}
                    placeholder="Describe what happened (e.g. stream dropped, wrong score read)…"
                    disabled={busy}
                    maxLength={600}
                  />
                </label>
                <div className="blind-dispute-actions">
                  <button type="button" className="btn btn-ghost" onClick={() => setShowDispute(false)} disabled={busy}>
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary blind-submit" disabled={busy}>
                    {busy ? 'Sending…' : 'Submit Dispute'}
                  </button>
                </div>
              </form>
            )}
          </footer>
        )}
      </div>
    </div>
  );
}
