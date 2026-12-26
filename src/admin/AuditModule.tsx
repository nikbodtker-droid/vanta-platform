import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Download,
  FileSearch,
  Filter,
  Lock,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  UserRound,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import {
  fetchComplianceLogs,
  type ComplianceFilter,
  type ComplianceLogQuery,
  type ComplianceLogRow,
} from '../lib/backend';
import { supabase } from '../lib/supabase';
import type { AuditLogEntry, StaffRole } from '../types';
import { formatDateTime, relativeTime } from '../lib/format';
import { DEMO_ROLES, ROLE_META } from '../lib/rbac';
import { EmptyState, Panel, StatusPill, type AdmTone } from './AdminUi';
import { PlayerProfileDrawer } from './PlayerProfileDrawer';

const ACTION_TONE = (action: string): AdmTone => {
  const value = action.toLowerCase();
  if (/reject|cancel|ban|suspend|delete|void|strike|false_report|blocked|geo|hold|forfeit|cheater/.test(value)) return 'crimson';
  if (/approve|paid|launch|create|invite|template|verdict|resolve/.test(value)) return 'emerald';
  if (/escalate|role|update|settings|signal/.test(value)) return 'violet';
  return 'cyan';
};

const COMPLIANCE_ACTION_META: Record<string, { label: string; tone: AdmTone }> = {
  GEO_CONSENT_CHECK: { label: 'Geo Consent', tone: 'cyan' },
  DEPOSIT_APPROVED: { label: 'Deposit Approved', tone: 'emerald' },
  PAID_H2H_ENTRY_APPROVED: { label: 'Paid H2H Entry', tone: 'violet' },
  TOURNAMENT_ENTRY_APPROVED: { label: 'Tournament Entry', tone: 'violet' },
  WITHDRAWAL_APPROVED: { label: 'Withdrawal Approved', tone: 'amber' },
  ACTION_BLOCKED_GEO: { label: 'Blocked (Geo)', tone: 'crimson' },
  deposit: { label: 'Geo Check · Deposit', tone: 'cyan' },
  paid_h2h_match: { label: 'Geo Check · Paid H2H', tone: 'cyan' },
  paid_tournament: { label: 'Geo Check · Paid Tournament', tone: 'cyan' },
  withdrawal: { label: 'Geo Check · Withdrawal', tone: 'cyan' },
  withdrawal_approval: { label: 'Geo Check · Withdrawal Approval', tone: 'cyan' },
  free_tournament: { label: 'Geo Check · Free Tournament', tone: 'cyan' },
  gps_verification: { label: 'Geo Check · GPS Verify', tone: 'cyan' },
  login: { label: 'Geo Check · Login', tone: 'cyan' },
};

const COMPLIANCE_FILTERS: Array<{ id: ComplianceFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'geo', label: 'Geo Consent' },
  { id: 'deposits', label: 'Deposits' },
  { id: 'entries', label: 'Paid Entries' },
  { id: 'withdrawals', label: 'Withdrawals' },
  { id: 'blocked', label: 'Blocked' },
];

function pretty(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text =
    typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function buildComplianceCsv(logs: ComplianceLogRow[]): string {
  const header = [
    'log_id',
    'created_at',
    'username',
    'user_id',
    'action_type',
    'verified_state',
    'detected_state',
    'vpn_detected',
    'status',
    'block_reason',
    'site_access',
    'state_mode_snapshot',
    'geo_receipt_id',
    'reference_id',
    'amount_cents',
    'consent_version',
  ];
  const lines = [header.join(',')];
  for (const row of logs) {
    lines.push(
      [
        row.log_id,
        row.created_at,
        row.username,
        row.user_id,
        row.action_type,
        row.verified_state,
        row.detected_state,
        row.vpn_detected,
        row.status,
        row.block_reason,
        row.state_mode_snapshot?.site_access,
        row.state_mode_snapshot,
        row.geo_receipt_id,
        row.reference_id,
        row.amount_cents,
        row.consent_version,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

function moneyCents(cents: number | null): string {
  if (cents === null || !Number.isFinite(cents)) return '—';
  return `$${(cents / 100).toFixed(2)}`;
}

function shortId(value: string | null): string {
  if (!value) return '—';
  return value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

export function AuditModule() {
  const { db, toast } = useApp();
  const backend = useBackend();
  const [searchParams, setSearchParams] = useSearchParams();

  /* ---------------- Compliance master feed (live Supabase) ---------------- */
  const [filter, setFilter] = useState<ComplianceFilter>('all');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [userFilter, setUserFilter] = useState(() => searchParams.get('user') ?? '');
  const [logs, setLogs] = useState<ComplianceLogRow[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [profileLog, setProfileLog] = useState<ComplianceLogRow | null>(null);
  const requestSeq = useRef(0);

  const urlUser = searchParams.get('user') ?? '';
  useEffect(() => {
    setUserFilter(urlUser);
  }, [urlUser]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [query]);

  const liveSignedIn = backend.ready && backend.signedIn;

  /* ---------------- Live staff_audit_logs (AI verdicts, OCR template saves, strikes) ---------------- */
  const [liveStaffLogs, setLiveStaffLogs] = useState<AuditLogEntry[]>([]);
  const [liveStaffError, setLiveStaffError] = useState<string | null>(null);
  const staffLogSeq = useRef(0);

  useEffect(() => {
    if (!liveSignedIn || !supabase) {
      setLiveStaffLogs([]);
      setLiveStaffError(null);
      return;
    }
    const seq = ++staffLogSeq.current;
    void (async () => {
      const { data: rows, error: rowError } = await supabase
        .from('staff_audit_logs')
        .select('id, actor_id, actor_name, actor_role, action_type, target_table, target_id, summary, reason, before_state, after_state, created_at')
        .order('created_at', { ascending: false })
        .limit(300);
      if (seq !== staffLogSeq.current) return;
      if (rowError) {
        setLiveStaffError(rowError.message || 'Live staff audit log is unavailable for this role.');
        return;
      }
      const mapped = ((rows ?? []) as Array<Record<string, unknown>>).map((row) => {
        const when = Date.parse(String(row.created_at ?? ''));
        return {
          id: `live-${String(row.id ?? '')}`,
          actorId: String(row.actor_id ?? ''),
          actorName: String(row.actor_name ?? 'Staff'),
          actorRole: (String(row.actor_role ?? 'support') as StaffRole),
          actionType: String(row.action_type ?? 'staff.action'),
          targetTable: String(row.target_table ?? '—'),
          targetId: String(row.target_id ?? '—'),
          summary: String(row.summary ?? ''),
          reason: String(row.reason ?? ''),
          beforeState: row.before_state,
          afterState: row.after_state,
          createdAt: Number.isFinite(when) ? when : Date.now(),
        } satisfies AuditLogEntry;
      });
      setLiveStaffLogs(mapped);
      setLiveStaffError(null);
    })();
  }, [liveSignedIn, refreshTick]);

  const loadLogs = useCallback(async () => {
    if (!liveSignedIn) {
      setLogs([]);
      setLogsError(null);
      setLogsLoading(false);
      return;
    }
    const seq = ++requestSeq.current;
    setLogsLoading(true);
    setLogsError(null);
    try {
      const queryParams: ComplianceLogQuery = {
        filter,
        q: debouncedQuery,
        userId: userFilter || undefined,
        limit: 1000,
      };
      const result = await fetchComplianceLogs(queryParams);
      if (seq !== requestSeq.current) return;
      setLogs(result.logs);
    } catch (error) {
      if (seq !== requestSeq.current) return;
      setLogs([]);
      setLogsError(error instanceof Error && error.message ? error.message : 'Compliance audit log is unavailable right now.');
    } finally {
      if (seq === requestSeq.current) setLogsLoading(false);
    }
  }, [liveSignedIn, filter, debouncedQuery, userFilter]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs, refreshTick]);

  const applyUserFilter = (userId: string) => {
    setUserFilter(userId);
    setProfileLog(null);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('tab', 'audit');
        if (userId) next.set('user', userId);
        else next.delete('user');
        return next;
      },
      { replace: true },
    );
    if (userId) toast('Audit Log filtered to this player.', 'info');
  };

  const clearUserFilter = () => {
    setUserFilter('');
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('tab', 'audit');
        next.delete('user');
        return next;
      },
      { replace: true },
    );
  };

  const handleExportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const result = await fetchComplianceLogs({
        filter,
        q: debouncedQuery,
        userId: userFilter || undefined,
        limit: 2000,
      });
      if (result.logs.length === 0) {
        toast('There are no compliance actions to export for these filters.', 'info');
        return;
      }
      const csv = buildComplianceCsv(result.logs);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `vanta-compliance-audit-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast(`Exported ${result.logs.length} compliance action${result.logs.length === 1 ? '' : 's'} to CSV.`, 'success');
    } catch (error) {
      toast(error instanceof Error && error.message ? error.message : 'Could not export the compliance CSV.', 'error');
    } finally {
      setExporting(false);
    }
  };

  /* ---------------- Existing staff action history ---------------- */
  const [staffQuery, setStaffQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState<'all' | StaffRole>('all');
  const [tableFilter, setTableFilter] = useState('all');

  const allStaffLogs = useMemo(() => [...liveStaffLogs, ...db.auditLogs], [liveStaffLogs, db.auditLogs]);

  const tables = useMemo(
    () => Array.from(new Set(allStaffLogs.map((entry) => entry.targetTable))).sort(),
    [allStaffLogs],
  );

  const entries = useMemo(() => {
    const q = staffQuery.trim().toLowerCase();
    return [...allStaffLogs]
      .sort((a, b) => b.createdAt - a.createdAt)
      .filter((entry) => roleFilter === 'all' || entry.actorRole === roleFilter)
      .filter((entry) => tableFilter === 'all' || entry.targetTable === tableFilter)
      .filter((entry) => {
        if (!q) return true;
        return [
          entry.summary,
          entry.reason,
          entry.actionType,
          entry.actorName,
          entry.targetId,
          entry.targetTable,
        ]
          .join(' ')
          .toLowerCase()
          .includes(q);
      });
  }, [allStaffLogs, staffQuery, roleFilter, tableFilter]);

  const latest = allStaffLogs.reduce((max, entry) => Math.max(max, entry.createdAt), 0);
  const profileRecent = useMemo(
    () => logs.filter((item) => item.user_id && item.user_id === profileLog?.user_id),
    [logs, profileLog],
  );

  return (
    <div className="adm-audit">
      <div className="glass-panel adm-policy-banner">
        <Lock size={18} />
        <div>
          <span className="eyebrow">APPEND-ONLY COMPLIANCE AUDIT // ZERO PII STORAGE</span>
          <strong>
            Every geo consent check, deposit approval, paid H2H / tournament entry, withdrawal approval and
            geo-denied block is recorded in compliance_action_logs with state mode snapshots — never raw GPS
            coordinates or IP addresses.
          </strong>
          <em>
            Logs are insert-only for backend functions and service role, readable only by Owner / Manager / HR
            staff, and UPDATE / DELETE are blocked by a trigger.
          </em>
        </div>
        <StatusPill tone="emerald">
          <ShieldCheck size={12} /> TAMPER-PROOF
        </StatusPill>
      </div>

      <Panel
        eyebrow="COMPLIANCE MASTER FEED // GEO & FINANCIAL APPROVALS"
        title="Compliance approval log"
        subtitle="Unified chronological feed from compliance_action_logs. Filter by action group, search by Username, User ID, 2-letter State or Receipt ID, and export CSV for payment processor or regulatory audits."
        actions={
          <div className="adm-comp-toolbar">
            <label className="adm-search">
              <Search size={15} />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search username, user ID, state, receipt ID…"
                aria-label="Search compliance audit log"
              />
            </label>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setRefreshTick((n) => n + 1)}
              disabled={!liveSignedIn || logsLoading}
              title="Refresh compliance log"
            >
              <RefreshCw size={14} /> {logsLoading ? 'Loading…' : 'Refresh'}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                void handleExportCsv();
              }}
              disabled={!liveSignedIn || exporting}
            >
              <Download size={14} /> {exporting ? 'Exporting…' : 'Export CSV'}
            </button>
          </div>
        }
      >
        <div className="adm-comp-pills" role="group" aria-label="Filter compliance actions">
          {COMPLIANCE_FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`adm-comp-pill ${filter === item.id ? 'active' : ''}`}
              aria-pressed={filter === item.id}
              onClick={() => setFilter(item.id)}
            >
              {item.id === 'all' ? <Filter size={12} /> : null}
              {item.label}
            </button>
          ))}
        </div>

        {userFilter && (
          <div className="adm-comp-userchip">
            <UserRound size={13} />
            <span>
              Filtered to user_id <code>{userFilter}</code>
            </span>
            <button type="button" onClick={clearUserFilter} aria-label="Clear player filter">
              <X size={13} /> Clear
            </button>
          </div>
        )}

        {!liveSignedIn && (
          <div className="adm-comp-state">
            <Lock size={16} />
            <span>
              Sign in with an Owner, Manager or HR staff account to load the live compliance_action_logs feed.
            </span>
          </div>
        )}

        {liveSignedIn && logsError && (
          <div className="adm-comp-state is-error" role="alert">
            <ShieldAlert size={16} />
            <span>{logsError}</span>
          </div>
        )}

        {liveSignedIn && !logsError && (
          <div className="adm-comp-feed" aria-live="polite">
            {logsLoading && logs.length === 0 ? (
              <div className="adm-comp-state">
                <RefreshCw size={15} /> Loading compliance audit log…
              </div>
            ) : logs.length === 0 ? (
              <EmptyState
                icon={FileSearch}
                title="No compliance actions match these filters."
                hint="Try clearing the search or selecting the All pill."
              />
            ) : (
              <>
                <div className="adm-comp-count">
                  <StatusPill tone="cyan">{logs.length} EVENTS</StatusPill>
                  <span>Newest first · no raw coordinates or IP addresses stored</span>
                </div>
                <div className="adm-comp-table-wrap">
                  <table className="sc-table adm-comp-table">
                    <thead>
                      <tr>
                        <th scope="col">When</th>
                        <th scope="col">Player</th>
                        <th scope="col">Action</th>
                        <th scope="col">State</th>
                        <th scope="col">State mode snapshot</th>
                        <th scope="col">Reference / Receipt</th>
                        <th scope="col">Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {logs.map((row) => {
                        const meta = COMPLIANCE_ACTION_META[row.action_type] ?? {
                          label: row.action_type,
                          tone: 'neutral' as AdmTone,
                        };
                        const snap = row.state_mode_snapshot ?? {};
                        const when = Date.parse(row.created_at);
                        return (
                          <tr key={row.log_id} className={row.status === 'BLOCKED' || row.action_type === 'ACTION_BLOCKED_GEO' ? 'is-blocked' : ''}>
                            <td>
                              <code className="sc-log-time">{formatDateTime(when)}</code>
                              <em className="adm-comp-sub">{Number.isFinite(when) ? relativeTime(when) : ''}</em>
                            </td>
                            <td>
                              <button
                                type="button"
                                className="adm-comp-user"
                                onClick={() => setProfileLog(row)}
                                title="Open player profile"
                              >
                                <UserRound size={13} /> @{row.username}
                              </button>
                              <em className="adm-comp-sub adm-comp-uid">{shortId(row.user_id)}</em>
                            </td>
                            <td>
                              <span className={`badge badge-${meta.tone}`}>{meta.label}</span>
                              <em className="adm-comp-sub">{row.action_type}</em>
                            </td>
                            <td>
                              <strong>{row.detected_state ?? row.verified_state ?? '—'}</strong>
                              <em className="adm-comp-sub">
                                {row.status}
                                {row.vpn_detected ? ' · VPN' : ''}
                                {row.block_reason ? ` · ${row.block_reason}` : ''} · {row.consent_version}
                              </em>
                            </td>
                            <td>
                              <div className="adm-comp-chips">
                                <span className={`adm-comp-chip ${snap.site_access ? 'on' : 'off'}`}>
                                  Site {snap.site_access ? 'ON' : 'OFF'}
                                </span>
                                <span className={`adm-comp-chip ${snap.paid_h2h_matches ? 'on' : 'off'}`}>
                                  H2H {snap.paid_h2h_matches ? 'ON' : 'OFF'}
                                </span>
                                <span className={`adm-comp-chip ${snap.dynamic_pot_paid_tournaments ? 'on' : 'off'}`}>
                                  Dyn {snap.dynamic_pot_paid_tournaments ? 'ON' : 'OFF'}
                                </span>
                                <span className={`adm-comp-chip ${snap.guaranteed_fixed_prize_tournaments ? 'on' : 'off'}`}>
                                  Gtd {snap.guaranteed_fixed_prize_tournaments ? 'ON' : 'OFF'}
                                </span>
                                <span className={`adm-comp-chip ${snap.free_tournaments ? 'on' : 'off'}`}>
                                  Free {snap.free_tournaments ? 'ON' : 'OFF'}
                                </span>
                              </div>
                            </td>
                            <td>
                              {row.reference_id && (
                                <em className="adm-comp-sub">
                                  ref <code>{shortId(row.reference_id)}</code>
                                </em>
                              )}
                              {row.geo_receipt_id ? (
                                <code className="adm-comp-receipt" title={row.geo_receipt_id}>
                                  {row.geo_receipt_id}
                                </code>
                              ) : (
                                <em className="adm-comp-sub">no receipt</em>
                              )}
                            </td>
                            <td>
                              <strong>{moneyCents(row.amount_cents)}</strong>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        )}
      </Panel>

      <Panel
        eyebrow="AUDIT TRAIL // STAFF ACTIONS"
        title="Staff action history"
        subtitle="Filter by actor role, target table or free text. Includes live staff_audit_logs rows (AI verdicts, false-report strikes, anti-cheat signal reviews and AI Game Mapper OCR template saves/edits) plus local session history. Expand any entry to inspect the exact JSON state before and after."
        actions={
          <div className="adm-audit-filters">
            <label className="adm-search">
              <Search size={15} />
              <input
                type="search"
                value={staffQuery}
                onChange={(event) => setStaffQuery(event.target.value)}
                placeholder="Search action, actor, target, reason…"
                aria-label="Search staff audit log"
              />
            </label>
            <select
              className="field-input adm-inline-select"
              value={roleFilter}
              onChange={(event) => setRoleFilter(event.target.value as 'all' | StaffRole)}
              aria-label="Filter audit log by actor role"
            >
              <option value="all">All roles</option>
              {DEMO_ROLES.filter((role) => role !== 'player').map((role) => (
                <option key={role} value={role}>
                  {ROLE_META[role].short}
                </option>
              ))}
            </select>
            <select
              className="field-input adm-inline-select"
              value={tableFilter}
              onChange={(event) => setTableFilter(event.target.value)}
              aria-label="Filter audit log by target table"
            >
              <option value="all">All tables</option>
              {tables.map((table) => (
                <option key={table} value={table}>
                  {table}
                </option>
              ))}
            </select>
          </div>
        }
      >
        {liveStaffError && (
          <div className="adm-comp-state" role="status">
            <ShieldAlert size={15} />
            <span>Live staff_audit_logs feed: {liveStaffError}</span>
          </div>
        )}
        {entries.length === 0 && allStaffLogs.length === 0 ? (
          <EmptyState
            icon={FileSearch}
            title="No admin actions yet."
            hint="Every staff action will appear here."
          />
        ) : (
          <div className="adm-audit-list">
            {entries.length === 0 ? (
              <EmptyState
                icon={FileSearch}
                title="No entries match these filters."
                hint="Try clearing the search or selecting All roles / All tables."
              />
            ) : (
              entries.map((entry: AuditLogEntry) => (
                <article key={entry.id} className="adm-audit-row">
                  <div className="adm-audit-head">
                    <span className={`badge badge-${ACTION_TONE(entry.actionType)}`}>{entry.actionType}</span>
                    <span className="adm-audit-actor">
                      <strong>{entry.actorName}</strong>
                      <StatusPill
                        tone={
                          entry.actorRole === 'owner'
                            ? 'crimson'
                            : entry.actorRole === 'manager'
                              ? 'emerald'
                              : entry.actorRole === 'hr'
                                ? 'violet'
                                : 'amber'
                        }
                      >
                        {ROLE_META[entry.actorRole]?.short ?? entry.actorRole}
                      </StatusPill>
                    </span>
                    <span className="adm-audit-target">
                      {entry.targetTable} <code>#{entry.targetId}</code>
                    </span>
                    <time className="adm-audit-time" dateTime={new Date(entry.createdAt).toISOString()}>
                      {formatDateTime(entry.createdAt)} · {relativeTime(entry.createdAt)}
                    </time>
                  </div>
                  <p className="adm-audit-summary">{entry.summary}</p>
                  <p className="adm-audit-reason">
                    <span>WHY</span> {entry.reason}
                  </p>
                  <details className="adm-audit-json">
                    <summary>Before / after state (JSON)</summary>
                    <div className="adm-audit-json-grid">
                      <div>
                        <span>BEFORE_STATE</span>
                        <pre>{pretty(entry.beforeState)}</pre>
                      </div>
                      <div>
                        <span>AFTER_STATE</span>
                        <pre>{pretty(entry.afterState)}</pre>
                      </div>
                    </div>
                  </details>
                  <span className="adm-audit-id">
                    entry {entry.id} · actor_id {entry.actorId}
                  </span>
                </article>
              ))
            )}
          </div>
        )}
      </Panel>

      <PlayerProfileDrawer
        log={profileLog}
        recentLogs={profileRecent.length > 0 ? profileRecent : logs}
        onClose={() => setProfileLog(null)}
        onViewLog={(userId) => applyUserFilter(userId)}
      />
    </div>
  );
}
