import type {
  AppDatabase,
  FormResult,
  PayoutBucket,
  Transaction,
  UserMatch,
  VipMembership,
  WalletState,
} from '../types';
import { findPlayer } from '../data/seed';
import { gameById } from './platform';
import { pctLabel } from './fees';
import {
  bucketLabel,
  creditBucket,
  h2hVipCashback,
  tournamentVipCashback,
} from './monetization';
import { money, round2, uid } from './format';
import { applyOpponentSrDelta } from './penalties';
import { settleH2hAffiliate, type AffiliateCreditNotice } from './affiliate';
import { settleCreatorH2hCommission, type CreatorCreditNotice } from './creatorProgram';
import { applyTeammateWalletDelta, captainEscrowAmount, teamSplitForTeam } from './teamMatch';
import { addGrossWinTotals } from './walletLedger';

export interface MatchSettlement {
  db: AppDatabase;
  cashback: number;
  cashbackBucket: PayoutBucket | null;
  /** Automatic affiliate commissions credited because the opponent is a referred friend. */
  affiliateCredits: AffiliateCreditNotice[];
  /** Automatic Creator Partner 2% cash commissions (0x play-through, Available Cash). */
  creatorCredits: CreatorCreditNotice[];
}

/** How an H2H score was agreed. Mutual agreement methods settle with zero wait. */
export type H2hSettlementMethod =
  | 'confirm'
  | 'matching_score'
  | 'auto'
  | 'sandbox'
  | 'staff'
  | 'tiebreak';

/** True while a Highest Damage tie is open and waits for both players' damage figures. */
export function isTiebreakPending(match: UserMatch): boolean {
  if (match.tiebreaker !== 'Highest Damage') return false;
  if (match.status !== 'in_progress' && match.status !== 'awaiting_confirmation') return false;
  if (match.tiebreak && match.tiebreak.myDamage == null) return true;
  return (
    match.status === 'awaiting_confirmation' &&
    match.myScore !== null &&
    match.oppScore !== null &&
    match.myScore === match.oppScore
  );
}

export const H2H_WIN_SR = 24;
export const H2H_LOSS_SR = 18;

/**
 * Single source of truth for completing a paid H2H match (player confirmation,
 * matching score, sandbox opponent confirmation, auto-confirm fallback, and
 * staff dispute resolution).
 *
 * Rules:
 * - Winner's net prize always lands in Available Cash, even when the entry
 *   was funded with Play Credits.
 * - Active VIPs earn cashback on every completed paid H2H match (win or loss).
 *   It is funded from the platform cut and credited to the Owner-configured
 *   cashback bucket (Play Credits by default).
 * - Both players' Skill Ratings move on mutual agreement / fallback settlement
 *   (confirm, matching_score, sandbox, auto): the demo player's profile and the
 *   sandbox opponent's sanction record. Staff rulings keep the demo player's
 *   match SR only, because they apply their own configured false-report strike
 *   ladder to the opponent.
 * - The confirmation timer is cancelled on completion (confirmationDeadline = null).
 */
export function settleH2hMatch(
  db: AppDatabase,
  matchId: string,
  result: 'win' | 'loss',
  settledBy?: H2hSettlementMethod,
  opts: { cheaterForfeit?: boolean; overturned?: boolean } = {},
): MatchSettlement {
  const match = db.matches.find((item) => item.id === matchId);
  if (!match || match.status === 'completed') {
    return { db, cashback: 0, cashbackBucket: null, affiliateCredits: [], creatorCredits: [] };
  }
  const now = Date.now();
  const opponent = findPlayer(match.opponentId);
  const game = gameById(db.games, match.game);
  const myScore = match.myScore ?? 0;
  const oppScore = match.oppScore ?? 0;
  const mySrDelta = result === 'win' ? H2H_WIN_SR : -H2H_LOSS_SR;
  const moveOpponentSr =
    settledBy == null ||
    settledBy === 'confirm' ||
    settledBy === 'matching_score' ||
    settledBy === 'sandbox' ||
    settledBy === 'tiebreak' ||
    settledBy === 'auto';
  const opponentSrDelta = moveOpponentSr ? (result === 'win' ? -H2H_LOSS_SR : H2H_WIN_SR) : 0;

  // 2v2: Split Entry always splits the 90% Net Team Prize 50/50 after the fee.
  // Captain Covers uses the 0–50% teammate share stored on the match record.
  const team = match.team ?? null;
  const teamSplit = team ? teamSplitForTeam(team, match.netPayout) : null;

  const newMatches = db.matches.map((item) =>
    item.id === matchId
      ? {
          ...item,
          status: 'completed' as const,
          result,
          // Cancel the fallback confirmation timer the instant the score is settled.
          confirmationDeadline: null,
          settledBy: settledBy ?? null,
          settledAt: now,
          aiConfidence: 0.986,
          mySrDelta,
          opponentSrDelta,
          ...(item.team && teamSplit
            ? {
                team: {
                  ...item.team,
                  captainSharePct: teamSplit.captainSharePct,
                  teammateSharePct: teamSplit.teammateSharePct,
                  captainPayout: teamSplit.captainPayout,
                  teammatePayout: teamSplit.teammatePayout,
                  captainPaid: result === 'win' ? teamSplit.captainPayout : 0,
                  teammatePaid: result === 'win' ? teamSplit.teammatePayout : 0,
                  settledAt: now,
                },
              }
            : {}),
        }
      : item,
  );

  const newProfile = {
    ...db.profile,
    wins: db.profile.wins + (result === 'win' ? 1 : 0),
    losses: db.profile.losses + (result === 'loss' ? 1 : 0),
    sr: Math.max(0, db.profile.sr + mySrDelta),
    recentForm: [result === 'win' ? 'W' : 'L', ...db.profile.recentForm].slice(0, 5) as FormResult[],
  };

  let wallet: WalletState = { ...db.wallet };
  let membership: VipMembership = { ...db.membership };
  const newTransactions: Transaction[] = [];

  if (result === 'win') {
    if (team && teamSplit) {
      // 2v2: 10% fee is deducted from the Total Prize Pool, then the 90% Net Team
      // Prize is paid automatically to Captain and Teammate per the locked split.
      // Total Prize Pool is split by the locked percentages into gross shares;
      // each share bears its proportional part of the 10% fee, and the net
      // amounts are what actually land in the Captain and Teammate wallets.
      const grossCaptain = round2(match.pot * (teamSplit.captainSharePct / 100));
      const captainFee = round2(grossCaptain - teamSplit.captainPayout);
      const grossTeammate = round2(match.pot - grossCaptain);
      const teammateFee = round2(grossTeammate - teamSplit.teammatePayout);
      wallet = addGrossWinTotals(
        {
          ...wallet,
          available: round2(wallet.available + teamSplit.captainPayout),
          ...(wallet.playableBalance !== undefined
            ? { playableBalance: round2(wallet.playableBalance + teamSplit.captainPayout) }
            : {}),
        },
        teamSplit.captainPayout,
        now,
      );
      newTransactions.push(
        {
          id: uid('tx'),
          type: 'winnings',
          eventType: 'match_win',
          title: `2v2 team prize · ${game.shortName}`,
          detail: `vs ${opponent?.username ?? 'Opponent'} & ${team.opponentTeammateUsername ?? 'partner'} · ${myScore}–${oppScore} · Captain ${teamSplit.captainSharePct}% share of ${money(match.pot)} Total Prize Pool (${money(grossCaptain)}) paid to Available Cash after ${money(captainFee)} fee share · Teammate ${team.teammateUsername} ${teamSplit.teammateSharePct}% share ${money(teamSplit.teammatePayout)} net paid to teammate wallet`,
          amount: grossCaptain,
          status: 'Completed',
          createdAt: now,
          bucket: 'available_cash',
        },
        {
          id: uid('tx'),
          type: 'fee',
          eventType: 'platform_fee',
          title: `${pctLabel(db.settings.h2hFeePct)} platform software fee`,
          detail: `${game.name} 2v2 Total Prize Pool · ${money(match.pot)} · Captain ${teamSplit.captainSharePct}% fee share ${money(captainFee)}`,
          amount: -captainFee,
          status: 'Completed',
          createdAt: now,
        },
      );
      if (grossTeammate > 0 || teammateFee !== 0 || teamSplit.teammatePayout > 0) {
        newTransactions.push(
          {
            id: uid('tx'),
            type: 'winnings',
            eventType: 'match_win',
            title: `2v2 teammate prize · ${game.shortName}`,
            detail: `Teammate ${team.teammateUsername} · ${teamSplit.teammateSharePct}% share of ${money(match.pot)} Total Prize Pool (${money(grossTeammate)}) · ${money(teamSplit.teammatePayout)} net after ${money(teammateFee)} fee share credited to teammate wallet`,
            amount: grossTeammate,
            status: 'Completed',
            createdAt: now,
            bucket: 'available_cash',
            playerId: team.teammateId,
          },
          {
            id: uid('tx'),
            type: 'fee',
            eventType: 'platform_fee',
            title: `${pctLabel(db.settings.h2hFeePct)} platform software fee`,
            detail: `${game.name} 2v2 Total Prize Pool · ${money(match.pot)} · Teammate ${team.teammateUsername} ${teamSplit.teammateSharePct}% fee share ${money(teammateFee)}`,
            amount: -teammateFee,
            status: 'Completed',
            createdAt: now,
            playerId: team.teammateId,
          },
        );
      }
    } else {
      // Prizes always go to withdrawable Available Cash.
      wallet = addGrossWinTotals(
        {
          ...wallet,
          available: round2(wallet.available + match.netPayout),
          ...(wallet.playableBalance !== undefined
            ? { playableBalance: round2(wallet.playableBalance + match.netPayout) }
            : {}),
        },
        match.netPayout,
        now,
      );
      newTransactions.push(
        {
          id: uid('tx'),
          type: 'winnings',
          eventType: 'match_win',
          title: `Match prize · ${game.shortName}`,
          detail: `vs ${opponent?.username ?? 'Opponent'} · ${myScore}–${oppScore} · paid to Available Cash`,
          amount: match.pot,
          status: 'Completed',
          createdAt: now,
          bucket: 'available_cash',
        },
        {
          id: uid('tx'),
          type: 'fee',
          eventType: 'platform_fee',
          title: `${pctLabel(db.settings.h2hFeePct)} platform software fee`,
          detail: `${game.name} match prize pool · ${money(match.pot)}`,
          amount: -match.fee,
          status: 'Completed',
          createdAt: now,
        },
      );
    }
  }

  let cashback = 0;
  let cashbackBucket: PayoutBucket | null = null;
  // Cashback logic is unchanged; the base is the Captain's escrowed entry fee
  // (match.entryFee for 1v1, Captain entry paid for 2v2 Split Entry or Covers).
  const cashbackBase = captainEscrowAmount(match);
  if (db.membership.active && cashbackBase > 0) {
    cashback = h2hVipCashback(cashbackBase, db.settings, db.monetization);
    if (cashback > 0) {
      cashbackBucket = db.monetization.cashbackBucket;
      wallet = creditBucket(wallet, cashbackBucket, cashback);
      membership = {
        ...membership,
        cashbackEarned: round2(membership.cashbackEarned + cashback),
      };
      newTransactions.push({
        id: uid('tx'),
        type: 'cashback',
        title: `VIP ${pctLabel(db.monetization.cashbackPct)} cashback · ${game.shortName}`,
        detail: `vs ${opponent?.username ?? 'Opponent'} · ${money(cashbackBase)} ${match.team ? 'Captain entry paid' : 'entry fee'} · credited to ${bucketLabel(cashbackBucket)}`,
        amount: cashback,
        status: 'Completed',
        createdAt: now,
        bucket: cashbackBucket,
      });
    }
  }

  let nextDb: AppDatabase = {
    ...db,
    matches: newMatches,
    profile: newProfile,
    wallet,
    membership,
    transactions: [...newTransactions, ...db.transactions],
  };
  // Update the sandbox opponent's Skill Rating record too.
  if (match.opponentId && opponent) {
    nextDb = applyOpponentSrDelta(nextDb, match.opponentId, opponent.username, opponentSrDelta, now);
  }
  // 2v2 win: automatically credit the teammate's wallet with their locked share.
  if (result === 'win' && team && teamSplit && teamSplit.teammatePayout > 0) {
    const teammate = findPlayer(team.teammateId) ?? {
      id: team.teammateId,
      username: team.teammateUsername,
    };
    nextDb = applyTeammateWalletDelta(nextDb, teammate, teamSplit.teammatePayout, now);
  }
  // Referred friends earn commission automatically once their paid match score is final.
  const affiliate = settleH2hAffiliate(nextDb, match, opponent?.username, now);
  if (affiliate.db !== nextDb) nextDb = affiliate.db;
  // Creator Partner 2% cash commission: separate program, same valid-settlement moment.
  // Cancelled / expired / refunded lobbies never reach here; cheater forfeits pass
  // opts.cheaterForfeit=true so a blocked $0 record is written instead of a credit.
  const creator = settleCreatorH2hCommission(
    nextDb,
    match,
    opponent ? { id: opponent.id, username: opponent.username } : { id: match.opponentId, username: '' },
    now,
    opts,
  );
  if (creator.db !== nextDb) nextDb = creator.db;

  return {
    db: nextDb,
    cashback,
    cashbackBucket,
    affiliateCredits: affiliate.credits,
    creatorCredits: creator.credits,
  };
}

export interface TournamentCashbackCredit {
  amount: number;
  bucket: PayoutBucket | null;
  wallet: WalletState;
  membership: VipMembership;
  transaction: Transaction | null;
}

/**
 * VIP cashback on a paid tournament entry. Free-entry tournaments
 * (`entryFee <= 0`) never earn cashback. Funded from the platform's cut.
 */
export function tournamentEntryCashback(db: AppDatabase, entryFee: number): TournamentCashbackCredit {
  const amount =
    db.membership.active && entryFee > 0
      ? tournamentVipCashback(entryFee, db.settings, db.monetization)
      : 0;
  if (amount <= 0) {
    return {
      amount: 0,
      bucket: null,
      wallet: db.wallet,
      membership: db.membership,
      transaction: null,
    };
  }
  const bucket = db.monetization.cashbackBucket;
  const now = Date.now();
  return {
    amount,
    bucket,
    wallet: creditBucket(db.wallet, bucket, amount),
    membership: {
      ...db.membership,
      cashbackEarned: round2(db.membership.cashbackEarned + amount),
    },
    transaction: {
      id: uid('tx'),
      type: 'cashback',
      title: `VIP ${pctLabel(db.monetization.cashbackPct)} cashback · Tournament entry`,
      detail: `${money(entryFee)} entry fee · credited to ${bucketLabel(bucket)}`,
      amount,
      status: 'Completed',
      createdAt: now,
      bucket,
    },
  };
}
