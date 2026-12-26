import type {
  AppDatabase,
  BracketFeeder,
  BracketMatch,
  BracketRound,
  DisputeCase,
  DisputeInput,
  BracketMode,
  FreeTournamentReward,
  MatchRulesSettings,
  PayoutBucket,
  PrizeSlot,
  RegisteredPlayer,
  Tournament,
  TournamentFormat,
  TournamentPayout,
  Transaction,
} from '../types';
import { pctLabel, tournamentFinanceFor } from './fees';
import { MAX_PAID_PLACES, bracketMatchLabel } from './tournamentRules';
import { money, round2, uid } from './format';
import { refundSplit } from './monetization';
import { settleTournamentAffiliate } from './affiliate';
import { settleCreatorTournamentCommission } from './creatorProgram';
import { duoPrizeSplit, refundLockedDuoPartnerShare } from './tournamentDuo';
import { applyTeammateWalletDelta } from './teamMatch';
import { isSportsGame } from './rulebooks';
import { addGrossWinTotals } from './walletLedger';

/* ------------------------------------------------------------------ */
/* Rewards & prize helpers                                             */
/* ------------------------------------------------------------------ */

export const DEFAULT_FREE_REWARDS: FreeTournamentReward[] = [
  { place: 1, label: '1st Place', playCredits: 25, rp: 500, badge: 'Champion' },
  { place: 2, label: '2nd Place', playCredits: 10, rp: 250, badge: null },
  { place: 3, label: '3rd Place', playCredits: 5, rp: 100, badge: null },
];

export function freeRewardsFor(tournament: Tournament): FreeTournamentReward[] {
  const stored = tournament.awards && tournament.awards.length ? tournament.awards : DEFAULT_FREE_REWARDS;
  return [...stored].sort((a, b) => a.place - b.place);
}

export function freeRewardLabel(reward: FreeTournamentReward): string {
  const parts = [`${reward.playCredits} Play Credits`, `${reward.rp} RP`];
  if (reward.badge) parts.push(`"${reward.badge}" badge`);
  return parts.join(' + ');
}

/**
 * Mirrors getPrizeBreakdown in seed.ts (kept local so the engine has no seed import cycle).
 * `split` holds fractions of the pool (0.5 = 50%); supports Top 3 to Top 10 paid places.
 * The last paid slot takes the remainder so rounding never leaves pennies behind.
 */
export function prizeSlotsFor(pool: number, split: number[]): PrizeSlot[] {
  const places = [
    { place: '1st', label: 'Champion' },
    { place: '2nd', label: 'Runner-up' },
    { place: '3rd', label: 'Third place' },
    { place: '4th', label: 'Fourth place' },
    { place: '5th', label: 'Fifth place' },
    { place: '6th', label: 'Sixth place' },
    { place: '7th', label: 'Seventh place' },
    { place: '8th', label: 'Eighth place' },
    { place: '9th', label: 'Ninth place' },
    { place: '10th', label: 'Tenth place' },
  ];
  const count = Math.min(MAX_PAID_PLACES, Math.max(1, split.length || 3));
  const paidPlaces = places.slice(0, count);
  const total = Math.max(0, Number(pool) || 0);
  let allocated = 0;
  return paidPlaces.map((meta, index) => {
    const pct = split[index] ?? 0;
    const amount = index === paidPlaces.length - 1 ? round2(total - allocated) : round2(total * pct);
    allocated = round2(allocated + amount);
    return { ...meta, pct, amount: Math.max(0, amount) };
  });
}

/* ------------------------------------------------------------------ */
/* Bracket construction (Single Elimination only)                      */
/* ------------------------------------------------------------------ */

/** Human title for a bracket round key (the Final reads "Grand Final"). */
export function bracketRoundTitle(round: BracketRound): string {
  return round === 'Final' ? 'Grand Final' : round;
}

export function bracketRoundSub(_round: BracketRound): string {
  return 'Win & Move On';
}

/** Round keys present in a bracket, ordered by roundIndex. Falls back to an 8-slot preview. */
export function bracketRounds(format: TournamentFormat, bracket: BracketMatch[] = []): BracketRound[] {
  const source = bracket.length > 0 ? bracket : createBracket(format, []);
  const ordered = [...source].sort((a, b) => (a.roundIndex ?? 0) - (b.roundIndex ?? 0));
  const rounds: BracketRound[] = [];
  for (const match of ordered) {
    if (!rounds.includes(match.round)) rounds.push(match.round);
  }
  return rounds;
}

interface SeedSlot {
  name: string;
  isUser: boolean;
}

function nextPowerOfTwo(n: number): number {
  let size = 1;
  while (size < n) size *= 2;
  return size;
}

/** Standard bracket seed order: 1v16, 8v9, 4v13, 5v12, 2v15, 7v10, 3v14, 6v11 ... */
function singleRoundName(remaining: number): BracketRound {
  if (remaining > 8) return `Round of ${remaining}`;
  if (remaining === 8) return 'Quarterfinals';
  if (remaining === 4) return 'Semifinals';
  return 'Final';
}

export function bracketSeedOrder(size: number): number[] {
  let order = [1, 2];
  while (order.length < size) {
    const sum = order.length * 2 + 1;
    const next: number[] = [];
    for (const seed of order) next.push(seed, sum - seed);
    order = next;
  }
  return order;
}

function seedSlots(registered: RegisteredPlayer[], sizeOverride?: number): SeedSlot[] {
  const sorted = [...registered].sort((a, b) => b.sr - a.sr);
  // Every registered entrant is seeded; pad up to the bracket size with BYEs.
  const size =
    sizeOverride ?? (sorted.length === 0 ? 8 : Math.max(2, nextPowerOfTwo(sorted.length)));
  const seeds: SeedSlot[] = sorted.map((p) => ({ name: p.username, isUser: Boolean(p.isUser) }));
  while (seeds.length < size) seeds.push({ name: 'BYE', isUser: false });
  return bracketSeedOrder(size).map((seedNumber) => seeds[seedNumber - 1] ?? { name: 'BYE', isUser: false });
}

function makeMatch(
  id: string,
  round: BracketRound,
  label: string,
  roundIndex: number,
  formatLabel: string,
  bracket: BracketMatch['bracket'],
  feederA: BracketFeeder | null,
  feederB: BracketFeeder | null,
  a?: SeedSlot,
  b?: SeedSlot,
): BracketMatch {
  const hasFeeders = Boolean(feederA || feederB);
  return {
    id,
    round,
    label,
    playerA: a ? a.name : 'TBD',
    playerB: b ? b.name : 'TBD',
    playerAIsUser: a ? a.isUser : false,
    playerBIsUser: b ? b.isUser : false,
    placeholder: hasFeeders,
    formatLabel,
    bracket,
    roundIndex,
    feederA,
    feederB,
    status: 'waiting',
    startedAt: null,
    matchDeadline: null,
    playerAScore: null,
    playerBScore: null,
    reportedBy: null,
    reportedAt: null,
    confirmationDeadline: null,
    winner: null,
    winnerIsUser: false,
    completedAt: null,
    disputedAt: null,
    disputeReason: null,
    disputeId: null,
    simAt: null,
  };
}

/**
 * Build the Win-and-Advance Single-Elimination bracket from the registered field.
 * Live brackets are sized to the teams that actually registered (next power of two,
 * minimum 2), so a large capacity never requires filling every slot. Empty-field
 * previews show a small placeholder bracket, with BYEs auto-advancing.
 */
export function createBracket(
  _format: TournamentFormat,
  registered: RegisteredPlayer[],
  options: {
    bracketSize?: number;
    formatCard?: string;
    formatLabel?: string;
    gameId?: string;
    bracketMode?: BracketMode;
  } = {},
): BracketMatch[] {
  const autoSize = registered.length === 0 ? 8 : Math.max(2, nextPowerOfTwo(registered.length));
  const requestedSize =
    registered.length > 0
      ? autoSize
      : options.bracketSize && options.bracketSize >= 2
        ? Math.min(64, nextPowerOfTwo(Math.min(options.bracketSize, 64)))
        : autoSize;
  const size = requestedSize;
  const s = seedSlots(registered, size);
  const k = Math.max(1, Math.round(Math.log2(size)));
  const defaultFormatLabel =
    options.formatLabel ??
    (options.gameId ? bracketMatchLabel(options.gameId, options.bracketMode) : '1v1 Single Match');
  const withFormatCard = (bracket: BracketMatch[]): BracketMatch[] =>
    options.formatCard ? bracket.map((match) => ({ ...match, formatCard: options.formatCard })) : bracket;

  {
    const out: BracketMatch[] = [];
    let prev: BracketMatch[] = [];
    for (let r = 0; r < k; r += 1) {
      const matchesInRound = size >> (r + 1);
      const remaining = size >> r;
      const round = singleRoundName(remaining);
      const formatLabel = defaultFormatLabel;
      const current: BracketMatch[] = [];
      for (let i = 0; i < matchesInRound; i += 1) {
        let id: string;
        let label: string;
        if (r === k - 1) {
          id = 'final';
          label = 'Grand Final';
        } else if (r === k - 2) {
          id = `sf${i + 1}`;
          label = `SF${i + 1}`;
        } else if (r === k - 3) {
          id = `qf${i + 1}`;
          label = `QF${i + 1}`;
        } else {
          id = `r${r + 1}_m${i + 1}`;
          label = `R${remaining}-${i + 1}`;
        }
        const feederA = r === 0 ? null : { matchId: prev[i * 2].id, take: 'winner' as const };
        const feederB = r === 0 ? null : { matchId: prev[i * 2 + 1].id, take: 'winner' as const };
        current.push(
          makeMatch(
            id,
            round,
            label,
            r,
            formatLabel,
            r === k - 1 ? 'grand_final' : 'winners',
            feederA,
            feederB,
            r === 0 ? s[i * 2] : undefined,
            r === 0 ? s[i * 2 + 1] : undefined,
          ),
        );
      }
      out.push(...current);
      prev = current;
    }
    return withFormatCard(out);
  }
}

/** Arm round-1 matches for launch: ready, countdown running, non-user matches auto-play shortly. */
export function armBracket(bracket: BracketMatch[], rules: MatchRulesSettings, now: number): BracketMatch[] {
  return bracket.map((m) => {
    if (m.feederA || m.feederB) return m;
    const isUserMatch = Boolean(m.playerAIsUser || m.playerBIsUser);
    return {
      ...m,
      status: 'ready' as const,
      startedAt: now,
      matchDeadline: now + rules.matchExpirationMins * 60_000,
      simAt: isUserMatch ? null : now + 5000,
    };
  });
}

/** Called by staffOps when a tournament goes live: arms the Single-Elimination bracket. */
export function prepareTournamentLaunch(tournament: Tournament, rules: MatchRulesSettings, now: number): Tournament {
  const isFreeReward = tournament.entryFee === 0 && tournament.prizePoolMode !== 'guaranteed';
  const awards = isFreeReward ? tournament.awards?.length ? tournament.awards : DEFAULT_FREE_REWARDS : tournament.awards;
  const bracket = armBracket(
    createBracket(tournament.format, tournament.registeredPlayers, {
      bracketSize: tournament.capacity,
      formatCard: tournament.formatCard,
      formatLabel: bracketMatchLabel(tournament.game, tournament.bracketMode),
      gameId: tournament.game,
      bracketMode: tournament.bracketMode,
    }),
    rules,
    now,
  );
  return {
    ...tournament,
    status: 'live',
    startsAt: now,
    bracket,
    bracketLockedAt: null,
    payouts: [],
    awards,
  };
}

/* ------------------------------------------------------------------ */
/* Bracket labels & user helpers                                       */
/* ------------------------------------------------------------------ */

export function isUserBracketMatch(match: BracketMatch): boolean {
  return Boolean(match.playerAIsUser || match.playerBIsUser);
}

export function bracketStatusLabel(match: BracketMatch, isLive: boolean): string {
  if (match.status === 'completed') return 'Completed';
  if (!isLive) return match.placeholder ? 'Waiting on Feeder Match' : 'Scheduled';
  if (match.status === 'waiting') return 'Waiting on Feeder Match';
  if (isUserBracketMatch(match) && match.status === 'ready' && !match.reportedBy) {
    return 'Ready Now — Play Next Round';
  }
  return 'In Progress';
}

export function bracketStatusTone(match: BracketMatch, isLive: boolean): 'done' | 'ready' | 'waiting' | 'progress' {
  if (match.status === 'completed') return 'done';
  if (!isLive) return match.placeholder ? 'waiting' : 'progress';
  if (match.status === 'waiting') return 'waiting';
  if (isUserBracketMatch(match) && match.status === 'ready' && !match.reportedBy) return 'ready';
  return 'progress';
}

function isBye(name: string | null | undefined): boolean {
  return !name || name === 'BYE' || name === 'TBD';
}

function srFor(tournament: Tournament, name: string): number {
  return tournament.registeredPlayers.find((p) => p.username === name)?.sr ?? 1500;
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

export type TournamentEvent =
  | {
      type: 'user_match_ready';
      tournamentId: string;
      title: string;
      matchId: string;
      round: string;
      label: string;
      opponent: string;
    }
  | {
      type: 'user_advanced';
      tournamentId: string;
      title: string;
      round: string;
      label: string;
      nextRound: string;
      nextLabel: string;
    }
  | {
      type: 'bracket_auto_confirmed';
      tournamentId: string;
      title: string;
      round: string;
      label: string;
      winner: string;
      winnerIsUser: boolean;
    }
  | {
      type: 'rewards_released';
      tournamentId: string;
      title: string;
      userPlace: number;
      note: string;
      champion: string | null;
    }
  | {
      type: 'tournament_auto_started';
      tournamentId: string;
      title: string;
      entrants: number;
    }
  | {
      type: 'tournament_auto_cancelled';
      tournamentId: string;
      title: string;
      entrants: number;
      refund: number;
    }
  | {
      type: 'affiliate_credit';
      tournamentId: string;
      title: string;
      eventKey: string;
      friendName: string;
      amount: number;
      bucket: PayoutBucket;
    }
  | {
      type: 'creator_credit';
      tournamentId: string;
      title: string;
      eventKey: string;
      referredUsername: string;
      game: string;
      matchId: string;
      base: number;
      amount: number;
      isOwnCreator: boolean;
    };

/* ------------------------------------------------------------------ */
/* Reward release                                                      */
/* ------------------------------------------------------------------ */

export interface RewardRecipient {
  username: string;
  isUser?: boolean;
  eligible?: boolean;
}

function applyRewards(
  db: AppDatabase,
  tournament: Tournament,
  recipients: RewardRecipient[],
  now: number,
  events: TournamentEvent[],
  opts: { overturned?: boolean; cheaterForfeit?: boolean } = {},
): { db: AppDatabase; payouts: TournamentPayout[] } {
  const isPaid = tournament.entryFee > 0 || tournament.prizePoolMode === 'guaranteed';
  const payouts: TournamentPayout[] = [];
  const newTxs: Transaction[] = [];
  let wallet = db.wallet;
  let profile = db.profile;
  // Locked duo prizes credit the teammate's sandbox wallet; keep those rows on the DB we return.
  let sanctionDb = db;

  if (isPaid) {
    const finance = tournamentFinanceFor(tournament, db.settings);
    const slots = prizeSlotsFor(finance.pool, tournament.prizeSplit);
    slots.forEach((slot, index) => {
      const recipient = recipients[index];
      if (!recipient || recipient.eligible === false || isBye(recipient.username)) return;
      if (slot.amount <= 0) return;
      const isUser = recipient.username === db.profile.username || Boolean(recipient.isUser);
      const entrantRow = tournament.registeredPlayers.find((player) => player.username === recipient.username);
      const duo = entrantRow?.duo ?? null;
      // Locked duo (user's team): pay the teammate the share accepted at entry, Captain gets the rest.
      const split = isUser && duo ? duoPrizeSplit(duo, slot.amount) : null;
      let txId: string | null = null;
      let teammateTxId: string | null = null;
      if (isUser) {
        const prizeSource = `${slot.label} (${pctLabel(slot.pct * 100)} of ${money(finance.pool)} ${finance.mode === 'guaranteed' ? 'guaranteed ' : ''}pool)`;
        if (split && duo) {
          if (split.captainAmount > 0) {
            wallet = addGrossWinTotals(
              {
                ...wallet,
                available: round2(wallet.available + split.captainAmount),
                ...(wallet.playableBalance !== undefined
                  ? { playableBalance: round2(wallet.playableBalance + split.captainAmount) }
                  : {}),
              },
              split.captainAmount,
              now,
            );
            txId = uid('txn');
            newTxs.push({
              id: txId,
              type: 'winnings',
              eventType: 'match_win',
              title: `Tournament prize · ${tournament.title}`,
              detail: `${prizeSource} · Captain ${split.captainSharePct}% share (${money(split.teamAmount)}) — Available Cash · Teammate ${duo.teammateUsername} ${split.teammateSharePct}% share ${money(split.teammateAmount)} paid to teammate wallet`,
              amount: split.captainAmount,
              status: 'Completed',
              createdAt: now,
              reference: tournament.id,
              bucket: 'available_cash',
            });
          }
          if (split.teammateAmount > 0) {
            sanctionDb = applyTeammateWalletDelta(
              sanctionDb,
              { id: duo.teammateId, username: duo.teammateUsername },
              split.teammateAmount,
              now,
            );
            teammateTxId = uid('txn');
            newTxs.push({
              id: teammateTxId,
              type: 'winnings',
              eventType: 'match_win',
              title: `Tournament teammate prize · ${tournament.title}`,
              detail: `Teammate ${duo.teammateUsername} · ${prizeSource} · ${split.teammateSharePct}% share credited to teammate wallet`,
              amount: split.teammateAmount,
              status: 'Completed',
              createdAt: now,
              reference: tournament.id,
              bucket: 'available_cash',
              playerId: duo.teammateId,
            });
          }
        } else {
          wallet = addGrossWinTotals(
            {
              ...wallet,
              available: round2(wallet.available + slot.amount),
              ...(wallet.playableBalance !== undefined
                ? { playableBalance: round2(wallet.playableBalance + slot.amount) }
                : {}),
            },
            slot.amount,
            now,
          );
          txId = uid('txn');
          newTxs.push({
            id: txId,
            type: 'winnings',
            eventType: 'match_win',
            title: `Tournament prize · ${tournament.title}`,
            detail: `${prizeSource} — Available Cash`,
            amount: slot.amount,
            status: 'Completed',
            createdAt: now,
            reference: tournament.id,
            bucket: 'available_cash',
          });
        }
      }
      payouts.push({
        username: recipient.username,
        place: index + 1,
        amount: slot.amount,
        bucket: 'available_cash',
        paidAt: now,
        txId,
        teammateTxId,
        ...(split && duo
          ? {
              split: {
                captainId: duo.captainId,
                captainUsername: duo.captainUsername,
                captainSharePct: split.captainSharePct,
                captainAmount: split.captainAmount,
                teammateId: duo.teammateId,
                teammateUsername: duo.teammateUsername,
                teammateSharePct: split.teammateSharePct,
                teammateAmount: split.teammateAmount,
              },
            }
          : {}),
        isUser,
      });
    });
  } else {
    const awards = freeRewardsFor(tournament);
    awards.forEach((award, index) => {
      const recipient = recipients[index];
      if (!recipient || recipient.eligible === false || isBye(recipient.username)) return;
      const isUser = recipient.username === db.profile.username || Boolean(recipient.isUser);
      let txId: string | null = null;
      if (isUser) {
        if (award.playCredits > 0) {
          wallet = { ...wallet, playCredits: round2(wallet.playCredits + award.playCredits) };
        }
        const rp = Math.max(0, Math.round(award.rp));
        const badges = award.badge && !(profile.badges ?? []).includes(award.badge)
          ? [...(profile.badges ?? []), award.badge]
          : undefined;
        profile = {
          ...profile,
          rp: Math.max(0, Math.round(profile.rp ?? 0)) + rp,
          ...(badges ? { badges } : {}),
        };
        txId = uid('txn');
        newTxs.push({
          id: txId,
          type: 'winnings',
          title: `Free tournament reward · ${tournament.title}`,
          detail: `${award.label} — ${freeRewardLabel(award)}`,
          amount: award.playCredits,
          status: 'Completed',
          createdAt: now,
          reference: tournament.id,
          bucket: 'play_credits',
        });
      }
      payouts.push({
        username: recipient.username,
        place: award.place,
        amount: 0,
        playCredits: award.playCredits,
        rp: award.rp,
        badge: award.badge ?? null,
        bucket: 'play_credits',
        paidAt: now,
        txId,
        isUser,
      });
    });
  }

  // Let the player know where they placed, if they earned a reward or a paid spot.
  const rewardedPlaces = isPaid
    ? prizeSlotsFor(tournamentFinanceFor(tournament, db.settings).pool, tournament.prizeSplit).length
    : freeRewardsFor(tournament).length;
  const userIndex = recipients.findIndex(
    (r) => r && r.eligible !== false && !isBye(r.username) && (r.isUser || r.username === db.profile.username),
  );
  const userPlace = userIndex >= 0 && userIndex < rewardedPlaces ? userIndex + 1 : 0;
  const userPayout = payouts.find((p) => p.isUser);
  const userSpot = userIndex >= 0 && userIndex < rewardedPlaces;
  if (userSpot || userPayout) {
    let note = '';
    if (userPayout) {
      if (isPaid && userPayout.split) {
        const split = userPayout.split;
        note =
          split.teammateAmount > 0
            ? `${money(split.captainAmount)} Captain share (${split.captainSharePct}%) added to Available Cash and ${money(split.teammateAmount)} teammate share (${split.teammateSharePct}%) added to ${split.teammateUsername}'s wallet.`
            : `${money(split.captainAmount)} added to Available Cash. ${split.teammateUsername}'s accepted share is ${split.teammateSharePct}% (${money(split.teammateAmount)}).`;
      } else {
        note = isPaid
          ? `${money(userPayout.amount)} added to Available Cash.`
          : `${userPayout.playCredits ?? 0} Play Credits, ${userPayout.rp ?? 0} RP${userPayout.badge ? ` and the "${userPayout.badge}" badge` : ''} added.`;
      }
    }
    events.push({
      type: 'rewards_released',
      tournamentId: tournament.id,
      title: tournament.title,
      userPlace: userPlace || userPayout?.place || 0,
      note,
      champion: recipients[0]?.username && !isBye(recipients[0].username) ? recipients[0].username : null,
    });
  }

  let nextDb: AppDatabase = {
    ...sanctionDb,
    wallet,
    profile,
    transactions: newTxs.length ? [...newTxs, ...db.transactions] : db.transactions,
  };
  // Automatic affiliate settlement for referred friends registered in this paid
  // tournament — runs once the bracket finalizes and the final score is in.
  const affiliate = settleTournamentAffiliate(nextDb, tournament, now);
  if (affiliate.db !== nextDb) {
    nextDb = affiliate.db;
    for (const credit of affiliate.credits) {
      events.push({
        type: 'affiliate_credit',
        tournamentId: tournament.id,
        title: tournament.title,
        eventKey: credit.eventKey,
        friendName: credit.friendName,
        amount: credit.amount,
        bucket: credit.bucket,
      });
    }
  }
  // Separate Creator Partner 2% cash commission settled from each referred
  // entrant's paid tournament entry when the bracket finalizes with a champion.
  const creator = settleCreatorTournamentCommission(nextDb, tournament, now, opts);
  if (creator.db !== nextDb) {
    nextDb = creator.db;
    for (const credit of creator.credits) {
      if (credit.creatorUserId !== nextDb.profile.id) continue;
      events.push({
        type: 'creator_credit',
        tournamentId: tournament.id,
        title: tournament.title,
        eventKey: credit.eventKey,
        referredUsername: credit.referredUsername,
        game: credit.game,
        matchId: credit.matchId,
        base: credit.base,
        amount: credit.amount,
        isOwnCreator: true,
      });
    }
  }
  return { db: nextDb, payouts };
}

/* ------------------------------------------------------------------ */
/* Bracket engine: async advancement ("Keep Moving" rule)              */
/* ------------------------------------------------------------------ */

interface FeederSlot {
  name: string;
  isUser: boolean;
}

function feederResult(bracket: BracketMatch[], feeder: BracketFeeder | null | undefined): FeederSlot | null {
  if (!feeder) return null;
  const src = bracket.find((m) => m.id === feeder.matchId);
  if (!src || src.status !== 'completed' || !src.winner) return null;
  const aWon = src.winner === src.playerA;
  if (feeder.take === 'winner') {
    return {
      name: src.winner,
      isUser: aWon ? Boolean(src.playerAIsUser) : Boolean(src.playerBIsUser),
    };
  }
  return {
    name: aWon ? src.playerB : src.playerA,
    isUser: aWon ? Boolean(src.playerBIsUser) : Boolean(src.playerAIsUser),
  };
}

function winnerFeedDestination(bracket: BracketMatch[], matchId: string): BracketMatch | null {
  return (
    bracket.find(
      (m) =>
        (m.feederA?.matchId === matchId && m.feederA.take === 'winner') ||
        (m.feederB?.matchId === matchId && m.feederB.take === 'winner'),
    ) ?? null
  );
}

function terminalMatch(bracket: BracketMatch[]): BracketMatch | null {
  return (
    bracket.find(
      (m) => m.status === 'completed' && m.winner && !winnerFeedDestination(bracket, m.id),
    ) ?? null
  );
}

function loserOf(match: BracketMatch): string {
  return match.winner === match.playerA ? match.playerB : match.playerA;
}

function bracketPodium(tournament: Tournament): { champion: string | null; runnerUp: string | null; thirdPlace: string | null } {
  const bracket = tournament.bracket;
  const terminal = terminalMatch(bracket);
  if (!terminal) return { champion: null, runnerUp: null, thirdPlace: null };
  const champion = terminal.winner ?? null;
  const runnerUp = loserOf(terminal);
  const semifinalIds = new Set<string>();
  for (const m of bracket) {
    if (m.feederA?.matchId && m.feederA.take === 'winner' && m.id === terminal.id) semifinalIds.add(m.feederA.matchId);
    if (m.feederB?.matchId && m.feederB.take === 'winner' && m.id === terminal.id) semifinalIds.add(m.feederB.matchId);
  }
  const sfLosers = bracket
    .filter((m) => semifinalIds.has(m.id) && m.status === 'completed' && m.winner)
    .map((m) => loserOf(m))
    .filter((name) => !isBye(name));
  sfLosers.sort((a, b) => srFor(tournament, b) - srFor(tournament, a));
  const third: string | null = sfLosers[0] ?? null;
  return {
    champion: isBye(champion) ? null : champion,
    runnerUp: isBye(runnerUp) ? null : runnerUp,
    thirdPlace: isBye(third) ? null : third,
  };
}

/**
 * Ordered finishers for bracket prizes (up to 10). Champion and runner-up come from
 * the final; remaining players are ordered by how late they were eliminated, then SR.
 */
function bracketPayoutOrder(tournament: Tournament, limit = MAX_PAID_PLACES): string[] {
  const bracket = tournament.bracket;
  const terminal = terminalMatch(bracket);
  if (!terminal) return [];
  const podium = bracketPodium(tournament);
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (name: string | null | undefined) => {
    if (!name || isBye(name) || ordered.length >= limit) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(name);
  };
  add(podium.champion);
  add(podium.runnerUp);
  add(podium.thirdPlace);

  const displayNames = new Map<string, string>();
  const lastEliminationRound = new Map<string, number>();
  for (const match of bracket) {
    const roundIndex = match.roundIndex ?? 0;
    for (const name of [match.playerA, match.playerB]) {
      if (isBye(name)) continue;
      const key = name.toLowerCase();
      if (!displayNames.has(key)) displayNames.set(key, name);
      if (match.status !== 'completed') continue;
      const previous = lastEliminationRound.get(key);
      if (previous === undefined || roundIndex > previous) lastEliminationRound.set(key, roundIndex);
    }
  }
  const remaining = [...lastEliminationRound.keys()]
    .filter((key) => !seen.has(key))
    .map((key) => ({ key, name: displayNames.get(key) ?? key, round: lastEliminationRound.get(key) ?? 0 }))
    .sort(
      (a, b) =>
        b.round - a.round ||
        srFor(tournament, b.name) - srFor(tournament, a.name) ||
        a.name.localeCompare(b.name),
    );
  for (const entry of remaining) add(entry.name);
  return ordered;
}

function seriesTarget(formatLabel: string): { winner: number; loser: number } {
  const lower = (formatLabel || '').toLowerCase();
  if (lower.includes('kill race')) {
    // Plausible simulated kill totals for 1v1 solo and 2v2 combined team kill races.
    return lower.startsWith('2v2') ? { winner: 31, loser: 24 } : { winner: 12, loser: 8 };
  }
  return { winner: 2, loser: 1 };
}

/** Registered entrant row for a bracket name — supports 2v2 team entries with isUser. */
function entrantIsUser(tournament: Tournament, name: string): boolean {
  const row = tournament.registeredPlayers.find((player) => player.username === name);
  if (row) return Boolean(row.isUser);
  return false;
}

interface CompleteOpts {
  auto?: boolean;
  simulated?: boolean;
  bye?: boolean;
  confirmed?: boolean;
  matchingScore?: boolean;
  staff?: boolean;
}

/**
 * Mark a bracket match completed with a winner, advance the winner into the
 * next slot, and finalize the tournament when the terminal match finishes.
 */
function completeBracketMatch(
  db: AppDatabase,
  tournament: Tournament,
  matchId: string,
  winnerSide: 'A' | 'B',
  now: number,
  events: TournamentEvent[],
  opts: CompleteOpts = {},
): { db: AppDatabase; tournament: Tournament } {
  const idx = tournament.bracket.findIndex((m) => m.id === matchId);
  if (idx < 0) return { db, tournament };
  const match = tournament.bracket[idx];
  if (match.status === 'completed') return { db, tournament };

  const aWins = winnerSide === 'A';
  let aScore = match.playerAScore ?? null;
  let bScore = match.playerBScore ?? null;
  if (opts.bye || aScore == null || bScore == null || aScore === bScore) {
    const target = seriesTarget(match.formatLabel);
    aScore = aWins ? target.winner : target.loser;
    bScore = aWins ? target.loser : target.winner;
  }
  const winner = aWins ? match.playerA : match.playerB;
  const winnerIsUser = aWins ? Boolean(match.playerAIsUser) : Boolean(match.playerBIsUser);
  const settledBy: BracketMatch['settledBy'] = opts.bye
    ? 'bye'
    : opts.staff
      ? 'staff'
      : opts.simulated
        ? 'simulated'
        : opts.matchingScore
          ? 'matching_score'
          : opts.auto && !opts.confirmed
            ? 'auto'
            : 'confirm';
  const completed: BracketMatch = {
    ...match,
    status: 'completed',
    playerAScore: aScore,
    playerBScore: bScore,
    winner,
    winnerIsUser,
    completedAt: now,
    // Cancel the fallback confirmation timer immediately on settlement.
    confirmationDeadline: null,
    settledBy,
    placeholder: false,
    simAt: null,
  };
  const bracket = [...tournament.bracket];
  bracket[idx] = completed;
  let current: Tournament = { ...tournament, bracket };
  let work = db;

  const userMatch = Boolean(match.playerAIsUser || match.playerBIsUser);
  if (opts.auto && userMatch && !opts.simulated && !opts.bye) {
    events.push({
      type: 'bracket_auto_confirmed',
      tournamentId: tournament.id,
      title: tournament.title,
      round: match.round,
      label: match.label,
      winner,
      winnerIsUser,
    });
  }

  const destination = winnerFeedDestination(bracket, matchId);
  if (userMatch && winnerIsUser) {
    if (destination) {
      events.push({
        type: 'user_advanced',
        tournamentId: tournament.id,
        title: tournament.title,
        round: match.round,
        label: match.label,
        nextRound: destination.round,
        nextLabel: destination.label,
      });
    } else {
      // Terminal match won by the user.
    }
  }

  if (!destination) {
    // Terminal match complete: finalize podium + release rewards once.
    const podium = bracketPodium(current);
    const alreadyPaid = Boolean(current.bracketLockedAt || (current.payouts && current.payouts.length));
    if (!alreadyPaid) {
      const paidPlaces =
        current.entryFee > 0 || current.prizePoolMode === 'guaranteed'
          ? prizeSlotsFor(tournamentFinanceFor(current, work.settings).pool, current.prizeSplit).length
          : 3;
      const recipientNames = bracketPayoutOrder(current).slice(
        0,
        Math.max(3, Math.min(MAX_PAID_PLACES, paidPlaces)),
      );
      const recipients: RewardRecipient[] = recipientNames.map((name) => ({
        username: name,
        isUser: entrantIsUser(current, name),
        eligible: true,
      }));
      const rewarded = applyRewards(work, current, recipients, now, events);
      work = rewarded.db;
      current = {
        ...current,
        bracketLockedAt: now,
        payouts: rewarded.payouts,
        champion: podium.champion,
        runnerUp: podium.runnerUp,
        thirdPlace: podium.thirdPlace,
        status: 'completed',
      };
    } else {
      current = {
        ...current,
        bracketLockedAt: current.bracketLockedAt ?? now,
        champion: current.champion ?? podium.champion,
        runnerUp: current.runnerUp ?? podium.runnerUp,
        thirdPlace: current.thirdPlace ?? podium.thirdPlace,
        status: 'completed',
      };
    }
  }
  return { db: work, tournament: current };
}

function simulateWinnerSide(tournament: Tournament, match: BracketMatch): 'A' | 'B' {
  const a = srFor(tournament, match.playerA);
  const b = srFor(tournament, match.playerB);
  if (a === b) return match.playerA.localeCompare(match.playerB) <= 0 ? 'A' : 'B';
  return a > b ? 'A' : 'B';
}

function runBracketPasses(
  db: AppDatabase,
  tournament: Tournament,
  now: number,
  events: TournamentEvent[],
): { db: AppDatabase; tournament: Tournament; changed: boolean } {
  const rules = db.rules;
  const matchWindowMs = rules.matchExpirationMins * 60_000;
  let workDb = db;
  let current = tournament;
  let anyChange = false;

  for (let guard = 0; guard < 64; guard += 1) {
    let progressed = false;

    // 1) Auto-confirm score reports whose window hit 00:00.
    for (const m of current.bracket) {
      if (
        m.status === 'awaiting_confirmation' &&
        (m.playerAScore ?? 0) !== (m.playerBScore ?? 0) &&
        m.confirmationDeadline != null &&
        m.confirmationDeadline <= now
      ) {
        const winnerSide: 'A' | 'B' = (m.playerAScore ?? 0) > (m.playerBScore ?? 0) ? 'A' : 'B';
        const res = completeBracketMatch(workDb, current, m.id, winnerSide, now, events, { auto: true });
        workDb = res.db;
        current = res.tournament;
        anyChange = true;
        progressed = true;
        break;
      }
    }
    if (progressed) continue;

    // 2) Auto-complete BYE slots and sandbox-simulated non-user matches.
    for (const m of current.bracket) {
      if (m.status !== 'ready') continue;
      const aBye = isBye(m.playerA);
      const bBye = isBye(m.playerB);
      if (aBye || bBye) {
        const winnerSide: 'A' | 'B' = aBye && bBye ? 'A' : aBye ? 'B' : 'A';
        const res = completeBracketMatch(workDb, current, m.id, winnerSide, now, events, { auto: true, bye: true });
        workDb = res.db;
        current = res.tournament;
        anyChange = true;
        progressed = true;
        break;
      }
      const userInv = isUserBracketMatch(m);
      if (!userInv && m.simAt != null && now >= m.simAt) {
        const res = completeBracketMatch(workDb, current, m.id, simulateWinnerSide(current, m), now, events, {
          auto: true,
          simulated: true,
        });
        workDb = res.db;
        current = res.tournament;
        anyChange = true;
        progressed = true;
        break;
      }
    }
    if (progressed) continue;

    // 3) Fill waiting slots from completed feeders and unlock when allowed.
    let slotsChanged = false;
    const nextBracket = current.bracket.map((m) => {
      if (m.status !== 'waiting') return m;
      const a = m.feederA ? feederResult(current.bracket, m.feederA) : { name: m.playerA, isUser: Boolean(m.playerAIsUser) };
      const b = m.feederB ? feederResult(current.bracket, m.feederB) : { name: m.playerB, isUser: Boolean(m.playerBIsUser) };
      if (!a || !b) return m;
      const namesChanged = m.playerA !== a.name || m.playerB !== b.name || m.playerAIsUser !== a.isUser || m.playerBIsUser !== b.isUser || m.placeholder === true;
      const updated: BracketMatch = {
        ...m,
        playerA: a.name,
        playerAIsUser: a.isUser,
        playerB: b.name,
        playerBIsUser: b.isUser,
        placeholder: false,
      };
      const unlocked = true;
      if (!unlocked) {
        if (namesChanged) slotsChanged = true;
        return updated;
      }
      updated.status = 'ready';
      updated.startedAt = now;
      updated.matchDeadline = now + matchWindowMs;
      updated.simAt = isUserBracketMatch(updated) ? null : now + 5000;
      slotsChanged = true;
      if (isUserBracketMatch(updated)) {
        events.push({
          type: 'user_match_ready',
          tournamentId: current.id,
          title: current.title,
          matchId: updated.id,
          round: updated.round,
          label: updated.label,
          opponent: updated.playerAIsUser ? updated.playerB : updated.playerA,
        });
      }
      return updated;
    });
    if (slotsChanged) {
      current = { ...current, bracket: nextBracket };
      anyChange = true;
      progressed = true;
    }
    if (!progressed) break;
  }

  return { db: workDb, tournament: current, changed: anyChange };
}

function persistTournament(db: AppDatabase, tournament: Tournament): AppDatabase {
  return {
    ...db,
    tournaments: db.tournaments.map((item) => (item.id === tournament.id ? tournament : item)),
  };
}

function tickBracketTournament(
  db: AppDatabase,
  tournament: Tournament,
  now: number,
  events: TournamentEvent[],
): { db: AppDatabase; tournament: Tournament; changed: boolean } {
  if (tournament.status !== 'live') return { db, tournament, changed: false };
  const pass = runBracketPasses(db, tournament, now, events);
  if (!pass.changed) return { db, tournament, changed: false };
  return { db: persistTournament(pass.db, pass.tournament), tournament: pass.tournament, changed: true };
}

/** Master tick: auto-starts scheduled brackets at their start date/time and runs live brackets. */
function autoCancelUnderfilledTournament(
  db: AppDatabase,
  tournament: Tournament,
  now: number,
): { db: AppDatabase; refund: number } {
  const userEntry = tournament.registeredPlayers.find((player) => player.isUser);
  // 2v2 Split Entry: the captain only paid their own share, so only that part comes
  // back to their wallet here. The partner's paid share is returned to the partner below.
  const teammatePaid = round2(userEntry?.duo?.teammatePaid ?? 0);
  const refund = userEntry?.duo
    ? round2(Math.max(0, tournament.entryFee - teammatePaid))
    : round2(tournament.entryFee);
  let next: AppDatabase = {
    ...db,
    tournaments: db.tournaments.map((item) =>
      item.id === tournament.id ? { ...item, status: 'cancelled' as const } : item,
    ),
  };
  let actualRefund = 0;
  if (refund > 0 && userEntry) {
    actualRefund = refund;
    next = {
      ...next,
      wallet: refundSplit(next.wallet, refund, userEntry.spend),
      transactions: [
        {
          id: uid('tx'),
          type: 'refund',
          title: `Tournament auto-cancelled · 100% Mass Refund · ${tournament.title}`,
          detail: `Fewer than 2 registered teams at the scheduled start time · ${userEntry.duo ? 'captain share' : 'full entry'} refunded before start${teammatePaid > 0 && userEntry.duo ? ` · ${money(teammatePaid)} partner share returned to ${userEntry.duo.teammateUsername}'s wallet` : ''} · ${tournament.division}`,
          amount: refund,
          status: 'Completed',
          createdAt: now,
          split: userEntry.spend ?? undefined,
        },
        ...next.transactions,
      ],
    };
    const cashbackDue = userEntry.cashback && userEntry.cashback > 0 ? round2(userEntry.cashback) : 0;
    const cashbackBucket = userEntry.cashbackBucket ?? null;
    if (cashbackDue > 0 && cashbackBucket) {
      const bucketBalance = cashbackBucket === 'play_credits' ? next.wallet.playCredits : next.wallet.available;
      const cashbackReversed = round2(Math.max(0, Math.min(bucketBalance, cashbackDue)));
      if (cashbackReversed > 0) {
        next = {
          ...next,
          wallet:
            cashbackBucket === 'play_credits'
              ? { ...next.wallet, playCredits: round2(next.wallet.playCredits - cashbackReversed) }
              : { ...next.wallet, available: round2(next.wallet.available - cashbackReversed) },
          membership: {
            ...next.membership,
            cashbackEarned: Math.max(0, round2(next.membership.cashbackEarned - cashbackReversed)),
          },
          transactions: [
            {
              id: uid('tx'),
              type: 'adjustment',
              title: `Cashback reversed · ${tournament.title} auto-cancelled`,
              detail: `${cashbackBucket === 'play_credits' ? 'Play Credits' : 'Available Cash'} · VIP cashback on the cancelled entry`,
              amount: -cashbackReversed,
              status: 'Completed',
              createdAt: now,
              bucket: cashbackBucket,
            },
            ...next.transactions,
          ],
        };
      }
    }
  }
  if (teammatePaid > 0 && userEntry?.duo) {
    next = refundLockedDuoPartnerShare(next, userEntry, now).db;
  }
  return { db: next, refund: actualRefund };
}

export function tickTournaments(db: AppDatabase, now: number): { db: AppDatabase; events: TournamentEvent[] } {
  let work = db;
  const events: TournamentEvent[] = [];
  for (const snapshot of db.tournaments) {
    const found = work.tournaments.find((t) => t.id === snapshot.id);
    if (!found) continue;
    const status = found.status ?? 'scheduled';
    if (status === 'scheduled' && found.startsAt <= now) {
      // Start with whoever registered — the configured capacity is only a maximum,
      // but a bracket needs at least two entrants. Underfilled events auto-cancel
      // (with a 100% refund) at the scheduled start time instead of dead-ending.
      if (found.registeredPlayers.length >= 2) {
        const launched = prepareTournamentLaunch(found, work.rules, now);
        work = persistTournament(work, launched);
        events.push({
          type: 'tournament_auto_started',
          tournamentId: found.id,
          title: found.title,
          entrants: found.registeredPlayers.length,
        });
        const res = tickBracketTournament(work, launched, now, events);
        if (res.changed) work = res.db;
      } else {
        const cancelled = autoCancelUnderfilledTournament(work, found, now);
        work = cancelled.db;
        events.push({
          type: 'tournament_auto_cancelled',
          tournamentId: found.id,
          title: found.title,
          entrants: found.registeredPlayers.length,
          refund: cancelled.refund,
        });
      }
      continue;
    }
    if (status !== 'live') continue;
    const res = tickBracketTournament(work, found, now, events);
    if (res.changed) work = res.db;
  }
  return { db: work, events };
}

/* ------------------------------------------------------------------ */
/* Player bracket actions                                              */
/* ------------------------------------------------------------------ */

export interface BracketActionResult {
  ok: boolean;
  error?: string;
  db?: AppDatabase;
  events?: TournamentEvent[];
  /** True when a confirmation or matching score settled the match immediately. */
  instant?: boolean;
  /** True when the submitted score conflicts with the opponent's report — open dispute evidence. */
  conflict?: boolean;
  /** Sports game: the tied score was recorded and the bracket match stays open for the redo. */
  tie?: boolean;
}

function userSideOf(match: BracketMatch): 'A' | 'B' | null {
  if (match.playerAIsUser) return 'A';
  if (match.playerBIsUser) return 'B';
  return null;
}

function applyBracketCompletion(
  db: AppDatabase,
  tournament: Tournament,
  matchId: string,
  winnerSide: 'A' | 'B',
  now: number,
  opts: CompleteOpts = {},
): { db: AppDatabase; events: TournamentEvent[] } {
  const events: TournamentEvent[] = [];
  const completed = completeBracketMatch(db, tournament, matchId, winnerSide, now, events, opts);
  const pass = runBracketPasses(completed.db, completed.tournament, now, events);
  return { db: persistTournament(pass.db, pass.tournament), events };
}

export function reportBracketScore(
  db: AppDatabase,
  tournamentId: string,
  matchId: string,
  myScore: number,
  oppScore: number,
  now: number,
): BracketActionResult {
  const tournament = db.tournaments.find((t) => t.id === tournamentId);
  if (!tournament || tournament.status !== 'live') return { ok: false, error: 'This bracket is not live.' };
  const match = tournament.bracket.find((m) => m.id === matchId);
  if (!match) return { ok: false, error: 'Match not found.' };
  const side = userSideOf(match);
  if (!side) return { ok: false, error: 'You are not a player in this match.' };
  const awaiting = match.status === 'awaiting_confirmation';
  if (match.status !== 'ready' && !awaiting) {
    return {
      ok: false,
      error: match.status === 'disputed' ? 'This match is under dispute review.' : 'This match is not ready to play yet.',
    };
  }
  if (awaiting && match.reportedBy === side) {
    return { ok: false, error: 'Score already reported — waiting on your opponent.' };
  }
  if (!Number.isFinite(myScore) || !Number.isFinite(oppScore) || myScore < 0 || oppScore < 0 || !Number.isInteger(myScore) || !Number.isInteger(oppScore)) {
    return { ok: false, error: 'Enter whole-number scores.' };
  }
  // Sports games can end a game in a tie: the tied score is recorded and both players redo the match.
  // Other games must report a resolved winner.
  const sportsTieRule = isSportsGame(tournament.game);
  const tied = myScore === oppScore;
  if (tied && !sportsTieRule) return { ok: false, error: 'Scores cannot be tied — a winner must be reported.' };

  if (awaiting) {
    // A report whose fallback window already closed can no longer be confirmed or
    // disputed — the 00:00 auto-confirm tick is finalizing it.
    if (match.confirmationDeadline != null && match.confirmationDeadline <= now) {
      return { ok: false, error: 'The confirmation window closed — this result is finalizing by 00:00 auto-confirm.' };
    }
    // The opponent already reported. Compare the user's entry with the reported
    // score from the user's perspective.
    const reportedMine = side === 'A' ? match.playerAScore ?? null : match.playerBScore ?? null;
    const reportedOpp = side === 'A' ? match.playerBScore ?? null : match.playerAScore ?? null;
    if (myScore === reportedMine && oppScore === reportedOpp) {
      if (tied) {
        // Sports game: both players agree on a tied score → record the tie and reopen the match for the redo.
        const tieRedo = {
          reportedBy: 'both' as const,
          playerAScore: match.playerAScore ?? myScore,
          playerBScore: match.playerBScore ?? oppScore,
          times: (match.tieRedo?.times ?? 0) + 1,
          at: now,
        };
        const reopened: BracketMatch = {
          ...match,
          status: 'ready',
          playerAScore: null,
          playerBScore: null,
          reportedBy: null,
          reportedAt: null,
          confirmationDeadline: null,
          tieRedo,
          matchDeadline: Math.max(match.matchDeadline ?? 0, now + db.rules.matchExpirationMins * 60_000),
        };
        return {
          ok: true,
          tie: true,
          db: persistTournament(db, {
            ...tournament,
            bracket: tournament.bracket.map((m) => (m.id === matchId ? reopened : m)),
          }),
        };
      }
      // Exact same score → both players agree: settle and advance with zero wait.
      const winnerSide: 'A' | 'B' = (match.playerAScore ?? 0) > (match.playerBScore ?? 0) ? 'A' : 'B';
      const res = applyBracketCompletion(db, tournament, matchId, winnerSide, now, { matchingScore: true });
      return { ok: true, db: res.db, events: res.events, instant: true };
    }
    // Conflicting scores → the opponent has responded, so the silent-opponent
    // fallback timer is paused (deadline cleared) while the Dispute Evidence Modal
    // runs its own evidence window. No mutation to scores, winner or status.
    const pausedDb = persistTournament(db, {
      ...tournament,
      bracket: tournament.bracket.map((m) =>
        m.id === matchId ? { ...m, confirmationDeadline: null } : m,
      ),
    });
    return {
      ok: false,
      conflict: true,
      db: pausedDb,
      error: `Scores conflict with ${side === 'A' ? match.playerB : match.playerA}'s report. Submit dispute evidence.`,
    };
  }

  if (tied) {
    // Sports game: a tied score never settles the bracket match. Record the tie; both players redo the match.
    const tieRedo = {
      reportedBy: side,
      playerAScore: side === 'A' ? myScore : oppScore,
      playerBScore: side === 'A' ? oppScore : myScore,
      times: (match.tieRedo?.times ?? 0) + 1,
      at: now,
    };
    const bracket = tournament.bracket.map((m) =>
      m.id !== matchId
        ? m
        : {
            ...m,
            tieRedo,
            matchDeadline: Math.max(m.matchDeadline ?? 0, now + db.rules.matchExpirationMins * 60_000),
          },
    );
    return { ok: true, tie: true, db: persistTournament(db, { ...tournament, bracket }) };
  }
  const deadline = now + db.rules.scoreConfirmMins * 60_000;
  const bracket = tournament.bracket.map((m) =>
    m.id !== matchId
      ? m
      : {
          ...m,
          status: 'awaiting_confirmation' as const,
          playerAScore: side === 'A' ? myScore : oppScore,
          playerBScore: side === 'A' ? oppScore : myScore,
          reportedBy: side,
          reportedAt: now,
          confirmationDeadline: deadline,
        },
  );
  return { ok: true, db: persistTournament(db, { ...tournament, bracket }) };
}

/** Sandbox: opponent reports a score (starts the 10-minute clock for the user to confirm). */
export function simulateOpponentBracketReport(
  db: AppDatabase,
  tournamentId: string,
  matchId: string,
  now: number,
): BracketActionResult {
  const tournament = db.tournaments.find((t) => t.id === tournamentId);
  if (!tournament || tournament.status !== 'live') return { ok: false, error: 'This bracket is not live.' };
  const match = tournament.bracket.find((m) => m.id === matchId);
  if (!match) return { ok: false, error: 'Match not found.' };
  const side = userSideOf(match);
  if (!side) return { ok: false, error: 'You are not a player in this match.' };
  if (match.status !== 'ready') return { ok: false, error: 'This match is already in progress or completed.' };
  const oppSide: 'A' | 'B' = side === 'A' ? 'B' : 'A';
  const oppName = side === 'A' ? match.playerB : match.playerA;
  const userName = side === 'A' ? match.playerA : match.playerB;
  const oppWins = srFor(tournament, oppName) >= srFor(tournament, userName);
  const target = seriesTarget(match.formatLabel);
  const oppScore = oppWins ? target.winner : target.loser;
  const userScore = oppWins ? target.loser : target.winner;
  const bracket = tournament.bracket.map((m) =>
    m.id !== matchId
      ? m
      : {
          ...m,
          status: 'awaiting_confirmation' as const,
          playerAScore: side === 'A' ? userScore : oppScore,
          playerBScore: side === 'A' ? oppScore : userScore,
          reportedBy: oppSide,
          reportedAt: now,
          confirmationDeadline: now + db.rules.scoreConfirmMins * 60_000,
        },
  );
  return { ok: true, db: persistTournament(db, { ...tournament, bracket }) };
}

export function confirmBracketScore(
  db: AppDatabase,
  tournamentId: string,
  matchId: string,
  now: number,
): BracketActionResult {
  const tournament = db.tournaments.find((t) => t.id === tournamentId);
  if (!tournament || tournament.status !== 'live') return { ok: false, error: 'This bracket is not live.' };
  const match = tournament.bracket.find((m) => m.id === matchId);
  if (!match) return { ok: false, error: 'Match not found.' };
  const side = userSideOf(match);
  if (!side) return { ok: false, error: 'You are not a player in this match.' };
  if (match.status !== 'awaiting_confirmation') return { ok: false, error: 'There is no reported score to confirm.' };
  if (match.reportedBy === side) return { ok: false, error: 'Waiting for your opponent to confirm or dispute.' };
  if ((match.playerAScore ?? 0) === (match.playerBScore ?? 0)) {
    return { ok: false, error: 'Tied scores are replayed — a winner must be reported.' };
  }
  const winnerSide: 'A' | 'B' = (match.playerAScore ?? 0) > (match.playerBScore ?? 0) ? 'A' : 'B';
  const res = applyBracketCompletion(db, tournament, matchId, winnerSide, now, { confirmed: true });
  return { ok: true, db: res.db, events: res.events, instant: true };
}

/** Sandbox: opponent confirms the score the user reported. */
export function simulateOpponentBracketConfirm(
  db: AppDatabase,
  tournamentId: string,
  matchId: string,
  now: number,
): BracketActionResult {
  const tournament = db.tournaments.find((t) => t.id === tournamentId);
  if (!tournament || tournament.status !== 'live') return { ok: false, error: 'This bracket is not live.' };
  const match = tournament.bracket.find((m) => m.id === matchId);
  if (!match) return { ok: false, error: 'Match not found.' };
  const side = userSideOf(match);
  if (!side) return { ok: false, error: 'You are not a player in this match.' };
  if (match.status !== 'awaiting_confirmation') return { ok: false, error: 'No score is waiting for confirmation.' };
  if (match.reportedBy !== side) return { ok: false, error: 'Your opponent reported the score — confirm or dispute it.' };
  if ((match.playerAScore ?? 0) === (match.playerBScore ?? 0)) {
    return { ok: false, error: 'Tied scores are replayed — a winner must be reported.' };
  }
  const winnerSide: 'A' | 'B' = (match.playerAScore ?? 0) > (match.playerBScore ?? 0) ? 'A' : 'B';
  const res = applyBracketCompletion(db, tournament, matchId, winnerSide, now, { simulated: true });
  return { ok: true, db: res.db, events: res.events, instant: true };
}

/**
 * Player disputes the score reported by the opponent; creates a DisputeCase for staff review.
 * Accepts a plain reason string (legacy inline counter) or the full evidence payload from
 * the 10-minute Dispute Evidence Modal.
 */
export function disputeBracketScore(
  db: AppDatabase,
  tournamentId: string,
  matchId: string,
  reasonOrInput: string | DisputeInput,
  now: number,
): BracketActionResult {
  const tournament = db.tournaments.find((t) => t.id === tournamentId);
  if (!tournament || tournament.status !== 'live') return { ok: false, error: 'This bracket is not live.' };
  const match = tournament.bracket.find((m) => m.id === matchId);
  if (!match) return { ok: false, error: 'Match not found.' };
  const side = userSideOf(match);
  if (!side) return { ok: false, error: 'You are not a player in this match.' };
  if (match.status !== 'awaiting_confirmation') return { ok: false, error: 'There is no reported score to dispute.' };
  if (match.reportedBy === side) return { ok: false, error: 'You reported this score — your opponent must confirm or dispute.' };
  const input: DisputeInput =
    typeof reasonOrInput === 'string'
      ? { reason: 'Bracket score dispute', details: reasonOrInput, vodUrl: '', vodTimestamp: '', evidenceFiles: [] }
      : reasonOrInput;
  const trimmed = input.details.trim();
  const reasonLabel = input.reason.trim() || 'Bracket score dispute';
  if (trimmed.length < 4) return { ok: false, error: 'Describe the issue (at least 4 characters).' };
  const vodUrl = input.vodUrl.trim();
  const vodTimestamp = input.vodTimestamp.trim();
  const evidenceFiles = input.evidenceFiles ?? [];

  const user = db.profile;
  const oppName = side === 'A' ? match.playerB : match.playerA;
  const oppSr = srFor(tournament, oppName);
  const caseId = `dsp_${uid('d').slice(2, 8)}`;
  const userParty = {
    id: user.id,
    username: user.username,
    sr: user.sr,
    score: side === 'A' ? match.playerAScore ?? null : match.playerBScore ?? null,
    vodUrl,
    accountAgeDays: 45,
    twitchHandle: user.twitchHandle ?? user.username,
  };
  const oppParty = {
    id: `guest:${oppName}`,
    username: oppName,
    sr: oppSr,
    score: side === 'A' ? match.playerBScore ?? null : match.playerAScore ?? null,
    vodUrl: '',
    accountAgeDays: 60,
    twitchHandle: oppName,
  };
  const dispute: DisputeCase = {
    id: caseId,
    matchId: null,
    tournamentId: tournament.id,
    bracketMatchId: match.id,
    game: tournament.game,
    format: `${tournament.format} · ${match.round} (${match.label})`,
    entryFee: tournament.entryFee,
    pot: 0,
    playerA: side === 'A' ? userParty : oppParty,
    playerB: side === 'A' ? oppParty : userParty,
    reason: reasonLabel,
    details: trimmed,
    vodUrl,
    vodTimestamp,
    evidenceFiles,
    status: 'open',
    flags: [],
    messages: [
      {
        id: uid('msg'),
        sender: side === 'A' ? 'player_a' : 'player_b',
        senderName: user.username,
        body: reasonLabel === 'Bracket score dispute' ? trimmed : `${reasonLabel}. ${trimmed}`,
        at: now,
      },
      {
        id: uid('msg'),
        sender: 'system',
        senderName: 'Vanta Arena',
        body: `Bracket match ${match.label} (${match.round}) is frozen while staff review this dispute. The reported score ${match.playerAScore ?? 0}–${match.playerBScore ?? 0} is not final.${evidenceFiles.length ? ` ${evidenceFiles.length} evidence file${evidenceFiles.length === 1 ? '' : 's'} attached.` : ''}`,
        at: now,
      },
    ],
    openedAt: now,
    isUserMatch: true,
  };
  const bracket = tournament.bracket.map((m) =>
    m.id !== matchId
      ? m
      : {
          ...m,
          status: 'disputed' as const,
          disputedAt: now,
          disputeReason: trimmed,
          disputeId: caseId,
          // Cancel the fallback auto-confirm timer while the dispute is frozen for review.
          confirmationDeadline: null,
        },
  );
  return {
    ok: true,
    db: {
      ...db,
      disputes: [dispute, ...db.disputes],
      tournaments: db.tournaments.map((t) => (t.id === tournament.id ? { ...t, bracket } : t)),
    },
  };
}

/** Staff resolution hook for bracket disputes: award a player or void and replay. */
export function resolveBracketDispute(
  db: AppDatabase,
  dispute: DisputeCase,
  resolution: 'award_a' | 'award_b' | 'void_refund',
  now: number,
): { db: AppDatabase; events: TournamentEvent[] } {
  if (!dispute.tournamentId || !dispute.bracketMatchId) return { db, events: [] };
  const tournament = db.tournaments.find((t) => t.id === dispute.tournamentId);
  if (!tournament) return { db, events: [] };
  const match = tournament.bracket.find((m) => m.id === dispute.bracketMatchId);
  if (!match) return { db, events: [] };
  if (resolution === 'void_refund') {
    const sides = { a: dispute.playerA.username, b: dispute.playerB.username };
    const aIsUser = sides.a === db.profile.username || match.playerAIsUser;
    const bIsUser = sides.b === db.profile.username || match.playerBIsUser;
    const reset: BracketMatch = {
      ...match,
      status: 'ready',
      playerAScore: null,
      playerBScore: null,
      reportedBy: null,
      reportedAt: null,
      confirmationDeadline: null,
      disputedAt: null,
      disputeReason: null,
      disputeId: null,
      startedAt: now,
      matchDeadline: now + db.rules.matchExpirationMins * 60_000,
      simAt: aIsUser || bIsUser ? null : now + 5000,
    };
    const bracket = tournament.bracket.map((m) => (m.id === match.id ? reset : m));
    return { db: persistTournament(db, { ...tournament, bracket }), events: [] };
  }
  const winnerSide: 'A' | 'B' =
    resolution === 'award_a'
      ? 'A'
      : 'B';
  if (match.status === 'completed') return { db, events: [] };
  return applyBracketCompletion(db, tournament, match.id, winnerSide, now, { staff: true });
}

