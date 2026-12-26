import type { Transaction } from '../types';
import { addBusinessDays } from './format';

export type PendingTxKind = 'ach' | 'card' | 'withdrawal';

/** Single source of truth for the exact method lines shown in Transaction History → Pending. */
export const PENDING_METHOD = {
  ach: 'GoCardless ACH — Clears in up to 5 business days',
  card: 'Card Hold — Under Review',
  withdrawal: 'Withdrawal Request — Pending Review',
} as const;

export interface PendingTxDetails {
  kind: PendingTxKind;
  /** Exact method line shown in the Pending tab. */
  method: string;
  etaLabel: string;
  eta: number;
  note: string;
  canSimulateClear: boolean;
}

/**
 * Classifies a transaction that belongs in Transaction History → Pending:
 * - GoCardless ACH bank deposits still clearing (up to 5 business days).
 * - Card deposits flagged for payment / verification review.
 * - Withdrawal requests still awaiting staff approval.
 */
export function pendingKindOf(tx: Transaction): PendingTxKind | null {
  if (tx.type === 'deposit') {
    // Terminal statuses never count as pending, even though depositMethod stays recorded.
    if (tx.status === 'Completed' || tx.status === 'Rejected' || tx.status === 'Voided') return null;
    if (tx.status === 'Card Verification / Hold') return 'card';
    if (tx.status === 'Pending ACH') return 'ach';
    // Fallback for deposits saved with a non-terminal status but no exact hold status.
    if (tx.depositMethod === 'card' || /card/i.test(`${tx.title} ${tx.detail}`)) return 'card';
    if (tx.depositMethod === 'gocardless_ach') return 'ach';
    return null;
  }
  if (tx.type === 'withdrawal' && tx.status === 'Pending Review') return 'withdrawal';
  return null;
}

export function isPendingTransaction(tx: Transaction): boolean {
  return pendingKindOf(tx) !== null;
}

/** Clearing / review details for a Pending tab row, or null when the tx is not pending. */
export function pendingTxDetails(tx: Transaction): PendingTxDetails | null {
  const kind = pendingKindOf(tx);
  if (!kind) return null;
  if (kind === 'ach') {
    return {
      kind,
      method: PENDING_METHOD.ach,
      etaLabel: 'EST. CLEAR DATE',
      eta: tx.clearsAt ?? addBusinessDays(tx.createdAt, 5),
      note: 'Funds are not yet available to play or withdraw until the GoCardless ACH deposit settles into Available Cash.',
      canSimulateClear: true,
    };
  }
  if (kind === 'card') {
    return {
      kind,
      method: PENDING_METHOD.card,
      etaLabel: 'EST. CLEAR DATE',
      eta: tx.clearsAt ?? addBusinessDays(tx.createdAt, 2),
      note: 'Funds are not yet available to play or withdraw until card verification completes and the hold settles into Available Cash.',
      canSimulateClear: true,
    };
  }
  return {
    kind,
    method: PENDING_METHOD.withdrawal,
    etaLabel: 'EST. CLEAR DATE',
    eta: addBusinessDays(tx.createdAt, 2),
    note: 'Funds are not yet available to play or withdraw until staff approve this withdrawal request.',
    canSimulateClear: false,
  };
}
