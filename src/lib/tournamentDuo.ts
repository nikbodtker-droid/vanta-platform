import type {
  AppDatabase,
  AppNotification,
  DuoInvite,
  DuoInviteStatus,
  DuoPaymentMode,
  GameConfig,
  PlatformSettings,
  Player,
  RegisteredDuo,
  RegisteredPlayer,
  SpendSplit,
  Tournament,
} from '../types';
import { MOCK_PLAYERS } from '../data/seed';
import { getTier, isEligibleForDivision } from '../data/games';
import { pctLabel, tournamentFinanceFor } from './fees';
import { money, round2, uid } from './format';
import { refundSplit, splitSentence } from './monetization';
import {
  applyTeammateWalletDelta,
  lockedTeammateSharePct,
  singlePayerCopy,
  splitEntryCopy,
  teamPayoutSplit,
  teammateLinkedGamertag,
  teammatePayoutTermsSentence,
  teammateSinglePayerCopy,
  teammateWalletInfo,
  type TeamBreakdownCopyParams,
} from './teamMatch';
import { linkedGamertag, gamertagRequirement } from './gamertags';
import { accountBlockReason } from './penalties';

/* ------------------------------------------------------------------ */
/* Constants & small helpers                                           */
/* ------------------------------------------------------------------ */

/** A pending duo invite expires after 24 hours, or when the tournament starts (earlier). */
export const DUO_INVITE_TTL_MS = 24 * 60 * 60 * 1000;
/** Minimum account level: completed matches (wins + losses) on the VANTA account. */
export const DUO_MIN_ACCOUNT_MATCHES = 10;

export function duoTeamName(captain: string, partner: string): string {
  return `${captain} & ${partner}`;
}

export function duoShare(entryFee: number): number {
  return round2(entryFee / 2);
}

/** Captain's escrow hold: full team entry when covering, half when splitting. */
export function duoCaptainDue(entryFee: number, mode: DuoPaymentMode): number {
  return mode === 'split_entry' ? duoShare(entryFee) : round2(entryFee);
}

/** Partner's share paid on accept: half on a split, $0 when the captain covers. */
export function duoPartnerDue(entryFee: number, mode: DuoPaymentMode): number {
  return mode === 'split_entry' ? duoShare(entryFee) : 0;
}

export function duoPaymentModeLabel(mode: DuoPaymentMode): string {
  return mode === 'split_entry'
    ? 'Split Entry (50/50 Per Player)'
    : 'Single Payer (Captain Covers Full Team Entry)';
}

/** Teammate share of the team's net prize for a duo invite (locked 50% for Split Entry). */
export function duoInviteSharePct(invite: Pick<DuoInvite, 'paymentMode' | 'teammateSharePct'>): number {
  return lockedTeammateSharePct(invite.paymentMode, invite.teammateSharePct ?? 0);
}

/**
 * Projected Team Tournament entry breakdown. The total prize pool scales with the number
 * of teams in the field (locked teams + the captain's team) and the existing
 * tournament platform fee creates the Net Prize Pool. `championPrize` is the
 * 1st-place prize (the team's net prize if it wins the event).
 */
export interface DuoTournamentBreakdown {
  teamEntry: number;
  playerShare: number;
  /** Projected number of teams in the field (includes the captain's team). */
  teams: number;
  totalPot: number;
  fee: number;
  feePct: number;
  feeLabel: string;
  netPrizePool: number;
  championPrize: number;
  paidPlaces: number;
  mode: 'dynamic' | 'guaranteed';
}

export function duoTournamentBreakdown(
  tournament: Tournament,
  settings: PlatformSettings,
): DuoTournamentBreakdown {
  const teamEntry = round2(tournament.entryFee);
  const filled = tournament.registeredPlayers.length;
  const paid = teamEntry > 0;
  // Paid events scale with the field plus your team; free/guaranteed events use the locked field.
  const teams = paid ? Math.max(1, Math.min(tournament.capacity, filled + 1)) : Math.max(1, filled);
  const finance = tournamentFinanceFor(tournament, settings, teams);
  const split = tournament.prizeSplit ?? [];
  const paidPlaces = Math.max(1, split.length || 1);
  const championPct = split[0] ?? 1;
  const championPrize =
    paidPlaces === 1 ? round2(finance.pool) : round2(finance.pool * Math.max(0, Math.min(1, championPct)));
  return {
    teamEntry,
    playerShare: duoShare(teamEntry),
    teams,
    totalPot: finance.gross,
    fee: finance.fee,
    feePct: settings.tournamentFeePct,
    feeLabel: pctLabel(settings.tournamentFeePct),
    netPrizePool: finance.pool,
    championPrize,
    paidPlaces,
    mode: finance.mode,
  };
}

/** Shared copy params for a Team Tournament entry breakdown. */
export function duoTournamentCopyParams(b: DuoTournamentBreakdown): TeamBreakdownCopyParams {
  return {
    teamEntry: b.teamEntry,
    playerShare: b.playerShare,
    totalPot: b.totalPot,
    fee: b.fee,
    net: b.netPrizePool,
    championPrize: b.championPrize,
    paidPlaces: b.paidPlaces,
    teams: b.teams,
    feeLabel: b.feeLabel,
    scope: 'tournament',
  };
}

/** Captain-facing dynamic explanation for the selected duo payment option. */
export function duoTournamentCopy(b: DuoTournamentBreakdown, paymentMode: DuoPaymentMode): string {
  const params = duoTournamentCopyParams(b);
  if (paymentMode === 'split_entry') return splitEntryCopy(params);
  return singlePayerCopy(params);
}

/** Teammate-facing explanation for a Single Payer duo invite. */
export function duoTournamentTeammateCopy(
  b: DuoTournamentBreakdown,
  args: {
    captainUsername: string;
    paymentMode: DuoPaymentMode;
    teammateSharePct: number;
    teammatePayout: number;
  },
): string {
  const params = duoTournamentCopyParams(b);
  if (args.paymentMode === 'split_entry') return splitEntryCopy(params);
  return teammateSinglePayerCopy({
    captainUsername: args.captainUsername,
    teamEntry: params.teamEntry,
    playerShare: params.playerShare,
    totalPot: params.totalPot,
    fee: params.fee,
    net: params.net,
    championPrize: params.championPrize,
    paidPlaces: params.paidPlaces,
    teams: params.teams,
    feeLabel: params.feeLabel,
    scope: 'tournament',
    teammateSharePct: args.teammateSharePct,
    teammatePayout: args.teammatePayout,
  });
}

/** Acceptance sentence for a Single Payer duo invite. */
export function duoTournamentTermsSentence(teammateSharePct: number, teammatePayout: number): string {
  return teammatePayoutTermsSentence({
    sharePct: teammateSharePct,
    amount: teammatePayout,
    scope: 'tournament',
  });
}

export function duoInviteExpiry(startsAt: number, now: number): number {
  return Math.min(now + DUO_INVITE_TTL_MS, startsAt);
}

export function duoInviteStatusLabel(status: DuoInviteStatus): string {
  switch (status) {
    case 'pending':
      return 'Invite Sent · Awaiting Partner';
    case 'accepted':
      return 'Registration Locked';
    case 'declined':
      return 'Invite Declined';
    case 'expired':
      return 'Invite Expired';
    case 'cancelled':
      return 'Invite Cancelled';
    case 'full':
      return 'Tournament Full';
    case 'started':
      return 'Tournament Started';
  }
}

/** The exact dual confirmation sentence sent to both players when the spot locks. */
export function duoLockedMessage(captain: string, partner: string, spot: number, tournamentTitle: string): string {
  return `Registration Locked! @${captain} & @${partner} are confirmed in Spot #${spot} for ${tournamentTitle}.`;
}

/** Twitch handle when the account is Twitch-verified, or null when it is not linked. */
export function twitchVerifiedFor(
  player: Pick<Player, 'twitchHandle'> & { twitchUserId?: string | null },
): string | null {
  const handle = player.twitchHandle?.trim();
  if (handle) return handle;
  const id = player.twitchUserId?.trim();
  return id ? 'Linked' : null;
}

/* ------------------------------------------------------------------ */
/* Eligibility validation (captain + invited teammate)                 */
/* ------------------------------------------------------------------ */

export interface DuoEligibilityCheck {
  key: 'account' | 'level' | 'division' | 'gamertag' | 'twitch';
  label: string;
  ok: boolean;
  detail: string;
}

export interface DuoEligibilityResult {
  ok: boolean;
  checks: DuoEligibilityCheck[];
  failures: string[];
}

function finishChecks(checks: DuoEligibilityCheck[]): DuoEligibilityResult {
  return {
    ok: checks.every((check) => check.ok),
    checks,
    failures: checks.filter((check) => !check.ok).map((check) => check.detail),
  };
}

function levelCheck(wins: number, losses: number): DuoEligibilityCheck {
  const matches = wins + losses;
  return {
    key: 'level',
    label: `Account level (min ${DUO_MIN_ACCOUNT_MATCHES} matches)`,
    ok: matches >= DUO_MIN_ACCOUNT_MATCHES,
    detail:
      matches >= DUO_MIN_ACCOUNT_MATCHES
        ? `${matches} matches played (min ${DUO_MIN_ACCOUNT_MATCHES})`
        : `Account level too low — ${matches} of ${DUO_MIN_ACCOUNT_MATCHES} required matches played`,
  };
}

function divisionCheck(sr: number, division: Tournament['division'], who: string): DuoEligibilityCheck {
  const ok = isEligibleForDivision(sr, division);
  return {
    key: 'division',
    label: 'MMR / division limit',
    ok,
    detail: ok
      ? `${sr} SR (${getTier(sr)}) fits ${division}`
      : `${who} is ${getTier(sr)} (${sr} SR) — ${division} does not allow this MMR`,
  };
}

/** Eligibility checklist for the registering captain (the demo player). */
export function duoCaptainEligibility(
  db: AppDatabase,
  tournament: Tournament,
  game: GameConfig,
  now = Date.now(),
): DuoEligibilityResult {
  const profile = db.profile;
  const blocked = accountBlockReason(db, now);
  const tag = linkedGamertag(profile, game);
  const tagLabel = gamertagRequirement(game).label;
  const twitch = twitchVerifiedFor(profile);
  const checks: DuoEligibilityCheck[] = [
    {
      key: 'account',
      label: 'Account standing',
      ok: !blocked,
      detail: blocked ?? 'Active account in good standing',
    },
    levelCheck(profile.wins, profile.losses),
    divisionCheck(profile.sr, tournament.division, 'Your account'),
    {
      key: 'gamertag',
      label: `Linked ${tagLabel}`,
      ok: Boolean(tag),
      detail: tag ? `${tagLabel} linked: ${tag}` : `Link your ${tagLabel} in your profile before sending an invite`,
    },
    {
      key: 'twitch',
      label: 'Twitch verification',
      ok: Boolean(twitch),
      detail: twitch && twitch !== 'Linked' ? `Twitch verified: @${twitch}` : twitch ? 'Twitch account linked' : 'Twitch account not linked',
    },
  ];
  return finishChecks(checks);
}

/** Eligibility checklist for an invited duo partner (a registered platform player). */
export function duoPartnerEligibility(
  db: AppDatabase,
  tournament: Tournament,
  game: GameConfig,
  player: Player,
  now = Date.now(),
): DuoEligibilityResult {
  const sanction = db.playerSanctions.find((item) => item.playerId === player.id);
  const banned = sanction?.state === 'banned';
  const suspended =
    sanction?.state === 'suspended' && (sanction.suspendedUntil === null || sanction.suspendedUntil > now);
  const tag = teammateLinkedGamertag(player, game.id);
  const tagLabel = gamertagRequirement(game).label;
  const twitch = twitchVerifiedFor(player);
  const checks: DuoEligibilityCheck[] = [
    {
      key: 'account',
      label: 'Account standing',
      ok: !banned && !suspended,
      detail: banned
        ? `@${player.username} is banned and cannot be invited`
        : suspended
          ? `@${player.username} is suspended and cannot be invited`
          : 'Active account in good standing',
    },
    levelCheck(player.wins, player.losses),
    divisionCheck(player.sr, tournament.division, `@${player.username}`),
    {
      key: 'gamertag',
      label: `Linked ${tagLabel}`,
      ok: Boolean(tag),
      detail: tag
        ? `${tagLabel} linked: ${tag}`
        : `@${player.username} has not linked a ${tagLabel} for ${game.name}`,
    },
    {
      key: 'twitch',
      label: 'Twitch verification',
      ok: Boolean(twitch),
      detail: twitch && twitch !== 'Linked' ? `Twitch verified: @${twitch}` : twitch ? 'Twitch account linked' : `@${player.username} has not linked Twitch`,
    },
  ];
  return finishChecks(checks);
}

/* ------------------------------------------------------------------ */
/* Partner search & validation                                         */
/* ------------------------------------------------------------------ */

function registeredUsernames(tournament: Tournament): Set<string> {
  const names = new Set<string>();
  for (const entry of tournament.registeredPlayers) {
    names.add(entry.username.toLowerCase());
    for (const part of entry.username.split(' & ')) names.add(part.trim().toLowerCase());
  }
  return names;
}

export interface DuoPartnerCandidate {
  player: Player;
  eligibility: DuoEligibilityResult;
  /** True when the player already has a locked slot or a pending invite in this tournament. */
  taken: boolean;
  takenReason: string | null;
}

export function duoPartnerCandidate(
  db: AppDatabase,
  tournament: Tournament,
  game: GameConfig,
  player: Player,
  now = Date.now(),
): DuoPartnerCandidate {
  const registered = registeredUsernames(tournament);
  const pendingInvite = db.duoInvites.find(
    (invite) =>
      invite.tournamentId === tournament.id &&
      invite.status === 'pending' &&
      (invite.teammateId === player.id || invite.captainId === player.id),
  );
  let takenReason: string | null = null;
  if (registered.has(player.username.toLowerCase())) {
    takenReason = `@${player.username} is already registered in this tournament`;
  } else if (pendingInvite) {
    takenReason = `@${player.username} already has a pending duo invite for this tournament`;
  }
  return {
    player,
    eligibility: duoPartnerEligibility(db, tournament, game, player, now),
    taken: takenReason !== null,
    takenReason,
  };
}

/** Search registered platform users by username for the duo partner picker. */
export function searchDuoPartners(
  db: AppDatabase,
  tournament: Tournament,
  game: GameConfig,
  rawQuery: string,
  now = Date.now(),
  limit = 6,
): DuoPartnerCandidate[] {
  const query = rawQuery.trim().replace(/^@/, '').toLowerCase();
  if (!query) return [];
  const selfLower = db.profile.username.toLowerCase();
  return MOCK_PLAYERS.filter(
    (player) => player.username.toLowerCase().includes(query) && player.username.toLowerCase() !== selfLower,
  )
    .sort((a, b) => {
      const aStarts = a.username.toLowerCase().startsWith(query) ? 0 : 1;
      const bStarts = b.username.toLowerCase().startsWith(query) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
      return a.username.localeCompare(b.username);
    })
    .slice(0, limit)
    .map((player) => duoPartnerCandidate(db, tournament, game, player, now));
}

export interface DuoPartnerValidation {
  ok: boolean;
  player: Player | null;
  candidate: DuoPartnerCandidate | null;
  message: string | null;
}

/** Resolve a typed username into a valid, eligible, not-yet-taken duo partner. */
export function validateDuoPartner(
  db: AppDatabase,
  tournament: Tournament,
  game: GameConfig,
  rawQuery: string,
  now = Date.now(),
): DuoPartnerValidation {
  const query = rawQuery.trim().replace(/^@/, '');
  if (!query) {
    return { ok: false, player: null, candidate: null, message: 'Search and select your duo partner’s VANTA username.' };
  }
  if (query.toLowerCase() === db.profile.username.toLowerCase() || query === db.profile.id) {
    return { ok: false, player: null, candidate: null, message: 'You cannot invite yourself as your duo partner.' };
  }
  const player = MOCK_PLAYERS.find(
    (item) => item.id === query || item.username.toLowerCase() === query.toLowerCase(),
  );
  if (!player) {
    return {
      ok: false,
      player: null,
      candidate: null,
      message: `No registered VANTA player found with the username “@${query}”. Check the spelling and try again.`,
    };
  }
  const candidate = duoPartnerCandidate(db, tournament, game, player, now);
  if (candidate.taken) {
    return { ok: false, player, candidate, message: candidate.takenReason };
  }
  if (!candidate.eligibility.ok) {
    return { ok: false, player, candidate, message: candidate.eligibility.failures.join(' ') };
  }
  return { ok: true, player, candidate, message: null };
}

/** Split-entry wallet check for an invited partner (shown in the picker and the invite card). */
export function duoPartnerShareStatus(
  db: AppDatabase,
  player: Pick<Player, 'id' | 'username'>,
  share: number,
): { balance: number; ok: boolean; shortfall: number } {
  const balance = teammateWalletInfo(db, player).balance;
  const due = round2(share);
  return {
    balance,
    ok: balance >= due,
    shortfall: round2(Math.max(0, due - balance)),
  };
}

/* ------------------------------------------------------------------ */
/* Notifications                                                       */
/* ------------------------------------------------------------------ */

type NotificationInput = Omit<AppNotification, 'id' | 'createdAt' | 'readAt'> & { createdAt?: number };

export function pushDuoNotification(db: AppDatabase, input: NotificationInput): AppDatabase {
  const notification: AppNotification = {
    id: uid('ntf'),
    createdAt: input.createdAt ?? Date.now(),
    readAt: null,
    ...input,
  };
  return { ...db, notifications: [notification, ...db.notifications].slice(0, 150) };
}

/* ------------------------------------------------------------------ */
/* Releasing a pending hold (decline / cancel / expiry / full / start) */
/* ------------------------------------------------------------------ */

export type DuoInviteCloseStatus = Exclude<DuoInviteStatus, 'pending' | 'accepted'>;

export interface DuoReleaseOutcome {
  db: AppDatabase;
  invite: DuoInvite;
  refund: number;
  captainMessage: string;
  partnerMessage: string;
}

function closeKind(status: DuoInviteCloseStatus): AppNotification['kind'] {
  switch (status) {
    case 'declined':
      return 'duo_declined';
    case 'expired':
      return 'duo_expired';
    case 'cancelled':
      return 'duo_cancelled';
    case 'full':
      return 'duo_full';
    case 'started':
      return 'duo_started';
  }
}

/**
 * Release a pending duo invite's escrow hold with a 100% refund to the captain's
 * original wallet buckets, mark the hold transaction Voided, and record in-app
 * notifications for both the captain and the invited partner. No bracket spot
 * exists yet, so the bracket is untouched.
 */
export function releasePendingDuoInvite(
  db: AppDatabase,
  inviteId: string,
  status: DuoInviteCloseStatus,
  now = Date.now(),
  options: { reasonText?: string } = {},
): DuoReleaseOutcome | null {
  const invite = db.duoInvites.find((item) => item.id === inviteId);
  if (!invite || invite.status !== 'pending') return null;
  const tournament = db.tournaments.find((item) => item.id === invite.tournamentId);
  const tournamentTitle = tournament?.title ?? 'Tournament';
  const partner = invite.teammateUsername;
  const captain = invite.captainUsername;
  const refund = round2(invite.captainDue);
  const split = invite.captainSpend ?? null;

  const defaultReason =
    status === 'full'
      ? 'filled up'
      : status === 'started'
        ? tournament?.status === 'cancelled'
          ? 'was cancelled'
          : tournament?.status === 'completed'
            ? 'ended'
            : 'started'
        : '';
  const reasonText =
    options.reasonText ??
    (status === 'declined'
      ? 'declined by partner'
      : status === 'expired'
        ? 'expired with no response'
        : status === 'cancelled'
          ? 'cancelled by captain'
          : defaultReason);

  const pastLabel =
    status === 'declined'
      ? 'declined'
      : status === 'expired'
        ? 'expired'
        : status === 'cancelled'
          ? 'cancelled'
          : status === 'full'
            ? 'closed · tournament full'
            : tournament?.status === 'cancelled'
              ? 'closed · tournament cancelled'
              : tournament?.status === 'completed'
                ? 'closed · tournament ended'
                : 'closed · tournament started';

  let next: AppDatabase = {
    ...db,
    wallet: refund > 0 ? refundSplit(db.wallet, refund, split) : db.wallet,
    duoInvites: db.duoInvites.map((item) =>
      item.id === invite.id
        ? { ...item, status, respondedAt: now, refunded: refund, teammateSpend: null }
        : item,
    ),
    transactions:
      refund > 0
        ? [
            {
              id: uid('tx'),
              type: 'refund',
              title: `Duo invite ${pastLabel} · 100% refund · ${tournamentTitle}`,
              detail: `Invite to @${partner} ${reasonText} · ${money(refund)} refunded 100% to original wallet buckets (${splitSentence(split, refund)}) · $0 platform fee · no bracket spot was locked`,
              amount: refund,
              status: 'Completed',
              createdAt: now,
              split: split ?? undefined,
            },
            ...db.transactions.map((tx) =>
              invite.holdTxId && tx.id === invite.holdTxId ? { ...tx, status: 'Voided' as const } : tx,
            ),
          ]
        : db.transactions,
  };

  const refundNote = refund > 0 ? ` ${money(refund)} refunded 100% to @${captain}'s wallet.` : '';
  const captainMessage =
    status === 'declined'
      ? `@${partner} declined your duo invite for ${tournamentTitle}.${refundNote} No bracket spot was locked.`
      : status === 'cancelled'
        ? `Duo invite to @${partner} cancelled.${refundNote} No bracket spot was locked.`
        : status === 'expired'
          ? `Your duo invite to @${partner} for ${tournamentTitle} expired without acceptance.${refundNote} No bracket spot was locked.`
          : status === 'full'
            ? `@${partner} could not accept: ${tournamentTitle} filled up before acceptance.${refundNote} No bracket spot was locked.`
            : `@${partner} could not accept: ${tournamentTitle} ${reasonText} before acceptance.${refundNote} No bracket spot was locked.`;
  const partnerMessage =
    status === 'declined'
      ? `You declined @${captain}'s duo invite for ${tournamentTitle}. No spot was locked and the ${money(refund)} hold was refunded to @${captain}.`
      : status === 'cancelled'
        ? `@${captain} cancelled the duo invite for ${tournamentTitle}. No bracket spot was locked.`
        : status === 'expired'
          ? `@${captain}'s duo invite for ${tournamentTitle} expired before you accepted. The ${money(refund)} hold was refunded and no spot was locked.`
          : status === 'full'
            ? `${tournamentTitle} filled up before you could accept @${captain}'s duo invite. The ${money(refund)} hold was refunded to @${captain} and no spot was locked.`
            : `${tournamentTitle} ${reasonText} before you could accept @${captain}'s duo invite. The ${money(refund)} hold was refunded to @${captain} and no spot was locked.`;

  next = pushDuoNotification(next, {
    recipientId: invite.captainId,
    recipientUsername: captain,
    kind: closeKind(status),
    title: `Duo invite ${pastLabel} — ${money(refund)} refunded`,
    body: captainMessage,
    tournamentId: invite.tournamentId,
    inviteId: invite.id,
    createdAt: now,
  });
  next = pushDuoNotification(next, {
    recipientId: invite.teammateId,
    recipientUsername: partner,
    kind: closeKind(status),
    title: `Duo invite ${pastLabel} — @${captain}`,
    body: partnerMessage,
    tournamentId: invite.tournamentId,
    inviteId: invite.id,
    createdAt: now,
  });

  const updatedInvite = next.duoInvites.find((item) => item.id === invite.id) ?? {
    ...invite,
    status,
    respondedAt: now,
    refunded: refund,
    teammateSpend: null,
  };
  return { db: next, invite: updatedInvite, refund, captainMessage, partnerMessage };
}

/* ------------------------------------------------------------------ */
/* Reconciliation (expiry, tournament started, full)                   */
/* ------------------------------------------------------------------ */

export interface DuoReconcileEvent {
  inviteId: string;
  tournamentId: string;
  tournamentTitle: string;
  teammateUsername: string;
  status: DuoInviteCloseStatus;
  refund: number;
  /** Captain-facing toast lead, e.g. "Tournament full — duo invite closed". */
  toastLabel: string;
}

/**
 * Close pending duo invites that can no longer lock a spot: the invite expired,
 * the tournament filled up, or the tournament started / closed. Each closure
 * refunds the captain's hold 100% and notifies both players.
 */
export function reconcileDuoInvites(
  db: AppDatabase,
  now: number,
): { db: AppDatabase; events: DuoReconcileEvent[] } {
  let next = db;
  const events: DuoReconcileEvent[] = [];
  for (const snapshot of db.duoInvites) {
    if (snapshot.status !== 'pending') continue;
    const invite = next.duoInvites.find((item) => item.id === snapshot.id);
    if (!invite || invite.status !== 'pending') continue;
    const tournament = next.tournaments.find((item) => item.id === invite.tournamentId);
    let status: DuoInviteCloseStatus | null = null;
    if (!tournament) {
      status = 'started';
    } else if (
      tournament.status === 'live' ||
      tournament.status === 'completed' ||
      tournament.status === 'cancelled' ||
      tournament.startsAt <= now
    ) {
      status = 'started';
    } else if (tournament.registeredPlayers.length >= tournament.capacity) {
      status = 'full';
    } else if (invite.expiresAt <= now) {
      status = 'expired';
    }
    if (!status) continue;
    const outcome = releasePendingDuoInvite(next, invite.id, status, now, {
      reasonText: tournament ? undefined : 'closed',
    });
    if (!outcome) continue;
    next = outcome.db;
    const toastLabel =
      status === 'full'
        ? 'Tournament full — duo invite closed'
        : status === 'expired'
          ? 'Duo invite expired'
          : tournament?.status === 'cancelled'
            ? 'Tournament cancelled — duo invite closed'
            : tournament?.status === 'completed'
              ? 'Tournament ended — duo invite closed'
              : 'Tournament started — duo invite closed';
    events.push({
      inviteId: invite.id,
      tournamentId: invite.tournamentId,
      tournamentTitle: tournament?.title ?? 'Tournament',
      teammateUsername: invite.teammateUsername,
      status,
      refund: outcome.refund,
      toastLabel,
    });
  }
  return { db: next, events };
}

/* ------------------------------------------------------------------ */
/* Locked duo entry helpers                                            */
/* ------------------------------------------------------------------ */

/** Build the confirmed RegisteredPlayer row for a locked duo team. */
export function buildLockedDuoRow(params: {
  invite: DuoInvite;
  partner: Player | null;
  captainWins: number;
  captainLosses: number;
  now: number;
  spot: number;
  captainSpend: SpendSplit | null;
  cashback: number;
  cashbackBucket: RegisteredPlayer['cashbackBucket'];
  teammatePaid: number;
  payoutTermsAcceptedAt?: number | null;
}): RegisteredPlayer {
  const { invite, partner, now, spot, teammatePaid } = params;
  const partnerSr = params.partner?.sr ?? invite.teammateSr;
  const teammateSharePct = duoInviteSharePct(invite);
  return {
    playerId: invite.teammateId,
    username: duoTeamName(invite.captainUsername, invite.teammateUsername),
    sr: Math.round((invite.captainSr + partnerSr) / 2),
    wins: params.captainWins + (params.partner?.wins ?? 0),
    losses: params.captainLosses + (params.partner?.losses ?? 0),
    isUser: true,
    joinedAt: now,
    spend: params.captainSpend,
    cashback: params.cashback,
    cashbackBucket: params.cashbackBucket,
    duo: {
      inviteId: invite.id,
      captainId: invite.captainId,
      captainUsername: invite.captainUsername,
      teammateId: invite.teammateId,
      teammateUsername: invite.teammateUsername,
      paymentMode: invite.paymentMode,
      spot,
      teammatePaid: round2(teammatePaid),
      teammateSharePct,
      captainSharePct: round2(100 - teammateSharePct),
      payoutTermsAcceptedAt: params.payoutTermsAcceptedAt ?? null,
    },
  };
}

/** Locked split of one team's tournament prize between the Captain and the teammate. */
export interface DuoPrizeSplit {
  teamAmount: number;
  captainSharePct: number;
  teammateSharePct: number;
  captainAmount: number;
  teammateAmount: number;
}

/**
 * Split a locked duo's tournament prize by the prize terms accepted at entry:
 * Split Entry is locked 50/50; Single Payer pays the teammate the accepted share
 * (0–50%) and the Captain the rest. Returns null for a Single Payer row whose
 * partner never accepted the prize split terms.
 */
export function duoPrizeSplit(
  duo: RegisteredDuo | null | undefined,
  teamAmount: number,
): DuoPrizeSplit | null {
  if (!duo) return null;
  if (duo.paymentMode === 'captain_covers' && duo.payoutTermsAcceptedAt == null) return null;
  const amount = round2(Math.max(0, teamAmount));
  const split = teamPayoutSplit(
    amount,
    lockedTeammateSharePct(duo.paymentMode, duo.teammateSharePct ?? 0),
  );
  return {
    teamAmount: amount,
    captainSharePct: split.captainSharePct,
    teammateSharePct: split.teammateSharePct,
    captainAmount: split.captainPayout,
    teammateAmount: split.teammatePayout,
  };
}

/** Refund the partner's paid share when a locked duo's tournament is auto-cancelled. */
export function refundLockedDuoPartnerShare(
  db: AppDatabase,
  row: RegisteredPlayer | undefined,
  now = Date.now(),
): { db: AppDatabase; amount: number; username: string | null } {
  const duo = row?.duo;
  const paid = round2(duo?.teammatePaid ?? 0);
  if (!duo || paid <= 0) return { db, amount: 0, username: null };
  return {
    db: applyTeammateWalletDelta(db, { id: duo.teammateId, username: duo.teammateUsername }, paid, now),
    amount: paid,
    username: duo.teammateUsername,
  };
}

/** Invite link target: opens the tournament page with the partner invite card. */
export function duoInvitePath(tournamentId: string, inviteId: string): string {
  return `/tournaments/${tournamentId}?invite=${inviteId}`;
}
