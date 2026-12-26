import { AlertTriangle, ArrowRight, Clock, Lock, Plus, ShieldCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import { useApp } from '../context/AppContext';
import { spendPreview } from '../lib/monetization';
import { emergencyControlsOf, entryPausedNotice } from '../lib/emergency';
import { money } from '../lib/format';
import { Modal, ModalClose } from './ui';
import { EntryPaymentNote } from './EntryPaymentNote';

/**
 * Shared entry confirmation modal for paid H2H challenges, quick matches and
 * tournament registration. Shows the exact Play Credits / Available Cash split
 * before any money moves.
 */
export function EntryConfirmModal({
  open,
  onClose,
  eyebrow,
  title,
  subtitle,
  amount,
  kind,
  meta,
  confirmLabel,
  onConfirm,
  children,
}: {
  open: boolean;
  onClose: () => void;
  eyebrow: string;
  title: string;
  subtitle?: string;
  amount: number;
  kind: 'h2h' | 'tournament';
  meta?: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  children?: ReactNode;
}) {
  const { db, openDeposit } = useApp();
  const preview = spendPreview(db.wallet, amount);
  const free = amount <= 0;
  const pauseNotice = entryPausedNotice(emergencyControlsOf(db.settings), amount, db.wallet);
  const paused = pauseNotice !== null;
  const windowMins = db.rules.matchExpirationMins;
  const windowLabel = `${windowMins % 60 === 0 ? `${windowMins / 60} hours` : `${windowMins} minutes`} (${String(Math.floor(windowMins / 60)).padStart(2, '0')}:${String(windowMins % 60).padStart(2, '0')}:00)`;
  const windowAdjective = windowMins % 60 === 0 ? `${windowMins / 60}-hour` : `${windowMins}-minute`;

  const handleConfirm = () => {
    if (!preview.ok || paused) return;
    onConfirm();
  };

  const handleAddFunds = () => {
    onClose();
    openDeposit(
      `This entry needs ${money(amount)}. Your Available Cash is ${money(db.wallet.available)} — add funds to lock your spot.`,
    );
  };

  return (
    <Modal open={open} onClose={onClose} size="md" labelledBy="entry-confirm-title" className="entry-confirm-modal">
      <div className="modal-head">
        <div>
          <span className="eyebrow">{eyebrow}</span>
          <h2 id="entry-confirm-title">{title}</h2>
          {subtitle && <p className="ec-sub">{subtitle}</p>}
        </div>
        <ModalClose onClose={onClose} />
      </div>

      <div className="modal-body ec-body">
        {pauseNotice && (
          <div className="ecb-maintenance-banner" role="alert">
            <span className="ecb-maintenance-icon">
              <AlertTriangle size={19} />
            </span>
            <div>
              <strong>NEW PAID ENTRIES ARE PAUSED</strong>
              <span>{pauseNotice}</span>
              <em>Free and Play-Credit-covered lobbies remain open. Active in-progress matches finish and settle normally.</em>
            </div>
          </div>
        )}
        {meta}
        <EntryPaymentNote amount={amount} kind={kind} />
        {children}
        {!preview.ok && (
          <p className="pay-note-foot ec-short-note">
            <Lock size={13} /> Entry stays locked until your wallet covers the full {money(amount)}.
            Add cash to Available Cash — Play Credits cannot be topped up directly.
          </p>
        )}
        <p className="ec-policy">
          <ShieldCheck size={13} /> Refunds restore your exact split: Play Credits return to Play
          Credits and cash returns to Available Cash. Prizes from a win are paid to Available Cash.
        </p>
        <div className="ec-match-rules">
          <p>
            <Clock size={13} /> Matches must be played and a score reported within{' '}
            <strong>{windowLabel}</strong> of acceptance. If no score is submitted when the{' '}
            {windowAdjective} timer expires, both players automatically receive a{' '}
            <strong>100% full refund</strong> ($0 fee). No Skill Rating penalty is applied.
          </p>
          <p>
            <ShieldCheck size={13} /> When both players report or confirm the same score, funds
            release <strong>instantly</strong> (and tournament winners advance immediately). Otherwise,
            the opponent has <strong>{db.rules.scoreConfirmMins} minutes</strong> to confirm or dispute
            before the score auto-confirms.
          </p>
        </div>
      </div>

      <div className="modal-foot">
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          Cancel
        </button>
        {paused ? (
          <button type="button" className="btn btn-cash" disabled title={pauseNotice ?? undefined}>
            <Lock size={16} /> Paid Entries Paused
          </button>
        ) : preview.ok ? (
          <button type="button" className="btn btn-cash" onClick={handleConfirm}>
            {confirmLabel}
            {!free && <span className="btn-price">{money(amount)}</span>}
            <ArrowRight size={16} />
          </button>
        ) : (
          <button type="button" className="btn btn-cash" onClick={handleAddFunds}>
            <Plus size={16} /> Add funds
          </button>
        )}
      </div>
    </Modal>
  );
}
