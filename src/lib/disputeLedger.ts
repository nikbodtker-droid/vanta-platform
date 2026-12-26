import type {
  AppDatabase,
  DisputeCase,
  Enforcement,
  PlayerBlacklist,
  PlayerSanction,
  TeamPaymentMode,
  Transaction,
  UserMatch,
  WithdrawalRequest,
  WithdrawalStatus,
} from '../types';
import { findPlayer } from '../data/seed';
import { h2hFeeAmount, pctLabel } from './fees';
import { money, round2, uid } from './format';
import { buildDemoDisciplineLogs, summarizeDisciplineLogs } from './playerIntegrity';
import { settleH2hMatch } from './settlement';
import { normalizeTeamMatchSplit, teamSplitForTeam } from './teamMatch';

export const OPEN_WITHDRAWAL_STATUSES: WithdrawalStatus[] = [
  'Pending Review',
  'Pending Owner Approval',
  'Approved',
];

export function withdrawalOwnedBy(
  item: Pick<WithdrawalRequest, 'playerId' | 'playerName'>,
  playerId: string,
  username: string,
): boolean {
  if (item.playerId) return item.playerId === playerId;
  return Boolean(item.playerName && item.playerName.toLowerCase() === username.toLowerCase());
}

export function openWithdrawalsFor(
  db: AppDatabase,
  playerId: string,
  username: string,
): WithdrawalRequest[] {
  return db.withdrawals.filter(
    (item) =>
      OPEN_WITHDRAWAL_STATUSES.includes(item.status) &&
      withdrawalOwnedBy(item, playerId, username),
  );
}

export function matchForDispute(db: AppDatabase, dispute: DisputeCase): UserMatch | null {
  if (!dispute.matchId) return null;
  return db.matches.find((match) => match.id === dispute.matchId) ?? null;
}

/**
 * Recalculate a disputed match's exact escrow economics before staff settlement:
 * 10% platform fee from the prize pool, and the locked Mode A/B team split from net.
 */
export function reconcileMatchEconomics(db: AppDatabase, match: UserMatch): AppDatabase {
  const pot = round2(match.pot);
  const fee = h2hFeeAmount(pot, db.settings);
  const netPayout = round2(pot - fee);
  let updated: UserMatch = { ...match, pot, fee, netPayout };
  if (match.team) updated = normalizeTeamMatchSplit(updated);
  return {
    ...db,
    matches: db.matches.map((item) => (item.id === match.id ? updated : item)),
  };
}

export interface DisputeLedgerAdjustment {
  kind: 'award' | 'void' | 'cheater_forfeit';
  winnerSide?: 'A' | 'B' | null;
  winnerName?: string | null;
  winnerUsername?: string | null;
  pot: number;
  platformFeePct: number;
  platformFee: number;
  netPrize: number;
  teamMode?: TeamPaymentMode | null;
  captainSharePct?: number | null;
  teammateSharePct?: number | null;
  captainPayout?: number | null;
  teammatePayout?: number | null;
  userWalletDelta?: number;
  mockWalletDelta?: number;
  refundUser?: number;
  forfeited?: number;
  cancelledWithdrawals?: number;
  cancelledTotal?: number;
}

export interface DisputeAwardLedgerPreview {
  winnerSide: 'A' | 'B';
  winnerName: string;
  winnerIsUser: boolean;
  pot: number;
  platformFeePct: number;
  platformFee: number;
  netPrize: number;
  teamMode: 'captain_covers' | 'split_entry' | null;
  captainSharePct: number | null;
  teammateSharePct: number | null;
  captainPayout: number | null;
  teammatePayout: number | null;
  userWalletDelta: number;
  hasTeamSplit: boolean;
  summary: string;
}

export function computeDisputeAwardLedger(
  db: AppDatabase,
  dispute: DisputeCase,
  side: 'A' | 'B',
): DisputeAwardLedgerPreview {
  const match = matchForDispute(db, dispute);
  const winner = side === 'A' ? dispute.playerA : dispute.playerB;
  const pot = round2(match?.pot ?? dispute.pot);
  const platformFeePct = db.settings.h2hFeePct;
  const platformFee = h2hFeeAmount(pot, db.settings);
  const netPrize = round2(pot - platformFee);
  const team = match?.team ?? null;
  const winnerIsUser =
    winner.id === db.profile.id || winner.username.toLowerCase() === db.profile.username.toLowerCase();
  const userSide = dispute.playerA.id === db.profile.id ? 'A' : dispute.playerB.id === db.profile.id ? 'B' : null;
  // Demo team wins keep the locked Mode A/B split; a mock opposing duo has no stored custom
  // terms in the sandbox, so it settles on the default Split Entry 50/50 terms.
  let split: ReturnType<typeof teamSplitForTeam> | null = null;
  let teamMode: TeamPaymentMode | null = null;
  if (team && winnerIsUser) {
    split = teamSplitForTeam(team, netPrize);
    teamMode = team.paymentMode;
  } else if (team && match?.team?.opponentTeammateId) {
    split = teamSplitForTeam({ paymentMode: 'split_entry', teammateSharePct: 50 }, netPrize);
    teamMode = 'split_entry';
  }
  const demoIsCaptain = team?.captainId === db.profile.id;
  const demoIsTeammate = team?.teammateId === db.profile.id;
  const userWalletDelta =
    winnerIsUser && userSide === side
      ? split
        ? demoIsCaptain
          ? split.captainPayout
          : demoIsTeammate
            ? split.teammatePayout
            : 0
        : netPrize
      : 0;
  const captainSharePct = split?.captainSharePct ?? null;
  const teammateSharePct = split?.teammateSharePct ?? null;
  const captainPayout = split?.captainPayout ?? null;
  const teammatePayout = split?.teammatePayout ?? null;
  const feeCopy = `${money(platformFee)} (${pctLabel(platformFeePct)} platform fee)`;
  const summary = split && team
    ? teamMode === 'captain_covers'
      ? `${money(pot)} pool − ${feeCopy} = ${money(netPrize)} net team prize, Mode A locked split ${captainSharePct}% Captain (${money(captainPayout ?? 0)}) / ${teammateSharePct}% Teammate (${money(teammatePayout ?? 0)}).`
      : `${money(pot)} pool − ${feeCopy} = ${money(netPrize)} net team prize, Mode B Split Entry 50/50: Captain ${money(captainPayout ?? 0)} / Teammate ${money(teammatePayout ?? 0)}.${winnerIsUser ? '' : ' (Opposing duo default terms.)'}`
    : `${money(pot)} pool − ${feeCopy} = ${money(netPrize)} credited to ${winner.username} (${side === 'A' ? 'Player/Team A' : 'Player/Team B'}).`;
  return {
    winnerSide: side,
    winnerName: winner.username,
    winnerIsUser,
    pot,
    platformFeePct,
    platformFee,
    netPrize,
    teamMode,
    captainSharePct,
    teammateSharePct,
    captainPayout,
    teammatePayout,
    userWalletDelta,
    hasTeamSplit: Boolean(split),
    summary,
  };
}

function creditMockWallet(
  db: AppDatabase,
  player: { id: string; username: string },
  delta: number,
  now: number,
): AppDatabase {
  if (delta <= 0) return db;
  const playerId = player.id || `guest:${player.username}`;
  const existing = db.playerSanctions.find((item) => item.playerId === playerId);
  if (existing) {
    return {
      ...db,
      playerSanctions: db.playerSanctions.map((item) =>
        item.playerId === playerId
          ? { ...item, walletBalance: round2(item.walletBalance + delta), updatedAt: now }
          : item,
      ),
    };
  }
  const row: PlayerSanction = {
    playerId,
    username: player.username,
    srDelta: 0,
    state: 'active',
    suspendedUntil: null,
    bannedAt: null,
    falseReportStrikes: 0,
    blacklist: null,
    walletBalance: round2(delta),
    updatedAt: now,
  };
  return { ...db, playerSanctions: [...db.playerSanctions, row] };
}

/**
 * Credit a mock/opponent winner after staff settles a match. The demo user is credited by
 * settleH2hMatch; mock opponents are tracked through their sanction wallet so Player Inspector
 * "Max Eligible Right Now" updates immediately.
 */
export function creditMockMatchWinner(
  db: AppDatabase,
  dispute: DisputeCase,
  winnerSide: 'A' | 'B',
  now: number,
): { db: AppDatabase; adjustment: DisputeLedgerAdjustment; summary: string } {
  const preview = computeDisputeAwardLedger(db, dispute, winnerSide);
  if (preview.winnerIsUser) {
    return {
      db,
      adjustment: {
        kind: 'award',
        winnerSide,
        winnerName: preview.winnerName,
        pot: preview.pot,
        platformFeePct: preview.platformFeePct,
        platformFee: preview.platformFee,
        netPrize: preview.netPrize,
        userWalletDelta: preview.netPrize,
      },
      summary: preview.summary,
    };
  }
  const match = matchForDispute(db, dispute);
  const winner = winnerSide === 'A' ? dispute.playerA : dispute.playerB;
  const nowTx: Transaction[] = [];
  let next = db;
  let mockDelta = 0;
  let detail = preview.summary;

  if (match?.team?.opponentTeammateId && match.team.opponentTeammateUsername) {
    // Opposing duo: no custom lock is stored in the sandbox, so default to Split Entry 50/50.
    const split = teamSplitForTeam({ paymentMode: 'split_entry', teammateSharePct: 50 }, preview.netPrize);
    const captainId = match.opponentId ?? winner.id;
    const captain = findPlayer(captainId) ?? { id: captainId, username: winner.username };
    const mate = findPlayer(match.team.opponentTeammateId) ?? {
      id: match.team.opponentTeammateId,
      username: match.team.opponentTeammateUsername,
    };
    next = creditMockWallet(next, captain, split.captainPayout, now);
    next = creditMockWallet(next, mate, split.teammatePayout, now);
    mockDelta = preview.netPrize;
    nowTx.push({
      id: uid('tx'),
      type: 'winnings',
      eventType: 'match_win',
      title: `Dispute award prize · ${dispute.id}`,
      detail: `@${captain.username} (captain ${money(split.captainPayout)}) + @${mate.username} (teammate ${money(split.teammatePayout)}) · ${money(preview.pot)} pool − ${money(preview.platformFee)} (${pctLabel(preview.platformFeePct)} platform fee) = ${money(preview.netPrize)} net team prize.`,
      amount: preview.netPrize,
      status: 'Completed',
      createdAt: now,
      reference: `dispute:${dispute.id}:award`,
      bucket: 'available_cash',
      playerId: captain.id,
    });
    detail = `${preview.summary} Credited @${captain.username} ${money(split.captainPayout)} and @${mate.username} ${money(split.teammatePayout)}.`;
  } else if (winner.id || winner.username) {
    next = creditMockWallet(next, { id: winner.id, username: winner.username }, preview.netPrize, now);
    mockDelta = preview.netPrize;
    nowTx.push({
      id: uid('tx'),
      type: 'winnings',
      eventType: 'match_win',
      title: `Dispute award prize · ${dispute.id}`,
      detail: `@${winner.username} · ${money(preview.pot)} pool − ${money(preview.platformFee)} (${pctLabel(preview.platformFeePct)} platform fee) = ${money(preview.netPrize)} net prize credited to Available Cash.`,
      amount: preview.netPrize,
      status: 'Completed',
      createdAt: now,
      reference: `dispute:${dispute.id}:award`,
      bucket: 'available_cash',
      playerId: winner.id || `guest:${winner.username}`,
    });
  }

  if (nowTx.length > 0) next = { ...next, transactions: [...nowTx, ...next.transactions] };
  return {
    db: next,
    adjustment: {
      kind: 'award',
      winnerSide,
      winnerName: preview.winnerName,
      winnerUsername: winner.username,
      pot: preview.pot,
      platformFeePct: preview.platformFeePct,
      platformFee: preview.platformFee,
      netPrize: preview.netPrize,
      mockWalletDelta: mockDelta,
      userWalletDelta: 0,
      teamMode: preview.teamMode ?? undefined,
      captainSharePct: preview.captainSharePct,
      teammateSharePct: preview.teammateSharePct,
      captainPayout: preview.captainPayout,
      teammatePayout: preview.teammatePayout,
    },
    summary: detail,
  };
}

export interface CheaterActionPreview {
  side: 'A' | 'B';
  culprit: DisputeCase['playerA'];
  opponent: DisputeCase['playerA'];
  opponentSide: 'A' | 'B';
  isDemoCulprit: boolean;
  walletBalance: number;
  openWithdrawals: WithdrawalRequest[];
  openWithdrawalTotal: number;
  disciplineLogCount: number;
  awardPreview: DisputeAwardLedgerPreview;
  hasOpenMatch: boolean;
  matchStatus: string | null;
}

export function previewCheaterAction(
  db: AppDatabase,
  dispute: DisputeCase,
  side: 'A' | 'B',
): CheaterActionPreview {
  const culprit = side === 'A' ? dispute.playerA : dispute.playerB;
  const opponentSide: 'A' | 'B' = side === 'A' ? 'B' : 'A';
  const opponent = opponentSide === 'A' ? dispute.playerA : dispute.playerB;
  const isDemoCulprit =
    culprit.id === db.profile.id || culprit.username.toLowerCase() === db.profile.username.toLowerCase();
  const sanction = db.playerSanctions.find(
    (row) => row.playerId === culprit.id || row.username.toLowerCase() === culprit.username.toLowerCase(),
  );
  const walletBalance = isDemoCulprit
    ? round2((db.wallet.unplayedDeposit ?? 0) + db.wallet.available + db.wallet.playCredits)
    : round2(sanction?.walletBalance ?? 0);
  const open = openWithdrawalsFor(db, culprit.id, culprit.username);
  const openTotal = round2(open.reduce((sum, item) => sum + item.amount, 0));
  const logs = buildDemoDisciplineLogs(db, { id: culprit.id, username: culprit.username });
  const match = matchForDispute(db, dispute);
  return {
    side,
    culprit,
    opponent,
    opponentSide,
    isDemoCulprit,
    walletBalance,
    openWithdrawals: open,
    openWithdrawalTotal: openTotal,
    disciplineLogCount: summarizeDisciplineLogs(logs).total_count,
    awardPreview: computeDisputeAwardLedger(db, dispute, opponentSide),
    hasOpenMatch: Boolean(match && !['completed', 'voided', 'cancelled'].includes(match.status)),
    matchStatus: match?.status ?? null,
  };
}

function buildCustodyBlacklist(
  db: AppDatabase,
  culprit: { id: string; username: string },
  isDemoCulprit: boolean,
  now: number,
): PlayerBlacklist {
  const profilePlayer = findPlayer(culprit.id);
  const gamertags = Array.from(
    new Set(
      [
        ...(isDemoCulprit
          ? [db.profile.gamertag, ...Object.values(db.profile.linkedAccounts)]
          : [profilePlayer?.gamertag, culprit.username]),
      ]
        .filter((value): value is string => Boolean(value && value.trim()))
        .map((value) => value.trim()),
    ),
  );
  const payoutHandles = Array.from(
    new Set(
      db.withdrawals
        .filter((item) => withdrawalOwnedBy(item, culprit.id, culprit.username) && item.destination)
        .map((item) => item.destination.trim()),
    ),
  );
  return {
    gamertags,
    twitchId: isDemoCulprit ? (db.profile.twitchUserId ?? null) : null,
    payoutHandles,
    at: now,
  };
}

export interface CheaterCustodyResult {
  db: AppDatabase;
  forfeited: number;
  cancelledWithdrawalIds: string[];
  cancelledTotal: number;
  ledgerAdjustment: DisputeLedgerAdjustment;
  matchSettled: boolean;
  matchOutcome: string;
  enforcementId: string;
  summary: string;
}

/**
 * Execute the custody side of "Confirm Cheater — Ban & Forfeit Balance":
 * settle/reverse the match escrow for the opponent, cancel open withdrawals, freeze the
 * account, forfeit the remaining cash balance to TOS-Forfeited Fraud/Cheat Balances, and
 * increment the hidden discipline tracker with a permanent-ban enforcement record.
 */
export function confirmCheaterCustody(
  db: AppDatabase,
  dispute: DisputeCase,
  side: 'A' | 'B',
  opts: { reason: string; actorName: string; actorRole: AppDatabase['viewRole']; now: number },
): CheaterCustodyResult {
  const { reason, actorName, actorRole, now } = opts;
  const culprit = side === 'A' ? dispute.playerA : dispute.playerB;
  const opponentSide: 'A' | 'B' = side === 'A' ? 'B' : 'A';
  const opponent = opponentSide === 'A' ? dispute.playerA : dispute.playerB;
  const isDemoCulprit =
    culprit.id === db.profile.id || culprit.username.toLowerCase() === db.profile.username.toLowerCase();
  let next: AppDatabase = db;
  let matchSettled = false;
  let matchOutcome = 'No live match escrow to settle.';
  let awardAdjustment: DisputeLedgerAdjustment | null = null;

  // 1) Settle or reverse the match escrow: the confirmed cheater loses, the opponent wins.
  const existingMatch = matchForDispute(next, dispute);
  if (
    existingMatch &&
    !['completed', 'voided', 'cancelled'].includes(existingMatch.status)
  ) {
    next = reconcileMatchEconomics(next, existingMatch);
    const reconciled = matchForDispute(next, dispute) ?? existingMatch;
    const demoWins = !isDemoCulprit;
    // Confirmed cheater forfeits never earn Creator Partner commissions.
    const settled = settleH2hMatch(next, reconciled.id, demoWins ? 'win' : 'loss', 'staff', {
      cheaterForfeit: true,
    });
    next = settled.db;
    matchSettled = true;
    const preview = computeDisputeAwardLedger(next, dispute, opponentSide);
    if (!demoWins) {
      const credited = creditMockMatchWinner(next, dispute, opponentSide, now);
      next = credited.db;
      awardAdjustment = credited.adjustment;
    } else {
      awardAdjustment = {
        kind: 'award',
        winnerSide: opponentSide,
        winnerName: opponent.username,
        winnerUsername: opponent.username,
        pot: preview.pot,
        platformFeePct: preview.platformFeePct,
        platformFee: preview.platformFee,
        netPrize: preview.netPrize,
        userWalletDelta: preview.userWalletDelta,
        teamMode: preview.teamMode ?? undefined,
        captainSharePct: preview.captainSharePct,
        teammateSharePct: preview.teammateSharePct,
        captainPayout: preview.captainPayout,
        teammatePayout: preview.teammatePayout,
      };
    }
    matchOutcome = `Match ${reconciled.id} settled for @${opponent.username}: ${preview.summary}`;
  }

  // 2) Cancel every open withdrawal request in the Withdrawals queue for the banned user.
  const cancelledIds: string[] = [];
  let cancelledTotal = 0;
  next = {
    ...next,
    withdrawals: next.withdrawals.map((item) => {
      if (
        OPEN_WITHDRAWAL_STATUSES.includes(item.status) &&
        withdrawalOwnedBy(item, culprit.id, culprit.username)
      ) {
        cancelledIds.push(item.id);
        cancelledTotal = round2(cancelledTotal + item.amount);
        return {
          ...item,
          status: 'Rejected' as const,
          reviewedBy: actorName,
          reviewedAt: now,
          reviewNote: `Auto-cancelled — @${culprit.username} confirmed cheater in dispute ${dispute.id} (ban & forfeit).`,
          paidAt: null,
        };
      }
      return item;
    }),
  };

  // 3) Freeze the account, forfeit the remaining cash balance and increment discipline logs.
  const sanction = next.playerSanctions.find(
    (row) => row.playerId === culprit.id || row.username.toLowerCase() === culprit.username.toLowerCase(),
  );
  const forfeited = isDemoCulprit
    ? round2((next.wallet.unplayedDeposit ?? 0) + next.wallet.available + next.wallet.playCredits)
    : round2(sanction?.walletBalance ?? 0);
  const blacklist = buildCustodyBlacklist(next, culprit, isDemoCulprit, now);
  const enforcementId = uid('enf');
  const enforcement: Enforcement = {
    id: enforcementId,
    playerId: culprit.id || `guest:${culprit.username}`,
    username: culprit.username,
    type: 'ban',
    reason: `Confirmed cheater in dispute ${dispute.id}: ${reason.trim()}`,
    expiresAt: null,
    active: true,
    issuedBy: actorName,
    issuedByRole: actorRole,
    createdAt: now,
  };

  if (isDemoCulprit) {
    const before = next.wallet;
    next = {
      ...next,
      wallet: { ...next.wallet, available: 0, playCredits: 0 },
      profile: {
        ...next.profile,
        status: 'banned',
        bannedAt: next.profile.bannedAt ?? now,
        suspendedUntil: null,
        falseReportStrikes: (next.profile.falseReportStrikes ?? 0) + 1,
        blacklist,
        sr: Math.max(0, next.profile.sr - 100),
      },
    };
    if (forfeited > 0) {
      const tx: Transaction = {
        id: uid('tx'),
        type: 'ban_forfeiture',
        title: 'TOS forfeiture · confirmed cheater',
        detail: `@${culprit.username} · Available Cash ${money(before.available)}${before.playCredits > 0 ? ` + Play Credits ${money(before.playCredits)}` : ''} forfeited to TOS-Forfeited Fraud/Cheat Balances (dispute ${dispute.id}).`,
        amount: -forfeited,
        status: 'Completed',
        createdAt: now,
        reference: `dispute:${dispute.id}:forfeiture`,
      };
      next = { ...next, transactions: [tx, ...next.transactions] };
    }
  } else {
    const baseSanction: PlayerSanction =
      sanction ?? {
        playerId: culprit.id || `guest:${culprit.username}`,
        username: culprit.username,
        srDelta: 0,
        state: 'active',
        suspendedUntil: null,
        bannedAt: null,
        falseReportStrikes: 0,
        blacklist: null,
        walletBalance: 0,
        updatedAt: now,
      };
    const updatedSanction: PlayerSanction = {
      ...baseSanction,
      state: 'banned',
      bannedAt: baseSanction.bannedAt ?? now,
      suspendedUntil: null,
      falseReportStrikes: baseSanction.falseReportStrikes + 1,
      srDelta: baseSanction.srDelta - 100,
      blacklist,
      walletBalance: 0,
      updatedAt: now,
    };
    next = {
      ...next,
      playerSanctions: sanction
        ? next.playerSanctions.map((row) =>
            row.playerId === sanction.playerId ? updatedSanction : row,
          )
        : [...next.playerSanctions, updatedSanction],
    };
    if (forfeited > 0) {
      const tx: Transaction = {
        id: uid('tx'),
        type: 'ban_forfeiture',
        title: 'TOS forfeiture · confirmed cheater',
        detail: `@${culprit.username} · remaining wallet balance forfeited to TOS-Forfeited Fraud/Cheat Balances (dispute ${dispute.id}).`,
        amount: -forfeited,
        status: 'Completed',
        createdAt: now,
        reference: `dispute:${dispute.id}:forfeiture`,
        playerId: baseSanction.playerId,
      };
      next = { ...next, transactions: [tx, ...next.transactions] };
    }
  }
  next = { ...next, enforcements: [enforcement, ...next.enforcements] };

  const ledgerAdjustment: DisputeLedgerAdjustment = {
    kind: 'cheater_forfeit',
    winnerSide: opponentSide,
    winnerName: opponent.username,
    winnerUsername: opponent.username,
    pot: awardAdjustment?.pot ?? round2(existingMatch?.pot ?? dispute.pot),
    platformFeePct: awardAdjustment?.platformFeePct ?? next.settings.h2hFeePct,
    platformFee: awardAdjustment?.platformFee ?? h2hFeeAmount(existingMatch?.pot ?? dispute.pot, next.settings),
    netPrize:
      awardAdjustment?.netPrize ??
      round2((existingMatch?.pot ?? dispute.pot) - h2hFeeAmount(existingMatch?.pot ?? dispute.pot, next.settings)),
    userWalletDelta: awardAdjustment?.userWalletDelta ?? 0,
    mockWalletDelta: awardAdjustment?.mockWalletDelta ?? 0,
    forfeited,
    cancelledWithdrawals: cancelledIds.length,
    cancelledTotal,
    teamMode: awardAdjustment?.teamMode,
    captainSharePct: awardAdjustment?.captainSharePct,
    teammateSharePct: awardAdjustment?.teammateSharePct,
    captainPayout: awardAdjustment?.captainPayout,
    teammatePayout: awardAdjustment?.teammatePayout,
  };

  return {
    db: next,
    forfeited,
    cancelledWithdrawalIds: cancelledIds,
    cancelledTotal,
    ledgerAdjustment,
    matchSettled,
    matchOutcome,
    enforcementId,
    summary: [
      matchOutcome,
      `@${culprit.username} banned; ${money(forfeited)} remaining balance transferred to TOS-Forfeited Fraud/Cheat Balances.`,
      cancelledIds.length > 0
        ? `${canceledLabel(cancelledIds.length)} (${money(cancelledTotal)}) auto-cancelled in Withdrawals.`
        : 'No open withdrawal requests to cancel.',
      'Discipline / Ban-Risk Tracker incremented (+1 permanent-ban record).',
    ].join(' '),
  };
}

function canceledLabel(count: number): string {
  return count === 1 ? '1 open withdrawal request' : `${count} open withdrawal requests`;
}
