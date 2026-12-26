import type {
  AppDatabase,
  GameId,
  H2hFormat,
  Player,
  PlayerSanction,
  PlatformSettings,
  SpendSplit,
  TeamMatchDetails,
  TeamPaymentMode,
  Transaction,
  UserMatch,
} from '../types';
import { MOCK_PLAYERS, USER_ID, findPlayer } from '../data/seed';
import { platformsCompatible } from '../data/games';
import { h2hFeeAmount, h2hNetPayout, pctLabel } from './fees';
import { money, round2, uid } from './format';
import { refundSplit, splitSentence } from './monetization';

/** 15-minute teammate invite window (decline or expiry cancels the match + 100% Captain refund). */
export const TEAM_INVITE_MINS = 15;
export const TEAM_INVITE_MS = TEAM_INVITE_MINS * 60_000;

/** Selected $200 Total Prize Pool tier is available for 2v2 team matches. */
export const TEAM_EXTRA_POT_TIERS = [200];

export function isTeamFormat(format: Pick<H2hFormat, 'teamSize'>): boolean {
  return (format.teamSize ?? 1) >= 2;
}

/** Entry / prize-pool tiers for a format. 2v2 adds the $200 Total Prize Pool tier. */
export function h2hFeeTiers(
  tiers: number[] | undefined,
  format: Pick<H2hFormat, 'teamSize'>,
): number[] {
  const base = tiers && tiers.length > 0 ? tiers : [5, 10, 25, 50, 100];
  if (!isTeamFormat(format)) return base;
  return Array.from(new Set([...base, ...TEAM_EXTRA_POT_TIERS])).sort((a, b) => a - b);
}

export interface TeamPotMath {
  totalPot: number;
  /** Each side's Team Entry = 50% of the Total Prize Pool. */
  teamEntry: number;
  /** Each player's share = 25% of the Total Prize Pool. */
  playerShare: number;
  fee: number;
  /** 90% Net Team Prize after the existing platform fee. */
  netTeamWinnings: number;
  feePct: number;
}

/** Total Prize Pool math. Fee always uses the existing platform h2hFeePct setting. */
export function teamPotMath(totalPot: number, settings: PlatformSettings): TeamPotMath {
  const pot = round2(Math.max(0, totalPot));
  return {
    totalPot: pot,
    teamEntry: round2(pot / 2),
    playerShare: round2(pot / 4),
    fee: h2hFeeAmount(pot, settings),
    netTeamWinnings: h2hNetPayout(pot, settings),
    feePct: settings.h2hFeePct,
  };
}

/** Captain's payment due at creation: 1 player share (Split Entry) or the full Team Entry (covers). */
export function teamEntryDue(math: TeamPotMath, paymentMode: TeamPaymentMode): number {
  return paymentMode === 'split_entry' ? math.playerShare : math.teamEntry;
}

export interface TeamPayoutSplit {
  captainSharePct: number;
  teammateSharePct: number;
  captainPayout: number;
  teammatePayout: number;
}

/** Split Entry always splits Net Team Prize 50/50 after the platform fee. */
const SPLIT_ENTRY_TEAMMATE_SHARE_PCT = 50;

export function clampTeammateSharePct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(50, Math.round(value)));
}

/**
 * Teammate prize percentage the rules allow for a payment mode:
 * Split Entry is locked at 50/50; Captain Covers keeps the captain's 0–50% choice.
 */
export function lockedTeammateSharePct(paymentMode: TeamPaymentMode, teammateSharePct: number): number {
  return paymentMode === 'split_entry'
    ? SPLIT_ENTRY_TEAMMATE_SHARE_PCT
    : clampTeammateSharePct(teammateSharePct);
}

/**
 * Split the 90% Net Team Prize (prize pool minus the platform fee) by the locked Captain % / Teammate %.
 * Teammate share is 0–50% (50% locked for Split Entry). Captain receives the remainder.
 */
export function teamPayoutSplit(netTeamWinnings: number, teammateSharePct: number): TeamPayoutSplit {
  const pct = Math.max(0, Math.min(50, Number.isFinite(teammateSharePct) ? teammateSharePct : 0));
  const teammatePayout = round2(netTeamWinnings * (pct / 100));
  const captainPayout = round2(netTeamWinnings - teammatePayout);
  return {
    captainSharePct: round2(100 - pct),
    teammateSharePct: pct,
    captainPayout,
    teammatePayout,
  };
}

/** Locked prize split for a 2v2 team record. Split Entry is always 50/50 of the net. */
export function teamSplitForTeam(
  team: Pick<TeamMatchDetails, 'paymentMode' | 'teammateSharePct'>,
  netTeamWinnings: number,
): TeamPayoutSplit {
  return teamPayoutSplit(
    netTeamWinnings,
    lockedTeammateSharePct(team.paymentMode, team.teammateSharePct),
  );
}

/**
 * Recompute the stored prize split on an unsettled 2v2 match so a Split Entry record can
 * never show or pay anything other than 50/50 of Net Team Prize after the platform fee.
 */
export function normalizeTeamMatchSplit<T extends Pick<UserMatch, 'netPayout' | 'team'>>(match: T): T {
  const team = match.team;
  if (!team || typeof match.netPayout !== 'number') return match;
  // Settled records keep their split and paid amounts as the record of what was credited.
  if (team.captainPaid != null || team.teammatePaid != null) return match;
  const split = teamSplitForTeam(team, match.netPayout);
  if (
    team.captainSharePct === split.captainSharePct &&
    team.teammateSharePct === split.teammateSharePct &&
    team.captainPayout === split.captainPayout &&
    team.teammatePayout === split.teammatePayout
  ) {
    return match;
  }
  return { ...match, team: { ...team, ...split } };
}

/* ------------------------------------------------------------------ */
/* Shared entry breakdown + prize copy (2v2 H2H + Team Tournaments)     */
/* ------------------------------------------------------------------ */

export interface TeamBreakdownCopyParams {
  /** Your team's entry fee. */
  teamEntry: number;
  /** One player's share of the team entry (half of teamEntry). */
  playerShare: number;
  /** Every team's entry fee added together (2 × teamEntry in 2v2 H2H; teams × teamEntry in a tournament). */
  totalPot: number;
  /** Platform fee taken from the total prize pool. */
  fee: number;
  /** Net amount after the platform fee (Net Team Prize for H2H, Net Prize Pool for tournaments). */
  net: number;
  /** Prize paid to 1st place from the net amount (equals `net` when the winner takes it all). */
  championPrize: number;
  /** Number of paid places in the net amount (1 when the winner takes it all). */
  paidPlaces: number;
  /** Number of teams in the field (2 for 2v2 Head-to-Head). */
  teams: number;
  /** Platform fee label, e.g. "10%". */
  feeLabel: string;
  /** "match" = 2v2 Head-to-Head; "tournament" = Team Tournament. */
  scope: 'match' | 'tournament';
}

function breakdownTeamEntryContext(p: TeamBreakdownCopyParams): string {
  return p.scope === 'match'
    ? `50% of the ${money(p.totalPot)} total prize pool`
    : `1 of ${p.teams} team ${p.teams === 1 ? 'entry' : 'entries'} in the ${money(p.totalPot)} total prize pool`;
}

function breakdownPlayerShareContext(p: TeamBreakdownCopyParams): string {
  // 2v2 H2H: each player pays 25% of the 2-team total prize pool. Tournament: each player pays half of the team entry.
  return p.scope === 'match'
    ? `25% of the ${money(p.totalPot)} total prize pool`
    : `50% of your team's ${money(p.teamEntry)} entry`;
}

/** "amount each" when the 50/50 split is even to the cent; names both shares when cent rounding differs. */
function splitHalfPhrase(amount: number): string {
  const half = teamPayoutSplit(amount, 50);
  return half.captainPayout === half.teammatePayout
    ? `${money(half.captainPayout)} each`
    : `${money(half.captainPayout)} to the Captain and ${money(half.teammatePayout)} to the teammate`;
}

/** Captain-facing explanation for Single Payer (Captain Covers Full Team Entry). */
export function singlePayerCopy(p: TeamBreakdownCopyParams): string {
  const finalize = p.scope === 'match' ? 'match' : 'tournament entry';
  if (p.teamEntry <= 0) {
    const poolLine =
      p.scope === 'match'
        ? `The ${money(p.net)} net prize is shared by the accepted prize split.`
        : p.net > 0
          ? `The ${money(p.net)} prize pool${p.paidPlaces > 1 ? ` is paid to the top ${p.paidPlaces} teams` : ''}. If your team wins 1st place, the ${money(p.championPrize)} champion prize will be distributed according to your custom split. Any prize your team wins is split the same way.`
          : 'Free-entry event — check the tournament page for Play Credits, RP and badge rewards.';
    return `Free Entry: There is no team entry fee. Pick your teammate and set their custom prize percentage below. Your teammate must accept their prize split terms before the ${finalize} is finalized. ${poolLine}`;
  }
  const splitLine =
    p.scope === 'match'
      ? `the ${money(p.net)} net prize will be distributed according to your custom split.`
      : `the ${money(p.net)} net prize pool${p.paidPlaces > 1 ? ` is paid to the top ${p.paidPlaces} teams` : ''}. If your team wins 1st place, the ${money(p.championPrize)} champion prize will be distributed according to your custom split. Any prize your team wins is split the same way.`;
  return `Full Team Entry: You cover the entire ${money(p.teamEntry)} team entry (${breakdownTeamEntryContext(p)}). Pick your teammate and set their custom prize percentage below. Your teammate must accept their prize split terms before the ${finalize} is finalized. After the ${p.feeLabel} platform fee (${money(p.fee)}), ${splitLine}`;
}

/** Captain-facing explanation for Split Entry (50/50 per player). */
export function splitEntryCopy(p: TeamBreakdownCopyParams): string {
  if (p.teamEntry <= 0) {
    const prizeLine =
      p.scope === 'match'
        ? `the ${money(p.net)} net prize is automatically split 50/50 (${splitHalfPhrase(p.net)}).`
        : p.championPrize > 0
          ? `the ${money(p.championPrize)} 1st-place prize is automatically split 50/50 (${splitHalfPhrase(p.championPrize)}). Any prize your team wins is split 50/50 the same way.`
          : 'no cash prize pool is listed; Play Credits, RP and badges are awarded to the top teams.';
    return `Split Entry (50/50): Entry is free ($0.00 team entry). After the ${p.feeLabel} platform fee (${money(p.fee)}), ${prizeLine}`;
  }
  const base = `Split Entry (50/50): Each teammate covers half of the ${money(p.teamEntry)} team entry (${money(p.playerShare)} per player, or ${breakdownPlayerShareContext(p)}). After the ${p.feeLabel} platform fee (${money(p.fee)}), `;
  if (p.scope === 'tournament') {
    return `${base}the ${money(p.net)} net prize pool${p.paidPlaces > 1 ? ` is paid to the top ${p.paidPlaces} teams` : ''}. The ${money(p.championPrize)} 1st-place prize is automatically split 50/50 (${splitHalfPhrase(p.championPrize)}). Any prize your team wins is split 50/50 the same way.`;
  }
  return `${base}the ${money(p.net)} net prize is automatically split 50/50 (${splitHalfPhrase(p.net)}).`;
}

/** Teammate-facing explanation for a Single Payer invite (looks at the invitee's share, not the captain's). */
export function teammateSinglePayerCopy(args: {
  captainUsername: string;
  teamEntry: number;
  playerShare: number;
  totalPot: number;
  fee: number;
  net: number;
  championPrize: number;
  paidPlaces: number;
  teams: number;
  feeLabel: string;
  scope: 'match' | 'tournament';
  teammateSharePct: number;
  teammatePayout: number;
}): string {
  const finalize = args.scope === 'match' ? 'match' : 'tournament entry';
  const params: TeamBreakdownCopyParams = {
    teamEntry: args.teamEntry,
    playerShare: args.playerShare,
    totalPot: args.totalPot,
    fee: args.fee,
    net: args.net,
    championPrize: args.championPrize,
    paidPlaces: args.paidPlaces,
    teams: args.teams,
    feeLabel: args.feeLabel,
    scope: args.scope,
  };
  const entryLine =
    args.teamEntry > 0
      ? `@${args.captainUsername} covers your entire ${money(args.teamEntry)} team entry (${breakdownTeamEntryContext(params)}).`
      : 'Entry is free ($0.00 team entry).';
  const netLine =
    args.scope === 'match'
      ? `After the ${args.feeLabel} platform fee (${money(args.fee)}), the ${money(args.net)} net prize is shared by the accepted prize split — your ${args.teammateSharePct}% share is ${money(args.teammatePayout)} if your team wins.`
      : `After the ${args.feeLabel} platform fee (${money(args.fee)}), the ${money(args.net)} net prize pool${args.paidPlaces > 1 ? ` is paid to the top ${args.paidPlaces} teams` : ''}. If your team wins 1st place, the ${money(args.championPrize)} champion prize is shared by the accepted prize split — your ${args.teammateSharePct}% share is ${money(args.teammatePayout)}.${args.championPrize > 0 ? ' Any prize your team wins is split the same way.' : ''}`;
  return `Full Team Entry: ${entryLine} ${netLine} Accept the prize split terms below before the ${finalize} is finalized.`;
}

/** Exact acceptance sentence shown to the invited teammate in Single Payer mode. */
export function teammatePayoutTermsSentence(args: {
  sharePct: number;
  amount: number;
  scope: 'match' | 'tournament';
}): string {
  return `You will receive ${args.sharePct}% (${money(args.amount)}) of the team's net prize if you win${args.scope === 'tournament' ? ' the tournament' : ''}; your teammate is covering 100% of the entry fee.`;
}

/* ------------------------------------------------------------------ */
/* Teammate sandbox wallets                                            */
/* ------------------------------------------------------------------ */

/** Mirrors the deterministic sandbox wallet used for mock opponents (no wallet table). */
function startingTeammateBalance(username: string): number {
  let hash = 0;
  for (let i = 0; i < username.length; i += 1) {
    hash = (hash * 31 + username.charCodeAt(i)) % 100000;
  }
  return round2(45 + (hash % 240));
}

export function teammateWalletInfo(
  db: AppDatabase,
  player: Pick<Player, 'id' | 'username'>,
): { balance: number; tracked: boolean; sanction: PlayerSanction | null } {
  const sanction = db.playerSanctions.find((item) => item.playerId === player.id) ?? null;
  return {
    balance: round2(sanction ? sanction.walletBalance : startingTeammateBalance(player.username)),
    tracked: sanction !== null,
    sanction,
  };
}

/** Credit (+) or debit (−) a mock teammate's sandbox wallet, creating the wallet row on first use. */
export function applyTeammateWalletDelta(
  db: AppDatabase,
  player: Pick<Player, 'id' | 'username'>,
  delta: number,
  now = Date.now(),
): AppDatabase {
  const existing = db.playerSanctions.find((item) => item.playerId === player.id);
  if (existing) {
    return {
      ...db,
      playerSanctions: db.playerSanctions.map((item) =>
        item.playerId === player.id
          ? {
              ...item,
              walletBalance: round2(Math.max(0, item.walletBalance + delta)),
              updatedAt: now,
            }
          : item,
      ),
    };
  }
  const row: PlayerSanction = {
    playerId: player.id,
    username: player.username,
    srDelta: 0,
    state: 'active',
    suspendedUntil: null,
    bannedAt: null,
    falseReportStrikes: 0,
    blacklist: null,
    walletBalance: round2(Math.max(0, startingTeammateBalance(player.username) + delta)),
    updatedAt: now,
  };
  return { ...db, playerSanctions: [...db.playerSanctions, row] };
}

/** Return a split-entry teammate's paid share to their wallet when the match is cancelled/expired/voided. */
export function restoreTeammateEntry(
  db: AppDatabase,
  match: UserMatch,
  now = Date.now(),
): { db: AppDatabase; amount: number } {
  const team = match.team;
  if (!team || team.teammateEntryPaid <= 0) return { db, amount: 0 };
  const player = findPlayer(team.teammateId);
  const who = player ?? { id: team.teammateId, username: team.teammateUsername };
  return {
    db: applyTeammateWalletDelta(db, who, team.teammateEntryPaid, now),
    amount: round2(team.teammateEntryPaid),
  };
}

/* ------------------------------------------------------------------ */
/* Captain escrow helpers (shared by 1v1 and 2v2)                      */
/* ------------------------------------------------------------------ */

/** The Captain's own escrowed funds on this match (refunded 100% on cancel/decline/expiry). */
export function captainEscrowAmount(match: UserMatch): number {
  return match.team ? round2(match.team.captainEntryPaid) : round2(match.entryFee);
}

export function captainSpendOf(match: UserMatch): SpendSplit | null {
  return match.team ? (match.team.captainSpend ?? null) : (match.spend ?? null);
}

/** Funds currently held in match escrow (used by Treasury custody and Admin Overview). */
export function matchEscrowHeld(match: UserMatch): number {
  const active = ['in_progress', 'awaiting_confirmation', 'disputed'].includes(match.status);
  const team = match.team;
  if (team) {
    if (match.status === 'pending_teammate') {
      return team.inviteStatus === 'pending' ? round2(team.captainEntryPaid) : 0;
    }
    if (match.status === 'open') {
      if (team.inviteStatus !== 'accepted') return 0;
      return round2(
        team.paymentMode === 'split_entry'
          ? team.captainEntryPaid + team.teammateEntryPaid
          : team.captainEntryPaid,
      );
    }
    if (active) return round2(team.totalPot);
    return 0;
  }
  if (active) return round2(match.entryFee * 2);
  if (match.status === 'open') return round2(match.entryFee);
  return 0;
}

/* ------------------------------------------------------------------ */
/* Teammate eligibility, gamertag verification and opponent duo        */
/* ------------------------------------------------------------------ */

/**
 * Sandbox mock teammates without a linked gamer tag for a specific game.
 * Accept stays disabled for these players until a tag is linked.
 */
const UNLINKED_GAMERTAGS: Record<string, string[]> = {
  warzone: ['p_zero', 'p_echo'],
  fortnite: ['p_zero', 'p_mako'],
  bf6: ['p_valkyrie', 'p_jinx'],
};

/** Teammate's linked gamertag for a game, or null when they must link one first. */
export function teammateLinkedGamertag(player: Player | null | undefined, gameId: GameId): string | null {
  if (!player) return null;
  const unlinked = UNLINKED_GAMERTAGS[gameId] ?? [];
  if (unlinked.includes(player.id)) return null;
  return player.gamertag?.trim() || null;
}

export interface TeammateValidation {
  player: Player | null;
  ok: boolean;
  /** Player-facing validation error, or null when valid / empty input. */
  message: string | null;
  /** Linked gamertag for the selected game (null = not linked). */
  gamertag: string | null;
  walletBalance: number | null;
  isSelf?: boolean;
}

/** Validate that a username exists and is eligible to be invited as a 2v2 teammate. */
export function validateTeammate(
  db: AppDatabase,
  rawQuery: string,
  options: { game: GameId; paymentMode: TeamPaymentMode; playerShare: number; now?: number },
): TeammateValidation {
  const query = rawQuery.trim().replace(/^@/, '');
  const empty: TeammateValidation = {
    player: null,
    ok: false,
    message: null,
    gamertag: null,
    walletBalance: null,
  };
  if (!query) return empty;
  const now = options.now ?? Date.now();

  const lower = query.toLowerCase();
  if (lower === db.profile.username.toLowerCase() || query === db.profile.id) {
    return { ...empty, isSelf: true, message: 'You cannot invite yourself as your teammate.' };
  }
  const player = MOCK_PLAYERS.find(
    (item) => item.id === query || item.username.toLowerCase() === lower,
  );
  if (!player) {
    return {
      ...empty,
      message: `No VANTA player found with the username “${query}”. Check the spelling and try again.`,
    };
  }

  const sanction = db.playerSanctions.find((item) => item.playerId === player.id);
  const gamertag = teammateLinkedGamertag(player, options.game);
  const wallet = teammateWalletInfo(db, player);
  const base: TeammateValidation = {
    player,
    ok: false,
    message: null,
    gamertag,
    walletBalance: wallet.balance,
  };

  if (sanction?.state === 'banned') {
    return { ...base, message: `${player.username} is banned and cannot be invited as a teammate.` };
  }
  if (
    sanction?.state === 'suspended' &&
    (sanction.suspendedUntil === null || sanction.suspendedUntil > now)
  ) {
    return { ...base, message: `${player.username} is suspended and cannot be invited as a teammate.` };
  }
  if (options.paymentMode === 'split_entry' && wallet.balance < round2(options.playerShare)) {
    return {
      ...base,
      message: `${player.username}'s wallet balance (${money(wallet.balance)}) cannot cover the ${money(options.playerShare)} per-player share for Split Entry. Choose Captain Covers Team Entry or another teammate.`,
    };
  }
  return { ...base, ok: true };
}

function isMockPlayerActive(db: AppDatabase, player: Player, now = Date.now()): boolean {
  const sanction = db.playerSanctions.find((item) => item.playerId === player.id);
  if (sanction?.state === 'banned') return false;
  if (
    sanction?.state === 'suspended' &&
    (sanction.suspendedUntil === null || sanction.suspendedUntil > now)
  ) {
    return false;
  }
  return true;
}

/** Pick an opposing 2v2 duo (captain + partner) for a team match. */
export function pickOpponentDuo(
  db: AppDatabase,
  match: UserMatch,
  preferredCaptainId?: string | null,
  now = Date.now(),
): { captain: Player; mate: Player } | null {
  const team = match.team;
  const pool = MOCK_PLAYERS.filter(
    (player) =>
      player.id !== USER_ID &&
      player.id !== team?.captainId &&
      player.id !== team?.teammateId &&
      isMockPlayerActive(db, player, now),
  );
  if (pool.length === 0) return null;
  const skill = db.profile.sr;
  const sorted = [...pool].sort((a, b) => {
    const platformA = platformsCompatible(a.platform, match.platform) ? 0 : 1;
    const platformB = platformsCompatible(b.platform, match.platform) ? 0 : 1;
    if (platformA !== platformB) return platformA - platformB;
    return Math.abs(a.sr - skill) - Math.abs(b.sr - skill);
  });
  const preferred = preferredCaptainId
    ? sorted.find((player) => player.id === preferredCaptainId)
    : undefined;
  const captain = preferred ?? sorted[2 % sorted.length] ?? sorted[0];
  const mate =
    sorted.find(
      (player) =>
        player.id !== captain.id && platformsCompatible(player.platform, captain.platform),
    ) ??
    sorted.find((player) => player.id !== captain.id) ??
    null;
  if (!mate) return null;
  return { captain, mate };
}

/* ------------------------------------------------------------------ */
/* Pending teammate cancellation (decline / 15-min expiry / cancel)    */
/* ------------------------------------------------------------------ */

export type PendingTeamCancelOutcome = 'declined' | 'expired' | 'cancelled';

/**
 * Cancel a PENDING_TEAMMATE match and refund 100% of the Captain's escrowed
 * funds to their original wallet buckets with $0 platform fee.
 */
export function cancelPendingTeamInvite(
  db: AppDatabase,
  matchId: string,
  outcome: PendingTeamCancelOutcome,
  now = Date.now(),
): { db: AppDatabase; refund: number; split: SpendSplit | null; team: TeamMatchDetails } | null {
  const match = db.matches.find(
    (item) =>
      item.id === matchId &&
      item.status === 'pending_teammate' &&
      item.team?.inviteStatus === 'pending',
  );
  if (!match || !match.team) return null;
  const team = match.team;
  const refund = round2(team.captainEntryPaid);
  const split = team.captainSpend ?? match.spend ?? null;
  const game = db.games.find((item) => item.id === match.game);
  const gameLabel = game?.shortName ?? match.game;
  const title =
    outcome === 'declined'
      ? 'Teammate declined · 100% refund'
      : outcome === 'expired'
        ? 'Teammate invite expired · 100% refund'
        : 'Teammate invite cancelled · 100% refund';
  const reasonLine =
    outcome === 'declined'
      ? `${team.teammateUsername} declined the teammate invite`
      : outcome === 'expired'
        ? `${TEAM_INVITE_MINS}-minute invite timer reached 00:00 with no response`
        : 'Captain cancelled the teammate invite';
  const tx: Transaction = {
    id: uid('tx'),
    type: 'refund',
    title,
    detail: `${gameLabel} · ${match.format} · ${reasonLine} · Total Prize Pool ${money(team.totalPot)} · ${money(refund)} refunded 100% (${splitSentence(split, refund)}) · $0 platform fee`,
    amount: refund,
    status: 'Completed',
    createdAt: now,
    split: split ?? undefined,
  };
  const nextTeam: TeamMatchDetails = {
    ...team,
    inviteStatus: outcome,
    declinedAt: outcome === 'declined' ? now : team.declinedAt,
    expiredAt: outcome === 'expired' ? now : team.expiredAt,
    cancelledAt: outcome === 'cancelled' ? (team.cancelledAt ?? now) : team.cancelledAt,
    refundedAmount: refund,
    refundedAt: now,
  };
  const updatedMatch: UserMatch = {
    ...match,
    status: 'cancelled',
    isCustomOpen: false,
    team: nextTeam,
  };
  return {
    db: {
      ...db,
      wallet: refundSplit(db.wallet, refund, split),
      matches: db.matches.map((item) => (item.id === matchId ? updatedMatch : item)),
      transactions: [tx, ...db.transactions],
    },
    refund,
    split,
    team: nextTeam,
  };
}

/** Human-readable fee label for 2v2 summaries. */
export function teamFeeLabel(settings: PlatformSettings): string {
  return pctLabel(settings.h2hFeePct);
}
