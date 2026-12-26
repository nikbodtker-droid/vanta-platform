import type { PlatformSettings, PrizePoolMode, Tournament } from '../types';
import { round2 } from './format';

/**
 * Defaults mirror the seeded `platform_settings` row. They are only used for
 * fresh installs and previews; live math always reads the database settings.
 */
export const DEFAULT_PLATFORM_SETTINGS: PlatformSettings = {
  h2hFeePct: 10,
  tournamentFeePct: 10,
  achFeePct: 0.5,
  achFeeCap: 5,
  minDeposit: 10,
  minWithdrawal: 0,
  freeMonthlyWithdrawals: 1,
  extraWithdrawalFee: 1.5,
  maxDeposit: 5000,
  highDollarPayoutThreshold: 250,
  irsW9Threshold: 2000,
  termsVersion: '1.0',
  termsContent: '',
  termsUpdatedAt: null,
  emergency: {
    pauseEntries: false,
    pauseDeposits: false,
    pauseWithdrawals: false,
    message: '',
    updatedAt: null,
    updatedBy: null,
  },
  updatedAt: null,
  updatedBy: null,
};

/** Head-to-head prize pool = both players' entries. */
export function h2hPot(entryFee: number): number {
  return round2(entryFee * 2);
}

/** Platform keeps `h2hFeePct` of the prize pool. */
export function h2hFeeAmount(pot: number, settings: PlatformSettings): number {
  return round2(pot * (settings.h2hFeePct / 100));
}

export function h2hNetPayout(pot: number, settings: PlatformSettings): number {
  return round2(pot - h2hFeeAmount(pot, settings));
}

/** Standard payment processor pass-through: 1.5% + $0.25, added on top at checkout. */
export const PAYMENT_PROCESSOR_PCT = 1.5;
export const PAYMENT_PROCESSOR_FIXED = 0.25;
export const PAYMENT_PROCESSOR_LABEL = 'Payment Processor Fee (1.5% + $0.25 pass-through)';
export const PAYMENT_PROCESSOR_NOTE =
  'A standard 1.5% + $0.25 Payment Processor fee is added at checkout so 100% of your deposit goes directly into your playable wallet.';

/** Total charged to the bank: round((deposit + $0.25) / (1 - 1.5%), 2). */
export function paymentProcessorTotal(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return round2((amount + PAYMENT_PROCESSOR_FIXED) / (1 - PAYMENT_PROCESSOR_PCT / 100));
}

/** Processing fee = Total Bank Debit - Deposit Amount. */
export function paymentProcessorFee(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return round2(paymentProcessorTotal(amount) - amount);
}

/** Deposit processing fee. Kept provider-agnostic for existing callers. */
export function achDepositFee(amount: number, _settings?: PlatformSettings): number {
  return paymentProcessorFee(amount);
}

/** First `freeMonthlyWithdrawals` withdrawals each month are free. */
export function withdrawalFee(usedThisMonth: number, settings: PlatformSettings): number {
  return usedThisMonth >= settings.freeMonthlyWithdrawals ? settings.extraWithdrawalFee : 0;
}

export interface TournamentFinanceResult {
  entrants: number;
  gross: number;
  fee: number;
  /** Pool paid to the podium: guaranteed $X for fixed events, else dynamic pool. */
  pool: number;
  mode: PrizePoolMode;
  /** Fixed pool for guaranteed events, null for dynamic events. */
  guaranteed: number | null;
  /** Pool the collected entry fees alone would fund (entrants × fee × (1 − fee_pct)). */
  dynamicPool: number;
  /** Platform-funded shortfall between the guaranteed pool and collected entry fees. */
  platformTopUp: number;
}

/**
 * Tournament prize pool.
 * Dynamic: entrants * entry_fee * (1 - fee_pct).
 * Guaranteed: a fixed $X paid regardless of entrants; the platform covers any shortfall.
 */
export function tournamentFinance(
  entrants: number,
  entryFee: number,
  settings: PlatformSettings,
  mode: PrizePoolMode = 'dynamic',
  guaranteedPool: number | null = null,
): TournamentFinanceResult {
  const gross = round2(entrants * entryFee);
  const fee = round2(gross * (settings.tournamentFeePct / 100));
  const dynamicPool = round2(gross - fee);
  const fixed =
    mode === 'guaranteed' && guaranteedPool !== null && Number.isFinite(guaranteedPool) && guaranteedPool > 0
      ? round2(guaranteedPool)
      : null;
  const pool = fixed !== null ? fixed : dynamicPool;
  return {
    entrants,
    gross,
    fee,
    pool,
    mode: fixed !== null ? 'guaranteed' : 'dynamic',
    guaranteed: fixed,
    dynamicPool,
    platformTopUp: fixed !== null ? round2(Math.max(0, fixed - dynamicPool)) : 0,
  };
}

/** Finance for a live tournament row (reads its guaranteed/dynamic prize pool mode). */
export function tournamentFinanceFor(
  tournament: Pick<Tournament, 'registeredPlayers' | 'entryFee' | 'prizePoolMode' | 'guaranteedPrizePool'>,
  settings: PlatformSettings,
  entrantsOverride?: number,
): TournamentFinanceResult {
  return tournamentFinance(
    entrantsOverride ?? tournament.registeredPlayers.length,
    tournament.entryFee,
    settings,
    tournament.prizePoolMode ?? 'dynamic',
    tournament.guaranteedPrizePool ?? null,
  );
}

export function pctLabel(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : String(rounded)}%`;
}
