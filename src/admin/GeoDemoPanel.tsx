import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  Check,
  Crosshair,
  Globe2,
  Lock,
  MapPin,
  ShieldCheck,
  WifiOff,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import {
  geoKindForActionType,
  getLastGeoDiagnostic,
  publishGeoDiagnostic,
  requestGeoVerification,
  subscribeGeoDiagnostic,
  type GeoActionType,
  type GeoDiagnosticRecord,
} from '../lib/liveGeo';
import {
  GEO_DEMO_SCENARIOS,
  GEO_DEMO_SCENARIO_META,
  geoDemoDiagnosticLabel,
  getGeoDemoConfig,
  isActiveGeoDemoStaff,
  setGeoDemoEnabled,
  setGeoDemoScenario,
  subscribeGeoDemo,
  type GeoDemoScenario,
} from '../lib/geoDemo';
import { Panel, StatusPill } from './AdminUi';

const ACTION_OPTIONS: Array<{ value: GeoActionType; label: string }> = [
  { value: 'deposit', label: 'Deposit' },
  { value: 'paid_h2h_match', label: 'Paid H2H Match (Create / Join)' },
  { value: 'paid_tournament', label: 'Paid Tournament Entry' },
  { value: 'withdrawal', label: 'Withdrawal' },
  { value: 'free_tournament', label: 'Free Tournament (verify free access)' },
];

function boolText(value: boolean | null | undefined): string {
  if (value === true) return 'PASS';
  if (value === false) return 'FAIL';
  return 'N/A';
}

export function GeoDemoPanel() {
  const { viewRole, toast } = useApp();
  const backend = useBackend();
  const config = useSyncExternalStore(subscribeGeoDemo, getGeoDemoConfig, getGeoDemoConfig);
  const enabled = config.enabled;
  const scenario = config.scenario;
  const [actionType, setActionType] = useState<GeoActionType>('deposit');
  const [poolMode, setPoolMode] = useState<'dynamic' | 'guaranteed'>('dynamic');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [diagnostic, setDiagnostic] = useState<GeoDiagnosticRecord | null>(() => getLastGeoDiagnostic());

  useEffect(() => subscribeGeoDiagnostic(() => setDiagnostic(getLastGeoDiagnostic())), []);

  const liveSignedIn = backend.ready && backend.signedIn;
  const liveProfileRole = String(backend.profile?.role ?? '');
  const liveStaffStatus = String(backend.profile?.staff_status ?? '');
  const liveIsDemoStaff = isActiveGeoDemoStaff(backend.profile);
  // Signed-out sandbox preview keeps the panel visible for design review.
  // Once signed in, only an active Owner/Manager profile may open the controls.
  const roleAllowed = liveSignedIn ? liveIsDemoStaff : viewRole === 'owner' || viewRole === 'manager';
  if (!roleAllowed) {
    return (
      <Panel eyebrow="GEO & ANTI-VPN DEMO MODE" title="Owner / Admin access required">
        <p className="adm-hint">
          Geo &amp; VPN Demo Mode is restricted to active Owner and Manager (Admin) staff accounts. Regular players
          always run live checks.
        </p>
      </Panel>
    );
  }

  const canRunLiveTests = liveSignedIn && liveIsDemoStaff;
  const result = diagnostic?.result ?? null;
  const logRow = result?.compliance_log ?? null;
  const modes = result?.modes ?? null;
  const liveSnapshot = (logRow?.state_mode_snapshot as Record<string, boolean> | undefined) ?? null;
  const statusApproved = result?.status === 'APPROVED' || result?.allowed === true;

  const toggleDemo = (next: boolean) => {
    if (liveSignedIn && !liveIsDemoStaff) return;
    setGeoDemoEnabled(next);
    if (next) {
      toast(
        `Geo & VPN Demo Mode ON. Real action screens now run: ${GEO_DEMO_SCENARIO_META[scenario].shortLabel}. Regular players stay on live checks.`,
        'info',
      );
    } else {
      toast(
        'Geo & VPN Demo Mode OFF. Every account (including Owner/Admin) now runs live consent + native GPS checks.',
        'success',
      );
    }
  };

  const changeScenario = (next: GeoDemoScenario) => {
    if (liveSignedIn && !liveIsDemoStaff) return;
    setGeoDemoScenario(next);
    toast(`Active demo scenario: ${GEO_DEMO_SCENARIO_META[next].shortLabel}.`, 'info');
  };

  const runLiveGps = async () => {
    setError(null);
    if (!canRunLiveTests) {
      setError('Sign in with an active Owner or Manager account to run live geo-check tests.');
      return;
    }
    setBusy('live_gps');
    try {
      // liveOnly bypasses any active Demo Mode scenario so the native browser
      // location pop-up is always exercised by this preset.
      const outcome = await requestGeoVerification({
        force: true,
        liveOnly: true,
        action: actionType,
        action_type: actionType,
        kind: geoKindForActionType(actionType),
        poolMode: actionType === 'paid_tournament' ? poolMode : 'dynamic',
      });
      if (outcome.declined) {
        setError('Location consent was declined. Free ($0) Tournaments remain available where permitted.');
        return;
      }
      publishGeoDiagnostic('live_gps', outcome);
      setDiagnostic(getLastGeoDiagnostic());
      toast(
        outcome.allowed
          ? `Live GPS check approved · ${outcome.detected_state ?? outcome.state ?? 'US'}`
          : `Live GPS check blocked · ${outcome.title ?? outcome.message ?? 'Location check failed'}`,
        outcome.allowed ? 'success' : 'warn',
      );
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Live GPS check failed.');
    } finally {
      setBusy(null);
    }
  };

  const runSimulated = async (next: GeoDemoScenario) => {
    setError(null);
    if (!enabled) return;
    if (!canRunLiveTests) {
      setError('Sign in with an active Owner or Manager account to run live geo-check tests.');
      return;
    }
    setBusy(next);
    try {
      // Selecting a preset makes it the active scenario for real action screens
      // too, then runs an immediate test with the selected action context.
      setGeoDemoScenario(next);
      const outcome = await requestGeoVerification({
        force: true,
        action: actionType,
        action_type: actionType,
        kind: geoKindForActionType(actionType),
        poolMode: actionType === 'paid_tournament' ? poolMode : 'dynamic',
      });
      if (outcome.declined) {
        setError('Location consent was declined. Free ($0) Tournaments remain available where permitted.');
        return;
      }
      setDiagnostic(getLastGeoDiagnostic());
      if (!outcome.allowed) {
        toast(
          `${GEO_DEMO_SCENARIO_META[next].shortLabel} blocked · ${outcome.title ?? outcome.message ?? 'Blocked'}`,
          'warn',
        );
      }
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Demo scenario failed.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="adm-settings-panel geo-demo-panel">
      <Panel
        eyebrow="OWNER / ADMIN STAFF CONSOLE // GEO & ANTI-VPN SANDBOX"
        title="Geo & VPN Demo Mode"
        subtitle="Test native browser GPS, state boundary matching, VPN/timezone blocking, low-accuracy rejection, and real Deposit / Paid H2H / Paid Tournament / Withdrawal screens. Regular players always use live checks; demo flags are rejected server-side for every non-Owner/Admin account."
        actions={
          <StatusPill tone={enabled ? 'emerald' : 'cyan'}>
            <ShieldCheck size={12} />{' '}
            {enabled ? `DEMO MODE ON · ${GEO_DEMO_SCENARIO_META[scenario].shortLabel.toUpperCase()}` : 'DEMO MODE OFF'}
          </StatusPill>
        }
      >
        <div className="glass-panel" style={{ padding: 16, marginBottom: 16 }}>
          <label
            className="geo-demo-toggle"
            style={{ display: 'flex', gap: 12, alignItems: 'flex-start', cursor: 'pointer' }}
          >
            <input
              type="checkbox"
              role="switch"
              aria-checked={enabled}
              aria-label="Enable Geo & VPN Demo Mode"
              checked={enabled}
              onChange={(event) => toggleDemo(event.target.checked)}
              style={{ marginTop: 3, width: 18, height: 18 }}
              data-testid="geo-demo-toggle"
            />
            <span>
              <strong style={{ display: 'block', fontSize: 16 }}>Enable Geo &amp; VPN Demo Mode</strong>
              <em style={{ display: 'block', fontStyle: 'normal', opacity: 0.78, marginTop: 4 }}>
                Restricted strictly to active Owner/Admin accounts. When ON, real Deposit, Paid H2H (create/join), Paid
                Tournament entry, and Withdrawal screens run with the active simulated scenario below using your
                signed-in Owner/Admin account — no native GPS pop-up. When OFF, simulated presets are disabled and every
                account (including staff) runs live consent + native GPS checks. Test coordinates still pass through
                the real point-in-polygon check and live State Access &amp; Mode Permissions table — never hardcoded
                state lists.
              </em>
            </span>
          </label>
        </div>

        <div className="glass-panel" style={{ padding: 16, marginBottom: 16 }}>
          <span className="eyebrow">ACTIVE SIMULATED SCENARIO FOR REAL ACTION SCREENS</span>
          <p className="adm-hint" style={{ marginTop: 8 }}>
            While Demo Mode is ON, the actual Deposit, Paid H2H (create/join), Paid Tournament entry, and Withdrawal
            screens call geo-check with this scenario and the action&apos;s real <code>action_type</code>. The server
            independently checks that your profile is an active Owner or Manager. No device location is read for a
            simulated scenario. Turn Demo Mode OFF to return to live consent + native browser pop-ups.
          </p>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10, maxWidth: 460 }}>
            <span style={{ fontSize: 12, opacity: 0.75 }}>Active simulated scenario</span>
            <select
              className="field-input"
              value={scenario}
              onChange={(event) => changeScenario(event.target.value as GeoDemoScenario)}
              disabled={busy !== null}
              aria-label="Active simulated scenario for real action screens"
              data-testid="geo-demo-scenario"
            >
              {GEO_DEMO_SCENARIOS.map((item) => (
                <option key={item} value={item}>
                  {GEO_DEMO_SCENARIO_META[item].label}
                </option>
              ))}
            </select>
          </label>
          <p className="adm-hint" style={{ marginTop: 8, marginBottom: 0 }}>
            {GEO_DEMO_SCENARIO_META[scenario].description}{' '}
            {enabled
              ? 'This scenario is live on your real action screens now.'
              : 'Enable Geo & VPN Demo Mode to apply it to real action screens.'}
          </p>
        </div>

        {!canRunLiveTests && (
          <div className="adm-hint adm-fee-warning" style={{ marginBottom: 14 }}>
            <AlertTriangle size={13} />{' '}
            {liveSignedIn
              ? liveProfileRole === 'owner' || liveProfileRole === 'manager'
                ? `Signed in staff account has staff_status "${liveStaffStatus || 'unknown'}". Only an active Owner or Manager profile can run demo presets; the server independently checks profiles.role and staff_status.`
                : `Signed in profile role "${liveProfileRole || 'unknown'}" cannot run demo presets. Use an active Owner or Manager account; the server independently checks profiles.role and staff_status.`
              : 'Sign in with an active Owner or Manager account to run geo-check tests. The toggle and panel stay visible in sandbox preview.'}
          </div>
        )}

        <div className="glass-panel" style={{ padding: 16, marginBottom: 16 }}>
          <span className="eyebrow">TEST ACTION CONTEXT</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 240 }}>
              <span style={{ fontSize: 12, opacity: 0.75 }}>Action type sent to geo-check</span>
              <select
                className="field-input"
                value={actionType}
                onChange={(event) => setActionType(event.target.value as GeoActionType)}
                disabled={busy !== null}
                aria-label="Demo test action type"
              >
                {ACTION_OPTIONS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            {actionType === 'free_tournament' && (
              <p className="adm-hint" style={{ flexBasis: '100%', margin: 0 }}>
                Free ($0) Tournaments follow the live table. In a restricted state they stay open only when
                site_access and free_tournaments are ON while paid modes are OFF; otherwise free entry is blocked too.
              </p>
            )}
            {actionType === 'paid_tournament' && (
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 220 }}>
                <span style={{ fontSize: 12, opacity: 0.75 }}>Tournament mode</span>
                <select
                  className="field-input"
                  value={poolMode}
                  onChange={(event) => setPoolMode(event.target.value === 'guaranteed' ? 'guaranteed' : 'dynamic')}
                  disabled={busy !== null}
                  aria-label="Demo tournament pool mode"
                >
                  <option value="dynamic">Dynamic Prize Pool Tournament</option>
                  <option value="guaranteed">Guaranteed Fixed-Prize Tournament</option>
                </select>
              </label>
            )}
          </div>
          <p className="adm-hint" style={{ marginTop: 10, marginBottom: 0 }}>
            The buttons below run an immediate test with this action context and set the active scenario. Real screens
            use their own action type (deposit, paid_h2h_match, paid_tournament, withdrawal) automatically.
          </p>
        </div>

        <div className="geo-demo-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              void runLiveGps();
            }}
            disabled={busy !== null || !canRunLiveTests}
            data-testid="geo-demo-live-gps"
            title="Runs the live consent modal + native browser location pop-up, even while Demo Mode is ON."
          >
            <Crosshair size={15} /> {busy === 'live_gps' ? 'Waiting for browser GPS…' : 'Live Real GPS (Browser Pop-up)'}
          </button>
          <button
            type="button"
            className={`btn ${enabled && scenario === 'allowed_state' ? 'btn-primary' : 'btn-ghost'}`}
            onClick={() => {
              void runSimulated('allowed_state');
            }}
            disabled={!enabled || busy !== null || !canRunLiveTests}
            aria-pressed={enabled && scenario === 'allowed_state'}
            data-testid="geo-demo-allowed-state"
          >
            <MapPin size={15} />{' '}
            {busy === 'allowed_state'
              ? 'Running allowed-state check…'
              : 'Simulated Allowed State (e.g., Texas / Florida)'}
          </button>
          <button
            type="button"
            className={`btn ${enabled && scenario === 'restricted_state' ? 'btn-primary' : 'btn-ghost'}`}
            onClick={() => {
              void runSimulated('restricted_state');
            }}
            disabled={!enabled || busy !== null || !canRunLiveTests}
            aria-pressed={enabled && scenario === 'restricted_state'}
            data-testid="geo-demo-restricted-state"
          >
            <Lock size={15} />{' '}
            {busy === 'restricted_state'
              ? 'Running restricted-state check…'
              : 'Simulated Restricted State (e.g., Washington / Arizona)'}
          </button>
          <button
            type="button"
            className={`btn ${enabled && scenario === 'vpn_timezone' ? 'btn-primary' : 'btn-ghost'}`}
            onClick={() => {
              void runSimulated('vpn_timezone');
            }}
            disabled={!enabled || busy !== null || !canRunLiveTests}
            aria-pressed={enabled && scenario === 'vpn_timezone'}
            data-testid="geo-demo-vpn-timezone"
          >
            <WifiOff size={15} />{' '}
            {busy === 'vpn_timezone'
              ? 'Running VPN/timezone check…'
              : 'Simulated VPN / Proxy / Timezone Mismatch'}
          </button>
          <button
            type="button"
            className={`btn ${enabled && scenario === 'low_accuracy' ? 'btn-primary' : 'btn-ghost'}`}
            onClick={() => {
              void runSimulated('low_accuracy');
            }}
            disabled={!enabled || busy !== null || !canRunLiveTests}
            aria-pressed={enabled && scenario === 'low_accuracy'}
            data-testid="geo-demo-low-accuracy"
          >
            <Globe2 size={15} />{' '}
            {busy === 'low_accuracy'
              ? 'Running low-accuracy check…'
              : 'Simulated Low GPS Accuracy (accuracy 25000 m)'}
          </button>
        </div>

        {error && (
          <div className="form-error" role="alert" style={{ marginBottom: 16 }}>
            <AlertTriangle size={14} /> {error}
          </div>
        )}

        <Panel
          eyebrow="LIVE DIAGNOSTIC INSPECTOR"
          title={diagnostic ? geoDemoDiagnosticLabel(diagnostic.scenario) : 'Run a test scenario'}
          subtitle="Real-time response from geo-check and the exact append-only compliance_action_logs row it created. This inspector also updates when a real Deposit, Paid H2H, Paid Tournament, or Withdrawal screen runs under Demo Mode. Raw coordinates and raw IPs are never stored or returned."
          actions={
            <StatusPill tone="emerald">
              <ShieldCheck size={12} /> raw_coordinates_stored: false
            </StatusPill>
          }
        >
          {!result ? (
            <p className="adm-hint">
              No diagnostic yet. Enable Geo &amp; VPN Demo Mode and run a preset, use Live Real GPS to trigger the
              native browser permission pop-up, or run a real action screen under the active scenario.
            </p>
          ) : (
            <>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                  gap: 12,
                  marginBottom: 16,
                }}
              >
                <div>
                  <span className="eyebrow">RESULT</span>
                  <div>
                    <StatusPill tone={statusApproved ? 'emerald' : 'crimson'}>
                      {statusApproved ? <Check size={12} /> : <Lock size={12} />}{' '}
                      {statusApproved ? 'APPROVED' : 'BLOCKED'}
                    </StatusPill>
                  </div>
                  <em style={{ display: 'block', marginTop: 6, opacity: 0.8 }}>
                    {result.title ?? result.message}
                  </em>
                </div>
                <div>
                  <span className="eyebrow">Detected State</span>
                  <strong style={{ display: 'block', fontSize: 18 }}>
                    {result.detected_state ?? result.state ?? '—'}
                    {result.state_name ? ` · ${result.state_name}` : ''}
                  </strong>
                  <em style={{ display: 'block', marginTop: 6, opacity: 0.8 }}>
                    Action: {result.action_type ?? '—'} · Status: {result.status ?? '—'}
                  </em>
                </div>
                <div>
                  <span className="eyebrow">VPN/Timezone Check Result</span>
                  <strong style={{ display: 'block', fontSize: 16 }}>
                    VPN/Proxy Detected:{' '}
                    {result.vpn_detected ? 'YES' : 'NO'}
                  </strong>
                  <em style={{ display: 'block', marginTop: 6, opacity: 0.85 }}>
                    Timezone: {boolText(result.timezone_ok)} · Network region: {boolText(result.region_ok)} · Country:{' '}
                    {boolText(result.country_ok)}
                    {result.block_reason ? ` · Reason: ${result.block_reason}` : ''}
                  </em>
                </div>
                <div>
                  <span className="eyebrow">geo_receipt_id</span>
                  <code style={{ display: 'block', wordBreak: 'break-all', marginTop: 4 }}>
                    {result.geo_receipt_id ?? result.receipt_id ?? '—'}
                  </code>
                  <em style={{ display: 'block', marginTop: 6, opacity: 0.8 }}>
                    raw_coordinates_stored: {String(result.raw_coordinates_stored ?? false)}
                  </em>
                </div>
              </div>

              <div style={{ marginBottom: 16 }}>
                <span className="eyebrow">State Table Permissions (Live)</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                  <span className="adm-mini-tag">
                    site_access: {(liveSnapshot ? liveSnapshot.site_access : result.site_access) ? 'ON' : 'OFF'}
                  </span>
                  <span className="adm-mini-tag">
                    paid_h2h_matches: {(liveSnapshot ? liveSnapshot.paid_h2h_matches : modes?.paid_h2h_matches) ? 'ON' : 'OFF'}
                  </span>
                  <span className="adm-mini-tag">
                    dynamic_pot_paid_tournaments:{' '}
                    {(liveSnapshot ? liveSnapshot.dynamic_pot_paid_tournaments : modes?.dynamic_pot_paid_tournaments)
                      ? 'ON'
                      : 'OFF'}
                  </span>
                  <span className="adm-mini-tag">
                    guaranteed_fixed_prize_tournaments:{' '}
                    {(liveSnapshot ? liveSnapshot.guaranteed_fixed_prize_tournaments : modes?.guaranteed_fixed_prize_tournaments)
                      ? 'ON'
                      : 'OFF'}
                  </span>
                  <span className="adm-mini-tag">
                    free_tournaments: {(liveSnapshot ? liveSnapshot.free_tournaments : modes?.free_tournaments) ? 'ON' : 'OFF'}
                  </span>
                </div>
                <p className="adm-hint" style={{ marginTop: 8 }}>
                  {result.message}
                </p>
              </div>

              <div>
                <span className="eyebrow">Exact compliance_action_logs row created</span>
                <pre
                  style={{
                    marginTop: 8,
                    padding: 12,
                    borderRadius: 10,
                    overflowX: 'auto',
                    fontSize: 12,
                    lineHeight: 1.5,
                    background: 'rgba(4, 8, 16, 0.55)',
                    border: '1px solid rgba(120, 190, 255, 0.16)',
                  }}
                  data-testid="geo-demo-log-row"
                >
                  {JSON.stringify(logRow, null, 2)}
                </pre>
              </div>
            </>
          )}
        </Panel>
      </Panel>
    </div>
  );
}
