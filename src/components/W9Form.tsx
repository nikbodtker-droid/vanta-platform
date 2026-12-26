import { useMemo, useState, type FormEvent } from 'react';
import { BadgeCheck, FileCheck2, ShieldCheck } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { backendErrorMessage, submitMyW9 } from '../lib/backend';
import { formatUtcStamp } from '../lib/format';

const TAX_CLASSIFICATIONS = [
  { value: 'individual', label: 'Individual / Sole proprietor' },
  { value: 'llc', label: 'Limited liability company (LLC)' },
  { value: 's_corp', label: 'S corporation' },
  { value: 'c_corp', label: 'C corporation' },
  { value: 'partnership', label: 'Partnership' },
  { value: 'trust_estate', label: 'Trust / Estate' },
  { value: 'other', label: 'Other' },
] as const;

/**
 * Electronic Form W-9: Full Legal Name, optional Business Name, Tax Classification,
 * Mailing Address, SSN/EIN last 4, perjury certification and typed e-signature.
 * Used inside the Withdraw flow and by the Owner in the Treasury W-9 tracker.
 */
export function W9Form({
  userId,
  username,
  prefillName = '',
  submitLabel = 'Submit Electronic W-9',
  requireNote = false,
  onDone,
}: {
  userId?: string;
  username?: string;
  prefillName?: string;
  submitLabel?: string;
  requireNote?: boolean;
  onDone?: () => void;
}) {
  const { submitW9, toast } = useApp();
  const backend = useBackend();
  const [legalName, setLegalName] = useState(prefillName);
  const [businessName, setBusinessName] = useState('');
  const [taxClassification, setTaxClassification] = useState('individual');
  const [address, setAddress] = useState('');
  const [tinLast4, setTinLast4] = useState('');
  const [penaltyCertified, setPenaltyCertified] = useState(false);
  const [signature, setSignature] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const utcTimestamp = useMemo(() => new Date().toISOString(), []);
  const entityType: 'individual' | 'business' = taxClassification === 'individual' ? 'individual' : 'business';

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (legalName.trim().length < 2) {
      setError('Enter the Full Legal Name shown on your tax return (at least 2 characters).');
      return;
    }
    if (address.trim().length < 5) {
      setError('Enter the full mailing address shown on your Form W-9.');
      return;
    }
    if (!/^\d{4}$/.test(tinLast4.trim())) {
      setError('Enter the last 4 digits of your SSN or EIN (exactly 4 numbers).');
      return;
    }
    if (!penaltyCertified) {
      setError('Check the "Under penalties of perjury" certification to sign your Form W-9.');
      return;
    }
    if (signature.trim().length < 2) {
      setError('Type your full legal name as your electronic signature.');
      return;
    }
    if (requireNote && note.trim().length < 4) {
      setError('Add a short audit note (4+ characters) for the W-9 record.');
      return;
    }
    const signedAt = Date.now();
    // Signed-in player submitting their own live Form W-9: save to the live ledger.
    if (backend.signedIn && !userId) {
      if (submitting) return;
      setSubmitting(true);
      try {
        await submitMyW9({
          legalName: legalName.trim(),
          businessName: businessName.trim() || undefined,
          taxClassification,
          address: address.trim(),
          tinLast4: tinLast4.trim(),
          entityType,
          signature: signature.trim(),
          esignConsent: penaltyCertified,
          signerIp: undefined,
        });
        await backend.refresh().catch(() => {});
        setError('');
        setAddress('');
        setTinLast4('');
        setNote('');
        setSignature('');
        setPenaltyCertified(false);
        toast('Electronic Form W-9 saved. Withdrawal approvals are unblocked for this tax year.', 'success');
        onDone?.();
      } catch (err) {
        setError(backendErrorMessage(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }
    const result = submitW9({
      userId,
      username,
      legalName,
      businessName: businessName.trim() || undefined,
      taxClassification,
      address,
      tinLast4,
      entityType,
      signature: signature.trim(),
      esignConsent: penaltyCertified,
      signerIp: undefined,
      note: note.trim() || undefined,
    });
    if (!result.ok) {
      setError(result.error ?? 'Could not save Form W-9.');
      return;
    }
    setError('');
    setAddress('');
    setTinLast4('');
    setNote('');
    setSignature('');
    setPenaltyCertified(false);
    onDone?.();
  };

  return (
    <form className="w9-form" onSubmit={handleSubmit}>
      <div className="w9-form-head">
        <span className="w9-form-icon">
          <FileCheck2 size={18} />
        </span>
        <div>
          <strong>Electronic Form W-9{username ? ` · ${username}` : ''}</strong>
          <span>
            Required for reportable calendar-year prizes or affiliate commissions at or above the
            IRS reporting threshold. Only the last 4 digits of the SSN/EIN are stored.
          </span>
        </div>
      </div>
      <div className="w9-grid">
        <label className="w9-field">
          <span>Full Legal Name (as shown on tax return) *</span>
          <input
            className="field-input"
            value={legalName}
            onChange={(event) => {
              setLegalName(event.target.value);
              setError('');
            }}
            placeholder="First and last name or business name"
            maxLength={80}
            autoComplete="name"
          />
        </label>
        <label className="w9-field">
          <span>Business Name (optional)</span>
          <input
            className="field-input"
            value={businessName}
            onChange={(event) => {
              setBusinessName(event.target.value);
              setError('');
            }}
            placeholder="Disregarded entity / business name (optional)"
            maxLength={80}
            autoComplete="organization"
          />
        </label>
        <label className="w9-field">
          <span>Tax Classification *</span>
          <select
            className="field-select"
            value={taxClassification}
            onChange={(event) => {
              setTaxClassification(event.target.value);
              setError('');
            }}
          >
            {TAX_CLASSIFICATIONS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label className="w9-field">
          <span>SSN or EIN — last 4 digits (masked) *</span>
          <input
            className="field-input"
            inputMode="numeric"
            value={tinLast4}
            onChange={(event) => {
              setTinLast4(event.target.value.replace(/\D/g, '').slice(0, 4));
              setError('');
            }}
            placeholder="•••• 1234"
            maxLength={4}
            autoComplete="off"
          />
          {/^\d{4}$/.test(tinLast4) && (
            <em className="adm-hint">Stored masked as ••••{tinLast4} (w9_tin_last4)</em>
          )}
        </label>
        <label className="w9-field w9-field-wide">
          <span>Mailing Address *</span>
          <input
            className="field-input"
            value={address}
            onChange={(event) => {
              setAddress(event.target.value);
              setError('');
            }}
            placeholder="Street address, City, State ZIP"
            maxLength={160}
            autoComplete="street-address"
          />
        </label>
        <label className="w9-field w9-field-wide w9-certify">
          <input
            type="checkbox"
            checked={penaltyCertified}
            onChange={(event) => {
              setPenaltyCertified(event.target.checked);
              setError('');
            }}
          />
          <span>
            <strong>Under penalties of perjury</strong>, I certify that I have examined this
            Electronic Form W-9 and that the information provided is true, correct, and complete.
          </span>
        </label>
        <label className="w9-field w9-field-wide">
          <span>Typed E-Signature (type your full legal name) *</span>
          <input
            className="field-input"
            value={signature}
            onChange={(event) => {
              setSignature(event.target.value);
              setError('');
            }}
            placeholder="Your typed legal signature"
            maxLength={80}
            autoComplete="off"
          />
          <em className="adm-hint">
            UTC timestamp: {formatUtcStamp(utcTimestamp)} · IP captured on submit
          </em>
        </label>
        {requireNote && (
          <label className="w9-field w9-field-wide">
            <span>Owner audit note *</span>
            <input
              className="field-input"
              value={note}
              onChange={(event) => {
                setNote(event.target.value);
                setError('');
              }}
              placeholder="e.g. Signed W-9 received by email and verified by Owner"
              maxLength={140}
            />
          </label>
        )}
      </div>
      {error && (
        <p className="w9-error" role="alert">
          {error}
        </p>
      )}
      <div className="w9-actions">
        <button type="submit" className="btn btn-primary btn-sm" disabled={submitting}>
          <BadgeCheck size={15} /> {submitting ? 'Saving…' : submitLabel}
        </button>
        <span className="w9-secure">
          <ShieldCheck size={12} /> Last 4 digits only · UTC timestamp + IP logged to the audit trail
        </span>
      </div>
    </form>
  );
}
