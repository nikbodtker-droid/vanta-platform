import type {
  AppDatabase,
  PayoutRail,
  UserMatch,
  WithdrawalRequest,
  WithdrawalStatus,
} from '../types';
import { formatDateTime, money, monthKey, round2 } from './format';
import { effectiveWithdrawalFee, freeWithdrawalsPerMonth } from './monetization';
import { buildDemoDisciplineLogs, summarizeDisciplineLogs } from './playerIntegrity';
import { evaluatePlayerGeoCompliance, GEO_HOLD_LABEL } from './geoCompliance';
import { creatorCommissionsCash, creatorCommissionsForYear } from './creatorProgram';

export const PAYOUT_RAILS: PayoutRail[] = ['PayPal', 'Venmo', 'ACH', 'Instant Payout'];

/* ------------------------------------------------------------------ */
/* Shared withdrawal eligibility quote (Player Inspector + Withdrawals) */
/* ------------------------------------------------------------------ */

export interface WithdrawalEligibilityQuote {
  playerId: string;
  username: string;
  isOwn: boolean;
  isVip: boolean;
  available: number;
  usedThisMonth: number;
  /** Fee for the next withdrawal at the current monthly allowance. */
  nextFee: number;
  /** Net payout after the next fee. */
  net: number;
  allowance: number | null;
  freeMonthlyAllowance: number;
  freeRemaining: number | null;
  minWithdrawal: number;
  eligible: boolean;
  blockReason: string | null;
  /** Gross request amount the player is eligible to submit right now. */
  maxRequest: number;
  /** Net payout amount after fees (same quote Player Inspector displays). */
  maxNet: number;
  /** Creator Partner 2% cash commissions credited YTD (reportable on 1099-NEC). */
  creatorCommissionsYtd: number;
  /** Creator Partner 2% cash commissions inside Available Cash — 0x play-through, withdrawable 1:1. */
  creatorCommissionCash: number;
}

function playerUsername(db: AppDatabase, playerId: string): string {
  if (playerId === db.profile.id) return db.profile.username;
  const sanction = db.playerSanctions.find((item) => item.playerId === playerId);
  if (sanction?.username) return sanction.username;
  const row = db.withdrawals.find((item) => item.playerId === playerId)?.playerName;
  if (row) return row;
  return 'Player';
}

function isOwnPlayer(db: AppDatabase, playerId: string): boolean {
  return playerId === db.profile.id;
}

function playerIsVip(db: AppDatabase, playerId: string): boolean {
  return isOwnPlayer(db, playerId) ? db.membership.active : false;
}

export function resolveWithdrawalPlayerId(db: AppDatabase, item: WithdrawalRequest): string {
  return item.playerId ?? db.profile.id;
}

function usedWithdrawalsThisMonth(db: AppDatabase, playerId: string, now: number): number {
  if (isOwnPlayer(db, playerId)) {
    const key = monthKey(now);
    return db.wallet.withdrawalMonthKey === key ? Math.max(0, db.wallet.withdrawalsThisMonth) : 0;
  }
  const key = monthKey(now);
  return db.withdrawals.filter(
    (item) =>
      resolveWithdrawalPlayerId(db, item) === playerId &&
      item.status !== 'Rejected' &&
      monthKey(item.createdAt) === key,
  ).length;
}

/**
 * Single source of truth for withdrawal eligibility, fee and max payout.
 * Player Inspector, Withdrawals ledger verification and staff actions all call this.
 */
export function computeWithdrawalEligibilityQuote(
  db: AppDatabase,
  playerId: string,
  now = Date.now(),
): WithdrawalEligibilityQuote {
  const own = isOwnPlayer(db, playerId);
  const username = playerUsername(db, playerId);
  const isVip = playerIsVip(db, playerId);
  const available = round2(
    Math.max(
      0,
      own ? db.wallet.available : db.playerSanctions.find((item) => item.playerId === playerId)?.walletBalance ?? 0,
    ),
  );
  const usedThisMonth = usedWithdrawalsThisMonth(db, playerId, now);
  const allowanceRaw = freeWithdrawalsPerMonth(isVip, db.settings, db.monetization);
  const allowance = Number.isFinite(allowanceRaw) ? allowanceRaw : null;
  const nextFee = effectiveWithdrawalFee(usedThisMonth, isVip, db.settings, db.monetization);
  const net = round2(Math.max(0, available - nextFee));
  const minWithdrawal = Math.max(0, db.settings.minWithdrawal);
  const eligible = available >= minWithdrawal && net > 0;
  const blockReason = eligible
    ? null
    : available < minWithdrawal
      ? `Below the minimum withdrawal of ${money(minWithdrawal)}.`
      : 'Insufficient Available Cash.';
  const freeRemaining = allowance === null ? null : Math.max(0, allowance - usedThisMonth);
  const year = new Date(now).getFullYear();
  return {
    playerId,
    username,
    isOwn: own,
    isVip,
    available,
    usedThisMonth,
    nextFee,
    net,
    allowance,
    freeMonthlyAllowance: allowance ?? 0,
    freeRemaining,
    minWithdrawal,
    eligible,
    blockReason,
    maxRequest: eligible ? available : 0,
    maxNet: eligible ? net : 0,
    creatorCommissionsYtd: creatorCommissionsForYear(db, playerId, year),
    creatorCommissionCash: creatorCommissionsCash(db, playerId),
  };
}

/* ------------------------------------------------------------------ */
/* Pending liability summary for the Treasury custody sync pill        */
/* ------------------------------------------------------------------ */

export interface PendingWithdrawalSummary {
  total: number;
  review: number;
  owner: number;
  awaitingRelease: number;
  reviewCount: number;
  ownerCount: number;
  awaitingReleaseCount: number;
}

export function pendingWithdrawalSummary(db: AppDatabase): PendingWithdrawalSummary {
  const groups: WithdrawalStatus[] = ['Pending Review', 'Pending Owner Approval', 'Approved'];
  const sum = (status: WithdrawalStatus) =>
    round2(
      db.withdrawals
        .filter((item) => item.status === status)
        .reduce((total, item) => total + item.amount, 0),
    );
  const count = (status: WithdrawalStatus) =>
    db.withdrawals.filter((item) => item.status === status).length;
  const review = sum(groups[0]);
  const owner = sum(groups[1]);
  const awaitingRelease = sum(groups[2]);
  return {
    total: round2(review + owner + awaitingRelease),
    review,
    owner,
    awaitingRelease,
    reviewCount: count(groups[0]),
    ownerCount: count(groups[1]),
    awaitingReleaseCount: count(groups[2]),
  };
}

/* ------------------------------------------------------------------ */
/* Per-request ledger math & max eligible verification                 */
/* ------------------------------------------------------------------ */

export interface WithdrawalLedgerCheck {
  playerId: string;
  username: string;
  isVip: boolean;
  availableBefore: number;
  usedBefore: number;
  expectedFee: number;
  maxEligible: number;
  maxNet: number;
  overRequested: number;
  netDelta: number;
  discrepancy: number;
  verified: boolean;
  detail: string;
}

/**
 * Rebuilds the player's ledger at the moment this request was created, then
 * verifies Requested ≤ Max Eligible and Requested − Fee = Net.
 */
export function computeWithdrawalLedgerCheck(
  db: AppDatabase,
  item: WithdrawalRequest,
  now = Date.now(),
): WithdrawalLedgerCheck {
  const playerId = resolveWithdrawalPlayerId(db, item);
  const profile = computeWithdrawalEligibilityQuote(db, playerId, now);
  const own = profile.isOwn;
  const itemMonth = monthKey(item.createdAt);
  const currentMonth = monthKey(now);

  let availableBefore = profile.available;
  let usedBefore = 0;

  if (own) {
    const ownRequests = db.withdrawals.filter(
      (entry) => resolveWithdrawalPlayerId(db, entry) === playerId && entry.status !== 'Rejected',
    );
    const atOrAfter = ownRequests.filter(
      (entry) => entry.createdAt > item.createdAt || entry.id === item.id,
    );
    availableBefore = round2(
      profile.available + atOrAfter.reduce((total, entry) => total + entry.amount, 0),
    );
    const allForMonth = db.withdrawals.filter(
      (entry) => resolveWithdrawalPlayerId(db, entry) === playerId && monthKey(entry.createdAt) === itemMonth,
    );
    const usedForMonth =
      itemMonth === currentMonth
        ? profile.usedThisMonth
        : allForMonth.length;
    const deductions = allForMonth.filter(
      (entry) => entry.createdAt > item.createdAt || entry.id === item.id,
    ).length;
    usedBefore = Math.max(0, usedForMonth - deductions);
  } else {
    // Sandbox opponent wallets are not debited when a request is seeded.
    availableBefore = profile.available;
    usedBefore = db.withdrawals.filter(
      (entry) =>
        resolveWithdrawalPlayerId(db, entry) === playerId &&
        entry.status !== 'Rejected' &&
        monthKey(entry.createdAt) === itemMonth &&
        entry.createdAt < item.createdAt,
    ).length;
  }

  const expectedFee = effectiveWithdrawalFee(
    usedBefore,
    profile.isVip,
    db.settings,
    db.monetization,
  );
  const eligibleBefore =
    availableBefore >= Math.max(0, db.settings.minWithdrawal) &&
    round2(availableBefore - expectedFee) > 0;
  const maxEligible = eligibleBefore ? round2(availableBefore) : 0;
  const maxNet = eligibleBefore ? round2(availableBefore - expectedFee) : 0;
  const overRequested = round2(Math.max(0, item.amount - maxEligible));
  const netDelta = round2(Math.abs(round2(item.amount - item.fee) - round2(item.net)));
  const discrepancy = round2(overRequested + netDelta);
  const mathOk = item.amount > 0 && item.fee >= 0 && item.net >= 0 && netDelta < 0.005;
  const limitOk = overRequested < 0.005;
  const verified = mathOk && limitOk;

  const reasons: string[] = [];
  if (!limitOk) {
    reasons.push(
      `Requested ${money(item.amount)} exceeds Max Eligible ${money(maxEligible)} by ${money(overRequested)}.`,
    );
  }
  if (!mathOk) {
    reasons.push(
      `Fee math does not reconcile: ${money(item.amount)} − ${money(item.fee)} fee ≠ ${money(item.net)} net (${money(netDelta)} off).`,
    );
  }

  return {
    playerId,
    username: profile.username,
    isVip: profile.isVip,
    availableBefore,
    usedBefore,
    expectedFee,
    maxEligible,
    maxNet,
    overRequested,
    netDelta,
    discrepancy,
    verified,
    detail: verified
      ? `Requested ${money(item.amount)} ≤ Max Eligible ${money(maxEligible)} · ${money(item.amount)} − ${money(item.fee)} fee = ${money(item.net)} net.`
      : reasons.join(' '),
  };
}

export interface WithdrawalFeeExplanation {
  label: string;
  detail: string;
}

export function explainWithdrawalFee(
  db: AppDatabase,
  item: WithdrawalRequest,
): WithdrawalFeeExplanation {
  const playerId = resolveWithdrawalPlayerId(db, item);
  const isVip = playerIsVip(db, playerId);
  if (item.fee > 0) {
    return {
      label: 'Standard Withdrawal Fee',
      detail: `Extra withdrawal fee · ${money(item.fee)} deducted from requested amount.`,
    };
  }
  if (isVip) {
    return {
      label: 'VIP Free Withdrawal',
      detail: 'VIP monthly free withdrawal allowance · $0.00 fee.',
    };
  }
  return {
    label: 'Free Monthly Withdrawal',
    detail: 'Within the free monthly withdrawal allowance · $0.00 fee.',
  };
}

/* ------------------------------------------------------------------ */
/* Hard safety locks                                                   */
/* ------------------------------------------------------------------ */

export type WithdrawalSafetyLockCode =
  | 'GEO_VPN_COMPLIANCE'
  | 'OPEN_DISPUTE_AI_GRACE'
  | 'DISCIPLINE_BAN_RISK'
  | 'DUPLICATE_PAYOUT_HANDLE';

export interface WithdrawalSafetyLock {
  code: WithdrawalSafetyLockCode;
  label: string;
  detail: string;
  link?: { to: string; label: string };
}

function playerMatchesIdentity(
  target: { id?: string | null; username?: string | null },
  playerId: string,
  username: string,
): boolean {
  if (target.id && target.id === playerId) return true;
  if (target.username && target.username.trim().toLowerCase() === username.trim().toLowerCase()) {
    return true;
  }
  return false;
}

/** Matches from the demo player's perspective (own player or a mock opponent). */
function matchesForPlayer(db: AppDatabase, playerId: string): UserMatch[] {
  if (isOwnPlayer(db, playerId)) return db.matches;
  return db.matches.filter((match) => match.opponentId === playerId);
}

function openDisputeLock(db: AppDatabase, playerId: string, username: string): WithdrawalSafetyLock | null {
  const activeDisputes = db.disputes.filter(
    (dispute) =>
      (dispute.status === 'open' || dispute.status === 'escalated') &&
      (playerMatchesIdentity(dispute.playerA, playerId, username) ||
        playerMatchesIdentity(dispute.playerB, playerId, username)),
  );
  if (activeDisputes.length > 0) {
    const first = activeDisputes[0];
    const extra = activeDisputes.length > 1 ? ` (+${activeDisputes.length - 1} more)` : '';
    return {
      code: 'OPEN_DISPUTE_AI_GRACE',
      label: 'OPEN DISPUTE / AI GRACE HOLD',
      detail: `Active dispute ${first.id}${extra}: “${first.reason}”. Resolve it in Disputes & Anti-Cheat before release.`,
      link: { to: `/admin?tab=disputes&case=${encodeURIComponent(first.id)}`, label: 'Open dispute ↗' },
    };
  }

  const playerMatches = matchesForPlayer(db, playerId);
  const disputedMatch = playerMatches.find(
    (match) =>
      match.status === 'disputed' ||
      (match.dispute &&
        match.status !== 'completed' &&
        match.status !== 'voided' &&
        match.status !== 'cancelled'),
  );
  if (disputedMatch) {
    return {
      code: 'OPEN_DISPUTE_AI_GRACE',
      label: 'OPEN DISPUTE / AI GRACE HOLD',
      detail: `Match ${disputedMatch.id} is under active dispute. Resolve it in Disputes & Anti-Cheat before release.`,
      link: { to: `/admin?tab=disputes`, label: 'Open dispute queue ↗' },
    };
  }

  const now = Date.now();
  const graceMatch = playerMatches.find(
    (match) =>
      match.status === 'awaiting_confirmation' &&
      !match.result &&
      match.confirmationDeadline !== null &&
      match.confirmationDeadline > now,
  );
  if (graceMatch && graceMatch.confirmationDeadline !== null) {
    const minsLeft = Math.max(1, Math.ceil((graceMatch.confirmationDeadline - now) / 60_000));
    return {
      code: 'OPEN_DISPUTE_AI_GRACE',
      label: 'OPEN DISPUTE / AI GRACE HOLD',
      detail: `AI Auto-Settled Grace window is open on match ${graceMatch.id} · ends ${formatDateTime(graceMatch.confirmationDeadline)} (${minsLeft} min left).`,
      link: { to: `/matches/${encodeURIComponent(graceMatch.id)}`, label: 'View AI settlement match ↗' },
    };
  }
  return null;
}

function disciplineLock(db: AppDatabase, playerId: string, username: string): WithdrawalSafetyLock | null {
  const logs = buildDemoDisciplineLogs(db, { id: playerId, username });
  const summary = summarizeDisciplineLogs(logs);
  const own = isOwnPlayer(db, playerId);
  const sanction = db.playerSanctions.find((item) => item.playerId === playerId);
  const accountStatus = own ? db.profile.status ?? 'active' : sanction?.state ?? 'active';
  const bannedAt = own ? db.profile.bannedAt ?? null : sanction?.bannedAt ?? null;
  const suspendedUntil = own ? db.profile.suspendedUntil ?? null : sanction?.suspendedUntil ?? null;
  const now = Date.now();
  const activeRestriction = db.enforcements.some(
    (item) =>
      playerMatchesIdentity(item, playerId, username) &&
      item.active &&
      (item.type === 'ban' || item.type === 'suspend') &&
      (item.expiresAt === null || item.expiresAt > now),
  );
  const restricted =
    accountStatus === 'banned' ||
    accountStatus === 'suspended' ||
    bannedAt !== null ||
    (suspendedUntil !== null && suspendedUntil > now) ||
    activeRestriction;
  if (summary.total_count <= 0 && !restricted) return null;
  const latest = summary.log[0];
  const details: string[] = [];
  if (summary.total_count > 0) {
    details.push(
      `${summary.total_count} discipline log${summary.total_count === 1 ? '' : 's'} on record${latest ? ` · latest: ${latest.infraction_type}` : ''}`,
    );
  }
  if (restricted) {
    details.push(
      accountStatus === 'banned' || bannedAt !== null
        ? 'account status: banned'
        : accountStatus === 'suspended' || (suspendedUntil !== null && suspendedUntil > now) || activeRestriction
          ? 'active ban/suspend enforcement'
          : `account status: ${accountStatus}`,
    );
  }
  const firstLogWithCase = summary.log.find((item) => item.case_id);
  return {
    code: 'DISCIPLINE_BAN_RISK',
    label: 'DISCIPLINE / BAN-RISK HOLD',
    detail: `${details.join(' · ')}. Review the Discipline Counter in Player Inspector before release.`,
    link: firstLogWithCase?.case_id
      ? { to: `/admin?tab=disputes&case=${encodeURIComponent(firstLogWithCase.case_id)}`, label: 'Open linked case ↗' }
      : { to: `/admin?tab=players&player=${encodeURIComponent(playerId)}`, label: 'Open Discipline Counter ↗' },
  };
}

function normalizePayoutHandle(raw: string): string {
  return raw.trim().toLowerCase().replace(/^@+/, '');
}

function bannedAccountForHandle(db: AppDatabase, playerId: string, username: string, handle: string): boolean {
  const own = isOwnPlayer(db, playerId);
  const sanction = db.playerSanctions.find((item) => item.playerId === playerId);
  const now = Date.now();
  if (own) {
    if (db.profile.status === 'banned' || db.profile.bannedAt != null) return true;
    if (
      db.profile.blacklist?.payoutHandles.some((item) => normalizePayoutHandle(item) === handle)
    ) {
      return true;
    }
  }
  if (sanction) {
    if (sanction.state === 'banned' || sanction.bannedAt != null) return true;
    if (sanction.blacklist?.payoutHandles.some((item) => normalizePayoutHandle(item) === handle)) {
      return true;
    }
  }
  return db.enforcements.some(
    (item) =>
      item.type === 'ban' &&
      item.active &&
      playerMatchesIdentity(item, playerId, username) &&
      (item.expiresAt === null || item.expiresAt > now),
  );
}

function duplicatePayoutLock(db: AppDatabase, item: WithdrawalRequest): WithdrawalSafetyLock | null {
  const handle = normalizePayoutHandle(item.destination);
  if (!handle) return null;
  const ownId = db.profile.id;
  const owners = new Map<string, string>();

  const register = (destination: string | null | undefined, id: string, username: string) => {
    const key = normalizePayoutHandle(destination ?? '');
    if (!key) return;
    if (key === handle) owners.set(id, username);
  };

  for (const entry of db.withdrawals) {
    const id = resolveWithdrawalPlayerId(db, entry);
    const username = entry.playerName ?? playerUsername(db, id);
    register(entry.destination, id, username);
  }
  register(db.profile.email, ownId, db.profile.username);
  for (const sanction of db.playerSanctions) {
    for (const payoutHandle of sanction.blacklist?.payoutHandles ?? []) {
      register(payoutHandle, sanction.playerId, sanction.username);
    }
  }

  if (owners.size > 1) {
    const names = Array.from(owners.values());
    return {
      code: 'DUPLICATE_PAYOUT_HANDLE',
      label: 'DUPLICATE PAYOUT HANDLE',
      detail: `Destination ${item.destination} is attached to ${owners.size} VANTA users (${names.join(', ')}). Verify account ownership before release.`,
    };
  }
  const banned = Array.from(owners.entries()).filter(([id, username]) =>
    bannedAccountForHandle(db, id, username, handle),
  );
  if (banned.length > 0) {
    return {
      code: 'DUPLICATE_PAYOUT_HANDLE',
      label: 'DUPLICATE PAYOUT HANDLE',
      detail: `Destination ${item.destination} is attached to banned account ${banned.map(([, name]) => name).join(', ')}. Release blocked.`,
    };
  }
  return null;
}

function geoComplianceLock(
  db: AppDatabase,
  item: WithdrawalRequest,
  playerId: string,
  username: string,
): WithdrawalSafetyLock | null {
  if (item.status === 'Paid') return null;
  const geo = evaluatePlayerGeoCompliance(db, playerId, username, 'withdrawal');
  if (!geo.flagged) return null;
  const place = geo.stateName ? ` · ${geo.stateName} (${geo.stateCode})` : geo.stateCode ? ` · ${geo.stateCode}` : '';
  return {
    code: 'GEO_VPN_COMPLIANCE',
    label: GEO_HOLD_LABEL,
    detail: `${geo.vpnFlag ? 'Active VPN / proxy' : geo.reason === 'state' ? 'Restricted jurisdiction' : 'Location not verified'}${place}: ${geo.message}`,
    link: { to: '/admin?tab=compliance', label: 'Open Compliance ↗' },
  };
}

/**
 * Hard safety locks that block approval / release. W-9 blocking stays in the
 * existing treasury gate and is checked alongside these locks.
 */
export function computeWithdrawalSafetyLocks(
  db: AppDatabase,
  item: WithdrawalRequest,
): WithdrawalSafetyLock[] {
  const playerId = resolveWithdrawalPlayerId(db, item);
  const username = item.playerName ?? playerUsername(db, playerId);
  const locks: WithdrawalSafetyLock[] = [];
  const geo = geoComplianceLock(db, item, playerId, username);
  if (geo) locks.push(geo);
  const dispute = openDisputeLock(db, playerId, username);
  if (dispute) locks.push(dispute);
  const discipline = disciplineLock(db, playerId, username);
  if (discipline) locks.push(discipline);
  const duplicate = duplicatePayoutLock(db, item);
  if (duplicate) locks.push(duplicate);
  return locks;
}

/** Combined approval block reason for the operations layer (returns null when clear). */
export function withdrawalHoldReason(
  db: AppDatabase,
  item: WithdrawalRequest,
  now = Date.now(),
): string | null {
  if (item.status === 'Paid') {
    return 'This withdrawal is already Paid and permanently locked — double payment is blocked.';
  }
  const locks = computeWithdrawalSafetyLocks(db, item);
  if (locks.length > 0) {
    const first = locks[0];
    return `${first.label} — ${first.detail}`;
  }
  const ledger = computeWithdrawalLedgerCheck(db, item, now);
  if (!ledger.verified) {
    return `LEDGER MISMATCH — HOLD — ${ledger.detail}`;
  }
  return null;
}
