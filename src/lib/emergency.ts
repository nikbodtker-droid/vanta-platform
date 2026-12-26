import type { EmergencyControls, PlatformSettings, WalletState } from '../types';

/** Owner-only emergency circuit breaker keys (stored in Platform Settings). */
export type CircuitBreakerKey = 'pauseEntries' | 'pauseDeposits' | 'pauseWithdrawals';

export interface CircuitBreakerMeta {
  key: CircuitBreakerKey;
  label: string;
  title: string;
  detail: string;
  activeLabel: string;
  defaultMessage: string;
}

export const CIRCUIT_BREAKERS: CircuitBreakerMeta[] = [
  {
    key: 'pauseEntries',
    label: 'Pause New Cash Match & Tournament Entries',
    title: 'New paid H2H and Tournament entries are paused',
    detail:
      'Blocks new paid H2H and Tournament entries. Active in-progress matches finish and settle normally. Free and Play-Credit lobbies stay open.',
    activeLabel: 'ENTRIES PAUSED',
    defaultMessage:
      'New paid H2H and Tournament entries are paused for maintenance. Active matches are finishing normally, and free or Play-Credit lobbies are still open.',
  },
  {
    key: 'pauseDeposits',
    label: 'Pause Cash Deposits',
    title: 'Cash deposits are temporarily paused',
    detail:
      'Disables new cash deposit checkouts (ACH and card). Existing pending deposits and balances are not changed.',
    activeLabel: 'DEPOSITS PAUSED',
    defaultMessage:
      'Cash deposits are temporarily paused for maintenance. Your balance is safe, and existing pending deposits still clear normally.',
  },
  {
    key: 'pauseWithdrawals',
    label: 'Pause Withdrawal Releases',
    title: 'Withdrawal releases are temporarily locked',
    detail:
      'Locks Approve and Mark Paid release actions in the Withdrawals queue. Players may still submit withdrawal requests.',
    activeLabel: 'RELEASES PAUSED',
    defaultMessage:
      'Withdrawal releases are temporarily paused for maintenance. Approved payouts will release when the pause is lifted.',
  },
];

export const EMERGENCY_MESSAGE_MAX = 280;

export const EMPTY_EMERGENCY_CONTROLS: EmergencyControls = {
  pauseEntries: false,
  pauseDeposits: false,
  pauseWithdrawals: false,
  message: '',
  updatedAt: null,
  updatedBy: null,
};

/** Safe read of emergency controls, including legacy saved settings without the field. */
export function emergencyControlsOf(
  settings: Pick<PlatformSettings, 'emergency'> | null | undefined,
): EmergencyControls {
  const raw = settings?.emergency;
  return {
    pauseEntries: raw?.pauseEntries === true,
    pauseDeposits: raw?.pauseDeposits === true,
    pauseWithdrawals: raw?.pauseWithdrawals === true,
    message: typeof raw?.message === 'string' ? raw.message : '',
    updatedAt: typeof raw?.updatedAt === 'number' ? raw.updatedAt : null,
    updatedBy: typeof raw?.updatedBy === 'string' ? raw.updatedBy : null,
  };
}

export function normalizeEmergencyControls(raw: unknown): EmergencyControls {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    pauseEntries: value.pauseEntries === true,
    pauseDeposits: value.pauseDeposits === true,
    pauseWithdrawals: value.pauseWithdrawals === true,
    message: typeof value.message === 'string' ? value.message.slice(0, EMERGENCY_MESSAGE_MAX) : '',
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : null,
    updatedBy: typeof value.updatedBy === 'string' ? value.updatedBy : null,
  };
}

export function activeCircuitBreakers(controls: EmergencyControls): CircuitBreakerMeta[] {
  return CIRCUIT_BREAKERS.filter((item) => controls[item.key] === true);
}

export function hasActiveCircuitBreaker(controls: EmergencyControls): boolean {
  return controls.pauseEntries || controls.pauseDeposits || controls.pauseWithdrawals;
}

/** Owner custom message first, otherwise the breaker-specific default maintenance notice. */
export function breakerNotice(controls: EmergencyControls, key: CircuitBreakerKey): string {
  const custom = controls.message.trim();
  if (custom) return custom;
  return CIRCUIT_BREAKERS.find((item) => item.key === key)?.defaultMessage ?? 'Temporarily paused for maintenance.';
}

export function breakerMeta(key: CircuitBreakerKey): CircuitBreakerMeta {
  return CIRCUIT_BREAKERS.find((item) => item.key === key) as CircuitBreakerMeta;
}

/**
 * Entries pause check. Free entries ($0) and entries fully covered by Play Credits
 * stay open. Any entry that needs Available Cash is blocked while the breaker is ON.
 */
export function entryPausedNotice(
  controls: EmergencyControls,
  amount: number,
  wallet?: Pick<WalletState, 'playCredits'> | null,
): string | null {
  if (!controls.pauseEntries) return null;
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const playCredits = wallet?.playCredits ?? 0;
  if (playCredits >= amount) return null;
  return breakerNotice(controls, 'pauseEntries');
}

/** True when a paid entry needs a cash top-up that the entries breaker blocks. */
export function entryBreakerBlocks(
  controls: EmergencyControls,
  amount: number,
  playCreditsAvailable = 0,
): boolean {
  if (!controls.pauseEntries) return false;
  if (!Number.isFinite(amount) || amount <= 0) return false;
  return playCreditsAvailable < amount;
}

export function depositPausedNotice(controls: EmergencyControls): string | null {
  if (!controls.pauseDeposits) return null;
  return breakerNotice(controls, 'pauseDeposits');
}

export function withdrawalReleasePausedNotice(controls: EmergencyControls): string | null {
  if (!controls.pauseWithdrawals) return null;
  return breakerNotice(controls, 'pauseWithdrawals');
}

/** Live-phase guard used by pure demo actions and tests. */
export function depositBreakerMessage(settings: PlatformSettings): string | null {
  return depositPausedNotice(emergencyControlsOf(settings));
}
