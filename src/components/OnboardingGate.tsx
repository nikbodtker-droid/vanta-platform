import { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BadgeCheck,
  Check,
  Lock,
  MapPin,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { STATE_CODES, US_STATES } from '../data/games';
import { pctLabel } from '../lib/fees';
import {
  STATE_MODE_META,
  VPN_BLOCK_MESSAGE,
  paidModesFor,
  stateBlockedMessage,
  statePermissionFor,
  stateSiteBlocked,
} from '../lib/stateCompliance';
import { Logo } from './Logo';
import { RegionRestrictedGate } from './RegionRestrictedGate';
import { Modal } from './ui';
import heroArena from '../assets/hero-arena.jpg';

export function OnboardingGate() {
  const { db, completeOnboarding } = useApp();
  const [ageConfirmed, setAgeConfirmed] = useState(false);
  const [stateName, setStateName] = useState('');
  const [error, setError] = useState('');

  const open = !db.onboarding.completed;
  const stateCode = stateName ? STATE_CODES[stateName] ?? null : null;
  // Live per-state permissions (Owner-configurable): hard-blocked states cannot register at all.
  const perm = stateCode ? statePermissionFor(db.stateCompliance, stateCode) : null;
  const paidModes = perm ? paidModesFor(perm) : [];
  const paidAllowed = paidModes.length > 0;
  const blocked = perm ? stateSiteBlocked(perm) : false;
  const freeOnly = Boolean(perm) && !paidAllowed && Boolean(perm?.freeTournaments);
  const vpnActive = db.geolocation.simulation === 'VPN';
  const canEnter = ageConfirmed && Boolean(stateName) && !blocked && !vpnActive;
  const windowMins = db.rules.matchExpirationMins;
  const windowHoursLabel = windowMins % 60 === 0 ? `${windowMins / 60} hours` : `${windowMins} minutes`;
  const windowAdjective = windowMins % 60 === 0 ? `${windowMins / 60}-hour` : `${windowMins}-minute`;
  const windowClock = `${String(Math.floor(windowMins / 60)).padStart(2, '0')}:${String(windowMins % 60).padStart(2, '0')}:00`;

  const handleSubmit = () => {
    if (!ageConfirmed) {
      setError('Confirm that you are 18 years of age or older.');
      return;
    }
    if (!stateName || !stateCode) {
      setError('Select your state of residence.');
      return;
    }
    if (blocked) {
      setError(stateBlockedMessage(stateName));
      return;
    }
    if (vpnActive) {
      setError(VPN_BLOCK_MESSAGE);
      return;
    }
    setError('');
    completeOnboarding(stateCode);
  };

  // Hard site-wide block: selecting a Region Restricted state (every mode OFF) shows the
  // full-screen Region Restricted notice instead of the registration form — no signup possible.
  if (open && blocked && stateName) {
    return (
      <RegionRestrictedGate
        override={{ name: stateName, code: stateCode }}
        showOwnerAction={false}
        onRetry={() => {
          setStateName('');
          setError('');
        }}
      />
    );
  }

  return (
    <Modal
      open={open}
      onClose={() => undefined}
      size="xl"
      dismissible={false}
      className="onboarding-modal"
      labelledBy="onboarding-title"
    >
      <div className="onboarding-grid">
        <div className="onboarding-visual" style={{ backgroundImage: `url(${heroArena})` }}>
          <div className="onboarding-visual-shade" />
          <div className="onboarding-visual-content">
            <Logo asLink={false} />
            <div className="onboarding-copy">
              <span className="eyebrow">
                <span className="live-dot" /> COMPLIANCE GATE // FIRST VISIT
              </span>
              <h2>ENTER THE NEXT ERA OF COMPETITION.</h2>
              <p>
                Cash Head-to-Head matches and stacked tournaments for the games you already
                dominate. Your skill. Your rules. Your prize.
              </p>
            </div>
            <ul className="onboarding-perks">
              <li>
                <span className="perk-icon">
                  <Zap size={15} />
                </span>
                Instant H2H from $5 with skill-balanced matchmaking
              </li>
              <li>
                <span className="perk-icon">
                  <ShieldCheck size={15} />
                </span>
                {pctLabel(db.settings.h2hFeePct)} head-to-head platform fee. No hidden cuts on prize pools
              </li>
              <li>
                <span className="perk-icon">
                  <BadgeCheck size={15} />
                </span>
                ACH deposits via GoCardless. PayPal &amp; Venmo withdrawals
              </li>
            </ul>
            <div className="onboarding-visual-foot">
              <span>SEASON 07 · LIVE</span>
              <span>2,645 PLAYERS IN QUEUE</span>
            </div>
          </div>
        </div>

        <div className="onboarding-form">
          <div className="onboarding-step">
            <span className="onboarding-step-dot" />
            STEP 01 / 01 · ELIGIBILITY CHECK
          </div>
          <h3 id="onboarding-title">Confirm you&apos;re cleared to play.</h3>
          <p className="onboarding-lead">
            State availability comes live from the Owner&apos;s State Permissions. Restricted states
            are fully blocked until the Owner enables them, and location, timezone or network-region
            spoofing fails the in-house eligibility check. This takes about five seconds.
          </p>

          <label className={`age-check ${ageConfirmed ? 'checked' : ''}`}>
            <input
              type="checkbox"
              checked={ageConfirmed}
              onChange={(event) => {
                setAgeConfirmed(event.target.checked);
                setError('');
              }}
            />
            <span className="custom-check" aria-hidden="true">
              {ageConfirmed && <Check size={15} strokeWidth={3} />}
            </span>
            <span className="age-check-copy">
              <strong>I confirm I am 18 years of age or older.</strong>
              <span>Government-issued ID may be requested during withdrawal review.</span>
            </span>
          </label>

          <div className="field-block">
            <label htmlFor="onboarding-state" className="field-label">
              <MapPin size={13} /> State of residence
            </label>
            <div className="select-wrap">
              <select
                id="onboarding-state"
                className="field-select"
                value={stateName}
                onChange={(event) => {
                  setStateName(event.target.value);
                  setError('');
                }}
              >
                <option value="">Select your state</option>
                {US_STATES.map((state) => {
                  const code = STATE_CODES[state];
                  const optionPerm = code ? statePermissionFor(db.stateCompliance, code) : null;
                  const blockedOption = optionPerm ? stateSiteBlocked(optionPerm) : false;
                  const freeOnlyOption =
                    optionPerm && !blockedOption ? paidModesFor(optionPerm).length === 0 : false;
                  return (
                    <option key={state} value={state}>
                      {state}
                      {blockedOption ? ' — Region Restricted' : freeOnlyOption ? ' — Free ($0) tournaments only' : ''}
                    </option>
                  );
                })}
              </select>
            </div>
            {perm && paidAllowed && (
              <div className="state-result ok">
                <ShieldCheck size={16} />
                <span>
                  You&apos;re cleared for paid play in <strong>{stateName}</strong>. Enabled modes:{' '}
                  {paidModes.map((key) => STATE_MODE_META[key].short).join(' · ')}
                  {perm.freeTournaments ? ' · Free' : ''}.
                </span>
              </div>
            )}
            {freeOnly && (
              <div className="state-result restricted">
                <Lock size={16} />
                <span>
                  Paid cash play is currently restricted in <strong>{stateName}</strong>. You can
                  create your account and enter free ($0) tournaments; paid deposits and paid
                  entries stay locked after your login geolocation check.
                </span>
              </div>
            )}
            {blocked && (
              <div className="state-result bad">
                <AlertTriangle size={16} />
                <span>
                  <strong>Region Restricted.</strong> {stateBlockedMessage(stateName)}
                </span>
              </div>
            )}
            {vpnActive && (
              <div className="state-result bad">
                <AlertTriangle size={16} />
                <span>
                  <strong>VPN or Proxy Detected.</strong> {VPN_BLOCK_MESSAGE}
                </span>
              </div>
            )}
            <p className="field-hint">
              State permissions update live from the Owner&apos;s 50-state State Permissions table
              (restricted states are OFF by default). Before paid play we run an in-house consent-based
              check of your device location, timezone and network region header — processed in memory only.
            </p>
          </div>

          {error && (
            <div className="form-error" role="alert">
              <AlertTriangle size={15} />
              {error}
            </div>
          )}

          <button
            type="button"
            className="btn btn-primary btn-lg onboarding-submit"
            disabled={!canEnter}
            onClick={handleSubmit}
          >
            <Sparkles size={17} />
            Confirm &amp; Enter Arena
            <ArrowRight size={17} />
          </button>

          <div className="onboarding-rules-note">
            <strong>MATCH RULES SNAPSHOT</strong>
            <p>
              Matches must be played and a score reported within{' '}
              <strong>
                {windowHoursLabel} ({windowClock})
              </strong>{' '}
              of acceptance. If no score is submitted when the {windowAdjective} timer expires, both
              players automatically receive a <strong>100% full refund</strong> ($0 fee).
            </p>
            <p>
              When both players report or confirm the same score, funds release <strong>instantly</strong>{' '}
              (and tournament winners advance immediately). Otherwise, the opponent has{' '}
              <strong>{db.rules.scoreConfirmMins} minutes</strong> to confirm or dispute before the score
              auto-confirms.
            </p>
          </div>

          <p className="onboarding-legal">
            By entering, you confirm you are 18+ and accept the Rules &amp; Fair Play. Skill-based
            contests only. Play responsibly.
          </p>
          <div className="sandbox-note">
            <span className="live-dot emerald" />
            SANDBOX DEMO — no real money is charged or paid out.
          </div>
        </div>
      </div>
    </Modal>
  );
}
