import type { LedgerEventType, Transaction, W9WalletStatus } from '../types';
import { round2 } from './format';

type LedgerWalletLike = {
  unplayedDeposit?: number;
  unplayedDepositBalance?: number;
  playCredits?: number;
  referralPlayCredits?: number;
  available?: number;
  withdrawableBalance?: number;
  playableBalance?: number;
  totalDeposits?: number;
  totalDepositsCurrentYear?: number;
  totalEntryFeesPaid?: number;
  totalGrossWinnings?: number;
  annualNetWinnings?: number;
  ledgerYear?: number;
  w9Status?: W9WalletStatus;
  w9SignedAt?: number | null;
  w9SignedIp?: string | null;
  w9LegalName?: string | null;
  w9BusinessName?: string | null;
  w9TaxClassification?: string | null;
  w9Address?: string | null;
  w9TinLast4?: string | null;
};

type FullWalletLike = Required<Pick<LedgerWalletLike, 'playCredits' | 'available'>> & LedgerWalletLike;

export interface WalletLedgerFields {
  playable_balance: number;
  withdrawable_balance: number;
  unplayed_deposit_balance: number;
  referral_play_credits: number;
  total_deposits: number;
  total_deposits_current_year: number;
  total_entry_fees_paid: number;
  total_gross_winnings: number;
  annual_net_winnings: number;
  w9_status: W9WalletStatus;
  w9_signed_at: number | null;
  w9_signed_ip: string | null;
  w9_legal_name: string | null;
  w9_business_name: string | null;
  w9_tax_classification: string | null;
  w9_address: string | null;
  w9_tin_last4: string | null;
}

const yearOf = (now: number): number => new Date(now).getFullYear();

/** Keep explicit bucket aliases and derived totals in sync. */
export function syncWalletLedger<T extends LedgerWalletLike>(wallet: T, now = Date.now()): T {
  const unplayedDeposit = round2(Math.max(0, wallet.unplayedDeposit ?? wallet.unplayedDepositBalance ?? 0));
  const playCredits = round2(Math.max(0, wallet.playCredits ?? wallet.referralPlayCredits ?? 0));
  const available = round2(Math.max(0, wallet.available ?? wallet.withdrawableBalance ?? 0));
  const currentYear = yearOf(now);
  const rollover = wallet.ledgerYear !== undefined && wallet.ledgerYear !== currentYear;
  const totalDeposits = round2(Math.max(0, wallet.totalDeposits ?? 0));
  const totalDepositsCurrentYear = round2(
    Math.max(0, rollover ? 0 : wallet.totalDepositsCurrentYear ?? totalDeposits),
  );
  const totalEntryFeesPaid = round2(Math.max(0, rollover ? 0 : wallet.totalEntryFeesPaid ?? 0));
  const totalGrossWinnings = round2(Math.max(0, rollover ? 0 : wallet.totalGrossWinnings ?? 0));
  const playableBalance = round2(unplayedDeposit + playCredits + available);
  const w9Status: W9WalletStatus =
    wallet.w9Status === 'verified' || wallet.w9Status === 'pending' || wallet.w9Status === 'not_required'
      ? wallet.w9Status
      : wallet.w9LegalName || wallet.w9SignedAt
        ? 'verified'
        : 'not_required';
  return {
    ...wallet,
    unplayedDeposit,
    unplayedDepositBalance: unplayedDeposit,
    playCredits,
    referralPlayCredits: playCredits,
    available,
    withdrawableBalance: available,
    playableBalance,
    totalDeposits,
    totalDepositsCurrentYear,
    totalEntryFeesPaid,
    totalGrossWinnings,
    annualNetWinnings: round2(totalGrossWinnings - totalEntryFeesPaid),
    ledgerYear: currentYear,
    w9Status,
    w9SignedAt: wallet.w9SignedAt ?? null,
    w9SignedIp: wallet.w9SignedIp ?? null,
    w9LegalName: wallet.w9LegalName ?? null,
    w9BusinessName: wallet.w9BusinessName ?? null,
    w9TaxClassification: wallet.w9TaxClassification ?? null,
    w9Address: wallet.w9Address ?? null,
    w9TinLast4: wallet.w9TinLast4 ?? null,
  } as T;
}

/** Credit a deposit amount to the playable/unplayed buckets and deposit totals. */
export function addDepositTotals<T extends FullWalletLike>(wallet: T, amount: number, now = Date.now()): T {
  const clean = round2(Math.max(0, amount));
  const base = syncWalletLedger(wallet, now);
  const next: T = {
    ...base,
    unplayedDeposit: round2(base.unplayedDeposit! + clean),
    playableBalance: round2(base.playableBalance! + clean),
    totalDeposits: round2((base.totalDeposits ?? 0) + clean),
    totalDepositsCurrentYear: round2((base.totalDepositsCurrentYear ?? 0) + clean),
  } as T;
  return syncWalletLedger(next, now);
}

/** Record entry fees paid and recompute annual net winnings. */
export function addEntryFeeTotals<T extends FullWalletLike>(wallet: T, amount: number, now = Date.now()): T {
  const clean = round2(Math.max(0, amount));
  const base = syncWalletLedger(wallet, now);
  const next: T = {
    ...base,
    totalEntryFeesPaid: round2((base.totalEntryFeesPaid ?? 0) + clean),
  } as T;
  return syncWalletLedger(next, now);
}

/** Record gross winnings and recompute annual net winnings. */
export function addGrossWinTotals<T extends FullWalletLike>(wallet: T, amount: number, now = Date.now()): T {
  const clean = round2(Math.max(0, amount));
  const base = syncWalletLedger(wallet, now);
  const next: T = {
    ...base,
    totalGrossWinnings: round2((base.totalGrossWinnings ?? 0) + clean),
  } as T;
  return syncWalletLedger(next, now);
}

/** Mirror a completed W-9 into the wallet tax summary. */
export function applyW9ToWallet<T extends LedgerWalletLike>(
  wallet: T,
  input: {
    legalName: string;
    businessName?: string | null;
    taxClassification?: string | null;
    address: string;
    tinLast4: string;
    signedAt: number;
    signedIp: string;
    status?: W9WalletStatus;
  },
): T {
  const next: T = {
    ...syncWalletLedger(wallet, input.signedAt),
    w9Status: input.status ?? 'verified',
    w9SignedAt: input.signedAt,
    w9SignedIp: input.signedIp,
    w9LegalName: input.legalName,
    w9BusinessName: input.businessName ?? null,
    w9TaxClassification: input.taxClassification ?? 'individual',
    w9Address: input.address,
    w9TinLast4: input.tinLast4,
  } as T;
  return syncWalletLedger(next, input.signedAt);
}

/** Return the full required wallet ledger snapshot. */
export function walletLedgerFields(wallet: FullWalletLike, now = Date.now()): WalletLedgerFields {
  const w = syncWalletLedger(wallet, now);
  return {
    playable_balance: w.playableBalance!,
    withdrawable_balance: w.withdrawableBalance ?? 0,
    unplayed_deposit_balance: w.unplayedDeposit ?? 0,
    referral_play_credits: w.referralPlayCredits ?? 0,
    total_deposits: w.totalDeposits ?? 0,
    total_deposits_current_year: w.totalDepositsCurrentYear ?? 0,
    total_entry_fees_paid: w.totalEntryFeesPaid ?? 0,
    total_gross_winnings: w.totalGrossWinnings ?? 0,
    annual_net_winnings: w.annualNetWinnings ?? 0,
    w9_status: w.w9Status!,
    w9_signed_at: w.w9SignedAt ?? null,
    w9_signed_ip: w.w9SignedIp ?? null,
    w9_legal_name: w.w9LegalName ?? null,
    w9_business_name: w.w9BusinessName ?? null,
    w9_tax_classification: w.w9TaxClassification ?? null,
    w9_address: w.w9Address ?? null,
    w9_tin_last4: w.w9TinLast4 ?? null,
  };
}

/** Canonical transaction_history event name for a ledger row. */
export function eventTypeOf(tx: Pick<Transaction, 'type' | 'eventType'>): LedgerEventType | null {
  if (tx.eventType) return tx.eventType;
  switch (tx.type) {
    case 'deposit':
      return 'deposit';
    case 'processor_fee':
      return 'processor_fee';
    case 'entry':
    case 'match_entry':
      return 'match_entry';
    case 'winnings':
    case 'match_win':
      return 'match_win';
    case 'fee':
    case 'platform_fee':
      return 'platform_fee';
    case 'withdrawal':
      return 'withdrawal';
    default:
      return null;
  }
}
