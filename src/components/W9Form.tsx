import { useState, type FormEvent } from 'react';
import { BadgeCheck, FileCheck2, ShieldCheck } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { backendErrorMessage, submitMyW9 } from '../lib/backend';

/**
 * Digital Form W-9: Legal Name, Address, SSN/EIN last 4.
 * Used by players inside the Withdraw flow and by the Owner in the Treasury
 * W-9 tracker to record a paper W-9 for a sandbox player.
 */
export function W9Form({
  userId,
  username,
  prefillName = '',
  submitLabel = 'Submit Form W-9',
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
  const [address, setAddress] = useState('');
  const [tinLast4, setTinLast4] = useState('');
  const [entityType, setEntityType] = useState<'individual' | 'business'>('individual');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (legalName.trim().length < 2) {
      setError('Enter the Legal Name shown on your tax return (at least 2 characters).');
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
    if (requireNote && note.trim().length < 4) {
      setError('Add a short audit note (4+ characters) for the W-9 record.');
      return;
    }
    // Signed-in player submitting their own live Form W-9: save to the live ledger.
    if (backend.signedIn && !userId) {
      if (submitting) return;
      setSubmitting(true);
      try {
        await submitMyW9({
          legalName: legalName.trim(),
          address: address.trim(),
          tinLast4: tinLast4.trim(),
          entityType,
        });
        await backend.refresh().catch(() => {});
        setError('');
        setAddress('');
        setTinLast4('');
        setNote('');
        toast('Form W-9 saved. Withdrawal approvals are unblocked for this tax year.', 'success');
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
      address,
      tinLast4,
      entityType,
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
    onDone?.();
  };

  return (
    <form className="w9-form" onSubmit={handleSubmit}>
      <div className="w9-form-head">
        <span className="w9-form-icon">
          <FileCheck2 size={18} />
        </span>
        <div>
          <strong>Digital Form W-9{username ? ` · ${username}` : ''}</strong>
          <span>
            Required for reportable calendar-year prizes or affiliate commissions at or above the
            reporting threshold. Only the last 4 digits of the SSN/EIN are stored.
          </span>
        </div>
      </div>
      <div className="w9-grid">
        <label className="w9-field">
          <span>Legal Name (as shown on tax return) *</span>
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
          <span>SSN or EIN — last 4 digits *</span>
          <input
            className="field-input"
            inputMode="numeric"
            value={tinLast4}
            onChange={(event) => {
              setTinLast4(event.target.value.replace(/\D/g, '').slice(0, 4));
              setError('');
            }}
            placeholder="1234"
            maxLength={4}
            autoComplete="off"
          />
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
        <label className="w9-field">
          <span>Tax classification</span>
          <select
            className="field-select"
            value={entityType}
            onChange={(event) => setEntityType(event.target.value === 'business' ? 'business' : 'individual')}
          >
            <option value="individual">Individual / Sole proprietor (SSN)</option>
            <option value="business">Business (EIN)</option>
          </select>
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
          <ShieldCheck size={12} /> Last 4 digits only · logged to the audit trail
        </span>
      </div>
    </form>
  );
}
