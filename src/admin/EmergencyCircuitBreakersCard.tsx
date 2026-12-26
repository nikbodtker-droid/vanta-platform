import { useCallback, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Lock,
  Power,
  Save,
  ShieldAlert,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import type { EmergencyControls, StaffRole } from '../types';
import { ownerSetEmergencyMessageLive, ownerSetEmergencySwitchLive } from '../lib/backend';
import {
  CIRCUIT_BREAKERS,
  EMERGENCY_MESSAGE_MAX,
  EMPTY_EMERGENCY_CONTROLS,
  activeCircuitBreakers,
  breakerNotice,
  emergencyControlsOf,
  type CircuitBreakerKey,
} from '../lib/emergency';
import { formatDateTime } from '../lib/format';

type PendingAction =
  | { type: 'toggle'; key: CircuitBreakerKey; on: boolean }
  | { type: 'message' };

/**
 * Owner-only "EMERGENCY CIRCUIT BREAKERS (OWNER ONLY)" card for Platform Settings.
 * Toggles are independent, live-aware, and every change requires a reason and is
 * written to the immutable Audit Log (demo op or live Supabase RPC).
 */
export function EmergencyCircuitBreakersCard({ role }: { role: StaffRole }) {
  const app = useApp();
  const backend = useBackend();
  const [, setTick] = useState(0);
  const [messageDraft, setMessageDraft] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [dialogMessage, setDialogMessage] = useState('');
  const [dialogReason, setDialogReason] = useState('');
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const live = backend.ready && backend.signedIn;
  const controls: EmergencyControls = live
    ? backend.emergencyControls ?? EMPTY_EMERGENCY_CONTROLS
    : emergencyControlsOf(app.db.settings);

  // Strictly Owner-only: RBAC in demo, live Owner role in Supabase mode.
  const isOwner = role === 'owner' && (live ? backend.profile?.role === 'owner' : app.allowed('settings.edit'));
  const shownMessage = messageDraft ?? controls.message;
  const active = useMemo(() => activeCircuitBreakers(controls), [controls]);

  const refresh = useCallback(async () => {
    if (live) await backend.refreshEmergency();
    else setTick((value) => value + 1);
  }, [backend, live]);

  const openToggle = (key: CircuitBreakerKey, on: boolean) => {
    if (!isOwner) {
      app.toast('Owner access required: only the platform Owner can change emergency circuit breakers.', 'error');
      return;
    }
    setPending({ type: 'toggle', key, on });
    setDialogMessage(controls.message);
    setDialogReason('');
    setDialogError(null);
  };

  const openMessage = () => {
    if (!isOwner) {
      app.toast('Owner access required: only the platform Owner can change the emergency status message.', 'error');
      return;
    }
    setPending({ type: 'message' });
    setDialogMessage(controls.message);
    setDialogReason('');
    setDialogError(null);
  };

  const closeDialog = () => {
    if (busy) return;
    setPending(null);
    setDialogError(null);
  };

  const confirmAction = async () => {
    if (!pending || busy) return;
    const reason = dialogReason.trim();
    if (reason.length < 4) {
      setDialogError('Enter a reason (at least 4 characters). Every emergency change is written to the Audit Log.');
      return;
    }
    if (pending.type === 'toggle' && !pending.on && dialogMessage.trim().length > EMERGENCY_MESSAGE_MAX) {
      setDialogError(`Status message must be ${EMERGENCY_MESSAGE_MAX} characters or fewer.`);
      return;
    }
    setBusy(true);
    setDialogError(null);
    try {
      if (pending.type === 'toggle') {
        if (live) {
          await ownerSetEmergencySwitchLive(pending.key, pending.on, dialogMessage.trim(), reason);
          await backend.refreshEmergency();
        } else {
          const result = app.setCircuitBreaker(pending.key, pending.on, dialogMessage.trim(), reason);
          if (!result.ok) {
            setDialogError(result.error ?? 'Could not change the emergency circuit breaker.');
            setBusy(false);
            return;
          }
        }
        app.toast(
          pending.on
            ? 'Emergency circuit breaker is ON. The change is recorded in the Audit Log.'
            : 'Emergency circuit breaker is OFF. Normal operation resumed and the change is recorded in the Audit Log.',
          pending.on ? 'warn' : 'success',
        );
      } else {
        if (live) {
          await ownerSetEmergencyMessageLive(dialogMessage.trim(), reason);
          await backend.refreshEmergency();
        } else {
          const result = app.updateEmergencyMessage(dialogMessage.trim(), reason);
          if (!result.ok) {
            setDialogError(result.error ?? 'Could not save the emergency status message.');
            setBusy(false);
            return;
          }
        }
        app.toast('Emergency status message saved and recorded in the Audit Log.', 'success');
      }
      setMessageDraft(null);
      setPending(null);
    } catch (error) {
      setDialogError(error instanceof Error ? error.message : 'Could not save the emergency change. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const pendingMeta = pending?.type === 'toggle' ? CIRCUIT_BREAKERS.find((item) => item.key === pending.key) : null;

  return (
    <section className={`ecb-card ${active.length > 0 ? 'is-active' : ''}`} aria-label="Emergency Circuit Breakers (Owner Only)">
      <div className="ecb-card-glow" aria-hidden="true" />
      <header className="ecb-head">
        <div className="ecb-head-copy">
          <span className="ecb-kicker">
            <ShieldAlert size={14} /> OWNER-ONLY EMERGENCY CONTROLS
          </span>
          <h3>EMERGENCY CIRCUIT BREAKERS (OWNER ONLY)</h3>
          <p>
            Independent kill-switches for cash flow. Toggles apply immediately, active in-progress matches keep
            finishing and settling normally, and every ON/OFF change is written to the immutable Audit Log with actor,
            timestamp and reason.
          </p>
        </div>
        <div className="ecb-head-status">
          <span className={`ecb-owner-pill ${isOwner ? 'ok' : 'locked'}`}>
            {isOwner ? <CheckCircle2 size={13} /> : <Lock size={13} />}
            {isOwner ? 'OWNER ACCESS VERIFIED' : 'OWNER ROLE REQUIRED'}
          </span>
          <span className={`ecb-active-count ${active.length > 0 ? 'danger' : ''}`}>
            {active.length > 0 ? `${active.length} ACTIVE` : 'ALL NORMAL'}
          </span>
        </div>
      </header>

      {active.length > 0 && (
        <div className="ecb-active-banner" role="status">
          <AlertTriangle size={17} />
          <div>
            <strong>ACTIVE CIRCUIT BREAKERS: {active.map((item) => item.activeLabel).join(' · ')}</strong>
            <span>{controls.message.trim() || 'Default maintenance notices are shown to players.'}</span>
          </div>
        </div>
      )}

      <div className="ecb-rows">
        {CIRCUIT_BREAKERS.map((item) => {
          const on = controls[item.key] === true;
          return (
            <div key={item.key} className={`ecb-row ${on ? 'is-on' : ''}`}>
              <div className="ecb-row-copy">
                <div className="ecb-row-title">
                  <span className={`ecb-state-dot ${on ? 'on' : ''}`} aria-hidden="true" />
                  <strong>{item.label}</strong>
                  <span className={`ecb-state-pill ${on ? 'on' : 'off'}`}>{on ? 'ON · ACTIVE' : 'OFF · ARMED'}</span>
                </div>
                <p>{item.detail}</p>
                {on && <span className="ecb-row-notice">Shown to players: {breakerNotice(controls, item.key)}</span>}
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={on}
                aria-label={`${item.label}: ${on ? 'ON' : 'OFF'}`}
                className={`ecb-toggle ${on ? 'is-on' : ''}`}
                onClick={() => openToggle(item.key, !on)}
                disabled={!isOwner || busy}
                title={isOwner ? `Turn ${item.label} ${on ? 'OFF' : 'ON'}` : 'Owner access required'}
              >
                <span className="ecb-toggle-knob">{on ? <Power size={14} /> : <Power size={14} />}</span>
                <span className="ecb-toggle-text">{on ? 'ON' : 'OFF'}</span>
              </button>
            </div>
          );
        })}
      </div>

      <div className="ecb-message-block">
        <label htmlFor="ecb-status-message">
          <span>CUSTOM STATUS MESSAGE (SHOWN ON PLAYER MAINTENANCE NOTICES)</span>
          <textarea
            id="ecb-status-message"
            value={shownMessage}
            onChange={(event) => setMessageDraft(event.target.value.slice(0, EMERGENCY_MESSAGE_MAX))}
            placeholder="Example: Scheduled maintenance — paid entries resume at 6:00 PM ET."
            rows={2}
            maxLength={EMERGENCY_MESSAGE_MAX}
            disabled={!isOwner || busy}
          />
        </label>
        <div className="ecb-message-side">
          <span className="ecb-charcount">
            {shownMessage.length}/{EMERGENCY_MESSAGE_MAX}
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={openMessage}
            disabled={!isOwner || busy || shownMessage.trim() === controls.message}
          >
            <Save size={14} /> Save Status Message
          </button>
        </div>
      </div>

      <footer className="ecb-foot">
        <span>
          <ShieldAlert size={13} /> Immutable audit trail: actor, timestamp and reason on every change.
        </span>
        <span>
          {controls.updatedAt
            ? `Last change ${formatDateTime(controls.updatedAt)}${controls.updatedBy ? ` by ${controls.updatedBy}` : ''}`
            : 'No emergency changes recorded yet.'}
        </span>
      </footer>

      {pending &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="ecb-overlay"
            role="presentation"
            onMouseDown={(event) => event.target === event.currentTarget && closeDialog()}
          >
            <div className="ecb-dialog" role="dialog" aria-modal="true" aria-label="Confirm emergency circuit breaker change">
              <button type="button" className="ecb-dialog-x" onClick={closeDialog} aria-label="Close" disabled={busy}>
                <X size={17} />
              </button>
              <span className="eyebrow ecb-dialog-eyebrow">
                <AlertTriangle size={12} /> OWNER-ONLY EMERGENCY ACTION
              </span>
              <h4>
                {pending.type === 'toggle' && pendingMeta
                  ? `Turn ${pendingMeta.label} ${pending.on ? 'ON' : 'OFF'}?`
                  : 'Save emergency status message'}
              </h4>
              {pending.type === 'toggle' && pendingMeta && (
                <p className={`ecb-dialog-warning ${pending.on ? 'is-danger' : 'is-safe'}`}>
                  {pending.on
                    ? `${pendingMeta.detail} This takes effect immediately across player and staff surfaces.`
                    : 'This turns the breaker OFF and resumes normal operation for this control. The change is audit logged.'}
                </p>
              )}
              <label className="ecb-field">
                <span>STATUS MESSAGE (OPTIONAL — CUSTOM NOTICE SHOWN TO PLAYERS)</span>
                <textarea
                  value={dialogMessage}
                  onChange={(event) => setDialogMessage(event.target.value.slice(0, EMERGENCY_MESSAGE_MAX))}
                  rows={3}
                  maxLength={EMERGENCY_MESSAGE_MAX}
                  placeholder="Leave blank to use the default maintenance notice for each breaker."
                  disabled={busy}
                />
              </label>
              <label className="ecb-field">
                <span>REASON (REQUIRED — WRITTEN TO IMMUTABLE AUDIT LOG)</span>
                <input
                  type="text"
                  value={dialogReason}
                  onChange={(event) => setDialogReason(event.target.value)}
                  placeholder="e.g. Payment processor incident #4821 — Owner approved"
                  maxLength={240}
                  disabled={busy}
                  autoFocus
                />
              </label>
              {dialogError && (
                <p className="ecb-dialog-error" role="alert">
                  {dialogError}
                </p>
              )}
              <div className="ecb-dialog-actions">
                <button type="button" className="btn btn-ghost btn-sm" onClick={closeDialog} disabled={busy}>
                  Cancel
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${pending.type === 'toggle' && !pending.on ? 'btn-primary' : 'ecb-danger-btn'}`}
                  onClick={() => void confirmAction()}
                  disabled={busy}
                >
                  {busy ? <Loader2 size={14} className="spin" /> : pending.type === 'toggle' ? <Power size={14} /> : <Save size={14} />}
                  {busy
                    ? 'Saving…'
                    : pending.type === 'toggle' && pendingMeta
                      ? `Confirm Turn ${pending.on ? 'ON' : 'OFF'}`
                      : 'Save Message'}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </section>
  );
}
