import { useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  LifeBuoy,
  MapPin,
  Send,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  Users,
  Wallet,
  XCircle,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { KycRecord, StaffMember, StaffRole, SupportTicket } from '../types';
import { can } from '../lib/rbac';
import { formatDateTime, money, relativeTime } from '../lib/format';
import { paidModesFor, statePermissionFor, stateSiteBlocked } from '../lib/stateCompliance';
import { GEO_HOLD_LABEL, geoActionLabel } from '../lib/geoCompliance';
import { EmptyState, Panel, ReasonDialog, StatCard, StatusPill, type AdmTone } from './AdminUi';
import { CreatorAffiliatesPanel } from './CreatorAffiliatesPanel';

const ROLE_TONE: Record<string, AdmTone> = {
  owner: 'crimson',
  manager: 'emerald',
  hr: 'violet',
  support: 'amber',
  player: 'cyan',
};

/* ------------------------------------------------------------------ */
/* Support desk                                                        */
/* ------------------------------------------------------------------ */

export function SupportDeskModule() {
  const { db, allowed, resolveTicket } = useApp();
  const [filter, setFilter] = useState<'open' | 'resolved' | 'all'>('open');
  const [target, setTarget] = useState<SupportTicket | null>(null);

  const tickets = [...db.supportTickets].sort((a, b) => {
    const rank = (item: SupportTicket) => (item.status === 'open' ? 0 : 2) + (item.priority === 'High' ? -1 : 0);
    return rank(a) - rank(b) || b.openedAt - a.openedAt;
  });
  const open = tickets.filter((ticket) => ticket.status === 'open');
  const resolved = tickets.filter((ticket) => ticket.status === 'resolved');
  const filtered = filter === 'open' ? open : filter === 'resolved' ? resolved : tickets;
  const avgResolution =
    resolved.length > 0
      ? Math.round(
          resolved.reduce(
            (sum, ticket) => sum + Math.max(0, (ticket.resolvedAt ?? ticket.openedAt) - ticket.openedAt),
            0,
          ) /
            resolved.length /
            60000,
        )
      : 0;
  const canResolve = allowed('tickets.manage');
  const staff = db.staff.filter((member) => member.status === 'active');

  return (
    <div className="adm-tickets">
      <div className="adm-stat-grid four">
        <StatCard label="OPEN TICKETS" value={open.length} sub="Waiting for a reply" tone={open.length ? 'amber' : 'emerald'} icon={LifeBuoy} />
        <StatCard label="RESOLVED TICKETS" value={resolved.length} sub="Closed by staff" tone="emerald" icon={CheckCircle2} />
        <StatCard label="AVG RESOLUTION TIME" value={`${avgResolution} min`} sub="Across resolved tickets" tone="cyan" icon={Clock} />
        <StatCard
          label="HIGH PRIORITY OPEN"
          value={open.filter((ticket) => ticket.priority === 'High').length}
          sub="Escalated player issues"
          tone="crimson"
          icon={AlertTriangle}
        />
      </div>

      <Panel
        eyebrow="SUPPORT DESK // TICKET QUEUE"
        title="Player support tickets"
        subtitle="Resolve tickets with a short note. Resolution metrics feed HR shift tracking and Manager analytics."
        actions={
          <div className="adm-chip-row" role="tablist" aria-label="Ticket filter">
            {(
              [
                ['open', `Open (${open.length})`],
                ['resolved', `Resolved (${resolved.length})`],
                ['all', `All (${tickets.length})`],
              ] as Array<['open' | 'resolved' | 'all', string]>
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
        {filtered.length === 0 ? (
          <EmptyState icon={CheckCircle2} title="No tickets in this view." hint="The queue is clear." />
        ) : (
          <div className="adm-ticket-list">
            {filtered.map((ticket) => (
              <article key={ticket.id} className={`adm-ticket-row ${ticket.status === 'resolved' ? 'resolved' : ''}`}>
                <div className="adm-ticket-main">
                  <div className="adm-ticket-tags">
                    <StatusPill tone={ticket.status === 'open' ? 'amber' : 'emerald'}>
                      {ticket.status === 'open' ? 'OPEN' : 'RESOLVED'}
                    </StatusPill>
                    <span className={`adm-mini-tag ${ticket.priority === 'High' ? 'danger' : ''}`}>
                      {ticket.priority.toUpperCase()} PRIORITY
                    </span>
                    <span className="adm-mini-tag">{ticket.channel}</span>
                  </div>
                  <strong>{ticket.subject}</strong>
                  <span className="adm-ticket-sub">
                    {ticket.id} · {ticket.player} · opened {relativeTime(ticket.openedAt)}
                    {ticket.assigneeName ? ` · assigned to ${ticket.assigneeName}` : ' · unassigned'}
                    {ticket.status === 'resolved' && ticket.resolvedAt
                      ? ` · resolved ${relativeTime(ticket.resolvedAt)}`
                      : ''}
                  </span>
                </div>
                <div className="adm-ticket-actions">
                  {ticket.status === 'open' && canResolve && (
                    <button type="button" className="btn btn-emerald-outline btn-sm" onClick={() => setTarget(ticket)}>
                      <CheckCircle2 size={14} /> Resolve ticket
                    </button>
                  )}
                  {ticket.status === 'resolved' && <StatusPill tone="emerald">CLOSED</StatusPill>}
                </div>
              </article>
            ))}
          </div>
        )}
      </Panel>

      <Panel
        eyebrow="SHIFTS & RESOLUTION METRICS"
        title="Support coverage"
        subtitle="Active staff on shift, with tickets resolved and average resolution time."
        actions={<StatusPill tone="emerald">{staff.length} ON ROSTER</StatusPill>}
      >
        <div className="adm-shift-grid">
          {staff.map((member) => (
            <div key={member.id} className="adm-shift-card">
              <div className="adm-shift-top">
                <strong>{member.name}</strong>
                <StatusPill tone={ROLE_TONE[member.role] ?? 'cyan'}>{member.role.toUpperCase()}</StatusPill>
              </div>
              <span className="adm-shift-window">
                <Clock size={13} /> {member.shift}
              </span>
              <div className="adm-shift-stats">
                <div>
                  <span>TICKETS RESOLVED</span>
                  <strong>{member.ticketsResolved}</strong>
                </div>
                <div>
                  <span>AVG RESOLUTION</span>
                  <strong>{member.avgResolutionMins ? `${member.avgResolutionMins} min` : '—'}</strong>
                </div>
              </div>
            </div>
          ))}
        </div>
      </Panel>

      <ReasonDialog
        open={target !== null}
        title={target ? `Resolve "${target.subject}"?` : 'Resolve ticket'}
        description={target ? `Ticket ${target.id} from ${target.player} (${target.channel}, ${target.priority} priority) is marked resolved and counted toward support metrics.` : ''}
        confirmLabel="Resolve ticket"
        placeholder="Resolution note — what fixed the issue? (written to the audit log)"
        onConfirm={(reason) => {
          if (!target) return null;
          const result = resolveTicket(target.id, reason);
          return result.ok ? null : result.error ?? 'Could not resolve the ticket.';
        }}
        onClose={() => setTarget(null)}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* HR: staff roster                                                    */
/* ------------------------------------------------------------------ */

export function TeamModule({ role }: { role?: StaffRole } = {}) {
  const { db, inviteStaff, updateStaffRole, setStaffStatus } = useApp();
  const activeRole = role ?? db.viewRole;
  const canStaff = can(activeRole, 'staff.manage');
  const canCreators = can(activeRole, 'payouts.review');
  const [invite, setInvite] = useState({ name: '', email: '', role: 'support' as StaffMember['role'] });
  const [inviteOpen, setInviteOpen] = useState(false);
  const [roleChange, setRoleChange] = useState<{ member: StaffMember; role: StaffMember['role'] } | null>(null);
  const [statusChange, setStatusChange] = useState<{ member: StaffMember; status: 'active' | 'suspended' } | null>(null);

  const staff = [...db.staff].sort((a, b) => {
    const order = ['owner', 'manager', 'hr', 'support'];
    return order.indexOf(a.role) - order.indexOf(b.role) || a.name.localeCompare(b.name);
  });

  if (!canStaff) {
    return (
      <div className="adm-team">
        {canCreators ? (
          <CreatorAffiliatesPanel role={activeRole} />
        ) : (
          <div className="glass-panel adm-policy-banner">
            <ShieldAlert size={18} />
            <div>
              <span className="eyebrow">TEAM &amp; HR // RESTRICTED</span>
              <strong>Your role does not have access to Team &amp; HR or Creator Affiliate management.</strong>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="adm-team">
      <div className="glass-panel adm-policy-banner">
        <ShieldCheck size={18} />
        <div>
          <span className="eyebrow">HR &amp; COMPLIANCE OFFICER // PEOPLE, NOT MONEY</span>
          <strong>
            HR invites staff, assigns or revokes Manager / Support / HR roles and tracks support metrics. Fee
            percentages, withdrawals, disputes and platform settings stay locked.
          </strong>
        </div>
      </div>

      <Panel
        eyebrow="STAFF ROSTER // INVITE & ASSIGN ROLES"
        title="Invite a staff member"
        subtitle="Invites assign Manager, Support or HR. The Owner role cannot be granted from here and the Owner account cannot be suspended."
      >
        <div className="adm-form-grid invite">
          <label className="adm-field">
            <span>FULL NAME *</span>
            <input
              className="field-input"
              value={invite.name}
              onChange={(event) => setInvite((prev) => ({ ...prev, name: event.target.value }))}
              placeholder="e.g. Jordan Reyes"
              maxLength={60}
            />
          </label>
          <label className="adm-field">
            <span>WORK EMAIL *</span>
            <input
              className="field-input"
              type="email"
              value={invite.email}
              onChange={(event) => setInvite((prev) => ({ ...prev, email: event.target.value }))}
              placeholder="name@vanta.gg"
            />
          </label>
          <label className="adm-field">
            <span>ROLE *</span>
            <select
              className="field-input"
              value={invite.role}
              onChange={(event) => setInvite((prev) => ({ ...prev, role: event.target.value as StaffMember['role'] }))}
            >
              <option value="support">Support Agent — disputes &amp; tickets</option>
              <option value="hr">HR &amp; Compliance Officer</option>
              <option value="manager">Manager — operations &amp; tournaments</option>
            </select>
          </label>
          <div className="adm-field adm-invite-submit">
            <span>&nbsp;</span>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setInviteOpen(true)}
              disabled={!invite.name.trim() || !invite.email.trim()}
            >
              <Send size={15} /> Send Invite
            </button>
          </div>
        </div>
      </Panel>

      <Panel
        eyebrow="STAFF ROSTER // ACTIVE & PENDING ACCOUNTS"
        title={`${staff.length} staff accounts`}
        subtitle="Change a role or suspend / reactivate a staff account. Every change requires an audit reason."
        actions={<StatusPill tone="emerald">{staff.filter((member) => member.status === 'active').length} ACTIVE</StatusPill>}
      >
        <div className="adm-roster">
          {staff.map((member) => {
            const locked = member.role === 'owner';
            return (
              <article key={member.id} className={`adm-roster-row ${member.status === 'suspended' ? 'suspended' : ''}`}>
                <div className="adm-roster-main">
                  <div className="adm-roster-name">
                    <strong>{member.name}</strong>
                    <StatusPill tone={ROLE_TONE[member.role] ?? 'cyan'}>{member.role.toUpperCase()}</StatusPill>
                    {member.status === 'invited' && <StatusPill tone="cyan">INVITED</StatusPill>}
                    {member.status === 'suspended' && <StatusPill tone="crimson">SUSPENDED</StatusPill>}
                    {member.status === 'active' && <StatusPill tone="emerald">ACTIVE</StatusPill>}
                  </div>
                  <span className="adm-roster-sub">
                    {member.email} · {member.shift} · {member.ticketsResolved} tickets resolved
                    {member.avgResolutionMins ? ` · avg ${member.avgResolutionMins} min` : ''}
                  </span>
                </div>
                <div className="adm-roster-actions">
                  {locked ? (
                    <span className="adm-hint">Owner account · protected</span>
                  ) : (
                    <>
                      <label className="adm-role-select">
                        <span className="sr-only">Role for {member.name}</span>
                        <select
                          className="field-input"
                          value={member.role}
                          onChange={(event) =>
                            setRoleChange({ member, role: event.target.value as StaffMember['role'] })
                          }
                          aria-label={`Change role for ${member.name}`}
                        >
                          <option value="support">Support Agent</option>
                          <option value="hr">HR Officer</option>
                          <option value="manager">Manager</option>
                        </select>
                      </label>
                      {member.status !== 'suspended' ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm adm-btn-danger-ghost"
                          onClick={() => setStatusChange({ member, status: 'suspended' })}
                        >
                          <Ban size={14} /> {member.status === 'invited' ? 'Revoke invite' : 'Suspend'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-emerald-outline btn-sm"
                          onClick={() => setStatusChange({ member, status: 'active' })}
                        >
                          <UserCheck size={14} /> Reactivate
                        </button>
                      )}
                      {member.status === 'invited' && (
                        <button
                          type="button"
                          className="btn btn-emerald-outline btn-sm"
                          onClick={() => setStatusChange({ member, status: 'active' })}
                        >
                          <UserCheck size={14} /> Activate
                        </button>
                      )}
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </Panel>

      <ReasonDialog
        open={inviteOpen}
        title={invite.name.trim() ? `Invite ${invite.name.trim()} as ${invite.role}?` : 'Send staff invite'}
        description={`${invite.email.trim()} receives an invite to join the operations team as ${invite.role === 'hr' ? 'HR & Compliance Officer' : invite.role === 'manager' ? 'Manager' : 'Support Agent'}.`}
        confirmLabel="Send invite"
        placeholder="Why is this person being invited? (written to the audit log)"
        onConfirm={(reason) => {
          const result = inviteStaff(
            { name: invite.name, email: invite.email, role: invite.role },
            reason,
          );
          if (!result.ok) return result.error ?? 'Could not invite the staff member.';
          setInvite({ name: '', email: '', role: 'support' });
          return null;
        }}
        onClose={() => setInviteOpen(false)}
      />

      <ReasonDialog
        open={roleChange !== null}
        title={roleChange ? `Change ${roleChange.member.name}'s role to ${roleChange.role}?` : 'Change staff role'}
        description={
          roleChange
            ? `${roleChange.member.name} moves from ${roleChange.member.role} to ${roleChange.role}. Their tab access and action permissions change immediately.`
            : ''
        }
        confirmLabel="Update role"
        placeholder="Why is this role changing? (written to the audit log)"
        onConfirm={(reason) => {
          if (!roleChange) return null;
          const result = updateStaffRole(roleChange.member.id, roleChange.role, reason);
          return result.ok ? null : result.error ?? 'Could not update the role.';
        }}
        onClose={() => setRoleChange(null)}
      />

      <ReasonDialog
        open={statusChange !== null}
        title={
          statusChange
            ? statusChange.status === 'suspended'
              ? `${statusChange.member.status === 'invited' ? 'Revoke invite for' : 'Suspend'} ${statusChange.member.name}?`
              : `Activate ${statusChange.member.name}?`
            : 'Update staff status'
        }
        description={
          statusChange
            ? statusChange.status === 'suspended'
              ? `${statusChange.member.name} loses all console access immediately. Existing audit history is preserved.`
              : `${statusChange.member.name} becomes an active ${statusChange.member.role} with console access.`
            : ''
        }
        confirmLabel={
          statusChange?.status === 'suspended'
            ? statusChange.member.status === 'invited'
              ? 'Revoke invite'
              : 'Suspend account'
            : 'Activate account'
        }
        tone={statusChange?.status === 'suspended' ? 'danger' : 'primary'}
        onConfirm={(reason) => {
          if (!statusChange) return null;
          const result = setStaffStatus(statusChange.member.id, statusChange.status, reason);
          return result.ok ? null : result.error ?? 'Could not update the staff status.';
        }}
        onClose={() => setStatusChange(null)}
      />

      {canCreators && (
        <div className="adm-team-creators">
          <CreatorAffiliatesPanel role={activeRole} />
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* HR: KYC + state compliance                                          */
/* ------------------------------------------------------------------ */

const KYC_META: Record<KycRecord['status'], { label: string; tone: AdmTone }> = {
  pending: { label: 'PENDING REVIEW', tone: 'amber' },
  approved: { label: 'APPROVED · 18+ VERIFIED', tone: 'emerald' },
  rejected: { label: 'REJECTED', tone: 'crimson' },
};

export function ComplianceModule() {
  const { db, allowed, reviewKyc } = useApp();
  const [dialog, setDialog] = useState<{ record: KycRecord; decision: 'approved' | 'rejected' } | null>(null);
  const canReview = allowed('kyc.review');

  const records = [...db.kycRecords].sort((a, b) => {
    const rank = (record: KycRecord) => (record.status === 'pending' ? 0 : 1);
    return rank(a) - rank(b) || b.submittedAt - a.submittedAt;
  });
  const geo = [...db.geoBlocks].sort((a, b) => b.attempts - a.attempts);
  const pending = records.filter((record) => record.status === 'pending').length;
  const approved = records.filter((record) => record.status === 'approved').length;
  const rejected = records.filter((record) => record.status === 'rejected').length;
  // States hard-blocked by live Owner permissions (14 Region Restricted states by default).
  const restrictedStates = db.stateCompliance.states.filter((row) => stateSiteBlocked(row));
  const blockedLogs = db.geolocation.logs.filter((log) => !log.allowed);
  const blockedGeoChecks = blockedLogs.length;
  const vpnChecks = db.geolocation.logs.filter((log) => log.vpnFlag).length;

  return (
    <div className="adm-compliance">
      <div className="adm-stat-grid four">
        <StatCard label="KYC PENDING" value={pending} sub="Awaiting 18+ document review" tone={pending ? 'amber' : 'emerald'} icon={UserCheck} />
        <StatCard label="KYC APPROVED" value={approved} sub="Verified 18+ players" tone="emerald" icon={CheckCircle2} />
        <StatCard label="KYC REJECTED" value={rejected} sub="Underage or non-compliant" tone="crimson" icon={XCircle} />
        <StatCard
          label="GEO / VPN BLOCKS"
          value={blockedGeoChecks}
          sub={`${vpnChecks} VPN flag${vpnChecks === 1 ? '' : 's'} · ${restrictedStates.length} Region Restricted states`}
          tone="violet"
          icon={MapPin}
        />
      </div>

      <div className="glass-panel adm-policy-banner">
        <ShieldCheck size={18} />
        <div>
          <span className="eyebrow">KYC / 18+ AGE VERIFICATION</span>
          <strong>
            Approvals are blocked when the document shows an age under 18. State residence never blocks signup or
            KYC — per-state mode permissions decide which paid modes a state can access, and Free ($0) tournaments
            stay ON for every state by default.
          </strong>
          <em>
            {canReview
              ? 'HR & Compliance Officers review documents. Approvals update the player profile to verified.'
              : 'Read-only view — HR & Compliance Officers perform KYC reviews.'}
          </em>
        </div>
        <StatusPill tone={canReview ? 'violet' : 'cyan'}>{canReview ? 'HR REVIEWER' : 'READ-ONLY'}</StatusPill>
      </div>

      <Panel
        eyebrow="KYC QUEUE // IDENTITY & AGE"
        title="Player verification records"
        subtitle="Review legal name, document type, age and state against the compliance rules before approving."
      >
        {records.length === 0 ? (
          <EmptyState icon={UserCheck} title="No KYC records submitted." />
        ) : (
          <div className="adm-kyc-list">
            {records.map((record) => {
              const meta = KYC_META[record.status];
              const underage = record.age < 18;
              const recordPerm = statePermissionFor(db.stateCompliance, record.stateCode);
              const freeOnlyState = paidModesFor(recordPerm).length === 0 && recordPerm.freeTournaments;
              const blockedState = stateSiteBlocked(recordPerm);
              return (
                <article key={record.id} className={`adm-kyc-row ${record.status === 'pending' ? 'pending' : ''}`}>
                  <div className="adm-kyc-main">
                    <div className="adm-kyc-top">
                      <StatusPill tone={meta.tone}>{meta.label}</StatusPill>
                      <span className="adm-mini-tag">{record.docType}</span>
                      {underage && (
                        <span className="adm-mini-tag danger">
                          <AlertTriangle size={11} /> UNDER 18
                        </span>
                      )}
                      {freeOnlyState && (
                        <span className="adm-mini-tag">
                          <MapPin size={11} /> FREE ($0) ONLY STATE
                        </span>
                      )}
                      {blockedState && (
                        <span className="adm-mini-tag danger">
                          <MapPin size={11} /> REGION RESTRICTED STATE
                        </span>
                      )}
                    </div>
                    <strong>
                      {record.username} <i>·</i> {record.legalName}
                    </strong>
                    <span className="adm-kyc-sub">
                      {record.id} · {record.stateCode} · age {record.age} · submitted {formatDateTime(record.submittedAt)}
                      {record.reviewedBy ? ` · reviewed by ${record.reviewedBy}` : ''}
                      {record.note ? ` · “${record.note}”` : ''}
                    </span>
                  </div>
                  <div className="adm-kyc-actions">
                    {record.status === 'pending' && canReview ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-emerald-outline btn-sm"
                          onClick={() => setDialog({ record, decision: 'approved' })}
                        >
                          <CheckCircle2 size={14} /> Approve 18+
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm adm-btn-danger-ghost"
                          onClick={() => setDialog({ record, decision: 'rejected' })}
                        >
                          <XCircle size={14} /> Reject
                        </button>
                      </>
                    ) : record.status === 'pending' ? (
                      <span className="adm-hint">Awaiting HR review.</span>
                    ) : (
                      <StatusPill tone={meta.tone}>{record.status === 'approved' ? 'VERIFIED' : 'REJECTED'}</StatusPill>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </Panel>

      <div className="adm-compliance-grid">
        <Panel
          eyebrow="U.S. STATE GEOLOCATION & ANTI-VPN COMPLIANCE"
          title="State permissions & VPN monitor"
          subtitle="States with every mode OFF are hard-blocked site-wide behind the Region Restricted notice. Every login and access check (IP + VPN / proxy detection) is logged to geolocation_logs."
          actions={<StatusPill tone="amber">{restrictedStates.length} REGION RESTRICTED</StatusPill>}
        >
          <div className="adm-tag-row">
            {restrictedStates.map((row) => (
              <span key={row.code} className="adm-mini-tag">
                <MapPin size={11} /> {row.name} ({row.code})
              </span>
            ))}
          </div>
          {geo.length === 0 ? (
            <EmptyState icon={MapPin} title="No blocked attempts logged." />
          ) : (
            <div className="adm-geo-table">
              <div className="adm-geo-row head">
                <span>STATE</span>
                <span>CODE</span>
                <span>BLOCKED ATTEMPTS</span>
                <span>LAST ATTEMPT</span>
                <span>STATUS</span>
              </div>
              {geo.map((entry) => (
                <div key={entry.stateCode} className="adm-geo-row">
                  <strong>{entry.stateName}</strong>
                  <span className="mono">{entry.stateCode}</span>
                  <span className="mono">{entry.attempts}</span>
                  <span>{relativeTime(entry.lastAt)}</span>
                  {entry.stateCode === 'VPN' ? (
                    <StatusPill tone="crimson">VPN BLOCKED</StatusPill>
                  ) : (
                    <StatusPill tone="amber">PAID RESTRICTED</StatusPill>
                  )}
                </div>
              ))}
            </div>
          )}
          <p className="adm-hint">
            Region Restricted states (all modes OFF) and VPN / proxy traffic hard-block the entire site via the
            geo-check edge function and state guards. The Owner edits each state in Platform Settings → State
            Permissions; the full audit trail lives in geolocation_logs.
          </p>
        </Panel>

        <Panel
          eyebrow="COMPLIANCE SNAPSHOT"
          title="Guardrails in force"
          subtitle="Live rules applied across signup, KYC and wallet flows."
        >
          <ul className="adm-guardrail-list">
            <li>
              <Users size={15} />
              <span>
                <strong>18+ only.</strong> Underage KYC documents cannot be approved; onboarding requires an age
                confirmation.
              </span>
            </li>
            <li>
              <MapPin size={15} />
              <span>
                <strong>Per-state mode permissions.</strong>{' '}
                {restrictedStates.length > 0
                  ? `${restrictedStates.map((row) => `${row.name} (${row.code})`).join(', ')} are Region Restricted (entire site blocked)`
                  : 'Every state currently has site access enabled'}
                ; the Owner can flip any state ON with one click in State Permissions. VPN, proxy or
                datacenter IPs block the entire site behind the Region Restricted notice.
              </span>
            </li>
            <li>
              <Ban size={15} />
              <span>
                <strong>One account per player.</strong> Duplicate-device and new-account signals route to Anti-Cheat.
              </span>
            </li>
            <li>
              <Wallet size={15} />
              <span>
                <strong>Wallet limits.</strong> Minimum deposit {money(db.settings.minDeposit)}, no minimum
                withdrawal (any positive amount up to Available Cash) and high-dollar withdrawal approval above{' '}
                {money(db.settings.highDollarPayoutThreshold)} are configured by the Owner in Platform Settings.
              </span>
            </li>
          </ul>
        </Panel>
      </div>

      <Panel
        eyebrow={`${GEO_HOLD_LABEL} // ENFORCEMENT LOG`}
        title="Blocked geo / VPN cash-entry attempts"
        subtitle="Every blocked cash deposit, paid H2H/tournament entry, withdrawal request and withdrawal approval is listed here from geolocation_logs and written to the Audit Log tab as ACTION_BLOCKED_GEO. Free / Play-Credit practice stays allowed."
        actions={<StatusPill tone={blockedGeoChecks > 0 ? 'crimson' : 'emerald'}>{blockedGeoChecks} BLOCKED</StatusPill>}
      >
        {blockedLogs.length === 0 ? (
          <EmptyState icon={MapPin} title="No blocked geo / VPN attempts logged yet." />
        ) : (
          <div className="adm-geo-log-list">
            {blockedLogs.map((log) => (
              <div key={log.id} className="adm-geo-log-row blocked">
                <div className="adm-geo-log-main">
                  <span className="adm-mini-tag danger">
                    <ShieldAlert size={11} /> BLOCKED
                  </span>
                  <strong>@{log.username}</strong>
                  <span>{geoActionLabel(log.action)}</span>
                </div>
                <div className="adm-geo-log-meta">
                  <span>
                    <MapPin size={11} /> {log.detectedState ?? '—'}
                    {log.vpnFlag ? ' · VPN / proxy' : ''}
                  </span>
                  <em>{log.reason ?? 'geo_blocked'}</em>
                  <span>{relativeTime(log.timestamp)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>

      <ReasonDialog
        open={dialog !== null}
        title={
          dialog
            ? `${dialog.decision === 'approved' ? 'Approve' : 'Reject'} KYC for ${dialog.record.username}?`
            : 'Review KYC'
        }
        description={
          dialog
            ? dialog.decision === 'approved'
              ? `${dialog.record.legalName} · ${dialog.record.stateCode} · age ${dialog.record.age} · ${dialog.record.docType}. Approval fails if the applicant is under 18.`
              : `${dialog.record.legalName} is rejected and the player's KYC status becomes rejected. Add the compliance reason.`
            : ''
        }
        confirmLabel={dialog?.decision === 'approved' ? 'Approve KYC' : 'Reject KYC'}
        tone={dialog?.decision === 'rejected' ? 'danger' : 'primary'}
        placeholder="Review note — document checks and compliance reason (written to the audit log)"
        onConfirm={(reason) => {
          if (!dialog) return null;
          const result = reviewKyc(dialog.record.id, dialog.decision, reason);
          return result.ok ? null : result.error ?? 'Could not review the KYC record.';
        }}
        onClose={() => setDialog(null)}
      />
    </div>
  );
}
