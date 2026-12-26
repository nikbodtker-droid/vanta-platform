import type {
  AppDatabase,
  Enforcement,
  MatchRulesSettings,
  PlayerBlacklist,
  PlayerSanction,
  StaffRole,
  StrikeAction,
  StrikeRecord,
  StrikeTier,
  Transaction,
  UserMatch,
  WalletState,
} from '../types';
import { findPlayer } from '../data/seed';
import { formatDateTime, money as moneyFmt, round2, uid } from './format';
import { captainEscrowAmount, captainSpendOf, restoreTeammateEntry } from './teamMatch';

/* ------------------------------------------------------------------ */
/* Defaults (mirror the seeded match_rules row)                        */
/* ------------------------------------------------------------------ */

export const DEFAULT_STRIKE_TIERS: StrikeTier[] = [
  { id: 'strike_1', fineType: 'fixed', fineValue: 5, srDeduction: 25, action: 'warning' },
  { id: 'strike_2', fineType: 'fixed', fineValue: 25, srDeduction: 50, action: 'suspend_3d' },
  { id: 'strike_3', fineType: 'percent', fineValue: 100, srDeduction: 100, action: 'ban' },
];

export const DEFAULT_MATCH_RULES: MatchRulesSettings = {
  matchExpirationMins: 120,
  scoreConfirmMins: 10,
  disputeEvidenceMins: 10,
  asyncBracketAdvancement: true,
  strikeTiers: DEFAULT_STRIKE_TIERS,
  updatedAt: null,
  updatedBy: null,
};

export const MAX_STRIKE_TIERS = 10;

export const STRIKE_ACTION_OPTIONS: Array<{ value: StrikeAction; label: string }> = [
  { value: 'warning', label: 'Warning Only' },
  { value: 'suspend_24h', label: '24-Hour Suspension' },
  { value: 'suspend_3d', label: '3-Day Suspension' },
  { value: 'suspend_7d', label: '7-Day Suspension' },
  { value: 'ban', label: 'Permanent Ban + Blacklist' },
];

export function suspensionDays(action: StrikeAction): number | null {
  switch (action) {
    case 'suspend_24h':
      return 1;
    case 'suspend_3d':
      return 3;
    case 'suspend_7d':
      return 7;
    default:
      return null;
  }
}

export function strikeActionLabel(action: StrikeAction): string {
  return STRIKE_ACTION_OPTIONS.find((item) => item.value === action)?.label ?? action;
}

export function ordinal(n: number): string {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

function trimNumber(value: number): string {
  const rounded = round2(Number(value) || 0);
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

/** `$5` / `25% of Balance` / `100% Balance Removal`. */
export function tierFineBadge(tier: StrikeTier): string {
  if (tier.fineType === 'fixed') return `$${trimNumber(tier.fineValue)}`;
  return Number(tier.fineValue) >= 100 ? '100% Balance Removal' : `${trimNumber(tier.fineValue)}% of Balance`;
}

/** Short strike label used in the dynamic player warning banner. */
export function tierBannerLabel(tier: StrikeTier): string {
  const fine = tierFineBadge(tier);
  if (tier.action === 'warning') return fine;
  if (tier.action === 'ban') {
    return tier.fineType === 'percent' && Number(tier.fineValue) >= 100
      ? `${fine} + Ban`
      : `${fine} + Permanent Ban + Blacklist`;
  }
  return `${fine} + ${strikeActionLabel(tier.action)}`;
}

/** Full label for a tier row, e.g. `Strike 2 = $25 + 3-Day Suspension`. */
export function tierFullLabel(tier: StrikeTier, index: number): string {
  return `Strike ${index + 1} = ${tierBannerLabel(tier)}`;
}

/**
 * Dynamic false-report warning banner text (shown in the Dispute Evidence Modal
 * and on the Rules page; the admin Rules panel previews the same banner).
 */
export function falseReportWarning(tiers: StrikeTier[]): string {
  const safe = tiers.length > 0 ? tiers : DEFAULT_STRIKE_TIERS;
  const parts = safe.map((tier, index) => `${ordinal(index + 1)} Strike = ${tierBannerLabel(tier)}`);
  return `WARNING: Submitting fake or false results will result in immediate financial penalties: ${parts.join(' | ')}.`;
}

/* ------------------------------------------------------------------ */
/* Settings validation & snapshot                                      */
/* ------------------------------------------------------------------ */

function isIntInRange(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

export function validateMatchRules(next: MatchRulesSettings): string | null {
  if (!isIntInRange(next.matchExpirationMins, 5, 720)) {
    return 'H2H Match Expiration Timer must be a whole number from 5 to 720 minutes.';
  }
  if (!isIntInRange(next.scoreConfirmMins, 1, 60)) {
    return 'Score Auto-Confirm Fallback Timer must be a whole number from 1 to 60 minutes.';
  }
  if (!isIntInRange(next.disputeEvidenceMins, 1, 120)) {
    return 'Dispute Evidence Window must be a whole number from 1 to 120 minutes.';
  }
  if (next.asyncBracketAdvancement !== true) {
    return 'Bracket advancement is always zero-wait. Reload the page to refresh the rules.';
  }
  if (next.strikeTiers.length < 1) return 'Keep at least one strike tier.';
  if (next.strikeTiers.length > MAX_STRIKE_TIERS) {
    return `A maximum of ${MAX_STRIKE_TIERS} strike tiers is supported.`;
  }
  const validActions: StrikeAction[] = ['warning', 'suspend_24h', 'suspend_3d', 'suspend_7d', 'ban'];
  for (let i = 0; i < next.strikeTiers.length; i += 1) {
    const tier = next.strikeTiers[i];
    const name = `Strike ${i + 1}`;
    if (tier.fineType !== 'fixed' && tier.fineType !== 'percent') return `${name}: pick a valid Fine Type.`;
    const value = Number(tier.fineValue);
    if (!Number.isFinite(value)) return `${name}: Fine Value must be a number.`;
    if (tier.fineType === 'fixed') {
      if (value < 0.01 || value > 100000) return `${name}: fixed fine must be between $0.01 and $100,000.`;
    } else if (value < 0 || value > 100) {
      return `${name}: percentage fine must be between 0% and 100% of the wallet balance.`;
    }
    if (!isIntInRange(Number(tier.srDeduction), 0, 1000)) {
      return `${name}: SR Rating Deduction must be a whole number from 0 to 1000.`;
    }
    if (!validActions.includes(tier.action)) return `${name}: pick a valid Account Action / Suspension.`;
  }
  return null;
}

export function rulesSnapshot(next: MatchRulesSettings): Record<string, unknown> {
  return {
    matchExpirationMins: Math.round(Number(next.matchExpirationMins) || 0),
    scoreConfirmMins: Math.round(Number(next.scoreConfirmMins) || 0),
    disputeEvidenceMins: Math.round(Number(next.disputeEvidenceMins) || 0),
    asyncBracketAdvancement: true,
    strikeTiers: next.strikeTiers.map((tier, index) => ({
      id: tier.id || `strike_${index + 1}`,
      fineType: tier.fineType,
      fineValue: round2(Number(tier.fineValue) || 0),
      srDeduction: Math.round(Number(tier.srDeduction) || 0),
      action: tier.action,
    })),
    updatedAt: next.updatedAt ?? null,
    updatedBy: next.updatedBy ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* Wallet helpers                                                      */
/* ------------------------------------------------------------------ */

/** Deduct a financial penalty: Available Cash first, then Play Credits. */
export function debitWallet(
  wallet: WalletState,
  amount: number,
): { wallet: WalletState; fromCash: number; fromPlay: number; charged: number } {
  let left = round2(Math.max(0, amount));
  const fromCash = round2(Math.min(wallet.available, left));
  left = round2(left - fromCash);
  const fromPlay = round2(Math.min(wallet.playCredits, left));
  left = round2(left - fromPlay);
  return {
    wallet: {
      ...wallet,
      available: round2(wallet.available - fromCash),
      playCredits: round2(wallet.playCredits - fromPlay),
    },
    fromCash,
    fromPlay,
    charged: round2(fromCash + fromPlay),
  };
}

/** Deterministic sandbox wallet for mock opponents (no wallet table in the mock). */
export function mockWalletBalance(username: string): number {
  let hash = 0;
  for (let i = 0; i < username.length; i += 1) {
    hash = (hash * 31 + username.charCodeAt(i)) % 100000;
  }
  return round2(45 + (hash % 240));
}

export function isDemoUser(db: AppDatabase, playerId: string, username: string): boolean {
  return (
    playerId === db.profile.id ||
    username.trim().toLowerCase() === db.profile.username.trim().toLowerCase()
  );
}

function samePlayer(
  strike: Pick<StrikeRecord, 'playerId' | 'username'>,
  playerId: string,
  username: string,
): boolean {
  return (
    strike.playerId === playerId ||
    strike.username.trim().toLowerCase() === username.trim().toLowerCase()
  );
}

export function falseReportStrikeCount(db: AppDatabase, playerId: string, username: string): number {
  return db.strikes.filter(
    (item) => item.kind === 'false_report' && samePlayer(item, playerId, username),
  ).length;
}

export function playerWalletTotal(db: AppDatabase, playerId: string, username: string): number {
  if (isDemoUser(db, playerId, username)) {
    return round2((db.wallet.unplayedDeposit ?? 0) + db.wallet.available + db.wallet.playCredits);
  }
  const existing = db.playerSanctions.find((item) => item.playerId === playerId);
  return round2(existing?.walletBalance ?? mockWalletBalance(username));
}

/* ------------------------------------------------------------------ */
/* Strike penalty preview & execution                                  */
/* ------------------------------------------------------------------ */

export interface StrikePenaltyPreview {
  /** 0-based ladder tier that will be applied (capped at the last tier). */
  tierIndex: number;
  tierLabel: string;
  /** Strike number after this action (1-based). */
  strikeNumber: number;
  cappedAtMax: boolean;
  fineType: 'fixed' | 'percent';
  fineValue: number;
  /** Raw fine calculated from the tier (before clamping to the wallet). */
  fineAmount: number;
  /** Fine actually collected as a `false_report_penalty`. */
  fineCharged: number;
  /** Remaining balance confiscated as a `ban_forfeiture` (ban tiers only). */
  forfeited: number;
  /** fineCharged + forfeited. */
  totalTaken: number;
  srDeduction: number;
  action: StrikeAction;
  suspensionDays: number | null;
  suspendedUntil: number | null;
  ban: boolean;
  walletBefore: number;
  walletAfter: number;
}

export function computeStrikePreview(
  tiers: StrikeTier[],
  strikesSoFar: number,
  walletTotal: number,
  now = Date.now(),
): StrikePenaltyPreview {
  const ladder = tiers.length > 0 ? tiers : DEFAULT_STRIKE_TIERS;
  const tierIndex = Math.min(Math.max(0, strikesSoFar), ladder.length - 1);
  const tier = ladder[tierIndex];
  const cappedAtMax = strikesSoFar >= ladder.length;
  const walletBefore = round2(Math.max(0, walletTotal));
  const rawFine =
    tier.fineType === 'fixed'
      ? round2(Math.max(0, tier.fineValue))
      : round2((walletBefore * Math.max(0, tier.fineValue)) / 100);
  const days = suspensionDays(tier.action);
  const ban = tier.action === 'ban';
  let fineCharged: number;
  let forfeited: number;
  if (ban) {
    if (tier.fineType === 'percent' && tier.fineValue >= 100) {
      // 100% balance removal is logged in full as ban_forfeiture.
      fineCharged = 0;
      forfeited = walletBefore;
    } else {
      fineCharged = round2(Math.min(rawFine, walletBefore));
      forfeited = round2(Math.max(0, walletBefore - fineCharged));
    }
  } else {
    fineCharged = round2(Math.min(rawFine, walletBefore));
    forfeited = 0;
  }
  const totalTaken = round2(fineCharged + forfeited);
  return {
    tierIndex,
    tierLabel: `Strike ${tierIndex + 1}`,
    strikeNumber: strikesSoFar + 1,
    cappedAtMax,
    fineType: tier.fineType,
    fineValue: tier.fineValue,
    fineAmount: rawFine,
    fineCharged,
    forfeited,
    totalTaken,
    srDeduction: Math.round(tier.srDeduction),
    action: tier.action,
    suspensionDays: days,
    suspendedUntil: days ? now + days * 86_400_000 : null,
    ban,
    walletBefore,
    walletAfter: round2(Math.max(0, walletBefore - totalTaken)),
  };
}

/** Preview the strike the next false report would trigger for a player. */
export function previewNextFalseReportStrike(
  db: AppDatabase,
  playerId: string,
  username: string,
): StrikePenaltyPreview {
  const strikesSoFar = falseReportStrikeCount(db, playerId, username);
  const wallet = playerWalletTotal(db, playerId, username);
  return computeStrikePreview(db.rules.strikeTiers, strikesSoFar, wallet);
}

function buildUserBlacklist(db: AppDatabase, at: number): PlayerBlacklist {
  const gamertags = Array.from(
    new Set(
      [db.profile.gamertag, ...Object.values(db.profile.linkedAccounts)]
        .filter((value): value is string => Boolean(value && value.trim()))
        .map((value) => value.trim()),
    ),
  );
  const payoutHandles = Array.from(
    new Set(
      db.withdrawals
        .filter((item) => (!item.playerId || item.playerId === db.profile.id) && item.destination)
        .map((item) => item.destination.trim()),
    ),
  );
  return {
    gamertags,
    twitchId: db.profile.twitchUserId ?? null,
    payoutHandles,
    at,
  };
}

function buildMockBlacklist(username: string, playerId: string, at: number): PlayerBlacklist {
  const player = findPlayer(playerId);
  const gamertags = Array.from(
    new Set([player?.gamertag, username].filter((value): value is string => Boolean(value))),
  );
  return { gamertags, twitchId: null, payoutHandles: [], at };
}

function baseSanction(playerId: string, username: string, now: number): PlayerSanction {
  const player = findPlayer(playerId);
  return {
    playerId,
    username,
    srDelta: 0,
    state: 'active',
    suspendedUntil: null,
    bannedAt: null,
    falseReportStrikes: 0,
    blacklist: null,
    walletBalance: mockWalletBalance(player?.username ?? username),
    updatedAt: now,
  };
}

function upsertSanction(
  list: PlayerSanction[],
  playerId: string,
  username: string,
  patch: (current: PlayerSanction) => PlayerSanction,
  now: number,
): PlayerSanction[] {
  const existing = list.find((item) => item.playerId === playerId);
  if (existing) {
    return list.map((item) => (item.playerId === playerId ? { ...patch(existing), updatedAt: now } : item));
  }
  return [...list, { ...patch(baseSanction(playerId, username, now)), updatedAt: now }];
}

/**
 * Apply a match-result Skill Rating change to a sandbox opponent so both players'
 * ratings move after an H2H settlement (wins +24 SR, losses -18 SR).
 */
export function applyOpponentSrDelta(
  db: AppDatabase,
  playerId: string,
  username: string,
  delta: number,
  now: number,
): AppDatabase {
  if (!playerId || delta === 0) return db;
  return {
    ...db,
    playerSanctions: upsertSanction(
      db.playerSanctions,
      playerId,
      username,
      (current) => ({ ...current, srDelta: current.srDelta + delta }),
      now,
    ),
  };
}

export interface FalseReportStrikeParams {
  playerId: string;
  username: string;
  matchId?: string | null;
  disputeId?: string | null;
  tournamentId?: string | null;
  reference?: string | null;
  reason: string;
  actorName: string;
  actorRole: StaffRole;
}

export interface AppliedStrike {
  db: AppDatabase;
  strike: StrikeRecord;
  preview: StrikePenaltyPreview;
  /** False when the same reference had already been penalized (idempotent replay). */
  applied: boolean;
}

/**
 * Execute the Owner-configured strike ladder for a confirmed false score report:
 *   - fine from Available Cash first, then Play Credits (`false_report_penalty`)
 *   - SR deduction
 *   - suspension or permanent ban; ban tiers also confiscate the remaining
 *     balance as `ban_forfeiture` and blacklist gamertags, Twitch ID & withdrawal handles.
 */
export function applyFalseReportStrike(
  db: AppDatabase,
  params: FalseReportStrikeParams,
): AppliedStrike {
  const now = Date.now();
  const isUser = isDemoUser(db, params.playerId, params.username);

  if (params.reference) {
    const already = db.strikes.find(
      (item) =>
        item.kind === 'false_report' &&
        item.reference === params.reference &&
        samePlayer(item, params.playerId, params.username),
    );
    if (already) {
      return {
        db,
        strike: already,
        preview: computeStrikePreview(
          db.rules.strikeTiers,
          falseReportStrikeCount(db, params.playerId, params.username) - 1,
          playerWalletTotal(db, params.playerId, params.username),
          already.createdAt,
        ),
        applied: false,
      };
    }
  }

  const strikesSoFar = falseReportStrikeCount(db, params.playerId, params.username);
  const walletBefore = playerWalletTotal(db, params.playerId, params.username);
  const preview = computeStrikePreview(db.rules.strikeTiers, strikesSoFar, walletBefore, now);

  let wallet = db.wallet;
  let profile = db.profile;
  let playerSanctions = db.playerSanctions;
  const newTransactions: Transaction[] = [];
  const newEnforcements: Enforcement[] = [];
  let blacklist: PlayerBlacklist | null = null;

  if (isUser) {
    if (preview.fineCharged > 0) {
      const debit = debitWallet(wallet, preview.fineCharged);
      wallet = debit.wallet;
      newTransactions.push({
        id: uid('tx'),
        type: 'false_report_penalty',
        title: `${preview.tierLabel} false-report penalty`,
        detail: `${params.username} · ${moneyFmt(preview.fineAmount)} fine (${tierFineBadge({
          id: 'penalty',
          fineType: preview.fineType,
          fineValue: preview.fineValue,
          srDeduction: preview.srDeduction,
          action: preview.action,
        })}) · Available Cash ${moneyFmt(debit.fromCash)}${debit.fromPlay > 0 ? ` + Play Credits ${moneyFmt(debit.fromPlay)}` : ''}`,
        amount: -debit.charged,
        status: 'Completed',
        createdAt: now,
        reference: params.reference ?? undefined,
      });
    }
    if (preview.forfeited > 0) {
      const debit = debitWallet(wallet, preview.forfeited);
      wallet = debit.wallet;
      blacklist = buildUserBlacklist(db, now);
      newTransactions.push({
        id: uid('tx'),
        type: 'ban_forfeiture',
        title: `Permanent ban forfeiture · ${preview.tierLabel}`,
        detail: `100% wallet balance confiscated · Available Cash ${moneyFmt(debit.fromCash)} + Play Credits ${moneyFmt(debit.fromPlay)} · gamertags, Twitch ID and withdrawal handles blacklisted`,
        amount: -debit.charged,
        status: 'Completed',
        createdAt: now,
        reference: params.reference ? `${params.reference}:forfeiture` : undefined,
      });
    }
    // A permanent ban is sticky: later suspension/warning tiers never downgrade it.
    const keepBan = profile.status === 'banned';
    profile = {
      ...profile,
      sr: Math.max(0, profile.sr - preview.srDeduction),
      falseReportStrikes: strikesSoFar + 1,
      ...(preview.action === 'ban'
        ? {
            status: 'banned' as const,
            bannedAt: profile.bannedAt ?? now,
            blacklist: blacklist ?? profile.blacklist ?? buildUserBlacklist(db, now),
          }
        : preview.suspensionDays && !keepBan
          ? { status: 'suspended' as const, suspendedUntil: preview.suspendedUntil }
          : {}),
    };
    if (preview.action === 'ban') {
      blacklist = profile.blacklist ?? null;
    }
  } else {
    const taken = preview.totalTaken;
    playerSanctions = upsertSanction(
      playerSanctions,
      params.playerId,
      params.username,
      (current) => {
        const next: PlayerSanction = {
          ...current,
          srDelta: current.srDelta - preview.srDeduction,
          falseReportStrikes: strikesSoFar + 1,
          walletBalance: round2(Math.max(0, (current.walletBalance ?? walletBefore) - taken)),
        };
        if (preview.action === 'ban') {
          next.state = 'banned';
          next.bannedAt = current.bannedAt ?? now;
          next.blacklist = current.blacklist ?? buildMockBlacklist(params.username, params.playerId, now);
        } else if (preview.suspensionDays && current.state !== 'banned') {
          next.state = 'suspended';
          next.suspendedUntil = preview.suspendedUntil;
        }
        return next;
      },
      now,
    );
    if (preview.action === 'ban') {
      blacklist = playerSanctions.find((item) => item.playerId === params.playerId)?.blacklist ?? null;
    }
  }

  if (preview.action === 'ban' || preview.suspensionDays) {
    newEnforcements.push({
      id: uid('enf'),
      playerId: params.playerId,
      username: params.username,
      type: preview.action === 'ban' ? 'ban' : 'suspend',
      reason:
        preview.action === 'ban'
          ? `False-report ${preview.tierLabel}: permanent ban + blacklist (${params.reason}).`
          : `False-report ${preview.tierLabel}: ${preview.suspensionDays}-day suspension (${params.reason}).`,
      expiresAt: preview.suspensionDays ? preview.suspendedUntil : null,
      active: true,
      issuedBy: params.actorName,
      issuedByRole: params.actorRole,
      createdAt: now,
    });
  }

  const strike: StrikeRecord = {
    id: uid('stk'),
    playerId: params.playerId,
    username: params.username,
    kind: 'false_report',
    tierIndex: preview.tierIndex,
    tierLabel: preview.tierLabel,
    fineType: preview.fineType,
    fineValue: preview.fineValue,
    fineCharged: preview.fineCharged,
    forfeited: preview.forfeited,
    srDeduction: preview.srDeduction,
    action: preview.action,
    suspensionDays: preview.suspensionDays,
    suspendedUntil: preview.suspensionDays ? preview.suspendedUntil : null,
    banned: preview.ban,
    blacklist,
    matchId: params.matchId ?? null,
    disputeId: params.disputeId ?? null,
    tournamentId: params.tournamentId ?? null,
    reference: params.reference ?? null,
    reason: params.reason,
    issuedBy: params.actorName,
    issuedByRole: params.actorRole,
    createdAt: now,
  };

  return {
    db: {
      ...db,
      wallet,
      profile,
      playerSanctions,
      enforcements: [...newEnforcements, ...db.enforcements],
      strikes: [strike, ...db.strikes],
      transactions: [...newTransactions, ...db.transactions],
    },
    strike,
    preview,
    applied: true,
  };
}

/* ------------------------------------------------------------------ */
/* Account gating                                                      */
/* ------------------------------------------------------------------ */

/** Returns a player-facing message when the demo account cannot enter matches. */
export function accountBlockReason(db: AppDatabase, now = Date.now()): string | null {
  const profile = db.profile;
  if (profile.status === 'banned') {
    return 'Your account is permanently banned for a false score report. Contact Fair Play support.';
  }
  if (profile.status === 'suspended' && profile.suspendedUntil && profile.suspendedUntil > now) {
    return `Your account is suspended until ${formatDateTime(profile.suspendedUntil)} for a false score report.`;
  }
  return null;
}

export function playerSanctionFor(db: AppDatabase, playerId: string): PlayerSanction | null {
  return db.playerSanctions.find((item) => item.playerId === playerId) ?? null;
}

/* ------------------------------------------------------------------ */
/* H2H match expiration: 100% refund when no score was submitted        */
/* ------------------------------------------------------------------ */

export const MATCH_EXPIRED_TX_TITLE = 'Match Expired (Unplayed) — 100% Refund';

export interface ExpirationResult {
  db: AppDatabase;
  expired: boolean;
  refund: number;
  fee: number;
  playCredits: number;
  cash: number;
  opponentUsername: string | null;
}

/**
 * Exact expiration rule: when the H2H match countdown reaches 00:00:00 and
 * neither player has submitted a score, mark the match `expired` and refund
 * 100% of the entry fee to its original wallet buckets (Play Credits and
 * Available Cash) with $0 platform fee and no Skill Rating penalty. A match
 * with a score on file is never expired or refunded here.
 */
export function expireUnplayedMatch(
  db: AppDatabase,
  matchId: string,
  now = Date.now(),
): ExpirationResult {
  const empty = { expired: false, refund: 0, fee: 0, playCredits: 0, cash: 0, opponentUsername: null };
  const match = db.matches.find((item) => item.id === matchId);
  const hasReport =
    match != null &&
    (match.myScore !== null || match.oppScore !== null || match.reportSubmittedBy !== null);
  if (!match || match.status !== 'in_progress' || hasReport) {
    return { db, ...empty };
  }
  // Captain's own escrow (2v2: 1 share in Split Entry or the full Team Entry when covered).
  const entryFee = round2(captainEscrowAmount(match));
  const spend = captainSpendOf(match);
  const playCredits = round2(Math.min(entryFee, Math.max(0, spend?.playCredits ?? 0)));
  const cash = round2(entryFee - playCredits);
  const restored = restoreTeammateEntry(db, match, now);
  const teammateRefund = restored.amount;
  const wallet = {
    ...restored.db.wallet,
    playCredits: round2(restored.db.wallet.playCredits + playCredits),
    available: round2(restored.db.wallet.available + cash),
  };
  const opponent = findPlayer(match.opponentId);
  const opponentName = opponent?.username ?? 'Opponent';
  const opponentLine = match.team?.opponentTeammateUsername
    ? `${opponentName} & ${match.team.opponentTeammateUsername}`
    : opponentName;
  const game = db.games.find((item) => item.id === match.game);
  const gameLabel = game?.shortName ?? match.game;
  const teammateLine =
    teammateRefund > 0 && match.team
      ? ` · teammate ${match.team.teammateUsername} Split Entry share ${moneyFmt(teammateRefund)} returned to their wallet`
      : '';

  const newTransactions: Transaction[] = [
    {
      id: uid('tx'),
      type: 'refund',
      title: MATCH_EXPIRED_TX_TITLE,
      detail: `${gameLabel} · vs ${opponentLine} · no score submitted before 00:00:00 · Play Credits ${moneyFmt(playCredits)} + Available Cash ${moneyFmt(cash)} returned to original buckets${teammateLine} · $0 platform fee · no SR penalty`,
      amount: entryFee,
      status: 'Completed',
      createdAt: now,
      split: spend ? { playCredits, cash } : undefined,
    },
  ];

  const expiredMatch: UserMatch = {
    ...match,
    status: 'expired',
    expiredAt: now,
    expirationRefund: entryFee,
    confirmationDeadline: null,
    result: null,
    ...(match.team
      ? {
          team: {
            ...match.team,
            refundedAmount: round2(entryFee + teammateRefund),
            refundedAt: now,
          },
        }
      : {}),
  };

  return {
    db: {
      ...restored.db,
      wallet,
      matches: restored.db.matches.map((item) => (item.id === matchId ? expiredMatch : item)),
      transactions: [...newTransactions, ...restored.db.transactions],
    },
    expired: true,
    refund: entryFee,
    fee: 0,
    playCredits,
    cash,
    opponentUsername: opponentName,
  };
}
