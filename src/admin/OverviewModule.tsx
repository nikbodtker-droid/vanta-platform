import {
  Activity,
  CheckCircle2,
  Clock,
  DollarSign,
  Gavel,
  LifeBuoy,
  Lock,
  Send,
  ShieldAlert,
  ShieldCheck,
  TrendingUp,
  Trophy,
  UserCheck,
  Users,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { money, relativeTime } from '../lib/format';
import { matchEscrowHeld } from '../lib/teamMatch';
import { ROLE_META } from '../lib/rbac';
import { Panel, StatCard, StatusPill } from './AdminUi';

export function OverviewModule({ onOpenTab }: { onOpenTab: (tab: string) => void }) {
  const { db, viewRole, allowed } = useApp();
  const meta = ROLE_META[viewRole];

  /* ---------------------------- treasury --------------------------- */
  const deposits = db.transactions.filter((tx) => tx.type === 'deposit');
  const grossDeposits = deposits
    .filter((tx) => tx.status === 'Completed')
    .reduce((sum, tx) => sum + tx.amount, 0);
  const pendingAch = deposits
    .filter((tx) => tx.status === 'Pending ACH')
    .reduce((sum, tx) => sum + tx.amount, 0);
  const feeRevenue = db.transactions
    .filter((tx) => tx.type === 'fee' && tx.status === 'Completed')
    .reduce((sum, tx) => sum + Math.abs(tx.amount), 0);
  // Includes pending_teammate Captain escrow and 2v2 Total Prize Pool escrow.
  const escrowMatches = db.matches.reduce((sum, match) => sum + matchEscrowHeld(match), 0);
  const escrowTournaments = db.tournaments
    .filter((tournament) => tournament.status === 'scheduled' || tournament.status === 'live')
    .reduce((sum, tournament) => sum + tournament.registeredPlayers.length * tournament.entryFee, 0);
  const escrowLocked = escrowMatches + escrowTournaments;
  const payoutsSent =
    db.transactions
      .filter((tx) => tx.type === 'winnings' && tx.status === 'Completed' && tx.amount > 0)
      .reduce((sum, tx) => sum + tx.amount, 0) +
    db.withdrawals.filter((item) => item.status === 'Paid').reduce((sum, item) => sum + item.net, 0);

  /* --------------------------- operations -------------------------- */
  const openDisputes = db.disputes.filter((item) => item.status === 'open' || item.status === 'escalated');
  const escalated = db.disputes.filter((item) => item.status === 'escalated').length;
  const openFlags = db.antiCheatFlags.filter((flag) => !flag.resolved);
  const pendingKyc = db.kycRecords.filter((record) => record.status === 'pending');
  const openTickets = db.supportTickets.filter((ticket) => ticket.status === 'open');
  const resolvedTickets = db.supportTickets.filter((ticket) => ticket.status === 'resolved');
  const liveTournaments = db.tournaments.filter((tournament) => tournament.status === 'live');
  const scheduledTournaments = db.tournaments.filter(
    (tournament) => !tournament.status || tournament.status === 'scheduled',
  );
  const activeEnforcements = db.enforcements.filter((item) => item.active);
  const activeStaff = db.staff.filter((member) => member.status === 'active');
  const highValuePayouts = db.withdrawals.filter(
    (item) =>
      item.amount > db.settings.highDollarPayoutThreshold &&
      (item.status === 'Pending Review' || item.status === 'Pending Owner Approval'),
  );
  const avgResolution =
    resolvedTickets.length > 0
      ? Math.round(
          resolvedTickets.reduce(
            (sum, ticket) => sum + Math.max(0, (ticket.resolvedAt ?? ticket.openedAt) - ticket.openedAt),
            0,
          ) /
            resolvedTickets.length /
            60000,
        )
      : 0;

  const recentAudit = [...db.auditLogs].sort((a, b) => b.createdAt - a.createdAt).slice(0, 6);

  return (
    <div className="adm-overview">
      <div className="glass-panel adm-identity">
        <div className="adm-identity-main">
          <span className="eyebrow">ACTIVE SESSION // {meta.label.toUpperCase()}</span>
          <h2>{meta.title}</h2>
          <p>{meta.blurb}</p>
        </div>
        <div className="adm-identity-perms">
          {allowed('treasury.view') && <span className="adm-mini-tag">Treasury</span>}
          {allowed('settings.edit') && <span className="adm-mini-tag">Platform Settings</span>}
          {allowed('payouts.review') && <span className="adm-mini-tag">Withdrawal Queue</span>}
          {allowed('payouts.high_value') && <span className="adm-mini-tag">High-value Approvals</span>}
          {allowed('tournaments.manage') && <span className="adm-mini-tag">Tournaments</span>}
          {allowed('disputes.view') && <span className="adm-mini-tag">Disputes</span>}
          {allowed('enforcement.manage') && <span className="adm-mini-tag">Anti-Cheat Enforcement</span>}
          {allowed('staff.manage') && <span className="adm-mini-tag">Staff Roster</span>}
          {allowed('kyc.review') && <span className="adm-mini-tag">KYC Review</span>}
          {allowed('compliance.view') && <span className="adm-mini-tag">State Compliance</span>}
          {allowed('tickets.manage') && <span className="adm-mini-tag">Support &amp; Live Chat</span>}
          {allowed('audit.view') && <span className="adm-mini-tag">Audit Log</span>}
        </div>
      </div>

      {allowed('treasury.view') && (
        <Panel
          eyebrow="OWNER TREASURY // LIVE LEDGER"
          title="Treasury metrics"
          subtitle="Computed from the wallet ledger, escrow in open matches and tournament entries, and paid withdrawal records."
          actions={<StatusPill tone="emerald">OWNER ONLY</StatusPill>}
        >
          <div className="adm-stat-grid five">
            <StatCard
              label="GROSS DEPOSITS"
              value={money(grossDeposits)}
              sub="Completed ACH deposits"
              tone="cyan"
              icon={DollarSign}
            />
            <StatCard
              label="PENDING ACH"
              value={money(pendingAch)}
              sub="Clearing · not yet spendable"
              tone="amber"
              icon={Clock}
            />
            <StatCard
              label="ESCROW LOCKED"
              value={money(escrowLocked)}
              sub="Open H2H prize pools + tournament entries"
              tone="violet"
              icon={Lock}
            />
            <StatCard
              label="NET FEE REVENUE"
              value={money(feeRevenue)}
              sub={`H2H ${db.settings.h2hFeePct}% · Tournaments ${db.settings.tournamentFeePct}%`}
              tone="emerald"
              icon={TrendingUp}
            />
            <StatCard
              label="PRIZES & WITHDRAWALS PAID"
              value={money(payoutsSent)}
              sub="Prizes + paid withdrawals"
              tone="crimson"
              icon={Send}
            />
          </div>
          <div className="adm-overview-strip">
            <button type="button" className="adm-strip-link" onClick={() => onOpenTab('payouts')}>
              <span>
                <strong>{highValuePayouts.length}</strong> withdrawal{highValuePayouts.length === 1 ? '' : 's'} above{' '}
                {money(db.settings.highDollarPayoutThreshold)} waiting for Owner approval
              </span>
              <em>Open withdrawal queue →</em>
            </button>
            <button type="button" className="adm-strip-link" onClick={() => onOpenTab('settings')}>
              <span>
                <strong>Fee engine</strong> H2H {db.settings.h2hFeePct}% · Tournament {db.settings.tournamentFeePct}% ·
                ACH {db.settings.achFeePct}% (cap {money(db.settings.achFeeCap)})
              </span>
              <em>Edit platform settings →</em>
            </button>
          </div>
        </Panel>
      )}

      {allowed('analytics.view') ? (
        <Panel
          eyebrow="OPERATIONS ANALYTICS"
          title="Arena health at a glance"
          subtitle="Live counts across disputes, anti-cheat, tournaments, compliance and the support desk."
        >
          <div className="adm-stat-grid">
            <StatCard
              label="ACTIVE DISPUTES"
              value={openDisputes.length}
              sub={`${escalated} escalated to Manager`}
              tone={openDisputes.length ? 'amber' : 'emerald'}
              icon={Gavel}
            />
            <StatCard
              label="ANTI-CHEAT FLAGS"
              value={openFlags.length}
              sub="Unresolved Twitch / VOD signals"
              tone={openFlags.length ? 'crimson' : 'emerald'}
              icon={ShieldAlert}
            />
            <StatCard
              label="LIVE TOURNAMENTS"
              value={liveTournaments.length}
              sub={`${scheduledTournaments.length} scheduled`}
              tone="cyan"
              icon={Trophy}
            />
            <StatCard
              label="PENDING KYC"
              value={pendingKyc.length}
              sub={`${db.kycRecords.length} records total`}
              tone={pendingKyc.length ? 'amber' : 'emerald'}
              icon={UserCheck}
            />
            <StatCard
              label="OPEN TICKETS"
              value={openTickets.length}
              sub={`Avg resolution ${avgResolution} min`}
              tone="violet"
              icon={LifeBuoy}
            />
            <StatCard
              label="ACTIVE ENFORCEMENTS"
              value={activeEnforcements.length}
              sub="Bans, suspensions, warnings"
              tone="crimson"
              icon={Lock}
            />
            <StatCard
              label="ACTIVE STAFF"
              value={activeStaff.length}
              sub={`${db.staff.length} accounts on roster`}
              tone="emerald"
              icon={Users}
            />
            <StatCard
              label="LIVE H2H MATCHES"
              value={db.matches.filter((match) => match.status === 'in_progress' || match.status === 'awaiting_confirmation').length}
              sub={`${db.matches.filter((match) => match.status === 'disputed').length} disputed`}
              tone="cyan"
              icon={Activity}
            />
          </div>
        </Panel>
      ) : (
        <Panel
          eyebrow="SUPPORT QUEUE SNAPSHOT"
          title="Your shifts at a glance"
          subtitle="Support Agents see queue counts only. Treasury, settings and withdrawals stay restricted."
        >
          <div className="adm-stat-grid">
            <StatCard
              label="ACTIVE DISPUTES"
              value={openDisputes.length}
              sub={`${escalated} escalated to Manager`}
              tone={openDisputes.length ? 'amber' : 'emerald'}
              icon={Gavel}
            />
            <StatCard
              label="ANTI-CHEAT FLAGS"
              value={openFlags.length}
              sub="Unresolved Twitch / VOD signals"
              tone={openFlags.length ? 'crimson' : 'emerald'}
              icon={ShieldAlert}
            />
            <StatCard
              label="OPEN TICKETS"
              value={openTickets.length}
              sub={`${resolvedTickets.length} resolved`}
              tone="violet"
              icon={LifeBuoy}
            />
          </div>
          <div className="adm-overview-strip">
            <button type="button" className="adm-strip-link" onClick={() => onOpenTab('disputes')}>
              <span>
                <strong>Dispute &amp; Anti-Cheat Queue</strong> review VOD evidence and rule on open cases
              </span>
              <em>Open queue →</em>
            </button>
            <button type="button" className="adm-strip-link" onClick={() => onOpenTab('support')}>
              <span>
                <strong>Support &amp; Live Chat</strong> answer live chats, tickets, match flags and reports
              </span>
              <em>Open desk →</em>
            </button>
          </div>
        </Panel>
      )}

      {allowed('audit.view') && (
        <Panel
          eyebrow="IMMUTABLE AUDIT LOG // LATEST"
          title="Recent staff activity"
          subtitle="Who did what, when and why. Append-only — entries can never be edited or deleted."
          actions={
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpenTab('audit')}>
              View full audit log →
            </button>
          }
        >
          {recentAudit.length === 0 ? (
            <p className="adm-hint">No staff actions have been recorded yet.</p>
          ) : (
            <div className="adm-audit-mini">
              {recentAudit.map((entry) => (
                <div key={entry.id} className="adm-audit-mini-row">
                  <span className="adm-audit-dot" aria-hidden="true" />
                  <div>
                    <strong>{entry.summary}</strong>
                    <em>
                      {entry.actorName} ({ROLE_META[entry.actorRole]?.short ?? entry.actorRole}) ·{' '}
                      {entry.actionType} · {relativeTime(entry.createdAt)} · “{entry.reason}”
                    </em>
                  </div>
                  <StatusPill tone="cyan">{entry.targetTable}</StatusPill>
                </div>
              ))}
            </div>
          )}
        </Panel>
      )}

      <div className="glass-panel adm-overview-foot">
        <CheckCircle2 size={15} />
        <span>
          Role isolation is enforced on every action in the operations layer and in PostgreSQL RLS. Switch roles at any
          time with the <strong>Demo View Switcher</strong> pill in the corner.
        </span>
        <ShieldCheck size={15} />
      </div>
    </div>
  );
}
