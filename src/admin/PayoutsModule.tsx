import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Landmark,
  Link2,
  Lock,
  Send,
  ShieldAlert,
  ShieldCheck,
  Wallet,
  XCircle,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import type { PayoutRail, WithdrawalRequest, WithdrawalStatus } from '../types';
import { breakerNotice, emergencyControlsOf } from '../lib/emergency';
import { Modal, ModalClose } from '../components/ui';
import { formatDateTime, money, relativeTime, round2 } from '../lib/format';
import { buildW9Tracker } from '../lib/treasury';
import { creatorCommissionsCash } from '../lib/creatorProgram';
import {
  PAYOUT_RAILS,
  computeWithdrawalLedgerCheck,
  computeWithdrawalSafetyLocks,
  explainWithdrawalFee,
  pendingWithdrawalSummary,
  resolveWithdrawalPlayerId,
} from '../lib/withdrawals';
import { EmptyState, Panel, ReasonDialog, StatusPill, type AdmTone } from './AdminUi';

const STATUS_META: Record<WithdrawalStatus, { label: string; tone: AdmTone }> = {
  'Pending Review': { label: 'PENDING REVIEW', tone: 'amber' },
  'Pending Owner Approval': { label: 'PENDING OWNER APPROVAL', tone: 'violet' },
  Approved: { label: 'APPROVED', tone: 'cyan' },
  Paid: { label: 'PAID', tone: 'emerald' },
  Rejected: { label: 'REJECTED', tone: 'crimson' },
};

type Filter = 'action' | 'approved' | 'closed' | 'all';
type PayoutAction = 'approve' | 'send_to_owner' | 'reject';

function fullTimestamp(timestamp: number): string {
  return new Date(timestamp).toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function railPlaceholder(rail: PayoutRail): string {
  switch (rail) {
    case 'PayPal':
      return 'e.g. PAYPAL-9F2K-4417 or PayPal transaction ID';
    case 'Venmo':
      return 'e.g. VENMO-7H3D-2290 or Venmo payment ID';
    case 'ACH':
      return 'e.g. ACH-88492019 or Fedwire trace number';
    case 'Instant Payout':
      return 'e.g. INSTANT-4K9P-1182 or instant payout trace ID';
  }
}

export function PayoutsModule() {
  const { db, allowed, reviewWithdrawal, logWithdrawalGeoHold, toast } = useApp();
  const backend = useBackend();
  const [filter, setFilter] = useState<Filter>('action');
  const [dialog, setDialog] = useState<{ item: WithdrawalRequest; action: PayoutAction } | null>(null);
  const [release, setRelease] = useState<{
    item: WithdrawalRequest;
    rail: PayoutRail;
    reference: string;
    note: string;
    error: string;
    busy: boolean;
  } | null>(null);

  const now = Date.now();
  const threshold = db.settings.highDollarPayoutThreshold;
  const isOwner = allowed('payouts.high_value');
  const live = backend.ready && backend.signedIn;
  const emergencyControls =
    live && backend.emergencyControls ? backend.emergencyControls : emergencyControlsOf(db.settings);
  const releasePaused = emergencyControls.pauseWithdrawals;
  const releaseNotice = breakerNotice(emergencyControls, 'pauseWithdrawals');

  const all = [...db.withdrawals].sort((a, b) => b.createdAt - a.createdAt);
  const geoHoldSignature = all
    .filter((item) => ['Pending Review', 'Pending Owner Approval', 'Approved'].includes(item.status))
    .map((item) => {
      const lock = computeWithdrawalSafetyLocks(db, item).find((entry) => entry.code === 'GEO_VPN_COMPLIANCE');
      return lock ? `${item.id}:${lock.detail}` : '';
    })
    .filter(Boolean)
    .join('|');
  // Surface GEO / VPN COMPLIANCE HOLD attempts in Compliance and Audit Log as soon as the
  // flagged withdrawal enters the queue (opLogWithdrawalGeoHold dedupes per geo signature).
  useEffect(() => {
    if (!geoHoldSignature) return;
    for (const item of all) {
      if (!['Pending Review', 'Pending Owner Approval', 'Approved'].includes(item.status)) continue;
      const geoLocked = computeWithdrawalSafetyLocks(db, item).some((entry) => entry.code === 'GEO_VPN_COMPLIANCE');
      if (geoLocked) logWithdrawalGeoHold(item.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geoHoldSignature, logWithdrawalGeoHold]);
  const inFilter = (item: WithdrawalRequest): boolean => {
    if (filter === 'all') return true;
    if (filter === 'action') return item.status === 'Pending Review' || item.status === 'Pending Owner Approval';
    if (filter === 'approved') return item.status === 'Approved';
    return item.status === 'Paid' || item.status === 'Rejected';
  };
  const list = all.filter(inFilter);
  const sum = (statuses: WithdrawalStatus[]) =>
    round2(
      all
        .filter((item) => statuses.includes(item.status))
        .reduce((total, item) => total + item.amount, 0),
    );
  const count = (statuses: WithdrawalStatus[]) =>
    all.filter((item) => statuses.includes(item.status)).length;

  const pendingReview = count(['Pending Review']);
  const pendingOwner = count(['Pending Owner Approval']);
  const approved = count(['Approved']);
  const paidTotal = sum(['Paid']);
  // Same status buckets as computePlayerCustody() → Treasury Card 1 pending liability.
  const pendingLiability = pendingWithdrawalSummary(db);

  const label = (item: WithdrawalRequest) =>
    item.playerName ??
    (resolveWithdrawalPlayerId(db, item) === db.profile.id ? db.profile.username : 'Player');
  const isHigh = (item: WithdrawalRequest) => item.amount > threshold;
  // W-9 gate: reportable players must have a Form W-9 on file before approval/release.
  const w9Tracker = buildW9Tracker(db);
  const w9RowForItem = (item: WithdrawalRequest) =>
    w9Tracker.find((entry) => entry.userId === resolveWithdrawalPlayerId(db, item)) ?? null;
  const w9BlockRow = (item: WithdrawalRequest) => {
    const row = w9RowForItem(item);
    return row?.payoutBlocked ? row : null;
  };

  const openDialog = (item: WithdrawalRequest, action: PayoutAction) => {
    if (action === 'approve' && releasePaused) {
      toast(`WITHDRAWAL_RELEASES_PAUSED: ${releaseNotice}`, 'warn');
      return;
    }
    setRelease(null);
    setDialog({ item, action });
  };

  const openRelease = (item: WithdrawalRequest) => {
    if (releasePaused) {
      toast(`WITHDRAWAL_RELEASES_PAUSED: ${releaseNotice}`, 'warn');
      return;
    }
    setDialog(null);
    setRelease({
      item,
      rail: item.method === 'paypal' ? 'PayPal' : 'Venmo',
      reference: '',
      note: '',
      error: '',
      busy: false,
    });
  };

  const submitRelease = () => {
    if (!release || release.busy) return;
    if (releasePaused) {
      setRelease({ ...release, error: `WITHDRAWAL_RELEASES_PAUSED: ${releaseNotice}` });
      return;
    }
    const reference = release.reference.trim();
    const note = release.note.trim();
    if (reference.length < 4) {
      setRelease({ ...release, error: 'Enter the External Payout Transaction / Reference ID (at least 4 characters).' });
      return;
    }
    if (note.length < 3) {
      setRelease({ ...release, error: 'Add a short release note (at least 3 characters). Every payout release is audited.' });
      return;
    }
    setRelease({ ...release, busy: true, error: '' });
    const result = reviewWithdrawal(release.item.id, 'mark_paid', note, {
      rail: release.rail,
      reference,
    });
    if (!result.ok) {
      setRelease({ ...release, busy: false, error: result.error ?? 'Could not mark the withdrawal as Paid.' });
      return;
    }
    setRelease(null);
  };

  const dialogTitle = dialog
    ? dialog.action === 'approve'
      ? `Approve ${money(dialog.item.amount)} withdrawal for ${label(dialog.item)}?`
      : dialog.action === 'send_to_owner'
        ? `Send ${money(dialog.item.amount)} to the Owner for final approval?`
        : `Reject ${money(dialog.item.amount)} withdrawal for ${label(dialog.item)}?`
    : '';

  const dialogDescription = dialog
    ? dialog.action === 'approve'
      ? `The ${dialog.item.method === 'paypal' ? 'PayPal' : 'Venmo'} withdrawal to ${dialog.item.destination} is approved for release (net ${money(dialog.item.net)} after the ${money(dialog.item.fee)} fee).`
      : dialog.action === 'send_to_owner'
        ? `Above the ${money(threshold)} Owner approval threshold, only the Owner can give final approval. The request moves to the Owner queue.`
        : resolveWithdrawalPlayerId(db, dialog.item) === db.profile.id
          ? `The ${money(dialog.item.amount)} withdrawal is rejected and returned to the player's Available Balance.`
          : 'The request is rejected and the player is notified. The decision and reason are logged.'
    : '';

  const confirmLabel = dialog
    ? dialog.action === 'approve'
      ? 'Approve withdrawal'
      : dialog.action === 'send_to_owner'
        ? 'Send to Owner'
        : 'Reject & return funds'
    : 'Confirm';

  return (
    <div className="adm-payouts">
      {releasePaused && (
        <div className="ecb-payout-banner" role="alert">
          <ShieldAlert size={19} />
          <div>
            <strong>EMERGENCY CIRCUIT BREAKER ACTIVE · WITHDRAWAL RELEASES PAUSED</strong>
            <span>{releaseNotice}</span>
            <em>Approve and Mark Paid actions are locked until the Owner turns this breaker OFF.</em>
          </div>
        </div>
      )}
      <div className="adm-stat-grid four">
        <div className="adm-stat adm-stat-amber">
          <div className="adm-stat-top">
            <span>PENDING REVIEW</span>
            <i className="adm-stat-icon">
              <Clock size={16} />
            </i>
          </div>
          <strong className="adm-stat-value">{money(sum(['Pending Review']))}</strong>
          <em className="adm-stat-sub">
            {pendingReview} request{pendingReview === 1 ? '' : 's'} · Manager approves standard
          </em>
        </div>
        <div className="adm-stat adm-stat-violet">
          <div className="adm-stat-top">
            <span>PENDING OWNER APPROVAL</span>
            <i className="adm-stat-icon">
              <ShieldCheck size={16} />
            </i>
          </div>
          <strong className="adm-stat-value">{money(sum(['Pending Owner Approval']))}</strong>
          <em className="adm-stat-sub">
            {pendingOwner} request{pendingOwner === 1 ? '' : 's'} above {money(threshold)}
          </em>
        </div>
        <div className="adm-stat adm-stat-cyan">
          <div className="adm-stat-top">
            <span>APPROVED · AWAITING RELEASE</span>
            <i className="adm-stat-icon">
              <Send size={16} />
            </i>
          </div>
          <strong className="adm-stat-value">{money(sum(['Approved']))}</strong>
          <em className="adm-stat-sub">
            {approved} request{approved === 1 ? '' : 's'} ready to mark paid out
          </em>
        </div>
        <div className="adm-stat adm-stat-emerald">
          <div className="adm-stat-top">
            <span>PAID OUT</span>
            <i className="adm-stat-icon">
              <Wallet size={16} />
            </i>
          </div>
          <strong className="adm-stat-value">{money(paidTotal)}</strong>
          <em className="adm-stat-sub">Locked receipts · PayPal / Venmo / ACH / Instant Payout</em>
        </div>
      </div>

      <div className="adm-payout-topline">
        <div className="glass-panel adm-payout-policy">
          <Landmark size={18} />
          <div>
            <span className="eyebrow">APPROVAL POLICY // LIVE FROM PLATFORM SETTINGS</span>
            <strong>
              Standard withdrawals (≤ {money(threshold)}): Manager or Owner approves from Pending Review → Approved.
              High-dollar withdrawals (&gt; {money(threshold)}) require Owner final approval.
            </strong>
            <em>
              You are viewing as {isOwner ? 'Owner — you hold final approval on high-dollar withdrawals.' : 'Manager — you can approve standard withdrawals, send high-value requests to the Owner and release standard approved withdrawals.'}
            </em>
          </div>
          <StatusPill tone={isOwner ? 'crimson' : 'emerald'}>{isOwner ? 'OWNER · FINAL APPROVAL' : 'MANAGER · STANDARD QUEUE'}</StatusPill>
        </div>
        <div className="adm-treasury-sync" role="status" aria-live="polite">
          <Link2 size={14} />
          <span>
            Synced with Treasury Pending Liability: <strong>{money(pendingLiability.total)}</strong> ({money(pendingLiability.review)} Review + {money(pendingLiability.owner)} Owner + {money(pendingLiability.awaitingRelease)} Awaiting Release) ✅
          </span>
        </div>
      </div>

      <Panel
        eyebrow="WITHDRAWAL QUEUE // PAYPAL & VENMO"
        title="Withdrawal requests"
        subtitle="Every approval, rejection, escalation and paid release is recorded in the immutable audit log with the review note. Hard safety locks block approval and release before any dollar leaves the Treasury."
        actions={
          <div className="adm-chip-row" role="tablist" aria-label="Withdrawal queue filter">
            {(
              [
                ['action', `Needs action (${pendingReview + pendingOwner})`],
                ['approved', `Approved — Awaiting Release (${approved})`],
                ['closed', 'Paid / Rejected'],
                ['all', `All (${all.length})`],
              ] as Array<[Filter, string]>
            ).map(([id, text]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={filter === id}
                className={`adm-chip ${filter === id ? 'active' : ''}`}
                onClick={() => setFilter(id)}
              >
                {text}
              </button>
            ))}
          </div>
        }
      >
        {list.length === 0 ? (
          <EmptyState
            icon={CheckCircle2}
            title={filter === 'action' ? 'Nothing needs action in the withdrawal queue.' : 'No requests in this view.'}
            hint="Player withdrawal requests and staff withdrawal requests appear here."
          />
        ) : (
          <div className="adm-payout-list">
            {list.map((item) => {
              const meta = STATUS_META[item.status];
              const high = isHigh(item);
              const playerId = resolveWithdrawalPlayerId(db, item);
              const mine = playerId === db.profile.id;
              const w9Block = w9BlockRow(item);
              const w9Row = w9RowForItem(item);
              const creatorCash = creatorCommissionsCash(db, playerId);
              const ledger = computeWithdrawalLedgerCheck(db, item, now);
              const safetyLocks = computeWithdrawalSafetyLocks(db, item);
              const feeExplain = explainWithdrawalFee(db, item);
              const actionable =
                item.status === 'Pending Review' ||
                item.status === 'Pending Owner Approval' ||
                item.status === 'Approved';
              const paidLocked = item.status === 'Paid';
              const blocked = releasePaused || Boolean(w9Block) || safetyLocks.length > 0 || !ledger.verified;
              const blockedReason = releasePaused
                ? releaseNotice
                : w9Block
                  ? 'Collect Form W-9 in Treasury & CPA Tax before approving or releasing.'
                  : safetyLocks.length > 0
                    ? `${safetyLocks[0].label}: ${safetyLocks[0].detail}`
                    : !ledger.verified
                      ? `Ledger mismatch — hold: ${ledger.detail}`
                      : undefined;

              return (
                <article
                  key={item.id}
                  className={`adm-payout-row ${high ? 'high-value' : ''} ${paidLocked ? 'is-paid-locked' : ''} ${actionable && blocked ? 'is-blocked' : ''}`}
                >
                  <div className="adm-payout-main">
                    <div className="adm-payout-top">
                      <StatusPill tone={meta.tone}>{meta.label}</StatusPill>
                      {high && (
                        <span className="adm-mini-tag danger">
                          HIGH VALUE · &gt; {money(threshold)}
                        </span>
                      )}
                      {mine && <span className="adm-mini-tag">YOUR DEMO PLAYER</span>}
                      {creatorCash > 0 && (
                        <span className="adm-mini-tag">
                          CREATOR 2% CASH · 0x PLAY-THROUGH · {money(creatorCash)}
                        </span>
                      )}
                      {actionable && releasePaused && (
                        <span className="adm-mini-tag danger">
                          <Lock size={11} /> EMERGENCY LOCK · RELEASES PAUSED
                        </span>
                      )}
                      {actionable && w9Block && <span className="adm-mini-tag danger">W-9 REQUIRED · APPROVAL BLOCKED</span>}
                      {actionable && !w9Block && w9Row?.hasW9 && (
                        <span className="adm-mini-tag emerald">
                          <ShieldCheck size={11} /> W-9 VERIFIED · {money(w9Row.threshold)} THRESHOLD
                        </span>
                      )}
                      {actionable &&
                        safetyLocks.map((lock) => (
                          <span key={lock.code} className="adm-mini-tag danger adm-hard-lock-tag">
                            <ShieldAlert size={11} /> {lock.label}
                          </span>
                        ))}
                      {paidLocked && (
                        <span className="adm-mini-tag locked-tag">
                          <Lock size={11} /> PERMANENTLY LOCKED · NO DOUBLE PAY
                        </span>
                      )}
                    </div>
                    <div className="adm-payout-who">
                      <strong>{label(item)}</strong>
                      <span>
                        {item.method === 'paypal' ? 'PayPal' : 'Venmo'} → <code>{item.destination}</code>
                      </span>
                    </div>
                    <div className="adm-payout-figures">
                      <div>
                        <span>REQUESTED</span>
                        <strong>{money(item.amount)}</strong>
                      </div>
                      <div>
                        <span>FEE</span>
                        <strong>{money(item.fee)}</strong>
                        <em
                          className={`adm-fee-kind ${item.fee > 0 ? 'standard' : 'free'}`}
                          title={feeExplain.detail}
                        >
                          {feeExplain.label}
                        </em>
                      </div>
                      <div>
                        <span>NET WITHDRAWAL</span>
                        <strong className="emerald">{money(item.net)}</strong>
                      </div>
                      <div>
                        <span>SUBMITTED</span>
                        <strong>{relativeTime(item.createdAt)}</strong>
                      </div>
                    </div>

                    <div className="adm-payout-verify">
                      <div className="adm-verify-max">
                        <span>MAX ELIGIBLE RIGHT NOW</span>
                        <strong>{money(ledger.maxEligible)}</strong>
                        <em>
                          At request time: net {money(ledger.maxNet)} after {money(ledger.expectedFee)} fee
                        </em>
                        {creatorCash > 0 && (
                          <em>
                            Includes {money(creatorCash)} Creator Match Commission • 0x Play-Through (1:1 eligible)
                          </em>
                        )}
                      </div>
                      <div className="adm-verify-ledger">
                        <span className={`adm-ledger-pill ${ledger.verified ? 'ok' : 'bad'}`}>
                          {ledger.verified ? '✅ Ledger Verified ($0.00 Discrepancy)' : '🚨 Ledger Mismatch — Hold'}
                        </span>
                        <em className={ledger.verified ? '' : 'bad'}>{ledger.detail}</em>
                      </div>
                      <Link
                        to={`/admin?tab=players&player=${encodeURIComponent(playerId)}`}
                        className="btn btn-ghost btn-sm adm-inspect-player"
                      >
                        Inspect Player ↗
                      </Link>
                    </div>

                    {paidLocked && (
                      <div className="adm-payout-receipt">
                        <div className="adm-payout-receipt-head">
                          <Lock size={13} /> PAYMENT RECEIPT // CARD PERMANENTLY LOCKED // DOUBLE-PAY BLOCKED
                        </div>
                        <dl>
                          <div>
                            <dt>EXTERNAL PAYOUT TRANSACTION / REFERENCE ID</dt>
                            <dd className="mono">
                              {item.payoutReference ?? 'Legacy payout — no external reference recorded'}
                            </dd>
                          </div>
                          <div>
                            <dt>PAYOUT RAIL</dt>
                            <dd>{item.payoutRail ?? (item.method === 'paypal' ? 'PayPal' : 'Venmo')}</dd>
                          </div>
                          <div>
                            <dt>PAID TIMESTAMP</dt>
                            <dd>{fullTimestamp(item.paidAt ?? item.reviewedAt ?? item.createdAt)}</dd>
                          </div>
                          <div>
                            <dt>STAFF RELEASER</dt>
                            <dd>{item.paidBy ?? item.reviewedBy ?? 'Not recorded'}</dd>
                          </div>
                        </dl>
                      </div>
                    )}

                    <span className="adm-payout-id">
                      {item.id} · {formatDateTime(item.createdAt)}
                      {item.reviewNote ? ` · Note: “${item.reviewNote}”` : ''}
                      {item.reviewedBy ? ` — ${item.reviewedBy}` : ''}
                    </span>
                  </div>

                  <div className="adm-payout-actions">
                    {actionable && w9Block && (
                      <span className="adm-payout-note crimson">
                        <ShieldAlert size={14} /> Form W-9 required before approval — Net Prizes{' '}
                        {money(w9Block.netWinnings)} · Affiliate Commissions{' '}
                        {money(w9Block.affiliateCommissions)} (threshold {money(w9Block.threshold)}).
                        Collect it in Treasury &amp; CPA Tax → W-9 tracker.
                      </span>
                    )}
                    {actionable &&
                      safetyLocks.map((lock) => (
                        <span key={lock.code} className="adm-payout-note crimson adm-lock-reason">
                          <ShieldAlert size={14} />
                          <span>
                            <strong>{lock.label}:</strong> {lock.detail}{' '}
                            {lock.link && (
                              <Link to={lock.link.to} className="adm-lock-link">
                                {lock.link.label}
                              </Link>
                            )}
                          </span>
                        </span>
                      ))}
                    {actionable && safetyLocks.length === 0 && !ledger.verified && (
                      <span className="adm-payout-note crimson adm-lock-reason">
                        <ShieldAlert size={14} />
                        <span>
                          <strong>LEDGER MISMATCH — HOLD:</strong> {ledger.detail}
                        </span>
                      </span>
                    )}
                    {item.status === 'Pending Review' && high && !isOwner && (
                      <>
                        <span className="adm-payout-note">
                          Above {money(threshold)} — Owner final approval required. Send it up the chain.
                        </span>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => openDialog(item, 'send_to_owner')}
                        >
                          <ArrowUpRight size={14} /> Send to Owner
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm adm-btn-danger-ghost"
                          onClick={() => openDialog(item, 'reject')}
                        >
                          <XCircle size={14} /> Reject
                        </button>
                      </>
                    )}

                    {item.status === 'Pending Review' && (!high || isOwner) && (
                      <>
                        <button
                          type="button"
                          className="btn btn-emerald-outline btn-sm"
                          onClick={() => openDialog(item, 'approve')}
                          disabled={blocked}
                          title={blockedReason}
                        >
                          <CheckCircle2 size={14} /> Approve withdrawal
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm adm-btn-danger-ghost"
                          onClick={() => openDialog(item, 'reject')}
                        >
                          <XCircle size={14} /> Reject
                        </button>
                      </>
                    )}

                    {item.status === 'Pending Owner Approval' &&
                      (isOwner ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-emerald-outline btn-sm"
                            onClick={() => openDialog(item, 'approve')}
                            disabled={blocked}
                            title={blockedReason}
                          >
                            <ShieldCheck size={14} /> Owner approve
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm adm-btn-danger-ghost"
                            onClick={() => openDialog(item, 'reject')}
                          >
                            <XCircle size={14} /> Reject
                          </button>
                        </>
                      ) : (
                        <span className="adm-payout-note">
                          <ShieldCheck size={14} /> Waiting for Owner final approval.
                        </span>
                      ))}

                    {item.status === 'Approved' &&
                      (high && !isOwner ? (
                        <span className="adm-payout-note">
                          <ShieldCheck size={14} /> High-value withdrawal — only the Owner can release it.
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => openRelease(item)}
                          disabled={blocked}
                          title={blockedReason}
                        >
                          <Send size={14} /> Mark Paid Out
                        </button>
                      ))}

                    {paidLocked && (
                      <span className="adm-payout-note emerald">
                        <Lock size={14} /> Paid {item.paidAt ? relativeTime(item.paidAt) : ''} · Permanent
                        double-pay lock active.
                      </span>
                    )}
                    {item.status === 'Rejected' && (
                      <span className="adm-payout-note crimson">
                        <XCircle size={14} /> Rejected{item.reviewedAt ? ` ${relativeTime(item.reviewedAt)}` : ''}
                      </span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </Panel>

      <ReasonDialog
        open={dialog !== null}
        title={dialogTitle}
        description={dialogDescription}
        confirmLabel={confirmLabel}
        tone={dialog?.action === 'reject' ? 'danger' : 'primary'}
        placeholder={
          dialog?.action === 'reject'
            ? 'Review note — why is this withdrawal being rejected? (sent to the player, written to the audit log)'
            : 'Review note — why is this withdrawal being approved / escalated / released? (written to the audit log)'
        }
        onConfirm={(reason) => {
          if (!dialog) return null;
          const result = reviewWithdrawal(dialog.item.id, dialog.action, reason);
          return result.ok ? null : result.error ?? 'Could not update the withdrawal request.';
        }}
        onClose={() => setDialog(null)}
      />

      <Modal
        open={Boolean(release)}
        onClose={() => {
          if (!release?.busy) setRelease(null);
        }}
        size="sm"
        labelledBy="adm-release-title"
        className="adm-reason-modal adm-release-modal"
      >
        {release && (
          <div className="adm-reason adm-release">
            <ModalClose
              onClose={() => {
                if (!release.busy) setRelease(null);
              }}
            />
            <span className="adm-reason-icon">
              <Send size={20} />
            </span>
            <span className="eyebrow">APPROVED — AWAITING RELEASE // EXTERNAL PAYOUT RECEIPT</span>
            <h2 id="adm-release-title">
              Mark {money(release.item.net)} withdrawal to {label(release.item)} as Paid Out?
            </h2>
            <p className="adm-reason-desc">
              Send {money(release.item.net)} to <code>{release.item.destination}</code> ({release.item.method === 'paypal' ? 'PayPal' : 'Venmo'}) first. Then enter the external
              transaction reference. This permanently locks the card so it can never be paid twice.
            </p>
            <dl className="tr-modal-figures compact adm-release-figures">
              <div>
                <dt>Requested</dt>
                <dd>{money(release.item.amount)}</dd>
              </div>
              <div>
                <dt>Fee</dt>
                <dd>{money(release.item.fee)}</dd>
              </div>
              <div>
                <dt>Net payout</dt>
                <dd>{money(release.item.net)}</dd>
              </div>
            </dl>
            <label className="adm-field">
              <span>PAYOUT RAIL</span>
              <select
                className="field-input"
                value={release.rail}
                onChange={(event) => {
                  const rail = event.target.value as PayoutRail;
                  setRelease({ ...release, rail, error: '' });
                }}
                disabled={release.busy}
              >
                {PAYOUT_RAILS.map((rail) => (
                  <option key={rail} value={rail}>
                    {rail}
                  </option>
                ))}
              </select>
            </label>
            <label className="adm-field">
              <span>EXTERNAL PAYOUT TRANSACTION / REFERENCE ID *</span>
              <input
                className="field-input"
                type="text"
                maxLength={80}
                value={release.reference}
                onChange={(event) => setRelease({ ...release, reference: event.target.value, error: '' })}
                placeholder={railPlaceholder(release.rail)}
                disabled={release.busy}
                autoFocus
              />
            </label>
            <label className="adm-field">
              <span>RELEASE NOTE *</span>
              <textarea
                className="field-input adm-textarea"
                rows={2}
                value={release.note}
                onChange={(event) => setRelease({ ...release, note: event.target.value, error: '' })}
                placeholder="e.g. PayPal payout confirmed in merchant dashboard · receipt matches net amount."
                disabled={release.busy}
              />
            </label>
            {release.error && (
              <p className="adm-error" role="alert">
                <AlertTriangle size={14} /> {release.error}
              </p>
            )}
            <div className="modal-foot">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setRelease(null)}
                disabled={release.busy}
              >
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={submitRelease} disabled={release.busy}>
                <Lock size={15} /> Confirm Paid Out &amp; Lock Card
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
