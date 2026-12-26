import { Link } from 'react-router-dom';
import { ArrowRight, CheckCircle2, Lock, ShieldAlert } from 'lucide-react';
import type { DisputeCase, StaffDisputeCard as StaffDisputeCardData, StaffRole } from '../types';
import { can } from '../lib/rbac';
import {
  DISPUTE_CARD_SOURCE_LABEL,
  disputeConsoleLink,
  formatResolutionMins,
} from '../lib/supportHub';
import { formatDateTime, relativeTime } from '../lib/format';

/**
 * Internal staff-only dispute link card. Rendered inside Private Match Chat and
 * the Support & Live Chat thread for Support / Manager / HR / Owner accounts only.
 * Players in the match room must never render this component.
 */
export function StaffDisputeCard({
  card,
  dispute,
  resolved = false,
  resolvedBy = null,
  role,
  variant = 'chat',
}: {
  card: StaffDisputeCardData;
  dispute: DisputeCase;
  resolved?: boolean;
  resolvedBy?: string | null;
  role: StaffRole;
  variant?: 'chat' | 'hub';
}) {
  const canReview = can(role, 'disputes.view');
  const now = Date.now();
  const ageMins = Math.max(1, Math.round(((dispute.resolvedAt ?? now) - dispute.openedAt) / 60_000));

  return (
    <article
      className={`sdc-card sdc-${variant} ${resolved ? 'sdc-resolved' : ''}`}
      data-testid="staff-dispute-card"
      data-case-id={card.caseId}
      aria-label={`Internal staff-only dispute card ${card.caseId}`}
    >
      <header className="sdc-head">
        <span className="sdc-internal">
          <Lock size={11} /> INTERNAL STAFF ONLY · HIDDEN FROM PLAYERS
        </span>
        <span className={`sdc-state ${resolved ? 'resolved' : 'open'}`}>
          {resolved ? <CheckCircle2 size={12} /> : <ShieldAlert size={12} />}
          {resolved ? 'RESOLVED' : 'NEEDS REVIEW'}
        </span>
      </header>

      <div className="sdc-title-row">
        <span className="sdc-icon">
          <ShieldAlert size={17} />
        </span>
        <div>
          <span className="sdc-kicker">Dispute Case ID</span>
          <strong className="sdc-case-id">{card.caseId}</strong>
        </div>
        <span className="sdc-source">{DISPUTE_CARD_SOURCE_LABEL[card.source]}</span>
      </div>

      <div className="sdc-reason">
        <span className="sdc-label">Conflict reason</span>
        <p>{card.conflictReason}</p>
      </div>

      <div className="sdc-meta">
        <span>{dispute.playerA.username} vs {dispute.playerB.username}</span>
        <span>{dispute.game} · {dispute.format}</span>
        <span>
          Opened {relativeTime(card.createdAt, now)}
          {dispute.resolvedAt ? ` · ruled in ${formatResolutionMins(ageMins)}` : ''}
        </span>
        {resolved && resolvedBy && <span>Resolved by {resolvedBy}</span>}
        <span title={formatDateTime(card.createdAt)}>{card.roomKey}</span>
      </div>

      <div className="sdc-foot">
        {canReview ? (
          <Link
            to={disputeConsoleLink(card.caseId)}
            className="btn btn-primary btn-sm sdc-review-btn"
            data-testid="staff-dispute-review-link"
          >
            Review in Disputes &amp; Anti-Cheat AI Console -&gt; <ArrowRight size={14} />
          </Link>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-sm sdc-review-btn"
            disabled
            title="Dispute review requires disputes.view access (Support, Manager or Owner)."
          >
            Review in Disputes &amp; Anti-Cheat AI Console -&gt;
          </button>
        )}
        <span className="sdc-foot-note">
          {canReview
            ? 'Opens the exact case and auto-claims/locks it for you.'
            : 'HR can see this internal card and the case ID. Dispute rulings stay limited to Support, Manager and Owner roles.'}
        </span>
      </div>
    </article>
  );
}
