import type {
  AffiliateCommission,
  AppDatabase,
  MonetizationSettings,
  PayoutBucket,
  PlatformSettings,
  SpendSplit,
  VipPerk,
  WalletState,
} from '../types';
import { monthKey, round2 } from './format';
import { h2hFeeAmount, pctLabel } from './fees';
import { addEntryFeeTotals, syncWalletLedger } from './walletLedger';

/**
 * Defaults mirror the seeded `monetization_settings` row. Live math always
 * reads the Owner-configured settings from the database.
 */
export const DEFAULT_VIP_PERKS: VipPerk[] = [
  {
    id: 'perk_badge',
    icon: 'crown',
    label: 'VIP Gold Profile Badge',
    detail: 'Stand out in lobbies, match rooms and player cards with an animated gold VIP crest.',
    enabled: true,
  },
  {
    id: 'perk_withdrawals',
    icon: 'banknote',
    label: 'Unlimited Free Standard Withdrawals',
    detail: 'Withdraw to your linked payout bank account as often as you like — no extra withdrawal fees, ever.',
    enabled: true,
  },
  {
    id: 'perk_disputes',
    icon: 'shield',
    label: 'Priority Dispute Review',
    detail: 'Disputed matches jump to the front of the support queue with senior review.',
    enabled: true,
  },
  {
    id: 'perk_support',
    icon: 'headset',
    label: 'Priority Support Desk',
    detail: 'Front-of-queue live chat and email support, 24/7.',
    enabled: false,
  },
];

export const DEFAULT_MONETIZATION_SETTINGS: MonetizationSettings = {
  tierName: 'VIP Pass',
  priceMonthly: 19.99,
  vipActive: true,
  cashbackPct: 2,
  cashbackBucket: 'play_credits',
  vipFreeWithdrawalsUnlimited: true,
  vipFreeWithdrawals: 1,
  // Both standard referral tiers credit Play Credits (play-through required to withdraw).
  // Creator Partner cash commissions use their own 0x Available Cash engine instead.
  vipAffiliateBucket: 'play_credits',
  standardAffiliateBucket: 'play_credits',
  affiliateUnlockH2h: 10,
  affiliateUnlockTournaments: 10,
  affiliateCommissionPct: 2,
  perks: DEFAULT_VIP_PERKS,
  updatedAt: null,
  updatedBy: null,
};

export function bucketLabel(bucket: PayoutBucket): string {
  return bucket === 'play_credits' ? 'Play Credits' : 'Available Cash';
}

export function bucketLongLabel(bucket: PayoutBucket): string {
  return bucket === 'play_credits'
    ? 'Play Credits — Used First, Non-Withdrawable'
    : 'Available Cash — Withdrawable';
}

/* ------------------------------------------------------------------ */
/* Priority spend: unplayed deposit (1x) -> referral credits -> cash  */
/* ------------------------------------------------------------------ */

export type SpendWallet = Pick<WalletState, 'playCredits' | 'available'> & {
  unplayedDeposit?: number;
  playableBalance?: number;
};

export interface SpendPreview extends SpendSplit {
  unplayedDeposit: number;
  amount: number;
  shortfall: number;
  ok: boolean;
}

const depositOf = (wallet: { unplayedDeposit?: number }): number =>
  Math.max(0, round2(wallet.unplayedDeposit ?? 0));

const playableOf = (wallet: SpendWallet): number =>
  round2(depositOf(wallet) + Math.max(0, round2(wallet.playCredits)) + Math.max(0, round2(wallet.available)));

/** Split `amount` across unplayed deposit first, then referral Play Credits, then withdrawable cash. */
export function spendPreview(wallet: SpendWallet, amount: number): SpendPreview {
  const total = Math.max(0, round2(amount));
  const deposit = depositOf(wallet);
  const credits = Math.max(0, round2(wallet.playCredits));
  const cash = Math.max(0, round2(wallet.available));
  const fromDeposit = round2(Math.min(deposit, total));
  const afterDeposit = round2(total - fromDeposit);
  const fromPlayCredits = round2(Math.min(credits, afterDeposit));
  const remaining = round2(afterDeposit - fromPlayCredits);
  const fromCash = round2(Math.min(cash, remaining));
  const shortfall = round2(Math.max(0, remaining - fromCash));
  return {
    amount: total,
    unplayedDeposit: fromDeposit,
    playCredits: fromPlayCredits,
    cash: fromCash,
    shortfall,
    ok: shortfall <= 0.001,
  };
}

/** Apply a spend split to the wallet buckets and reduce the playable total. */
export function applySpend<T extends SpendWallet>(wallet: T, split: SpendSplit): T {
  const usedDeposit = round2(Math.max(0, split.unplayedDeposit ?? 0));
  const spent = round2(usedDeposit + split.playCredits + split.cash);
  const next: T = {
    ...wallet,
    unplayedDeposit: Math.max(0, round2(depositOf(wallet) - usedDeposit)),
    playCredits: Math.max(0, round2(wallet.playCredits - split.playCredits)),
    available: Math.max(0, round2(wallet.available - split.cash)),
  };
  if (wallet.playableBalance !== undefined) {
    next.playableBalance = Math.max(0, round2(wallet.playableBalance - spent));
  }
  return syncWalletLedger(addEntryFeeTotals(next, spent));
}

/** Credit `amount` into a bucket. */
export function creditBucket<T extends SpendWallet>(wallet: T, bucket: PayoutBucket, amount: number): T {
  if (amount <= 0) return wallet;
  const next: T =
    bucket === 'play_credits'
      ? { ...wallet, playCredits: round2(wallet.playCredits + amount) }
      : { ...wallet, available: round2(wallet.available + amount) };
  if (wallet.playableBalance !== undefined) {
    next.playableBalance = round2(wallet.playableBalance + amount);
  }
  return syncWalletLedger(next);
}

/**
 * Refund an entry exactly as it was funded: deposit back to unplayed deposit,
 * Play Credits back to play credits, and cash back to withdrawable cash.
 */
export function refundSplit<T extends SpendWallet>(
  wallet: T,
  amount: number,
  split: SpendSplit | null | undefined,
  fallbackBucket: PayoutBucket = 'available_cash',
): T {
  if (!split) return creditBucket(wallet, fallbackBucket, round2(amount));
  const depositPart = round2(Math.max(0, split.unplayedDeposit ?? 0));
  const creditsPart = round2(Math.max(0, split.playCredits));
  const cashPart = round2(Math.max(0, split.cash));
  const next: T = {
    ...wallet,
    unplayedDeposit: round2(depositOf(wallet) + depositPart),
    playCredits: round2(wallet.playCredits + creditsPart),
    available: round2(wallet.available + cashPart),
  };
  if (wallet.playableBalance !== undefined) {
    next.playableBalance = round2(wallet.playableBalance + depositPart + creditsPart + cashPart);
  }
  return syncWalletLedger(next);
}

/**
 * Human copy for an entry split, e.g. `Using $2.00 Unplayed Deposit + $3.50 Play Credits + $6.50 Available Cash`.
 * A `$0` total is a free entry; a positive total that the split does not cover is a shortfall.
 */
export function splitSentence(split: SpendSplit | null | undefined, total?: number): string {
  const deposit = round2(split?.unplayedDeposit ?? 0);
  const credits = round2(split?.playCredits ?? 0);
  const cash = round2(split?.cash ?? 0);
  const covered = round2(deposit + credits + cash);
  const due = total === undefined ? covered : round2(total);
  if (due <= 0) return 'Free entry — no wallet deduction';
  if (covered <= 0) {
    return 'No balance available — Unplayed Deposit, Play Credits and Available Cash are all $0.00';
  }
  const parts: string[] = [];
  if (deposit > 0) parts.push(`${fmt(deposit)} Unplayed Deposit`);
  if (credits > 0) parts.push(`${fmt(credits)} Play Credits`);
  if (cash > 0) parts.push(`${fmt(cash)} Available Cash`);
  const base = `Using ${parts.join(' + ')}`;
  if (covered < due - 0.004) {
    const short = round2(due - covered);
    return `${base} · shortfall of ${fmt(short)} — add funds to lock this entry`;
  }
  return base;
}

function fmt(value: number): string {
  return `$${round2(value).toFixed(2)}`;
}

/* ------------------------------------------------------------------ */
/* VIP perks, cashback & withdrawal allowances                        */
/* ------------------------------------------------------------------ */

/**
 * Free standard withdrawals per month for a player. Infinity means unlimited.
 * VIPs get the Owner-configured allowance (unlimited by default); Standard
 * users keep the platform default (`settings.freeMonthlyWithdrawals`).
 */
export function freeWithdrawalsPerMonth(
  isVipMember: boolean,
  settings: PlatformSettings,
  monetization: MonetizationSettings,
): number {
  if (isVipMember) {
    return monetization.vipFreeWithdrawalsUnlimited
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.floor(monetization.vipFreeWithdrawals));
  }
  return Math.max(0, Math.floor(settings.freeMonthlyWithdrawals));
}

export function effectiveWithdrawalFee(
  usedThisMonth: number,
  isVipMember: boolean,
  settings: PlatformSettings,
  monetization: MonetizationSettings,
): number {
  const allowance = freeWithdrawalsPerMonth(isVipMember, settings, monetization);
  if (!Number.isFinite(allowance)) return 0;
  return usedThisMonth >= allowance ? settings.extraWithdrawalFee : 0;
}

/** Remaining free withdrawals for display; `null` means unlimited. */
export function freeWithdrawalsRemaining(
  usedThisMonth: number,
  isVipMember: boolean,
  settings: PlatformSettings,
  monetization: MonetizationSettings,
): number | null {
  const allowance = freeWithdrawalsPerMonth(isVipMember, settings, monetization);
  if (!Number.isFinite(allowance)) return null;
  return Math.max(0, allowance - usedThisMonth);
}

/**
 * VIP cashback on a completed paid H2H match: pct of the player's OWN entry fee
 * (not the prize pool), capped at the platform's H2H cut on that entry (entry × h2hFeePct).
 * Default 10% cut − 2% cashback = 8% net retained by the platform.
 */
export function h2hVipCashback(
  entryFee: number,
  settings: PlatformSettings,
  monetization: MonetizationSettings,
): number {
  if (entryFee <= 0 || monetization.cashbackPct <= 0) return 0;
  const cut = round2(entryFee * (settings.h2hFeePct / 100));
  return round2(Math.min(cut, entryFee * (monetization.cashbackPct / 100)));
}

/** VIP cashback on a paid tournament entry: pct of the entry fee, capped at the platform's tournament cut. */
export function tournamentVipCashback(
  entryFee: number,
  settings: PlatformSettings,
  monetization: MonetizationSettings,
): number {
  if (entryFee <= 0 || monetization.cashbackPct <= 0) return 0;
  const cut = round2(entryFee * (settings.tournamentFeePct / 100));
  return round2(Math.min(cut, entryFee * (monetization.cashbackPct / 100)));
}

/** Net platform fee left after VIP cashback on H2H, e.g. 10% cut − 2% cashback = 8% net. */
export function netH2hPlatformFeePct(
  settings: PlatformSettings,
  monetization: MonetizationSettings,
): number {
  const gross = settings.h2hFeePct;
  const cashback = Math.min(monetization.cashbackPct, gross);
  return Math.round((gross - cashback) * 100) / 100;
}

/* ------------------------------------------------------------------ */
/* Affiliate program                                                  */
/* ------------------------------------------------------------------ */

/** Commission base for a paid H2H match: the prize pool (both entries). */
export function h2hAffiliateBase(entryFee: number): number {
  return round2(entryFee * 2);
}

/** Commission base for a paid tournament: the entry fee. */
export function tournamentAffiliateBase(entryFee: number): number {
  return round2(entryFee);
}

export function affiliateCommissionAmount(
  base: number,
  monetization: MonetizationSettings,
): number {
  if (base <= 0 || monetization.affiliateCommissionPct <= 0) return 0;
  return round2(base * (monetization.affiliateCommissionPct / 100));
}

/** Exact free-tier unlock rules: 10 settled paid H2H matches OR 10 settled paid tournament entries. */
export const FREE_REFERRAL_H2H_TARGET = 10;
export const FREE_REFERRAL_TOURNAMENT_TARGET = 10;

export interface AffiliateProgress {
  paidH2h: number;
  paidTournaments: number;
  h2hTarget: number;
  tournamentTarget: number;
  h2hPct: number;
  tournamentPct: number;
  unlocked: boolean;
  /** Active VIP Pass subscribers (and Complimentary Creator VIP) unlock instantly. */
  vipInstant: boolean;
  h2hDone: boolean;
  tournamentDone: boolean;
}

/**
 * Gate progress for the free tier: settled paid H2H matches + settled paid
 * tournament entries. The target is always 10 on either path. Instant VIP
 * (including Complimentary Creator VIP) skips the milestone wait; the Creator
 * Partner tier is always instant with 0x Available Cash regardless of this gate.
 */
export function affiliateProgress(
  db: Pick<AppDatabase, 'matches' | 'tournaments' | 'monetization'> & {
    membership?: { active: boolean };
  },
): AffiliateProgress {
  const paidH2h = db.matches.filter(
    (match) => match.status === 'completed' && match.entryFee > 0,
  ).length;
  const paidTournaments = db.tournaments.filter(
    (tournament) =>
      tournament.entryFee > 0 &&
      tournament.status === 'completed' &&
      tournament.registeredPlayers.some((player) => player.isUser),
  ).length;
  const h2hTarget = FREE_REFERRAL_H2H_TARGET;
  const tournamentTarget = FREE_REFERRAL_TOURNAMENT_TARGET;
  const h2hDone = paidH2h >= h2hTarget;
  const tournamentDone = paidTournaments >= tournamentTarget;
  const vipInstant = Boolean(db.membership?.active);
  return {
    paidH2h,
    paidTournaments,
    h2hTarget,
    tournamentTarget,
    h2hPct: Math.min(100, (paidH2h / h2hTarget) * 100),
    tournamentPct: Math.min(100, (paidTournaments / tournamentTarget) * 100),
    unlocked: vipInstant || h2hDone || tournamentDone,
    vipInstant,
    h2hDone,
    tournamentDone,
  };
}

/**
 * Standard (VIP and unlocked Free) referral rewards always land in Play
 * Credits (Bonus Balance) with play-through required in paid matches before
 * winnings can be withdrawn. Creator commissions are handled separately and
 * credit Available Cash at 0x play-through.
 */
export function affiliatePayoutBucket(
  _isVipMember: boolean,
  _monetization: MonetizationSettings,
): PayoutBucket {
  return 'play_credits';
}

export interface AffiliateFriendEarnings {
  allTime: number;
  month: number;
}

export interface AffiliateEarningsSummary {
  /** Credited commissions that belong to friends in this player's referral list. */
  credited: AffiliateCommission[];
  /** Blocked attempts from referred friends; never included in totals. */
  blocked: AffiliateCommission[];
  allTime: number;
  month: number;
  monthKey: string;
  monthCommissionCount: number;
  fromH2h: number;
  fromTournaments: number;
  inPlayCredits: number;
  inCash: number;
  byFriend: Record<string, AffiliateFriendEarnings>;
  earningFriends: number;
}

/**
 * Affiliate earnings report for the Refer & Earn page.
 *
 * The 2% commission only ever counts for people on the player's referred
 * friends list. Any ledger row that cannot be matched to a referred friend is
 * excluded from all totals, per-friend earnings and the ledger view. Monthly
 * totals use the current calendar month. Blocked attempts are never counted as
 * earnings.
 */
export function affiliateEarningsSummary(
  db: Pick<AppDatabase, 'affiliate'>,
  now = Date.now(),
): AffiliateEarningsSummary {
  const friendById = new Map(db.affiliate.friends.map((friend) => [friend.id, friend]));
  const friendByName = new Map(
    db.affiliate.friends.map((friend) => [friend.username.trim().toLowerCase(), friend]),
  );
  const byFriend: Record<string, AffiliateFriendEarnings> = {};
  for (const friend of db.affiliate.friends) byFriend[friend.id] = { allTime: 0, month: 0 };

  const currentMonth = monthKey(now);
  const credited: AffiliateCommission[] = [];
  const blocked: AffiliateCommission[] = [];
  let allTime = 0;
  let month = 0;
  let monthCommissionCount = 0;
  let fromH2h = 0;
  let fromTournaments = 0;
  let inPlayCredits = 0;
  let inCash = 0;

  for (const item of db.affiliate.commissions) {
    // Attribute by friend id first, then username for older rows. Ignore anyone
    // who is not on this player's referred friends list.
    const referredId = friendById.has(item.friendId)
      ? item.friendId
      : friendByName.get((item.friendName ?? '').trim().toLowerCase())?.id;
    if (!referredId) continue;

    if (item.status === 'Blocked') {
      blocked.push(item);
      continue;
    }
    if (item.status !== 'Credited' || item.amount <= 0) continue;

    credited.push(item);
    const amount = round2(item.amount);
    const inCurrentMonth = monthKey(item.createdAt) === currentMonth;
    allTime = round2(allTime + amount);
    byFriend[referredId].allTime = round2(byFriend[referredId].allTime + amount);
    if (inCurrentMonth) {
      month = round2(month + amount);
      byFriend[referredId].month = round2(byFriend[referredId].month + amount);
      monthCommissionCount += 1;
    }
    if (item.source === 'h2h') fromH2h = round2(fromH2h + amount);
    else fromTournaments = round2(fromTournaments + amount);
    if (item.bucket === 'play_credits') inPlayCredits = round2(inPlayCredits + amount);
    else inCash = round2(inCash + amount);
  }

  return {
    credited,
    blocked,
    allTime,
    month,
    monthKey: currentMonth,
    monthCommissionCount,
    fromH2h,
    fromTournaments,
    inPlayCredits,
    inCash,
    byFriend,
    earningFriends: Object.values(byFriend).filter((entry) => entry.allTime > 0).length,
  };
}

export function referralLink(code: string): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://vanta.gg';
  return `${origin}/refer?ref=${encodeURIComponent(code)}`;
}

/* ------------------------------------------------------------------ */
/* Settings validation                                                */
/* ------------------------------------------------------------------ */

export function validateMonetization(
  next: MonetizationSettings,
  settings: PlatformSettings,
): string | null {
  if (!next.tierName.trim() || next.tierName.trim().length > 28) {
    return 'Tier name is required (max 28 characters).';
  }
  if (!Number.isFinite(next.priceMonthly) || next.priceMonthly < 0.99 || next.priceMonthly > 199.99) {
    return 'Monthly price must be between $0.99 and $199.99.';
  }
  if (!Number.isFinite(next.cashbackPct) || next.cashbackPct < 0 || next.cashbackPct > 50) {
    return 'VIP cashback % must be between 0 and 50.';
  }
  if (next.cashbackPct > settings.h2hFeePct) {
    return `VIP cashback % cannot exceed the ${pctLabel(settings.h2hFeePct)} H2H platform fee.`;
  }
  if (next.cashbackPct > settings.tournamentFeePct) {
    return `VIP cashback % cannot exceed the ${pctLabel(settings.tournamentFeePct)} tournament platform fee.`;
  }
  if (
    !next.vipFreeWithdrawalsUnlimited &&
    (!Number.isFinite(next.vipFreeWithdrawals) ||
      next.vipFreeWithdrawals < 0 ||
      next.vipFreeWithdrawals > 100 ||
      !Number.isInteger(next.vipFreeWithdrawals))
  ) {
    return 'VIP free withdrawals must be a whole number between 0 and 100.';
  }
  if (
    !Number.isFinite(next.affiliateUnlockH2h) ||
    next.affiliateUnlockH2h < 1 ||
    next.affiliateUnlockH2h > 100 ||
    !Number.isInteger(next.affiliateUnlockH2h)
  ) {
    return 'Paid H2H matches to unlock must be a whole number between 1 and 100.';
  }
  if (
    !Number.isFinite(next.affiliateUnlockTournaments) ||
    next.affiliateUnlockTournaments < 1 ||
    next.affiliateUnlockTournaments > 50 ||
    !Number.isInteger(next.affiliateUnlockTournaments)
  ) {
    return 'Paid tournaments to unlock must be a whole number between 1 and 50.';
  }
  if (
    !Number.isFinite(next.affiliateCommissionPct) ||
    next.affiliateCommissionPct < 0 ||
    next.affiliateCommissionPct > 10
  ) {
    return 'Affiliate commission % must be between 0 and 10.';
  }
  const seen = new Set<string>();
  for (const perk of next.perks) {
    const label = perk.label.trim();
    if (!label) return 'Every VIP perk needs a label (or delete the row).';
    if (label.length > 60) return 'VIP perk labels must be 60 characters or fewer.';
    if (perk.detail.trim().length > 160) return 'VIP perk descriptions must be 160 characters or fewer.';
    const key = label.toLowerCase();
    if (seen.has(key)) return `Duplicate VIP perk: “${label}”.`;
    seen.add(key);
  }
  if (next.perks.length > 12) return 'A maximum of 12 VIP perks is supported.';
  return null;
}

/** Plain serialisable snapshot for staff audit logs. */
export function monetizationSnapshot(next: MonetizationSettings): Record<string, unknown> {
  return {
    tierName: next.tierName.trim(),
    priceMonthly: round2(next.priceMonthly),
    vipActive: next.vipActive,
    cashbackPct: round2(next.cashbackPct),
    cashbackBucket: next.cashbackBucket,
    vipFreeWithdrawalsUnlimited: next.vipFreeWithdrawalsUnlimited,
    vipFreeWithdrawals: next.vipFreeWithdrawals,
    vipAffiliateBucket: next.vipAffiliateBucket,
    standardAffiliateBucket: next.standardAffiliateBucket,
    affiliateUnlockH2h: next.affiliateUnlockH2h,
    affiliateUnlockTournaments: next.affiliateUnlockTournaments,
    affiliateCommissionPct: round2(next.affiliateCommissionPct),
    perks: next.perks.map((perk) => ({
      label: perk.label.trim(),
      detail: perk.detail.trim(),
      enabled: perk.enabled,
    })),
  };
}
