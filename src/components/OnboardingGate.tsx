import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BadgeCheck,
  Check,
  FileSignature,
  ShieldCheck,
  UserRound,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { STATE_CODES } from '../data/games';
import {
  PAYOUT_BANK_MATCH_NOTICE,
  fullLegalName,
  needsPrePlayOnboarding,
  validatePrePlayOnboarding,
  validatePrePlayStepOne,
  type PrePlayOnboardingInput,
} from '../lib/prePlayOnboarding';
import { Modal, ModalClose } from './ui';

const STATE_OPTIONS = Object.entries(STATE_CODES).sort(([a], [b]) => a.localeCompare(b));

function deriveNameParts(fullName: string): { first: string; last: string } {
  const clean = fullName.trim().replace(/\s+/g, ' ');
  if (!clean) return { first: '', last: '' };
  const index = clean.lastIndexOf(' ');
  if (index <= 0) return { first: clean, last: '' };
  return { first: clean.slice(0, index), last: clean.slice(index + 1) };
}

export function OnboardingGate() {
  const {
    db,
    ui,
    closePrePlayOnboarding,
    completePrePlayOnboarding,
  } = useApp();
  const backend = useBackend();
  const live = backend.ready && backend.signedIn;
  const liveProfile = live ? backend.profile : null;
  const liveTerms = backend.terms;
  const activeVersion = live
    ? liveTerms?.version?.trim() || '1.0'
    : db.settings.termsVersion?.trim() || '1.0';
  const termsContent = live ? liveTerms?.content ?? '' : db.settings.termsContent ?? '';
  const profileStatus = live
    ? liveProfile
    : {
        onboarding_completed: db.profile.onboarding_completed,
        accepted_terms_version: db.profile.accepted_terms_version,
      };
  const computedMode = needsPrePlayOnboarding(profileStatus, activeVersion);
  const mode = ui.prePlayMode ?? computedMode ?? 'first';
  const open = ui.prePlayOpen;

  useEffect(() => {
    if (open && computedMode === null) closePrePlayOnboarding();
  }, [open, computedMode, closePrePlayOnboarding]);

  const storedFullName = live
    ? liveProfile?.verified_legal_name ||
      [liveProfile?.legal_first_name, liveProfile?.legal_last_name].filter(Boolean).join(' ') ||
      liveProfile?.display_name ||
      liveProfile?.username ||
      ''
    : db.profile.verified_legal_name ||
      [db.profile.legal_first_name, db.profile.legal_last_name].filter(Boolean).join(' ') ||
      db.profile.legalName ||
      db.profile.displayName ||
      db.profile.username;
  const derived = deriveNameParts(storedFullName);

  const [step, setStep] = useState<1 | 2>(1);
  const [displayName, setDisplayName] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [legalFirstName, setLegalFirstName] = useState('');
  const [legalLastName, setLegalLastName] = useState('');
  const [street, setStreet] = useState('');
  const [city, setCity] = useState('');
  const [stateCode, setStateCode] = useState('');
  const [zip, setZip] = useState('');
  const [phone, setPhone] = useState('');
  const [termsAgreed, setTermsAgreed] = useState(false);
  const [signature, setSignature] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const prefillKey = `${live ? liveProfile?.id ?? 'live' : db.profile.id}:${mode}:${activeVersion}:${open}`;

  useEffect(() => {
    if (!open) return;
    setStep(1);
    setError('');
    setSaving(false);
    setTermsAgreed(false);
    setSignature('');
    if (live && liveProfile) {
      setDisplayName(liveProfile.display_name || liveProfile.username || '');
      setDateOfBirth(liveProfile.date_of_birth || '');
      setLegalFirstName(liveProfile.legal_first_name || derived.first);
      setLegalLastName(liveProfile.legal_last_name || derived.last);
      setStreet(liveProfile.residential_address || '');
      setCity(liveProfile.residential_city || '');
      setStateCode(liveProfile.residential_state || '');
      setZip(liveProfile.residential_zip || '');
      setPhone(liveProfile.phone || '');
    } else {
      setDisplayName(db.profile.displayName || db.profile.username || '');
      setDateOfBirth(db.profile.date_of_birth || '');
      setLegalFirstName(db.profile.legal_first_name || derived.first);
      setLegalLastName(db.profile.legal_last_name || derived.last);
      setStreet(db.profile.residential_address || '');
      setCity(db.profile.residential_city || '');
      setStateCode(db.profile.residential_state || db.profile.stateCode || '');
      setZip(db.profile.residential_zip || '');
      setPhone(db.profile.phone || '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillKey]);

  const input: PrePlayOnboardingInput = useMemo(
    () => ({
      displayName,
      dateOfBirth,
      legalFirstName: legalFirstName || derived.first,
      legalLastName: legalLastName || derived.last,
      street,
      city,
      state: stateCode,
      zip,
      phone,
      termsAgreed,
      signature,
    }),
    [displayName, dateOfBirth, legalFirstName, legalLastName, street, city, stateCode, zip, phone, termsAgreed, signature, derived.first, derived.last],
  );

  const handleNext = () => {
    const validation = validatePrePlayStepOne(input);
    if (validation) {
      setError(validation);
      return;
    }
    setError('');
    setStep(2);
  };

  const handleSubmit = async () => {
    if (saving) return;
    setError('');
    if (!termsAgreed) {
      setError('Review and agree to the Terms & Skill-Gaming Rules before continuing.');
      return;
    }
    if (!signature.trim()) {
      setError('Type your full legal name as your Electronic Signature.');
      return;
    }
    const signedName = mode === 'updated' ? storedFullName : fullLegalName(input);
    if (signature.trim().replace(/\s+/g, ' ').toLowerCase() !== signedName.trim().replace(/\s+/g, ' ').toLowerCase()) {
      setError('Your Electronic Signature must match your verified legal first and last name.');
      return;
    }
    if (mode === 'first') {
      const validation = validatePrePlayOnboarding(input, activeVersion);
      if (validation) {
        setError(validation);
        return;
      }
    }
    setSaving(true);
    const result = await completePrePlayOnboarding({
      ...input,
      legalFirstName: input.legalFirstName.trim() || derived.first,
      legalLastName: input.legalLastName.trim() || derived.last,
      signature: signature.trim(),
    });
    setSaving(false);
    if (!result.ok) {
      setError(result.error ?? 'Could not save your onboarding record. Try again.');
    }
  };

  const isUpdated = mode === 'updated';
  const title = isUpdated
    ? `Updated Terms & Skill-Gaming Rules (v${activeVersion})`
    : '2-Step Pre-Play Onboarding';

  return (
    <Modal
      open={open}
      onClose={closePrePlayOnboarding}
      size="lg"
      dismissible
      className="onboarding-modal preplay-modal"
      labelledBy="preplay-title"
    >
      <div className="preplay-shell">
        <div className="preplay-head">
          <div>
            <span className="eyebrow">
              <ShieldCheck size={13} /> PRE-PLAY COMPLIANCE GATE // TERMS v{activeVersion}
            </span>
            <h2 id="preplay-title">{title}</h2>
            <p className="onboarding-lead">
              {isUpdated
                ? 'The Owner has published updated Terms & Skill-Gaming Rules. Review the new version, check the agreement box, and re-enter your full legal name to e-sign before your next deposit, H2H match, or tournament entry.'
                : step === 1
                  ? 'Step 1 of 2 — Account & Age Verification. Lobby browsing and /watch live matches stay open; a completed onboarding and signed Terms are required before deposit, H2H play, or tournament entry.'
                  : 'Step 2 of 2 — Verified Legal Identity & Electronic Signature. Your verified legal identity is used for payout compliance and is never shown publicly.'}
            </p>
          </div>
          <ModalClose onClose={closePrePlayOnboarding} />
        </div>

        {!isUpdated && (
          <div className="onboarding-step">
            <span className="onboarding-step-dot" />
            {step === 1 ? 'STEP 01 / 02 · ACCOUNT & AGE VERIFICATION' : 'STEP 02 / 02 · VERIFIED LEGAL IDENTITY & E-SIGNATURE'}
          </div>
        )}

        {isUpdated ? (
          <div className="preplay-form">
            <div className="preplay-identity-note">
              <UserRound size={15} />
              <span>
                Signing as verified legal name <strong>{storedFullName}</strong>
              </span>
            </div>
          </div>
        ) : step === 1 ? (
          <div className="preplay-grid">
            <label className="field-block">
              <span className="field-label">Competitor Display Name</span>
              <input
                className="field-input"
                type="text"
                value={displayName}
                maxLength={40}
                autoComplete="nickname"
                onChange={(event) => {
                  setDisplayName(event.target.value);
                  setError('');
                }}
                placeholder="How competitors see you in lobbies"
              />
            </label>
            <label className="field-block">
              <span className="field-label">Date of Birth (18+ required)</span>
              <input
                className="field-input"
                type="date"
                value={dateOfBirth}
                max={new Date().toISOString().slice(0, 10)}
                onChange={(event) => {
                  setDateOfBirth(event.target.value);
                  setError('');
                }}
              />
            </label>
            <p className="field-hint preplay-full">
              <BadgeCheck size={14} /> You must be at least 18 years old to compete for cash prizes. Date of Birth is
              validated before Step 2.
            </p>
          </div>
        ) : (
          <>
            <div className="preplay-grid">
              <label className="field-block">
                <span className="field-label">Verified Legal First Name</span>
                <input
                  className="field-input"
                  type="text"
                  value={legalFirstName}
                  autoComplete="given-name"
                  onChange={(event) => {
                    setLegalFirstName(event.target.value);
                    setError('');
                  }}
                />
              </label>
              <label className="field-block">
                <span className="field-label">Verified Legal Last Name</span>
                <input
                  className="field-input"
                  type="text"
                  value={legalLastName}
                  autoComplete="family-name"
                  onChange={(event) => {
                    setLegalLastName(event.target.value);
                    setError('');
                  }}
                />
              </label>
              <label className="field-block preplay-full">
                <span className="field-label">Residential Street Address</span>
                <input
                  className="field-input"
                  type="text"
                  value={street}
                  autoComplete="street-address"
                  onChange={(event) => {
                    setStreet(event.target.value);
                    setError('');
                  }}
                />
              </label>
              <label className="field-block">
                <span className="field-label">City</span>
                <input
                  className="field-input"
                  type="text"
                  value={city}
                  autoComplete="address-level2"
                  onChange={(event) => {
                    setCity(event.target.value);
                    setError('');
                  }}
                />
              </label>
              <label className="field-block">
                <span className="field-label">State</span>
                <select
                  className="field-input"
                  value={stateCode}
                  autoComplete="address-level1"
                  onChange={(event) => {
                    setStateCode(event.target.value);
                    setError('');
                  }}
                >
                  <option value="">Select state</option>
                  {STATE_OPTIONS.map(([name, code]) => (
                    <option key={code} value={code}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field-block">
                <span className="field-label">ZIP Code</span>
                <input
                  className="field-input"
                  type="text"
                  inputMode="numeric"
                  maxLength={10}
                  value={zip}
                  autoComplete="postal-code"
                  onChange={(event) => {
                    setZip(event.target.value);
                    setError('');
                  }}
                />
              </label>
              <label className="field-block">
                <span className="field-label">Phone Number</span>
                <input
                  className="field-input"
                  type="tel"
                  value={phone}
                  autoComplete="tel"
                  onChange={(event) => {
                    setPhone(event.target.value);
                    setError('');
                  }}
                />
              </label>
            </div>

            <div className="preplay-notice" role="note">
              <ShieldCheck size={16} />
              <strong>{PAYOUT_BANK_MATCH_NOTICE}</strong>
            </div>
          </>
        )}

        {(isUpdated || step === 2) && (
          <div className="preplay-terms-block">
            <div className="preplay-terms-head">
              <span className="eyebrow">
                <FileSignature size={13} /> TERMS OF SERVICE &amp; SKILL-GAMING RULES · v{activeVersion}
              </span>
              <span className="preplay-terms-sub">Scroll to review</span>
            </div>
            <div className="preplay-terms-box" tabIndex={0} aria-label={`Terms & Skill-Gaming Rules version ${activeVersion}`}>
              {termsContent.trim() ? (
                <div className="preplay-terms-text">{termsContent}</div>
              ) : (
                <div className="preplay-terms-empty">
                  <strong>Terms &amp; Skill-Gaming Rules text has not been published yet.</strong>
                  <span>
                    The platform Owner can paste the lawyer-drafted Terms in Staff Console → Terms &amp; Rules. No legal
                    boilerplate is generated by VANTA.
                  </span>
                </div>
              )}
            </div>

            <label className={`age-check ${termsAgreed ? 'checked' : ''}`}>
              <input
                type="checkbox"
                checked={termsAgreed}
                onChange={(event) => {
                  setTermsAgreed(event.target.checked);
                  setError('');
                }}
              />
              <span className="custom-check" aria-hidden="true">
                {termsAgreed && <Check size={15} strokeWidth={3} />}
              </span>
              <span className="age-check-copy">
                <strong>
                  I have read and agree to the Terms of Service &amp; Skill-Gaming Rules v{activeVersion}.
                </strong>
                <span>I consent to use an electronic signature for this acceptance.</span>
              </span>
            </label>

            <label className="field-block">
              <span className="field-label">
                <FileSignature size={13} /> Electronic Signature — type your full verified legal name
              </span>
              <input
                className="field-input preplay-signature-input"
                type="text"
                value={signature}
                autoComplete="off"
                placeholder={isUpdated ? storedFullName : 'Full legal first and last name'}
                onChange={(event) => {
                  setSignature(event.target.value);
                  setError('');
                }}
              />
            </label>
            <p className="field-hint">
              Typing your full legal name and submitting creates an electronic signature record (signed legal name,
              version, UTC timestamp, and IP address). The record is stored for compliance and is only visible to
              authorized Staff in the Player Inspector.
            </p>
          </div>
        )}

        {error && (
          <div className="form-error" role="alert">
            <AlertTriangle size={15} />
            {error}
          </div>
        )}

        <div className="preplay-actions">
          {!isUpdated && step === 2 ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setStep(1);
                setError('');
              }}
              disabled={saving}
            >
              <ArrowLeft size={15} /> Back
            </button>
          ) : (
            <button type="button" className="btn btn-ghost" onClick={closePrePlayOnboarding} disabled={saving}>
              Not now
            </button>
          )}
          {!isUpdated && step === 1 ? (
            <button type="button" className="btn btn-primary" onClick={handleNext}>
              Continue to Step 2 <ArrowRight size={15} />
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleSubmit()}
              disabled={saving || !termsAgreed || !signature.trim()}
            >
              <FileSignature size={15} />
              {saving ? 'Saving…' : isUpdated ? 'Re-Sign Updated Terms' : 'Complete Onboarding & E-Sign'}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
