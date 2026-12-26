import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Globe2,
  History,
  Lock,
  MapPin,
  RotateCcw,
  Save,
  Search,
  ShieldAlert,
  ShieldCheck,
  WifiOff,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { fetchStateAccessPermissions, saveStateComplianceRemote } from '../lib/backend';
import { refreshLivePermissions, type LiveStateRow } from '../lib/liveGeo';
import type { StateComplianceSettings, StateModeKey, StateModePermission } from '../types';
import {
  STATE_MODE_KEYS,
  STATE_MODE_META,
  defaultStateCompliance,
  diffStateCompliance,
  paidModesFor,
  setStateAccess,
  stateSiteBlocked,
  stateStatusFor,
} from '../lib/stateCompliance';
import { geoSimulationLabel } from '../lib/geolocation';
import { formatDateTime, relativeTime } from '../lib/format';
import { Panel, ReasonDialog, StatusPill } from './AdminUi';

type StatusFilter = 'all' | 'open' | 'restricted' | 'custom' | 'changed';

const ACTION_LABELS: Record<string, string> = {
  login: 'Login check',
  deposit: 'Deposit',
  create_h2h: 'Create paid H2H',
  accept_h2h: 'Accept paid H2H',
  enter_tournament: 'Enter paid tournament',
  free_tournament: 'Free tournament',
  gps_verification: 'Device GPS verify',
  demo_simulation: 'Demo state / VPN',
};

const REASON_LABELS: Record<string, string> = {
  vpn: 'VPN / proxy detected',
  state: 'State mode / site access locked',
  unverified: 'Unverified location',
  gps_mismatch: 'GPS / IP mismatch',
};

const MODE_HINTS: Record<StateModeKey, string> = {
  paidH2H: 'Quick Match, challenges & custom H2H',
  dynamicPaidTournaments: '% of entry fees, grows with entrants',
  guaranteedPaidTournaments: 'Free entry ($0) · fixed cash prize funded by the platform',
  freeTournaments: 'Free ($0) tournaments · OFF = full site block',
};

function cloneCompliance(src: StateComplianceSettings): StateComplianceSettings {
  return { ...src, states: src.states.map((row) => ({ ...row })) };
}

/** Map the live public.state_access_mode_permissions view rows into the panel grid shape. */
function mapLiveRows(rows: LiveStateRow[]): StateComplianceSettings {
  const states: StateModePermission[] = rows.map((row) => ({
    code: row.state_code,
    name: row.state_name,
    siteAccess: row.site_access === true,
    paidH2H: row.paid_h2h_matches === true,
    dynamicPaidTournaments: row.dynamic_pot_paid_tournaments === true,
    guaranteedPaidTournaments: row.guaranteed_fixed_prize_tournaments === true,
    freeTournaments: row.free_tournaments === true,
  }));
  const times = rows
    .map((row) => (row.updated_at ? Date.parse(row.updated_at) : Number.NaN))
    .filter((value) => Number.isFinite(value));
  return {
    states,
    updatedAt: times.length > 0 ? Math.max(...times) : null,
    updatedBy: 'live database',
  };
}

/**
 * Owner Settings → State Permissions: searchable 50-state (+ D.C.) table.
 * - One-click Site Access switch per state: ON enables all four modes, OFF puts the
 *   whole site behind the Region Restricted block for that state (saves immediately).
 * - Four independent mode toggles per state for custom configurations (batch save
 *   with an audited reason via the unsaved diff bar).
 */
export function StateCompliancePanel() {
  const { db, saveStateCompliance, toast } = useApp();
  const backend = useBackend();
  const [liveBaseline, setLiveBaseline] = useState<StateComplianceSettings | null>(null);
  const baseline = liveBaseline ?? db.stateCompliance;
  const [draft, setDraft] = useState<StateComplianceSettings>(() =>
    cloneCompliance(db.stateCompliance),
  );
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [siteBusy, setSiteBusy] = useState(false);
  const [showAllLogs, setShowAllLogs] = useState(false);

  // Signed in with a staff session: load the live 51-row database grid as the baseline.
  useEffect(() => {
    if (!backend.ready || !backend.signedIn) {
      setLiveBaseline(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const rows = await fetchStateAccessPermissions();
      if (cancelled || !rows || rows.length === 0) return;
      setLiveBaseline(mapLiveRows(rows));
    })();
    return () => {
      cancelled = true;
    };
  }, [backend.ready, backend.signedIn]);

  // Resync the draft when the baseline permissions change (save, reset, live reload).
  useEffect(() => {
    setDraft(cloneCompliance(baseline));
  }, [baseline]);

  const summaries = useMemo(
    () => diffStateCompliance(baseline, draft),
    [baseline, draft],
  );
  const changedCodes = useMemo(
    () => new Set(summaries.map((item) => item.code)),
    [summaries],
  );
  const dirty = summaries.length > 0;

  const counts = useMemo(() => {
    let open = 0;
    let blocked = 0;
    let custom = 0;
    for (const row of draft.states) {
      const kind = stateStatusFor(row).kind;
      if (stateSiteBlocked(row)) blocked += 1;
      else if (kind === 'open') open += 1;
      else custom += 1;
    }
    return { open, blocked, custom, enabled: draft.states.length - blocked, changed: summaries.length };
  }, [draft.states, summaries.length]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return draft.states.filter((row) => {
      const status = stateStatusFor(row);
      const isChanged = changedCodes.has(row.code);
      if (filter === 'changed' && !isChanged) return false;
      if (filter === 'open' && status.kind !== 'open') return false;
      if (filter === 'restricted' && !stateSiteBlocked(row)) return false;
      if (filter === 'custom' && (status.kind !== 'custom' || stateSiteBlocked(row))) return false;
      if (!q) return true;
      const haystack = `${row.name} ${row.code} ${
        row.code === 'DC' ? 'dc d.c. d.c washington dc district of columbia' : ''
      }`.toLowerCase();
      return haystack.includes(q);
    });
  }, [draft.states, query, filter, changedCodes]);

  const toggle = (code: string, key: StateModeKey) => {
    setDraft((prev) => ({
      ...prev,
      states: prev.states.map((row) => {
        if (row.code !== code) return row;
        const nextValue = !row[key];
        return { ...row, [key]: nextValue, siteAccess: nextValue ? true : row.siteAccess };
      }),
    }));
  };

  /**
   * One-click Site Access: flips a state between fully enabled (all four modes ON)
   * and Region Restricted (all four modes OFF). Saved immediately with an audit log.
   */
  /**
   * Persist a grid change. Signed-in staff write straight to the live Supabase
   * state_mode_permissions row (via admin-state-compliance); the demo store is
   * updated in parallel so signed-out sandbox previews keep working.
   */
  const persist = async (next: StateComplianceSettings, reason: string): Promise<string | null> => {
    const liveStaff = backend.ready && backend.signedIn;
    if (liveStaff) {
      try {
        await saveStateComplianceRemote(next.states, reason);
      } catch (err) {
        return err instanceof Error && err.message ? err.message : 'Could not save live state permissions.';
      }
      await refreshLivePermissions();
      const rows = await fetchStateAccessPermissions();
      if (rows && rows.length > 0) {
        const mapped = mapLiveRows(rows);
        setLiveBaseline(mapped);
        setDraft(cloneCompliance(mapped));
      }
      saveStateCompliance(next, reason);
      return null;
    }
    const result = saveStateCompliance(next, reason);
    if (!result.ok) return result.error ?? 'Could not save state permissions.';
    return null;
  };

  const toggleSiteAccess = async (row: StateModePermission) => {
    if (dirty || siteBusy) {
      toast(
        'Save or discard your unsaved mode changes first, then use the one-click Site Access switch.',
        'warn',
      );
      return;
    }
    const liveRow = baseline.states.find((item) => item.code === row.code) ?? row;
    const enable = stateSiteBlocked(liveRow);
    const next: StateComplianceSettings = {
      ...baseline,
      states: baseline.states.map((item) =>
        item.code === row.code ? setStateAccess(item, enable) : item,
      ),
    };
    setSiteBusy(true);
    const failure = await persist(
      next,
      `One-click Site Access ${enable ? 'ON' : 'OFF'} for ${row.name} (${row.code}) in State Permissions.`,
    );
    setSiteBusy(false);
    if (failure) {
      toast(failure, 'error');
      return;
    }
    toast(
      enable
        ? `${row.name} is now ON — the Region Restricted block is lifted and all modes are enabled.`
        : `${row.name} is now OFF — visitors in ${row.name} see the full-screen Region Restricted block.`,
      enable ? 'success' : 'warn',
    );
  };

  const filterButtons: Array<{ id: StatusFilter; label: string; count: number }> = [
    { id: 'all', label: 'All', count: draft.states.length },
    { id: 'open', label: 'Open', count: counts.open },
    { id: 'restricted', label: 'Blocked', count: counts.blocked },
    { id: 'custom', label: 'Custom', count: counts.custom },
    { id: 'changed', label: 'Unsaved', count: counts.changed },
  ];

  const logs = db.geolocation.logs;
  const visibleLogs = showAllLogs ? logs : logs.slice(0, 12);
  const vpnCount = logs.filter((log) => log.vpnFlag).length;
  const blockedCount = logs.filter((log) => !log.allowed).length;

  return (
    <div className="adm-settings-panel sc-panel">
      <Panel
        eyebrow="OWNER SETTINGS // STATE PERMISSIONS // 50 STATES + D.C."
        title="State access & mode permissions"
        subtitle="Flip any state ON with one click when legally cleared: the Site Access switch enables all four modes (paid H2H, dynamic paid tournaments, guaranteed paid tournaments, free tournaments). Flipping it OFF hard-blocks the entire website in that state behind the Region Restricted notice (registration, lobbies, deposits, free and paid events). Ships with the 14 restricted states OFF and the other 36 states + D.C. (including Alabama) ON. The four mode switches stay available for custom configurations."
        actions={
          <StatusPill tone="emerald">
            <ShieldCheck size={12} /> OWNER ONLY
          </StatusPill>
        }
      >
        <div className="sc-summary">
          <div className="sc-summary-card">
            <span>JURISDICTIONS</span>
            <strong>{draft.states.length}</strong>
            <em>50 states + Washington D.C.</em>
          </div>
          <div className="sc-summary-card open">
            <span>ENABLED · SITE ACCESS ON</span>
            <strong>{counts.enabled}</strong>
            <em>Open + custom states reachable</em>
          </div>
          <div className="sc-summary-card restricted">
            <span>REGION RESTRICTED · FULL BLOCK</span>
            <strong>{counts.blocked}</strong>
            <em>All modes OFF · entire site blocked</em>
          </div>
          <div className="sc-summary-card custom">
            <span>CUSTOM MIX</span>
            <strong>{counts.custom}</strong>
            <em>Some modes enabled manually</em>
          </div>
        </div>

        <div className="sc-legend">
          <span>
            <ShieldAlert size={13} /> Default Region Restricted states (Site Access OFF — entire
            website blocked):{' '}
            <strong>AZ, AR, CT, DE, FL, HI, IN, LA, MD, MS, MT, SC, SD, TN</strong>. The other 36
            states + D.C., including Alabama, ship ON. The one-click Site Access switch saves
            immediately to the audit log.
          </span>
        </div>

        <div className="sc-toolbar">
          <div className="sc-search">
            <Search size={15} />
            <input
              type="search"
              className="field-input"
              placeholder="Search state name or code (e.g. Florida, FL, D.C., Alabama)…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="Search states"
            />
            {query && (
              <button
                type="button"
                className="sc-search-clear"
                onClick={() => setQuery('')}
                aria-label="Clear state search"
              >
                <X size={13} />
              </button>
            )}
          </div>
          <div className="sc-filters" role="group" aria-label="Filter states by status">
            {filterButtons.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`sc-filter ${filter === item.id ? 'active' : ''}`}
                onClick={() => setFilter(item.id)}
                aria-pressed={filter === item.id}
              >
                {item.label} <em>{item.count}</em>
              </button>
            ))}
          </div>
        </div>

        <div className="sc-table-wrap">
          <table className="sc-table sc-table-site">
            <thead>
              <tr>
                <th scope="col">State</th>
                <th scope="col" className="col-site-access">
                  <span>Site Access</span>
                  <em>One-click ON / OFF · saves live</em>
                </th>
                <th scope="col">Status</th>
                {STATE_MODE_KEYS.map((key) => (
                  <th key={key} scope="col" className={key === 'guaranteedPaidTournaments' ? 'col-guaranteed' : ''}>
                    <span>{STATE_MODE_META[key].label}</span>
                    <em>{MODE_HINTS[key]}</em>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const status = stateStatusFor(row);
                const changed = changedCodes.has(row.code);
                const siteBlocked = stateSiteBlocked(row);
                const siteOn = !siteBlocked;
                return (
                  <tr
                    key={row.code}
                    className={`${changed ? 'is-changed' : ''} ${siteBlocked ? 'is-blocked' : ''}`}
                  >
                    <th scope="row">
                      <div className="sc-state-cell">
                        <span className="sc-state-dot" aria-hidden="true" />
                        <strong>{row.name}</strong>
                        <code>{row.code}</code>
                        {changed && <span className="sc-changed-tag">UNSAVED</span>}
                      </div>
                    </th>
                    <td className="col-site-access">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={siteOn}
                        aria-label={`${row.name}: Site Access ${siteOn ? 'ON' : 'OFF'} — one click saves immediately`}
                        className={`sc-switch sc-switch-site ${siteOn ? 'on' : 'off'}`}
                        onClick={() => {
                          void toggleSiteAccess(row);
                        }}
                        disabled={dirty || siteBusy}
                        title={
                          dirty
                            ? 'Save or discard your unsaved mode changes before using the one-click Site Access switch.'
                            : siteOn
                              ? `Turn ${row.name} OFF — blocks the entire site behind Region Restricted`
                              : `Turn ${row.name} ON — enables all four modes with one click`
                        }
                      >
                        <span className="sc-switch-track">
                          <span className="sc-switch-thumb" />
                        </span>
                        <span className="sc-switch-label">{siteOn ? 'ON' : 'OFF'}</span>
                      </button>
                    </td>
                    <td>
                      <span className={`sc-status ${status.kind}`}>{status.label}</span>
                    </td>
                    {STATE_MODE_KEYS.map((key) => {
                      const on = row[key];
                      return (
                        <td key={key} className={key === 'guaranteedPaidTournaments' ? 'col-guaranteed' : ''}>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={on}
                            aria-label={`${row.name}: ${STATE_MODE_META[key].label} ${on ? 'ON' : 'OFF'}`}
                            className={`sc-switch ${on ? 'on' : 'off'} ${key === 'guaranteedPaidTournaments' ? 'guaranteed' : ''}`}
                            onClick={() => toggle(row.code, key)}
                            title={`${STATE_MODE_META[key].label} — ${STATE_MODE_META[key].description}`}
                          >
                            <span className="sc-switch-track">
                              <span className="sc-switch-thumb" />
                            </span>
                            <span className="sc-switch-label">{on ? 'ON' : 'OFF'}</span>
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {rows.length === 0 && (
            <div className="sc-empty">
              No states match {query.trim() ? `“${query.trim()}”` : 'this filter'}.{' '}
              <button
                type="button"
                className="sc-empty-reset"
                onClick={() => {
                  setQuery('');
                  setFilter('all');
                }}
              >
                Reset search &amp; filters
              </button>
            </div>
          )}
        </div>
      </Panel>

      <div className={`glass-panel adm-fee-save sc-save ${dirty ? 'is-dirty' : ''}`}>
        <div>
          <span className="eyebrow">
            UNSAVED MODE CHANGES // {summaries.length} STATE{summaries.length === 1 ? '' : 'S'}
          </span>
          <strong>
            {dirty
              ? `${summaries
                  .slice(0, 3)
                  .map(
                    (item) =>
                      `${item.code}: ${item.changes
                        .map(
                          (change) =>
                            `${change.key === 'siteAccess' ? 'Site Access' : STATE_MODE_META[change.key].short} ${change.from ? 'ON' : 'OFF'} → ${change.to ? 'ON' : 'OFF'}`,
                        )
                        .join(', ')}`,
                  )
                  .join(' · ')}${summaries.length > 3 ? ` · +${summaries.length - 3} more` : ''}`
              : 'State permissions match the live platform.'}
          </strong>
          <em>
            {baseline.updatedAt
              ? `Last saved ${relativeTime(baseline.updatedAt)} by ${baseline.updatedBy}`
              : 'Using pre-configured defaults: 14 Region Restricted states OFF · 36 states + D.C. ON'}
          </em>
        </div>
        <div className="adm-fee-save-actions">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => setDraft(cloneCompliance(baseline))}
            disabled={!dirty}
          >
            <RotateCcw size={15} /> Discard
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => setDraft(defaultStateCompliance())}
          >
            <RotateCcw size={15} /> Load defaults
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setDialogOpen(true)}
            disabled={!dirty}
          >
            <Save size={15} /> Save Mode Changes
          </button>
        </div>
      </div>

      {dirty && (
        <p className="adm-hint adm-fee-warning">
          <AlertTriangle size={13} /> Unsaved custom mode changes: review the diff above, then save
          with an audit reason to apply them live. The one-click Site Access switch unlocks after you
          save or discard.
        </p>
      )}

      <Panel
        eyebrow="GEOLOCATION & ANTI-VPN AUDIT LOG"
        title="Every access check, logged."
        subtitle="Every login, demo simulation and access check (Deposit, Create / Accept Paid H2H, Enter Paid Tournament, Free Tournament) writes user_id, detected_state, vpn_flag, allowed and timestamp to geolocation_logs. Restricted states and VPN / proxy connections are hard-blocked site-wide by the Region Restricted gate."
        actions={
          <div className="sc-log-pills">
            <StatusPill tone="cyan">
              <History size={11} /> {logs.length} LOGGED
            </StatusPill>
            <StatusPill tone={vpnCount > 0 ? 'crimson' : 'emerald'}>
              <WifiOff size={11} /> {vpnCount} VPN
            </StatusPill>
            <StatusPill tone={blockedCount > 0 ? 'amber' : 'emerald'}>
              <Lock size={11} /> {blockedCount} BLOCKED
            </StatusPill>
          </div>
        }
      >
        <div className="sc-log-current">
          <span className={`sc-log-sim ${db.geolocation.simulation === 'VPN' ? 'vpn' : ''}`}>
            <Globe2 size={13} /> SANDBOX IP CHECK: {geoSimulationLabel(db.geolocation.simulation).toUpperCase()}
          </span>
          {db.geolocation.current ? (
            <span className="sc-log-now">
              Latest check: <strong>{db.geolocation.current.stateName ?? 'Unknown state'}</strong> ·{' '}
              {db.geolocation.current.vpnFlag ? (
                <em className="vpn">VPN / proxy detected</em>
              ) : (
                <em className="clean">Residential IP · no VPN</em>
              )}{' '}
              · {formatDateTime(db.geolocation.current.checkedAt)}
            </span>
          ) : (
            <span className="sc-log-now">No check has run yet in this browser.</span>
          )}
        </div>

        <div className="sc-table-wrap">
          <table className="sc-table sc-log-table">
            <thead>
              <tr>
                <th scope="col">Timestamp</th>
                <th scope="col">User</th>
                <th scope="col">Action</th>
                <th scope="col">Detected state</th>
                <th scope="col">VPN / proxy</th>
                <th scope="col">Allowed</th>
                <th scope="col">Reason</th>
              </tr>
            </thead>
            <tbody>
              {visibleLogs.map((log) => (
                <tr key={log.id}>
                  <td>
                    <code className="sc-log-time">{formatDateTime(log.timestamp)}</code>
                  </td>
                  <td>
                    <strong>{log.username ?? 'player'}</strong>
                    <em className="sc-log-uid">{log.userId}</em>
                  </td>
                  <td>
                    <span className="sc-action">{ACTION_LABELS[log.action] ?? log.action}</span>
                    {log.poolMode && (
                      <em className="sc-log-uid">
                        {log.poolMode === 'guaranteed' ? 'Guaranteed fixed pool' : 'Dynamic paid pool'}
                      </em>
                    )}
                  </td>
                  <td>
                    {log.detectedState ? (
                      <>
                        {db.stateCompliance.states.find((row) => row.code === log.detectedState)?.name ??
                          log.detectedState}{' '}
                        <code>({log.detectedState})</code>
                      </>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td>
                    {log.vpnFlag ? (
                      <span className="sc-pill vpn">
                        <WifiOff size={11} /> VPN / PROXY
                      </span>
                    ) : (
                      <span className="sc-pill clean">CLEAN</span>
                    )}
                  </td>
                  <td>
                    {log.allowed ? (
                      <span className="sc-pill ok">
                        <Check size={11} /> ALLOWED
                      </span>
                    ) : (
                      <span className="sc-pill block">
                        <Lock size={11} /> BLOCKED
                      </span>
                    )}
                  </td>
                  <td>{log.reason ? REASON_LABELS[log.reason] ?? log.reason : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {logs.length === 0 && (
            <div className="sc-empty">
              <MapPin size={15} /> No geolocation checks logged yet. Complete onboarding, trigger an
              access check, or use the Demo View Switcher&apos;s “Simulate State / VPN” dropdown.
            </div>
          )}
        </div>
        {logs.length > 12 && (
          <button
            type="button"
            className="btn btn-ghost btn-sm sc-log-more"
            onClick={() => setShowAllLogs((prev) => !prev)}
          >
            {showAllLogs ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            {showAllLogs ? 'Show latest 12 checks' : `Show all ${logs.length} checks`}
          </button>
        )}
      </Panel>

      <ReasonDialog
        open={dialogOpen}
        title="Save per-state mode permissions"
        description={
          dirty
            ? `This updates ${summaries.length} state${summaries.length === 1 ? '' : 's'} live across onboarding, the Region Restricted site block, Quick Match, H2H challenges, tournaments, deposits, Treasury and the backend API guards. The full diff is written to the staff audit log.`
            : ''
        }
        confirmLabel="Save & enforce live"
        placeholder="e.g. Enable paid play in Florida after legal sign-off."
        onConfirm={async (reason) => {
          const failure = await persist(draft, reason);
          if (failure) return failure;
          toast(
            `State permissions saved for ${summaries.length} state${summaries.length === 1 ? '' : 's'}.`,
            'success',
          );
          return null;
        }}
        onClose={() => setDialogOpen(false)}
      />
    </div>
  );
}
