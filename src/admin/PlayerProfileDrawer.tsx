import { ScrollText, ShieldAlert, ShieldCheck, UserRound, X } from 'lucide-react';
import type { ComplianceLogRow } from '../lib/backend';
import { formatDateTime } from '../lib/format';
import { stateNameFor } from '../lib/stateCompliance';

const ACTION_LABEL: Record<string, string> = {
  GEO_CONSENT_CHECK: 'Geo Consent Check',
  DEPOSIT_APPROVED: 'Deposit Approved',
  PAID_H2H_ENTRY_APPROVED: 'Paid H2H Entry Approved',
  TOURNAMENT_ENTRY_APPROVED: 'Tournament Entry Approved',
  WITHDRAWAL_APPROVED: 'Withdrawal Approved',
  ACTION_BLOCKED_GEO: 'Blocked — Geo Denied',
};

function stateLabel(code: string | null): string {
  if (!code) return 'Not verified';
  if (code === 'OUTSIDE_US') return 'Outside the United States';
  if (code === 'UNKNOWN') return 'Unknown';
  if (code.length === 2) return stateNameFor(code) || code;
  return code;
}

/**
 * Staff Console player profile drawer. Opened from a username in the compliance
 * master feed; includes the "View Compliance Log" shortcut that opens the Audit
 * Log tab pre-filtered to that player's user_id.
 */
export function PlayerProfileDrawer({
  log,
  recentLogs,
  onClose,
  onViewLog,
}: {
  log: ComplianceLogRow | null;
  recentLogs: ComplianceLogRow[];
  onClose: () => void;
  onViewLog: (userId: string) => void;
}) {
  if (!log) return null;
  const userId = log.user_id;
  const mine = recentLogs.filter((item) => item.user_id === userId && userId !== null);
  const latest = mine[0] ?? log;
  const approvals = mine.filter((item) => item.action_type.endsWith('_APPROVED')).length;
  const blocked = mine.filter((item) => item.action_type === 'ACTION_BLOCKED_GEO').length;
  const snapshot = latest.state_mode_snapshot ?? {};

  return (
    <div
      className="adm-drawer-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        className="adm-player-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="adm-player-drawer-title"
      >
        <div className="adm-player-head">
          <span className="adm-player-avatar" aria-hidden="true">
            <UserRound size={22} />
          </span>
          <div className="adm-player-ident">
            <span className="eyebrow">PLAYER PROFILE // COMPLIANCE</span>
            <h2 id="adm-player-drawer-title">@{log.username}</h2>
            <code>{userId ?? 'anonymous'}</code>
          </div>
          <button type="button" className="modal-x" onClick={onClose} aria-label="Close player profile">
            <X size={18} />
          </button>
        </div>

        <div className="adm-player-stats">
          <div>
            <span>VERIFIED STATE</span>
            <strong>{latest.verified_state ?? '—'}</strong>
            <em>{stateLabel(latest.verified_state)}</em>
          </div>
          <div>
            <span>APPROVALS</span>
            <strong>{approvals}</strong>
            <em>logged in this feed</em>
          </div>
          <div>
            <span>BLOCKED</span>
            <strong>{blocked}</strong>
            <em>geo-denied checks</em>
          </div>
        </div>

        <div className="adm-player-latest">
          <span className="eyebrow">LATEST COMPLIANCE EVENT</span>
          <strong>{ACTION_LABEL[latest.action_type] ?? latest.action_type}</strong>
          <em>{formatDateTime(Date.parse(latest.created_at))}</em>
          <div className="adm-comp-chips">
            <span className={`adm-comp-chip ${snapshot.site_access ? 'on' : 'off'}`}>
              Site Access {snapshot.site_access ? 'ON' : 'OFF'}
            </span>
            <span className={`adm-comp-chip ${snapshot.paid_h2h_matches ? 'on' : 'off'}`}>
              Paid H2H {snapshot.paid_h2h_matches ? 'ON' : 'OFF'}
            </span>
            <span className={`adm-comp-chip ${snapshot.dynamic_pot_paid_tournaments ? 'on' : 'off'}`}>
              Dynamic {snapshot.dynamic_pot_paid_tournaments ? 'ON' : 'OFF'}
            </span>
            <span className={`adm-comp-chip ${snapshot.guaranteed_fixed_prize_tournaments ? 'on' : 'off'}`}>
              Guaranteed {snapshot.guaranteed_fixed_prize_tournaments ? 'ON' : 'OFF'}
            </span>
            <span className={`adm-comp-chip ${snapshot.free_tournaments ? 'on' : 'off'}`}>
              Free {snapshot.free_tournaments ? 'ON' : 'OFF'}
            </span>
          </div>
        </div>

        {userId ? (
          <a
            href={`/admin?tab=audit&user=${encodeURIComponent(userId)}`}
            className="btn btn-primary adm-player-log-link"
            onClick={(event) => {
              event.preventDefault();
              onViewLog(userId);
            }}
          >
            <ScrollText size={15} /> View Compliance Log
          </a>
        ) : (
          <p className="adm-hint">This log entry has no linked user profile.</p>
        )}
        <p className="adm-hint">
          Opens the Audit Log tab pre-filtered to <code>user_id</code> {userId ?? '—'}. Compliance logs are
          append-only and never contain raw GPS coordinates or IP addresses.
        </p>

        {mine.length > 0 && (
          <div className="adm-player-recent">
            <span className="eyebrow">RECENT COMPLIANCE EVENTS</span>
            <ul>
              {mine.slice(0, 6).map((item) => (
                <li key={item.log_id}>
                  <span className="adm-player-recent-icon">
                    {item.action_type === 'ACTION_BLOCKED_GEO' ? (
                      <ShieldAlert size={13} />
                    ) : (
                      <ShieldCheck size={13} />
                    )}
                  </span>
                  <div>
                    <strong>{ACTION_LABEL[item.action_type] ?? item.action_type}</strong>
                    <em>
                      {item.verified_state ?? '—'} · {formatDateTime(Date.parse(item.created_at))}
                    </em>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </aside>
    </div>
  );
}
