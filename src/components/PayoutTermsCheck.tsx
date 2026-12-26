import { Check, ShieldCheck } from 'lucide-react';
import { teammatePayoutTermsSentence } from '../lib/teamMatch';

interface PayoutTermsCheckProps {
  id: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  sharePct: number;
  amount: number;
  scope: 'match' | 'tournament';
}

/**
 * Explicit acceptance step for Single Payer (Captain Covers Full Team Entry).
 * The invited teammate must review the custom prize split and tick the box
 * before Accept is enabled, so the team is never finalized without consent.
 */
export function PayoutTermsCheck({ id, checked, onChange, sharePct, amount, scope }: PayoutTermsCheckProps) {
  return (
    <div className="tm-terms" role="group" aria-labelledby={`${id}-title`}>
      <div className="tm-terms-head">
        <ShieldCheck size={16} aria-hidden="true" />
        <div>
          <strong id={`${id}-title`}>Prize split terms · acceptance required</strong>
          <span>Single Payer — your teammate covers 100% of the entry fee.</span>
        </div>
      </div>
      <p className="tm-terms-line">{teammatePayoutTermsSentence({ sharePct, amount, scope })}</p>
      <label className={`tm-terms-check${checked ? ' checked' : ''}`} htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span className="tm-terms-box" aria-hidden="true">
          {checked && <Check size={13} strokeWidth={3} />}
        </span>
        <span>I reviewed and accept these prize split terms.</span>
      </label>
    </div>
  );
}
