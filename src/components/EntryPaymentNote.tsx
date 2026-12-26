import { AlertTriangle, Coins, Crown, Info, Wallet } from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { SpendSplit } from '../types';
import {
  bucketLabel,
  h2hVipCashback,
  spendPreview,
  splitSentence,
  tournamentVipCashback,
} from '../lib/monetization';
import { money, round2 } from '../lib/format';

/**
 * Priority-spend disclosure for paid H2H and tournament entries.
 * Play Credits (non-withdrawable) are always applied first; any shortfall is
 * pulled from Available Cash. Shows the exact split before the player confirms.
 */
export function EntryPaymentNote({
  amount,
  split: fixedSplit,
  kind = 'h2h',
  showCashback = true,
  showBalances = true,
  compact = false,
}: {
  amount: number;
  /** Pre-computed split (e.g. from a completed entry). Omit to preview from the live wallet. */
  split?: SpendSplit | null;
  kind?: 'h2h' | 'tournament';
  showCashback?: boolean;
  showBalances?: boolean;
  compact?: boolean;
}) {
  const { db } = useApp();
  const preview = spendPreview(db.wallet, amount);
  const split: SpendSplit =
    fixedSplit ??
    { unplayedDeposit: preview.unplayedDeposit, playCredits: preview.playCredits, cash: preview.cash };
  const free = amount <= 0;
  const shortfall = Math.max(0, round2(amount - split.playCredits - split.cash));
  const creditsPart = round2(split.playCredits);
  const cashPart = round2(split.cash);
  const afterPlay = Math.max(0, round2(db.wallet.playCredits - creditsPart));
  const afterCash = Math.max(0, round2(db.wallet.available - cashPart));
  const plan = db.monetization;
  const cashback =
    showCashback && db.membership.active && !free
      ? kind === 'h2h'
        ? h2hVipCashback(round2(amount), db.settings, plan)
        : tournamentVipCashback(amount, db.settings, plan)
      : 0;

  return (
    <div className={`pay-note ${compact ? 'is-compact' : ''} ${shortfall > 0 ? 'is-short' : ''}`}>
      <div className="pay-note-head">
        <span className="pay-note-eyebrow">
          <Coins size={13} /> PRIORITY SPEND · UNPLAYED DEPOSIT FIRST · 1X PLAYTHROUGH
        </span>
        <span className="pay-note-total">{free ? 'FREE ENTRY' : money(amount)}</span>
      </div>

      <p className="pay-note-sentence">{splitSentence(free ? { playCredits: 0, cash: 0 } : split, amount)}</p>

      {!free && (
        <div className="pay-parts">
          {round2(split.unplayedDeposit ?? 0) > 0 && (
            <div className="pay-part credits">
              <span className="pay-part-icon">
                <Wallet size={15} />
              </span>
              <div className="pay-part-copy">
                <strong>Unplayed Deposit</strong>
                <em>Used first · 1x playthrough</em>
              </div>
              <strong className="pay-part-amount">−{money(round2(split.unplayedDeposit ?? 0))}</strong>
            </div>
          )}
          {creditsPart > 0 && (
            <div className="pay-part credits">
              <span className="pay-part-icon">
                <Coins size={15} />
              </span>
              <div className="pay-part-copy">
                <strong>Play Credits</strong>
                <em>Used first · non-withdrawable cashback &amp; bonus</em>
              </div>
              <strong className="pay-part-amount">−{money(creditsPart)}</strong>
            </div>
          )}
          {cashPart > 0 && (
            <div className="pay-part cash">
              <span className="pay-part-icon">
                <Wallet size={15} />
              </span>
              <div className="pay-part-copy">
                <strong>Available Cash</strong>
                <em>{creditsPart > 0 ? 'Pulled second for the remaining shortfall' : 'Play Credits are at $0.00 · deducted from Available Cash'}</em>
              </div>
              <strong className="pay-part-amount">−{money(cashPart)}</strong>
            </div>
          )}
        </div>
      )}

      {shortfall > 0 && (
        <div className="pay-shortfall" role="alert">
          <AlertTriangle size={15} />
          <span>
            Shortfall of <strong>{money(shortfall)}</strong>. Play Credits are exhausted and Available
            Cash is short — add funds to lock this entry.
          </span>
        </div>
      )}

      {showBalances && !free && shortfall <= 0 && (
        <div className="pay-after">
          <span>
            <Coins size={13} /> Play Credits after: <strong>{money(afterPlay)}</strong>
          </span>
          <span>
            <Wallet size={13} /> Available Cash after: <strong>{money(afterCash)}</strong>
          </span>
        </div>
      )}

      {cashback > 0 && (
        <div className="pay-cashback">
          <Crown size={14} />
          <span>
            <strong>{plan.tierName} cashback +{money(cashback)}</strong> to{' '}
            {bucketLabel(plan.cashbackBucket)} · funded from the platform cut
          </span>
        </div>
      )}

      {!free && showCashback && !db.membership.active && (
        <p className="pay-note-foot">
          <Info size={13} /> Standard account: 0% cashback and {db.settings.freeMonthlyWithdrawals}{' '}
          free withdrawal{db.settings.freeMonthlyWithdrawals === 1 ? '' : 's'} per month. Prizes
          always land in Available Cash, even when you enter with Play Credits.
        </p>
      )}
    </div>
  );
}
