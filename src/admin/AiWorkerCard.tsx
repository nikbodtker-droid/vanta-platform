import { useEffect, useState } from 'react';
import { AlertTriangle, Clock3, Loader2, Moon, Power, RefreshCw, Sun, Timer, Activity } from 'lucide-react';
import { useBackend } from '../context/BackendContext';
import {
  AI_AWAKE_LABEL,
  AI_SLEEPING_LABEL,
  AI_WAKING_LABEL,
  fetchAiWorkerStatus,
  liveAiWorkerReady,
  setAiWorkerPower,
  unconfiguredAiWorkerStatus,
  useAiWorkerStatus,
  type AiWorkerStatus,
} from '../lib/aiWorker';

function demoStatus(state: 'awake' | 'sleeping'): AiWorkerStatus {
  const base = unconfiguredAiWorkerStatus();
  const asleep = state === 'sleeping';
  return {
    ...base,
    configured: true,
    state,
    label: asleep ? AI_SLEEPING_LABEL : AI_AWAKE_LABEL,
    awake: !asleep,
    sleeping: asleep,
    health_ok: !asleep,
    hourly_cost_usd: asleep ? 0 : null,
    active_matches: 0,
    idle_seconds: asleep ? null : 42,
    grace_seconds_remaining: asleep ? null : 558,
  };
}

function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${mins}:${String(rest).padStart(2, '0')}`;
}

function formatWhen(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/**
 * Owner-only live RunPod AI worker status + manual Wake/Sleep toggle.
 * Rendered at the top of Staff Console -> Platform Settings.
 */
export function AiWorkerCard() {
  const backend = useBackend();
  const liveMode = backend.ready && backend.signedIn && liveAiWorkerReady();
  const liveStatus = useAiWorkerStatus(liveMode, { probe: true });

  // Demo/sandbox mode keeps a local toggle so the Owner control can be reviewed without RunPod.
  const [demoState, setDemoState] = useState<'awake' | 'sleeping'>('sleeping');
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [liveAttempted, setLiveAttempted] = useState(false);

  useEffect(() => {
    if (liveMode) return;
    setError(null);
    setNotice(null);
  }, [liveMode]);

  // The status hook swallows polling errors. Surface an initial load failure here
  // so the Owner card never stays on "CHECKING…" if the Edge Function is missing.
  useEffect(() => {
    if (!liveMode || liveStatus) return undefined;
    let alive = true;
    setLiveAttempted(false);
    fetchAiWorkerStatus({ probe: true, force: true })
      .then(() => {
        if (alive) setLiveAttempted(true);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : 'Could not load the AI worker status.');
        setLiveAttempted(true);
      });
    return () => {
      alive = false;
    };
  }, [liveMode, liveStatus]);

  const status: AiWorkerStatus | null = liveMode ? liveStatus : demoStatus(demoState);
  const configured = Boolean(status?.configured);
  const state = status?.state ?? 'unconfigured';
  const waking = state === 'waking';
  const sleeping = state === 'sleeping';
  const awake = state === 'awake';
  const stopping = state === 'stopping';

  const refresh = async () => {
    if (!liveMode || refreshing) return;
    setRefreshing(true);
    setError(null);
    try {
      await fetchAiWorkerStatus({ probe: true, force: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the AI worker status.');
    } finally {
      setLiveAttempted(true);
      setRefreshing(false);
    }
  };

  const toggle = async (power: 'wake' | 'sleep') => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    if (!liveMode) {
      setDemoState(power === 'wake' ? 'awake' : 'sleeping');
      setNotice(
        power === 'wake'
          ? 'Sandbox preview: Wake Now set the demo worker awake. No RunPod call was made.'
          : 'Sandbox preview: Force Sleep set the demo worker sleeping at $0/hr. No RunPod call was made.',
      );
      setBusy(false);
      return;
    }
    try {
      await setAiWorkerPower(power);
      setNotice(
        power === 'wake'
          ? 'Wake Now sent to RunPod. The badge stays "Waking AI Referee (~15s)..." until the worker health check returns 200 OK.'
          : 'Force Sleep sent to RunPod. GPU billing drops to $0.00/hr until the next match, tournament launch or sandbox starts.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The AI worker toggle failed.');
      void fetchAiWorkerStatus({ probe: true, force: true }).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const idleNote = status?.direct
    ? status.health_ok
      ? 'Direct worker mode · no RunPod auto-sleep'
      : 'Direct worker offline'
    : sleeping
      ? 'Stopped · GPU billing $0.00/hr'
      : stopping
        ? 'Stop request in progress…'
        : (status?.active_matches ?? 0) > 0
          ? `${status?.active_matches} active AI match${status?.active_matches === 1 ? '' : 'es'} keep the worker awake`
          : status?.grace_seconds_remaining !== null && status?.grace_seconds_remaining !== undefined
            ? `Auto-sleep in ${formatDuration(status.grace_seconds_remaining)} (10-minute idle grace timer)`
            : 'Grace timer starts on the next 2-minute check';

  const showWaiting = liveMode && !status && !error && !liveAttempted;

  return (
    <section className={`aiw-card aiw-state-${state}`} aria-label="AI Worker Status">
      <div className="aiw-head">
        <div className="aiw-title">
          <span className="eyebrow aiw-eyebrow">
            <Power size={12} aria-hidden="true" /> RUNPOD GPU CONTROLLER
          </span>
          <div className="aiw-title-row">
            <h2>AI Worker Status:</h2>
            <span className={`aiw-badge is-${state}`} role="status" aria-live="polite">
              <span className="aiw-dot" aria-hidden="true" />
              {showWaiting ? 'CHECKING…' : (status?.label ?? 'NOT CONFIGURED')}
            </span>
          </div>
          <p className="aiw-copy">
            {!liveMode
              ? 'Sandbox preview. In live mode this Owner-only toggle calls the runpod-controller Edge Function to start or stop the RunPod GPU pod.'
              : showWaiting
                ? 'Checking the AI worker status…'
                : status?.direct
                  ? 'Direct worker mode: RUNPOD_API_KEY or RUNPOD_POD_ID is blank, so AI calls connect straight to AI_VISION_WORKER_URL. RunPod Wake Now and Force Sleep are off.'
                  : !configured
                    ? 'RunPod is not configured on the backend. Add RUNPOD_API_KEY and RUNPOD_POD_ID to the Supabase Edge Function secrets.'
                    : waking
                      ? AI_WAKING_LABEL
                      : sleeping
                        ? 'The GPU pod is stopped. Billing is $0.00/hr until a match, bracket tournament launch or AI Stream Sandbox starts.'
                        : 'The GPU pod is awake. It sleeps automatically after 10 consecutive minutes with zero active AI matches.'}
          </p>
        </div>
        <div className="aiw-actions">
          <div className="aiw-toggle" role="group" aria-label="Manual AI worker Wake Now or Force Sleep toggle">
            <button
              type="button"
              className={`aiw-toggle-btn ${awake || waking || stopping ? 'is-active' : ''}`}
              onClick={() => void toggle('wake')}
              disabled={busy || !configured || awake || waking || stopping}
              aria-pressed={awake || waking || stopping}
            >
              {busy ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <Sun size={14} aria-hidden="true" />}
              Wake Now
            </button>
            <button
              type="button"
              className={`aiw-toggle-btn ${sleeping ? 'is-active' : ''}`}
              onClick={() => void toggle('sleep')}
              disabled={busy || !configured || sleeping || stopping}
              aria-pressed={sleeping}
            >
              {busy ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
              Force Sleep
            </button>
          </div>
          {liveMode && (
            <button
              type="button"
              className="btn btn-ghost btn-sm aiw-refresh"
              onClick={() => void refresh()}
              disabled={refreshing}
              title="Refresh RunPod pod status and worker health"
            >
              <RefreshCw size={13} className={refreshing ? 'spin' : undefined} aria-hidden="true" /> Refresh
            </button>
          )}
          {!liveMode && <span className="aiw-demo-tag">SANDBOX PREVIEW</span>}
        </div>
      </div>

      {error && (
        <p className="aiw-alert is-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" /> {error}
        </p>
      )}
      {liveMode && status?.configured && status.last_error && !waking && (
        <p className="aiw-alert is-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" /> {status.last_error}
        </p>
      )}
      {notice && (
        <p className="aiw-notice" role="status">
          {notice}
        </p>
      )}

      <dl className="aiw-facts">
        <div>
          <dt>
            <Activity size={13} aria-hidden="true" /> Active AI matches
          </dt>
          <dd>{status?.active_matches ?? 0}</dd>
        </div>
        <div>
          <dt>
            <Timer size={13} aria-hidden="true" /> Idle grace timer
          </dt>
          <dd>{showWaiting ? 'Checking…' : idleNote}</dd>
        </div>
        <div>
          <dt>
            <Power size={13} aria-hidden="true" /> Worker health check
          </dt>
          <dd>
            {!liveMode
              ? 'Sandbox preview (no call)'
              : showWaiting
                ? 'Checking…'
                : status?.direct
                  ? status.health_ok
                    ? '200 OK (direct)'
                    : 'Direct worker offline'
                  : !configured
                    ? 'RunPod env not set'
                    : status?.health_ok
                      ? '200 OK'
                      : waking
                        ? 'Waiting for 200 OK'
                        : sleeping
                          ? 'Stopped (not billed)'
                          : (status?.pod_status ?? 'Unknown')}
          </dd>
        </div>
        <div>
          <dt>
            <Clock3 size={13} aria-hidden="true" /> Last health OK
          </dt>
          <dd>{liveMode ? (status?.direct ? 'Direct worker (no RunPod)' : formatWhen(status?.last_health_ok_at)) : 'Sandbox preview'}</dd>
        </div>
      </dl>

      <p className="aiw-footnote">
        {liveMode
          ? 'Automatic wake: new H2H match, bracket tournament launch / Round 1 prewarm, live match start, or AI Stream Sandbox. Creating a scheduled tournament never wakes the pod. Automatic sleep: every 2-minute background check, after 10 consecutive minutes with zero active matches (PRE_MATCH, LIVE, BLIND_SUBMISSION, AI_AUTO_SETTLED_GRACE, OVERTIME_REPLAY, TIEBREAKER_DAMAGE). Owner toggles are written to the Staff Audit Log.'
          : 'Live status is read through the runpod-controller Edge Function; this preview uses a local demo state only.'}
      </p>
    </section>
  );
}
