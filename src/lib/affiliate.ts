import type {
  AffiliateCommission,
  AppDatabase,
  PayoutBucket,
  ReferralFriend,
  Tournament,
  UserMatch,
} from '../types';
import { pctLabel } from './fees';
import { money, round2, uid } from './format';
import {
  affiliateCommissionAmount,
  affiliatePayoutBucket,
  affiliateProgress,
  bucketLabel,
  creditBucket,
  h2hAffiliateBase,
  tournamentAffiliateBase,
} from './monetization';

export interface AffiliateCreditNotice {
  eventKey: string;
  friendId: string;
  friendName: string;
  source: 'h2h' | 'tournament';
  reference: string;
  amount: number;
  bucket: PayoutBucket;
}

export interface AffiliateSettlement {
  db: AppDatabase;
  credits: AffiliateCreditNotice[];
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function participantNames(names: string[]): Set<string> {
  const all = new Set<string>();
  for (const raw of names) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    all.add(normalizeName(trimmed));
    // 2v2 Duo Team brackets store teams as "Player One & Player Two".
    for (const part of trimmed.split('&')) {
      const name = part.trim();
      if (name) all.add(normalizeName(name));
    }
  }
  return all;
}

function referredFriendsIn(db: AppDatabase, names: Set<string>): ReferralFriend[] {
  return db.affiliate.friends.filter((friend) => names.has(normalizeName(friend.username)));
}

/**
 * Calculate and credit affiliate commissions for a paid event that has finished
 * and whose final score is confirmed. No manual claim button is involved:
 * the referrer's wallet, transaction history and commission ledger update here.
 *
 * Rules mirror the backend `pay_affiliate_commission`:
 * - Paid events only ($0 entries never earn commission).
 * - Same-IP / duplicate-device friends are blocked.
 * - The referrer must have unlocked their referral link.
 * - Commission lands in the referrer's Standard or VIP reward bucket.
 * - Each event/friend pair can only be credited once.
 */
function settleAffiliateEvent(
  db: AppDatabase,
  opts: {
    source: 'h2h' | 'tournament';
    eventId: string;
    base: number;
    reference: string;
    names: Set<string>;
    now: number;
  },
): AffiliateSettlement {
  if (opts.base <= 0) return { db, credits: [] };
  const friends = referredFriendsIn(db, opts.names);
  if (friends.length === 0) return { db, credits: [] };

  const plan = db.monetization;
  const progress = affiliateProgress(db);
  const bucket = affiliatePayoutBucket(db.membership.active, plan);
  const credits: AffiliateCreditNotice[] = [];
  let nextDb = db;

  for (const snapshot of friends) {
    const eventKey = `${opts.source}:${opts.eventId}:${snapshot.id}`;
    if (nextDb.affiliate.commissions.some((item) => item.eventKey === eventKey)) continue;
    const friend = nextDb.affiliate.friends.find((item) => item.id === snapshot.id);
    if (!friend) continue;

    let status: 'Credited' | 'Blocked' = 'Credited';
    let reason: string | undefined;
    let creditBase = opts.base;
    let amount = 0;
    let countPaidActivity = true;

    if (friend.ipFlagged) {
      status = 'Blocked';
      reason = 'Same IP or shared device detected. Self-referral commissions are blocked.';
      creditBase = 0;
      countPaidActivity = false;
    } else if (!progress.unlocked) {
      status = 'Blocked';
      reason = `Referral link is locked — complete ${progress.h2hTarget} paid H2H matches or ${progress.tournamentTarget} paid tournament entr${progress.tournamentTarget === 1 ? 'y' : 'ies'} to unlock commission.`;
    } else {
      amount = affiliateCommissionAmount(opts.base, plan);
      if (amount <= 0) {
        // 0% commission configured: the friend's paid activity still counts,
        // but there is nothing to credit and no ledger row to add.
        nextDb = {
          ...nextDb,
          affiliate: {
            ...nextDb.affiliate,
            friends: nextDb.affiliate.friends.map((item) =>
              item.id === friend.id
                ? {
                    ...item,
                    paidH2h: item.paidH2h + (opts.source === 'h2h' ? 1 : 0),
                    paidTournaments: item.paidTournaments + (opts.source === 'tournament' ? 1 : 0),
                  }
                : item,
            ),
          },
        };
        continue;
      }
    }

    const commission: AffiliateCommission = {
      id: uid('aff'),
      friendId: friend.id,
      friendName: friend.username,
      source: opts.source,
      reference: opts.reference,
      base: creditBase,
      amount: status === 'Credited' ? amount : 0,
      bucket,
      status,
      ...(reason ? { reason } : {}),
      createdAt: opts.now,
      eventKey,
    };

    const nextFriend: ReferralFriend = {
      ...friend,
      paidH2h: friend.paidH2h + (countPaidActivity && opts.source === 'h2h' ? 1 : 0),
      paidTournaments: friend.paidTournaments + (countPaidActivity && opts.source === 'tournament' ? 1 : 0),
      commissionEarned: round2(friend.commissionEarned + (status === 'Credited' ? amount : 0)),
    };

    let wallet = nextDb.wallet;
    let transactions = nextDb.transactions;
    if (status === 'Credited' && amount > 0) {
      wallet = creditBucket(wallet, bucket, amount);
      transactions = [
        {
          id: uid('tx'),
          type: 'commission',
          title: `Affiliate ${pctLabel(plan.affiliateCommissionPct)} commission · ${friend.username}`,
          detail: `${opts.source === 'h2h' ? 'Paid H2H' : 'Paid tournament'} · ${money(opts.base)} base · credited automatically to ${bucketLabel(bucket)}`,
          amount,
          status: 'Completed',
          createdAt: opts.now,
          reference: `affiliate:${eventKey}`,
          bucket,
        },
        ...transactions,
      ];
      credits.push({
        eventKey,
        friendId: friend.id,
        friendName: friend.username,
        source: opts.source,
        reference: opts.reference,
        amount,
        bucket,
      });
    }

    nextDb = {
      ...nextDb,
      wallet,
      transactions,
      affiliate: {
        ...nextDb.affiliate,
        friends: nextDb.affiliate.friends.map((item) => (item.id === friend.id ? nextFriend : item)),
        commissions: [commission, ...nextDb.affiliate.commissions],
        totalEarned: round2(nextDb.affiliate.totalEarned + (status === 'Credited' ? amount : 0)),
      },
    };
  }

  return { db: nextDb, credits };
}

/**
 * Automatic affiliate settlement for a completed paid H2H match. Runs inside
 * the single H2H settlement path so every way a match finishes (confirmation,
 * matching score, silent-opponent auto-confirm, staff ruling) credits the
 * referrer once the score is final.
 */
export function settleH2hAffiliate(
  db: AppDatabase,
  match: UserMatch,
  opponentUsername: string | null | undefined,
  now: number,
): AffiliateSettlement {
  if (match.entryFee <= 0 || !opponentUsername) return { db, credits: [] };
  // 2v2: the affiliate base is the full Total Prize Pool (same 2 × entry basis as 1v1).
  const isTeam = Boolean(match.team);
  return settleAffiliateEvent(db, {
    source: 'h2h',
    eventId: match.id,
    base: isTeam ? round2(match.pot) : h2hAffiliateBase(match.entryFee),
    reference: isTeam
      ? `Paid 2v2 H2H · ${money(match.pot)} Total Prize Pool · ${match.roomCode}`
      : `Paid H2H · ${money(match.entryFee)} entry · ${money(match.pot)} prize pool · ${match.roomCode}`,
    names: participantNames([opponentUsername]),
    now,
  });
}

/**
 * Automatic affiliate settlement for a completed paid tournament. Runs once
 * when the bracket finalizes, after the final score is in — not at signup.
 * Every referred friend registered in the event earns commission on their
 * own entry fee (2v2 duo teams match either teammate's name).
 */
export function settleTournamentAffiliate(
  db: AppDatabase,
  tournament: Tournament,
  now: number,
): AffiliateSettlement {
  if (tournament.entryFee <= 0) return { db, credits: [] };
  return settleAffiliateEvent(db, {
    source: 'tournament',
    eventId: tournament.id,
    base: tournamentAffiliateBase(tournament.entryFee),
    reference: `Paid tournament · ${money(tournament.entryFee)} entry · ${tournament.title}`,
    names: participantNames(tournament.registeredPlayers.map((player) => player.username)),
    now,
  });
}
