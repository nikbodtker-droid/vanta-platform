import { ordinal } from '../lib/platform';
import { MAX_PAID_PLACES } from '../lib/tournamentRules';

/**
 * Shared paid-places + prize-percentage editor used by tournament creation
 * and both Tournament Builder template editors.
 */
export function PayoutSplitEditor({
  split,
  disabled = false,
  onCountChange,
  onPercentChange,
  idPrefix,
}: {
  split: number[];
  disabled?: boolean;
  onCountChange: (count: number) => void;
  onPercentChange: (index: number, value: string) => void;
  idPrefix: string;
}) {
  return (
    <div className={`adm-split-editor ${disabled ? 'is-disabled' : ''}`}>
      <label className="adm-paid-places">
        <span>HOW MANY PLACES WIN *</span>
        <select
          className="field-input"
          value={split.length}
          disabled={disabled}
          aria-label="How many places win"
          onChange={(event) => onCountChange(Number(event.target.value))}
        >
          {Array.from({ length: MAX_PAID_PLACES }, (_, index) => index + 1).map((count) => (
            <option key={count} value={count}>
              {count} place{count === 1 ? '' : 's'} win
            </option>
          ))}
        </select>
      </label>
      <div className="adm-payout-grid">
        {split.map((pct, index) => (
          <label key={`${idPrefix}-payout-${index}`} className="adm-payout-cell">
            <span>{ordinal(index + 1)} place</span>
            <input
              className="field-input"
              type="number"
              min={0}
              max={100}
              step={1}
              value={pct}
              disabled={disabled}
              aria-label={`${ordinal(index + 1)} place prize percentage`}
              onChange={(event) => onPercentChange(index, event.target.value)}
            />
          </label>
        ))}
      </div>
    </div>
  );
}
