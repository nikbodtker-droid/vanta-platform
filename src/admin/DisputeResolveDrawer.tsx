import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  Clock,
  ExternalLink,
  Gavel,
  RotateCcw,
  ShieldAlert,
  UserX,
  Wallet,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { DisputeCase, DisputeDrawerAction } from '../types';
import {
  DEFAULT_STRIKE_TIERS,
  falseReportStrikeCount,
  previewNextFalseReportStrike,
  tierBannerLabel,
  tierFineBadge,
} from '../lib/penalties';
import { formatDateTime, money } from '../lib/format';
import { computeDisputeAwardLedger } from '../lib/disputeLedger';
import { twitchChannelUrl, twitchHandleFor } from '../lib/twitch';

const ACTIONS: DisputeDrawerAction[] = ['award_a_penalize_b', 'award_b_penalize_a', 'void_refund'];

function isPenaltyAction(action: DisputeDrawerAction): action is 'award_a_penalize_b' | 'award_b_penalize_a' {
  return action === 'award_a_penalize_b' || action === 'award_b_penalize_a';
}

/**
 * Staff Dispute Resolution Drawer: one-click resolution buttons with a live
 * preview of the exact dollar fine, wallet forfeiture, SR deduction and
 * suspension/ban that the Owner-configured strike ladder will apply.
 */
export function DisputeResolveDrawer({
  dispute,
  action,
  onSelectAction,
  onClose,
}: {
  dispute: DisputeCase | null;
  action: DisputeDrawerAction | null;
  onSelectAction: (action: DisputeDrawerAction) => void;
  onClose: () => void;
}) {
  const { db, resolveDispute } = useApp();
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const open = Boolean(dispute && action);

  useEffect(() => {
    if (!open) return;
    setReason((prev) => prev);
    setError('');
  }, [open, dispute?.id]);

  useEffect(() => {
    setError('');
  }, [action, dispute?.id]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!dispute || !action) return null;

  const playerA = dispute.playerA;
  const playerB = dispute.playerB;
  const isPenalty = isPenaltyAction(action);
  const winner = action === 'award_a_penalize_b' ? playerA : action === 'award_b_penalize_a' ? playerB : null;
  const loser = action === 'award_a_penalize_b' ? playerB : action === 'award_b_penalize_a' ? playerA : null;
  const loserIsUser = Boolean(loser && (loser.id === db.profile.id || loser.username === db.profile.username));
  const preview = loser
    ? previewNextFalseReportStrike(db, loser.id || `guest:${loser.username}`, loser.username)
    : null;
  const ladderTier =
    preview && db.rules.strikeTiers.length > 0
      ? db.rules.strikeTiers[Math.min(preview.tierIndex, db.rules.strikeTiers.length - 1)]
      : DEFAULT_STRIKE_TIERS[0];
  const loserStrikesBefore = loser ? falseReportStrikeCount(db, loser.id || `guest:${loser.username}`, loser.username) : 0;

  const confirmLabel = isPenalty && winner && loser
    ? `Confirm — Award ${winner.username} + ${preview?.tierLabel ?? 'Strike'} on ${loser.username}`
    : 'Confirm — Void & 100% Refund Both';

  const submit = () => {
    if (reason.trim().length < 4) {
      setError('Add a short resolution note (4+ characters). It is saved in the audit log.');
      return;
    }
    const result = resolveDispute(dispute.id, action, reason.trim());
    if (!result.ok) {
      setError(result.error ?? 'Could not resolve this dispute.');
      return;
    }
    onClose();
  };

  return (
    <div
      className="drw-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside className="drw-drawer" role="dialog" aria-modal="true" aria-labelledby="drw-title">
        <header className="drw-head">
          <div>
            <span className="eyebrow">STAFF DISPUTE RESOLUTION DRAWER // {dispute.id.toUpperCase()}</span>
            <h2 id="drw-title">Resolve dispute</h2>
            <p>
              {dispute.game} · {dispute.format} · {money(dispute.entryFee)} entry · {money(dispute.pot)} prize pool ·{' '}
              {dispute.status.toUpperCase()}
            </p>
          </div>
          <button type="button" className="modal-x" onClick={onClose} aria-label="Close resolution drawer">
            <X size={18} />
          </button>
        </header>

        <div className="drw-body">
          <div className="drw-scoreline">
            <div className={`drw-player ${winner?.username === playerA.username ? 'winner' : loser?.username === playerA.username ? 'penalized' : ''}`}>
              <span>PLAYER A</span>
              <strong>{playerA.username}</strong>
              <em>Score {playerA.score}</em>
              <a
                className="drw-live-link"
                href={twitchChannelUrl(twitchHandleFor(playerA))}
                target="_blank"
                rel="noreferrer"
              >
                <ExternalLink size={12} /> Open Live Stream ↗
              </a>
            </div>
            <span className="drw-vs">VS</span>
            <div className={`drw-player ${winner?.username === playerB.username ? 'winner' : loser?.username === playerB.username ? 'penalized' : ''}`}>
              <span>PLAYER B</span>
              <strong>{playerB.username}</strong>
              <em>Score {playerB.score}</em>
              <a
                className="drw-live-link"
                href={twitchChannelUrl(twitchHandleFor(playerB))}
                target="_blank"
                rel="noreferrer"
              >
                <ExternalLink size={12} /> Open Live Stream ↗
              </a>
            </div>
          </div>

          <section className="drw-actions" aria-label="Resolution actions">
            <span className="eyebrow">ONE-CLICK RESOLUTIONS</span>
            <div className="drw-action-list" role="radiogroup" aria-label="Dispute resolution action">
              {ACTIONS.map((item) => {
                const itemWinner = item === 'award_a_penalize_b' ? playerA : item === 'award_b_penalize_a' ? playerB : null;
                const itemLoser = item === 'award_a_penalize_b' ? playerB : item === 'award_b_penalize_a' ? playerA : null;
                const isBracketCase = Boolean(dispute.tournamentId && dispute.bracketMatchId);
                const label =
                  item === 'void_refund'
                    ? isBracketCase
                      ? 'Void & Reset Bracket Match for Replay (No Strike)'
                      : 'Void & 100% Refund Both (No Strike)'
                    : `Award Match to Player/Team ${item === 'award_a_penalize_b' ? 'A' : 'B'} — ${itemWinner?.username} + Issue False-Report Strike to ${itemLoser?.username}`;
                return (
                  <button
                    key={item}
                    type="button"
                    role="radio"
                    aria-checked={action === item}
                    className={`drw-action ${action === item ? 'active' : ''} ${item === 'void_refund' ? 'void' : 'penalty'}`}
                    onClick={() => onSelectAction(item)}
                  >
                    {item === 'void_refund' ? <RotateCcw size={16} /> : item === 'award_b_penalize_a' ? <Gavel size={16} /> : <ShieldAlert size={16} />}
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {isPenalty && winner && loser && preview ? (
            <section className="drw-preview" aria-label="Live penalty preview">
              <div className="drw-preview-head">
                <div>
                  <span className="eyebrow">LIVE PENALTY PREVIEW // FROM OWNER SETTINGS</span>
                  <h3>
                    {winner.username} wins · {loser.username} receives {preview.tierLabel}
                  </h3>
                </div>
                <span className="drw-tier-pill">{tierBannerLabel(ladderTier)}</span>
              </div>

              {winner && (() => {
                const ledger = computeDisputeAwardLedger(
                  db,
                  dispute,
                  action === 'award_a_penalize_b' ? 'A' : 'B',
                );
                return (
                  <p className="drw-note emerald">
                    <Gavel size={14} /> Automatic escrow settlement: {ledger.summary} Player Inspector “Max Eligible Right Now” updates and the Audit Log records the exact adjustment.
                  </p>
                );
              })()}

              {preview.cappedAtMax && (
                <p className="drw-note amber">
                  <AlertTriangle size={14} /> {loser.username} has {loserStrikesBefore} prior strikes and the ladder has{' '}
                  {db.rules.strikeTiers.length} tiers — repeat offenders stay on the final tier ({preview.tierLabel}).
                </p>
              )}

              <dl className="drw-preview-grid">
                <div>
                  <dt>Strike ladder position</dt>
                  <dd>
                    Strike {preview.strikeNumber} <em>(tier {preview.tierIndex + 1} of {db.rules.strikeTiers.length} · prior strikes: {loserStrikesBefore})</em>
                  </dd>
                </div>
                <div>
                  <dt>Fine type</dt>
                  <dd>
                    {preview.fineType === 'fixed' ? 'Fixed Dollar Amount' : '% of Wallet Balance'} · {tierFineBadge(ladderTier)}
                  </dd>
                </div>
                <div>
                  <dt>Wallet balance before</dt>
                  <dd>
                    {money(preview.walletBefore)}{' '}
                    <em>{loserIsUser ? '(your demo Available Cash + Play Credits)' : '(sandbox opponent wallet)'}</em>
                  </dd>
                </div>
                <div className="drw-money-line">
                  <dt>Exact dollar fine</dt>
                  <dd className="crimson">
                    −{money(preview.fineCharged)}
                    {preview.fineCharged < preview.fineAmount && (
                      <em> (raw fine {money(preview.fineAmount)} capped at wallet balance)</em>
                    )}
                    {preview.fineCharged > 0 && <em> · debited Available Cash first, then Play Credits · ledger: false_report_penalty</em>}
                  </dd>
                </div>
                {preview.forfeited > 0 && (
                  <div className="drw-money-line">
                    <dt>Remaining balance forfeited</dt>
                    <dd className="crimson">
                      −{money(preview.forfeited)} <em>· entire remaining wallet confiscated · ledger: ban_forfeiture</em>
                    </dd>
                  </div>
                )}
                <div>
                  <dt>Total taken from wallet</dt>
                  <dd>
                    {money(preview.totalTaken)} <em>→ balance after {money(preview.walletAfter)}</em>
                  </dd>
                </div>
                <div>
                  <dt>SR Rating deduction</dt>
                  <dd className="crimson">−{preview.srDeduction} SR</dd>
                </div>
                <div>
                  <dt>Account action / suspension</dt>
                  <dd className={preview.ban || preview.suspensionDays ? 'crimson' : ''}>
                    {preview.ban ? (
                      <>
                        <Ban size={14} /> Permanent ban + blacklist <em>(gamertags, Twitch ID, withdrawal handles)</em>
                      </>
                    ) : preview.suspensionDays ? (
                      <>
                        <Clock size={14} /> {preview.suspensionDays}-day suspension{' '}
                        <em>
                          until {preview.suspendedUntil ? formatDateTime(preview.suspendedUntil) : '—'}
                        </em>
                      </>
                    ) : (
                      'Warning only — no suspension'
                    )}
                  </dd>
                </div>
              </dl>

              {loserIsUser && (
                <p className="drw-note amber">
                  <AlertTriangle size={14} /> {loser.username} is your demo player account: confirming debits your live demo
                  wallet, lowers your SR and applies the suspension/ban to your profile immediately.
                </p>
              )}
              {preview.ban && (
                <p className="drw-note crimson">
                  <UserX size={14} /> This strike permanently bans {loser.username}, zeroes the remaining wallet and
                  blacklists their linked gamertags, Twitch ID and withdrawal handles.
                </p>
              )}
            </section>
          ) : (
            <section className="drw-preview void" aria-label="Refund preview">
              <div className="drw-preview-head">
                <div>
                  <span className="eyebrow">REFUND PREVIEW // NO STRIKE</span>
                  <h3>Void match &amp; 100% refund both players</h3>
                </div>
                <span className="drw-tier-pill">$0 fee</span>
              </div>
              <dl className="drw-preview-grid">
                <div>
                  <dt>{playerA.username} refund</dt>
                  <dd className="emerald">+{money(dispute.entryFee)}</dd>
                </div>
                <div>
                  <dt>{playerB.username} refund</dt>
                  <dd className="emerald">+{money(dispute.entryFee)}</dd>
                </div>
                <div>
                  <dt>False-report strike</dt>
                  <dd>None — no fine, no SR deduction, no suspension</dd>
                </div>
                <div>
                  <dt>Match result</dt>
                  <dd>Voided; linked anti-cheat flags resolved</dd>
                </div>
              </dl>
              {loserIsUser || playerA.username === db.profile.username || playerB.username === db.profile.username ? (
                <p className="drw-note">
                  <Wallet size={14} /> Your demo entry ({money(dispute.entryFee)}) is refunded to its original Play Credits
                  / Available Cash buckets.
                </p>
              ) : null}
            </section>
          )}

          <label className="drw-reason">
            <span className="field-label">RESOLUTION NOTE * (WRITTEN TO THE AUDIT LOG)</span>
            <textarea
              className="field-input"
              rows={3}
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                setError('');
              }}
              placeholder="Summarize the evidence reviewed and why this ruling is correct."
              autoFocus
            />
          </label>

          {error && (
            <p className="adm-error" role="alert">
              <AlertTriangle size={14} /> {error}
            </p>
          )}
        </div>

        <footer className="drw-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className={`btn ${isPenalty ? 'btn-adm-danger' : 'btn-primary'}`} onClick={submit}>
            {isPenalty ? <Gavel size={15} /> : <RotateCcw size={15} />} {confirmLabel}
          </button>
        </footer>
      </aside>
    </div>
  );
}
