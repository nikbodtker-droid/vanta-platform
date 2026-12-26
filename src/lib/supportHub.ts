import type {
  AppDatabase,
  ChatAdminFlag,
  ChatReport,
  DisputeCase,
  DisputeParty,
  StaffDisputeCard,
  StaffDisputeCardSource,
  StaffRole,
  SupportQueueKind,
  SupportResolutionTag,
  SupportTicket,
} from '../types';
import { findPlayer } from '../data/seed';
import { can } from './rbac';
import { h2hRoomKey, privateMessagesFor, tournamentRoomKey } from './chat';
import { uid } from './format';

/* ------------------------------------------------------------------ */
/* Shared constants & role helpers                                     */
/* ------------------------------------------------------------------ */

export const SUPPORT_STAFF_ROLES: StaffRole[] = ['support', 'manager', 'hr', 'owner'];

/** Staff who can work the unified Support & Live Chat hub. */
export function isSupportStaffRole(role: StaffRole): boolean {
  return SUPPORT_STAFF_ROLES.includes(role);
}

/** The unified hub is visible to exactly the roles that hold tickets.manage. */
export function canUseSupportHub(role: StaffRole): boolean {
  return isSupportStaffRole(role) && can(role, 'tickets.manage');
}

export const SUPPORT_RESOLUTION_TAGS: SupportResolutionTag[] = [
  'Deposit / Wallet Resolved',
  'Gamertag / Twitch Linked',
  'Chat Warning / Mute Issued',
  'Escalated to AI Dispute',
  'Other',
];

export type SupportFilterId = 'all' | SupportQueueKind;

export const SUPPORT_FILTERS: Array<{ id: SupportFilterId; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'live_chat', label: 'Live Chat' },
  { id: 'ticket', label: 'Tickets' },
  { id: 'match_flag', label: 'Match Room Flags' },
  { id: 'public_report', label: 'Public Chat Reports' },
];

export const DISPUTE_CARD_SOURCE_LABEL: Record<StaffDisputeCardSource, string> = {
  match_disputed: 'Match entered DISPUTED',
  score_conflict: 'Conflicting score submission',
  duplicate_score: 'Duplicate score submission',
  call_admin: 'Call Admin / Dispute',
  bracket_dispute: 'Bracket score dispute',
};

export function isActiveDispute(dispute: Pick<DisputeCase, 'status'>): boolean {
  return dispute.status === 'open' || dispute.status === 'escalated';
}

/* ------------------------------------------------------------------ */
/* Room + dispute identity helpers                                     */
/* ------------------------------------------------------------------ */

export type RoomScope =
  | { kind: 'h2h'; matchId: string }
  | { kind: 'tournament'; tournamentId: string; bracketMatchId: string };

export function roomScopeFor(roomKey: string | null | undefined): RoomScope | null {
  if (!roomKey) return null;
  if (roomKey.startsWith('h2h:')) {
    return { kind: 'h2h', matchId: roomKey.slice(4) };
  }
  if (roomKey.startsWith('tournament:')) {
    const [, tournamentId, bracketMatchId] = roomKey.split(':');
    if (tournamentId && bracketMatchId) return { kind: 'tournament', tournamentId, bracketMatchId };
  }
  return null;
}

/** Deep link to the staff admin page for a room's private match chat. */
export function roomLinkFor(roomKey: string): string {
  const scope = roomScopeFor(roomKey);
  if (scope?.kind === 'h2h') return `/matches/${scope.matchId}`;
  if (scope?.kind === 'tournament') {
    return `/tournaments/${scope.tournamentId}?match=${encodeURIComponent(scope.bracketMatchId)}`;
  }
  return '/chat';
}

/** Human label for a private match room. */
export function roomLabelFor(
  db: Pick<AppDatabase, 'matches' | 'tournaments' | 'games' | 'profile'>,
  roomKey: string,
): string {
  const scope = roomScopeFor(roomKey);
  if (scope?.kind === 'h2h') {
    const match = db.matches.find((item) => item.id === scope.matchId);
    if (!match) return `H2H Match · ${scope.matchId}`;
    const opponent = match.opponentId ? findPlayer(match.opponentId) : null;
    const game = db.games.find((item) => item.id === match.game);
    return `${db.profile.username} vs ${opponent?.username ?? 'Opponent'}${game ? ` · ${game.shortName}` : ''}`;
  }
  if (scope?.kind === 'tournament') {
    const tournament = db.tournaments.find((item) => item.id === scope.tournamentId);
    const bracket = tournament?.bracket.find((item) => item.id === scope.bracketMatchId);
    if (!tournament) return `Bracket Match · ${scope.bracketMatchId}`;
    return `${tournament.title}${bracket ? ` · ${bracket.round} (${bracket.label})` : ''}`;
  }
  return roomKey;
}

export function disputeMatchesRoom(
  dispute: DisputeCase | null | undefined,
  roomKey: string,
): boolean {
  if (!dispute) return false;
  if (dispute.staffCard?.roomKey === roomKey) return true;
  const scope = roomScopeFor(roomKey);
  if (!scope) return false;
  if (scope.kind === 'h2h') {
    return !dispute.tournamentId && !dispute.bracketMatchId && dispute.matchId === scope.matchId;
  }
  return (
    dispute.tournamentId === scope.tournamentId &&
    dispute.bracketMatchId === scope.bracketMatchId
  );
}

/** Prefer the active case for a room; fall back to the most recent card/case. */
export function findDisputeForRoom(db: AppDatabase, roomKey: string): DisputeCase | null {
  const candidates = db.disputes.filter((item) => disputeMatchesRoom(item, roomKey));
  if (candidates.length === 0) return null;
  return candidates.find((item) => isActiveDispute(item)) ?? candidates[0] ?? null;
}

export function disputeConsoleLink(caseId: string, nonce: number = Date.now()): string {
  return `/admin?tab=disputes&case=${encodeURIComponent(caseId)}&t=${nonce}`;
}

/** Derive member name for a dispute party (bracket parties are guest names). */
function partyFor(
  id: string,
  username: string,
  sr: number,
  score: number | null,
  twitchHandle?: string | null,
  vodUrl = '',
): DisputeParty {
  return {
    id,
    username,
    sr,
    score,
    vodUrl,
    accountAgeDays: 30,
    twitchHandle: twitchHandle ?? username,
  };
}

/* ------------------------------------------------------------------ */
/* Unified queue derivation                                            */
/* ------------------------------------------------------------------ */

export interface SupportQueueItem {
  key: string;
  /** Source row id (ticket id, flag id or report id). */
  id: string;
  kind: SupportQueueKind;
  title: string;
  subtitle: string;
  playerName: string;
  playerId: string | null;
  preview: string;
  status: 'open' | 'resolved' | 'dismissed';
  priority: 'Urgent' | 'High' | 'Normal' | 'Low';
  createdAt: number;
  resolvedAt: number | null;
  resolvedBy: string | null;
  resolutionTag: SupportResolutionTag | null;
  resolutionNote: string | null;
  assigneeName: string | null;
  channelLabel: string;
  matchId: string | null;
  roomKey: string | null;
  disputeCaseId: string | null;
  duplicateCount: number;
  /** Extra duplicate tickets folded into this active case. */
  linkedTicketIds: string[];
  ticket?: SupportTicket;
  flag?: ChatAdminFlag;
  report?: ChatReport;
  dispute?: DisputeCase | null;
}

export interface SupportKpis {
  openQueue: number;
  activeMatchFlags: number;
  resolvedToday: number;
  avgResolutionMins: number;
}

function sourcePriority(priority: SupportTicket['priority'] | undefined): SupportQueueItem['priority'] {
  if (priority === 'High') return 'High';
  if (priority === 'Low') return 'Low';
  return 'Normal';
}

function activeCaseIdForFlag(db: AppDatabase, flag: ChatAdminFlag): string | null {
  if (flag.disputeCaseId) return flag.disputeCaseId;
  const dispute = findDisputeForRoom(db, flag.roomKey);
  return dispute?.id ?? null;
}

/**
 * Flatten tickets, private match-room flags and public chat reports into one
 * queue. Active duplicates for the same match/room collapse into one row.
 */
export function buildSupportQueue(db: AppDatabase): SupportQueueItem[] {
  const items: SupportQueueItem[] = [];

  /* ---------- Support tickets (Live Chat + Email/Discord tickets) ---------- */
  const ticketDedupeGroup = (ticket: SupportTicket): string | null =>
    ticket.status !== 'open'
      ? null
      : ticket.matchId
        ? `match:${ticket.matchId}`
        : ticket.roomKey
          ? `room:${ticket.roomKey}`
          : ticket.dedupeKey ?? null;
  const sortedTickets = [...db.supportTickets].sort((a, b) => a.openedAt - b.openedAt);
  // Count every open ticket in a match/room dedupe group up front so the primary
  // row can show "×N merged" (and list the folded duplicate ticket ids).
  const openTicketsByGroup = new Map<string, SupportTicket[]>();
  for (const ticket of sortedTickets) {
    const group = ticketDedupeGroup(ticket);
    if (!group) continue;
    const list = openTicketsByGroup.get(group) ?? [];
    list.push(ticket);
    openTicketsByGroup.set(group, list);
  }
  const ticketSeen = new Set<string>();
  for (const ticket of sortedTickets) {
    const dedupeGroup = ticketDedupeGroup(ticket);
    if (dedupeGroup && ticketSeen.has(dedupeGroup)) continue;
    if (dedupeGroup) ticketSeen.add(dedupeGroup);
    const groupTickets = dedupeGroup ? openTicketsByGroup.get(dedupeGroup) ?? [] : [];
    const foldedDuplicates = groupTickets.filter((item) => item.id !== ticket.id);
    const kind: SupportQueueKind = ticket.channel === 'Live Chat' ? 'live_chat' : 'ticket';
    const messages = ticket.messages ?? [];
    const last = messages[messages.length - 1];
    const resolved = ticket.status === 'resolved';
    items.push({
      key: `ticket:${ticket.id}`,
      id: ticket.id,
      kind,
      title: ticket.subject,
      subtitle: `${ticket.id} · ${ticket.player}`,
      playerName: ticket.player,
      playerId: ticket.playerId ?? null,
      preview: last && !last.internal ? last.body : ticket.resolutionNote ?? `Opened via ${ticket.channel}.`,
      status: resolved ? 'resolved' : 'open',
      priority: sourcePriority(ticket.priority),
      createdAt: ticket.openedAt,
      resolvedAt: resolved ? ticket.resolvedAt ?? null : null,
      resolvedBy: resolved ? ticket.resolvedBy ?? ticket.assigneeName ?? null : null,
      resolutionTag: ticket.resolutionTag ?? null,
      resolutionNote: ticket.resolutionNote ?? null,
      assigneeName: ticket.assigneeName ?? null,
      channelLabel: ticket.channel,
      matchId: ticket.matchId ?? null,
      roomKey: ticket.roomKey ?? null,
      disputeCaseId: ticket.disputeCaseId ?? null,
      duplicateCount: 1 + foldedDuplicates.length,
      linkedTicketIds: foldedDuplicates.map((item) => item.id),
      ticket,
      dispute: ticket.disputeCaseId
        ? db.disputes.find((item) => item.id === ticket.disputeCaseId) ?? null
        : null,
    });
  }

  /* ---------- Match room flags (one active row per room / dispute case) ---------- */
  const flagsByRoom = new Map<string, ChatAdminFlag[]>();
  for (const flag of db.chat.adminFlags) {
    const list = flagsByRoom.get(flag.roomKey) ?? [];
    list.push(flag);
    flagsByRoom.set(flag.roomKey, list);
  }
  const emittedRooms = new Set<string>();
  for (const [roomKey, flags] of flagsByRoom.entries()) {
    const sorted = [...flags].sort((a, b) => a.createdAt - b.createdAt);
    const active = sorted.filter((flag) => !flag.resolvedAt);
    // Deduplicate active flags for the same room: the earliest active flag wins.
    const primary = active[0] ?? [...sorted].sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0))[0];
    if (!primary) continue;
    emittedRooms.add(roomKey);
    const duplicateActive = Math.max(0, active.length - 1);
    const linkedDispute = primary.disputeCaseId
      ? db.disputes.find((item) => item.id === primary.disputeCaseId) ?? null
      : null;
    const dispute = linkedDispute ?? findDisputeForRoom(db, roomKey);
    const card = dispute?.staffCard?.roomKey === roomKey ? dispute.staffCard : null;
    const isResolved = active.length === 0;
    const scope = roomScopeFor(roomKey);
    const conflictReason =
      card?.conflictReason?.trim() ||
      primary.note?.trim() ||
      dispute?.reason?.trim() ||
      'Admin requested in private match chat.';
    const resolvedAt = isResolved
      ? primary.resolvedAt ?? (dispute && !isActiveDispute(dispute) ? dispute.resolvedAt ?? null : null)
      : null;
    items.push({
      key: `match:${roomKey}`,
      id: primary.id,
      kind: 'match_flag',
      title: `Match Room Flag · ${roomLabelFor(db, roomKey)}`,
      subtitle: `Case ${dispute?.id ?? primary.disputeCaseId ?? 'pending'} · ${primary.requestedByName}`,
      playerName: primary.requestedByName,
      playerId: primary.requestedBy ?? null,
      preview: conflictReason,
      status: isResolved ? 'resolved' : 'open',
      priority: 'Urgent',
      createdAt: primary.createdAt,
      resolvedAt,
      resolvedBy: primary.resolvedBy ?? (isResolved ? dispute?.resolvedBy ?? null : null),
      resolutionTag: primary.resolutionTag ?? null,
      resolutionNote: primary.resolutionNote ?? null,
      assigneeName: primary.resolvedBy ?? null,
      channelLabel: 'Private Match Chat',
      matchId: scope?.kind === 'h2h' ? scope.matchId : card?.matchId ?? null,
      roomKey,
      disputeCaseId: dispute?.id ?? primary.disputeCaseId ?? null,
      duplicateCount: 1 + duplicateActive,
      linkedTicketIds: [],
      flag: primary,
      dispute,
    });
  }
  // Defensive: a staff-only card case with no admin flag row still appears in the queue.
  for (const dispute of db.disputes) {
    const card = dispute.staffCard;
    if (!card || emittedRooms.has(card.roomKey)) continue;
    emittedRooms.add(card.roomKey);
    const scope = roomScopeFor(card.roomKey);
    const resolved = !isActiveDispute(dispute);
    items.push({
      key: `match:${card.roomKey}`,
      id: '',
      kind: 'match_flag',
      title: `Match Room Flag · ${roomLabelFor(db, card.roomKey)}`,
      subtitle: `Case ${dispute.id} · ${dispute.playerA.username}`,
      playerName: dispute.playerA.username,
      playerId: dispute.playerA.id,
      preview: card.conflictReason,
      status: resolved ? 'resolved' : 'open',
      priority: 'Urgent',
      createdAt: card.createdAt,
      resolvedAt: resolved ? dispute.resolvedAt ?? null : null,
      resolvedBy: resolved ? dispute.resolvedBy ?? null : null,
      resolutionTag: null,
      resolutionNote: null,
      assigneeName: resolved ? dispute.resolvedBy ?? null : null,
      channelLabel: 'Private Match Chat',
      matchId: scope?.kind === 'h2h' ? scope.matchId : card.matchId,
      roomKey: card.roomKey,
      disputeCaseId: dispute.id,
      duplicateCount: 1,
      linkedTicketIds: [],
      dispute,
    });
  }

  /* ---------- Public chat reports ---------- */
  for (const report of db.chat.reports) {
    const game = db.games.find((item) => item.id === report.channelId);
    const open = report.status === 'open';
    const messages = report.messages ?? [];
    const last = [...messages].reverse().find((message) => !message.internal);
    items.push({
      key: `report:${report.id}`,
      id: report.id,
      kind: 'public_report',
      title: `${report.reportedUsername} · ${report.reason}`,
      subtitle: `Reported by ${report.reporterName}${game ? ` · #${game.slug}-chat` : ` · #${report.channelId}`}`,
      playerName: report.reporterName,
      playerId: report.reporterId,
      preview:
        last?.body ??
        report.resolutionNote ??
        (report.details?.trim() || 'No reporter note was added.'),
      status: open ? 'open' : report.status === 'resolved' ? 'resolved' : 'dismissed',
      priority: report.reason.toLowerCase().includes('scam') ? 'High' : 'Normal',
      createdAt: report.createdAt,
      resolvedAt: open ? null : report.resolvedAt ?? null,
      resolvedBy: open ? null : report.resolvedBy ?? null,
      resolutionTag: report.resolutionTag ?? null,
      resolutionNote: report.resolutionNote ?? null,
      assigneeName: open ? null : report.resolvedBy ?? null,
      channelLabel: 'Public Chat',
      matchId: null,
      roomKey: null,
      disputeCaseId: null,
      duplicateCount: 1,
      linkedTicketIds: [],
      report,
    });
  }

  /* ---------- Fold active match-linked tickets into their room case ---------- */
  const roomCaseByMatch = new Map<string, SupportQueueItem>();
  for (const item of items) {
    if (item.kind !== 'match_flag' || item.status !== 'open') continue;
    if (item.matchId) roomCaseByMatch.set(item.matchId, item);
    if (item.roomKey) roomCaseByMatch.set(item.roomKey, item);
  }
  const folded = new Set<string>();
  for (const item of items) {
    if (item.kind !== 'ticket' && item.kind !== 'live_chat') continue;
    if (item.status !== 'open') continue;
    const roomItem =
      (item.matchId ? roomCaseByMatch.get(item.matchId) : undefined) ??
      (item.roomKey ? roomCaseByMatch.get(item.roomKey) : undefined);
    if (!roomItem || roomItem.key === item.key) continue;
    roomItem.linkedTicketIds.push(item.id);
    folded.add(item.key);
    roomItem.duplicateCount += 1;
  }

  const rank: Record<SupportQueueItem['status'], number> = { open: 0, resolved: 1, dismissed: 2 };
  const priorityRank: Record<SupportQueueItem['priority'], number> = {
    Urgent: 0,
    High: 1,
    Normal: 2,
    Low: 3,
  };
  return items
    .filter((item) => !folded.has(item.key))
    .sort(
      (a, b) =>
        rank[a.status] - rank[b.status] ||
        priorityRank[a.priority] - priorityRank[b.priority] ||
        b.createdAt - a.createdAt,
    );
}

export function filterSupportItems(
  items: SupportQueueItem[],
  filter: SupportFilterId,
): SupportQueueItem[] {
  if (filter === 'all') return items;
  return items.filter((item) => item.kind === filter);
}

export function supportKpis(items: SupportQueueItem[], now = Date.now()): SupportKpis {
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const open = items.filter((item) => item.status === 'open');
  const resolved = items.filter((item) => item.status !== 'open' && item.resolvedAt !== null);
  const resolvedToday = resolved.filter((item) => (item.resolvedAt ?? 0) >= startOfDay.getTime()).length;
  const durations = resolved.map((item) =>
    Math.max(1, Math.round(((item.resolvedAt ?? item.createdAt) - item.createdAt) / 60_000)),
  );
  const avgResolutionMins =
    durations.length > 0
      ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length)
      : 0;
  return {
    openQueue: open.length,
    activeMatchFlags: open.filter((item) => item.kind === 'match_flag').length,
    resolvedToday,
    avgResolutionMins,
  };
}

export function countOpenSupportQueue(db: AppDatabase): number {
  return buildSupportQueue(db).filter((item) => item.status === 'open').length;
}

export function formatResolutionMins(mins: number): string {
  if (!Number.isFinite(mins) || mins <= 0) return '—';
  if (mins < 60) return `${Math.round(mins)}m`;
  const hours = Math.floor(mins / 60);
  const rest = Math.round(mins % 60);
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
}

/* ------------------------------------------------------------------ */
/* Staff-only dispute card bundles                                     */
/* ------------------------------------------------------------------ */

export interface StaffCardBundle {
  card: StaffDisputeCard;
  dispute: DisputeCase;
  flag: ChatAdminFlag | null;
  resolved: boolean;
}

/** All staff-only dispute cards for a private room (never call for player views). */
export function staffCardsForRoom(db: AppDatabase, roomKey: string): StaffCardBundle[] {
  const bundles: StaffCardBundle[] = [];
  const seen = new Set<string>();
  const flags = db.chat.adminFlags
    .filter((flag) => flag.roomKey === roomKey)
    .sort((a, b) => b.createdAt - a.createdAt);
  const flag = flags.find((item) => !item.resolvedAt) ?? flags[0] ?? null;

  for (const dispute of db.disputes) {
    if (!disputeMatchesRoom(dispute, roomKey)) continue;
    if (seen.has(dispute.id)) continue;
    const explicit = dispute.staffCard?.roomKey === roomKey ? dispute.staffCard : null;
    // Only derive a card from legacy disputes when a flag explicitly links the case.
    if (!explicit && flag?.disputeCaseId !== dispute.id) continue;
    const card: StaffDisputeCard =
      explicit ??
      {
        id: `sdc_${dispute.id}`,
        caseId: dispute.id,
        roomKey,
        matchId: dispute.matchId,
        source: flag?.source ?? 'match_disputed',
        conflictReason: dispute.reason || flag?.note || 'Match dispute requires staff review.',
        createdAt: flag?.createdAt ?? dispute.openedAt,
        updatedAt: dispute.openedAt,
      };
    const linkedFlag = flags.find((item) => item.disputeCaseId === dispute.id) ?? flag;
    seen.add(dispute.id);
    bundles.push({
      card,
      dispute,
      flag: linkedFlag ?? null,
      resolved: !isActiveDispute(dispute) || Boolean(linkedFlag?.resolvedAt),
    });
  }
  return bundles.sort((a, b) => b.card.createdAt - a.card.createdAt);
}

/* ------------------------------------------------------------------ */
/* Automatic staff-only card + deduped case creation (sandbox)         */
/* ------------------------------------------------------------------ */

export interface EnsureStaffCaseInput {
  roomKey: string;
  source: StaffDisputeCardSource;
  conflictReason: string;
  actor?: { id: string; name: string } | null;
  now?: number;
  /** Existing admin flag row id to link (Call Admin path). */
  flagId?: string;
}

/**
 * Ensure a room has one active dispute case, one internal staff-only card and
 * one linked admin flag row. Idempotent: repeated triggers reuse the active
 * case/thread instead of flooding the queue.
 */
export function ensureStaffDisputeCaseForRoom(
  db: AppDatabase,
  input: EnsureStaffCaseInput,
): { db: AppDatabase; caseId: string | null; created: boolean } {
  const scope = roomScopeFor(input.roomKey);
  if (!scope) return { db, caseId: null, created: false };
  const now = input.now ?? Date.now();
  const actor = input.actor ?? { id: db.profile.id, name: db.profile.username };
  const scopeLabel = roomLabelFor(db, input.roomKey);
  const cleanReason =
    input.conflictReason.trim().slice(0, 260) ||
    `${DISPUTE_CARD_SOURCE_LABEL[input.source]} on ${scopeLabel}.`;

  let game = '';
  let format = '';
  let entryFee = 0;
  let pot = 0;
  let matchId: string | null = null;
  let playerA: DisputeParty;
  let playerB: DisputeParty;
  let isUserMatch = true;
  let tournamentId: string | null = null;
  let bracketMatchId: string | null = null;
  let existingMatch: AppDatabase['matches'][number] | null = null;

  if (scope.kind === 'h2h') {
    const match = db.matches.find((item) => item.id === scope.matchId);
    if (!match) return { db, caseId: null, created: false };
    existingMatch = match;
    const opponent = match.opponentId ? findPlayer(match.opponentId) : null;
    game = match.game;
    format = match.format;
    entryFee = match.entryFee;
    pot = match.pot;
    matchId = match.id;
    playerA = partyFor(
      db.profile.id,
      db.profile.username,
      db.profile.sr,
      match.myScore,
      db.profile.twitchHandle ?? db.profile.username,
      match.dispute?.vodUrl ?? '',
    );
    playerB = partyFor(
      opponent?.id ?? match.opponentId ?? 'unknown',
      opponent?.username ?? 'Opponent',
      opponent?.sr ?? 1000,
      match.oppScore,
      opponent?.twitchHandle ?? opponent?.username ?? null,
    );
  } else {
    const tournament = db.tournaments.find((item) => item.id === scope.tournamentId);
    const bracket = tournament?.bracket.find((item) => item.id === scope.bracketMatchId);
    if (!tournament || !bracket) return { db, caseId: null, created: false };
    game = tournament.game;
    format = `${tournament.format} · ${bracket.round} (${bracket.label})`;
    entryFee = tournament.entryFee;
    pot = 0;
    tournamentId = tournament.id;
    bracketMatchId = bracket.id;
    matchId = bracket.id;
    const aIsUser = Boolean(bracket.playerAIsUser);
    const bIsUser = Boolean(bracket.playerBIsUser);
    playerA = partyFor(
      aIsUser ? db.profile.id : `guest:${bracket.playerA}`,
      bracket.playerA,
      aIsUser ? db.profile.sr : 1000,
      bracket.playerAScore ?? null,
      bracket.playerA,
    );
    playerB = partyFor(
      bIsUser ? db.profile.id : `guest:${bracket.playerB}`,
      bracket.playerB,
      bIsUser ? db.profile.sr : 1000,
      bracket.playerBScore ?? null,
      bracket.playerB,
    );
    if (playerA.id === playerB.id) {
      playerB = { ...playerB, id: `guest:${bracket.playerB}_b` };
    }
    isUserMatch = aIsUser || bIsUser;
  }

  /* ---------- 1) Find an existing active case for this room ---------- */
  const flagsForRoom = db.chat.adminFlags.filter((flag) => flag.roomKey === input.roomKey);
  const activeFlag =
    (input.flagId ? flagsForRoom.find((flag) => flag.id === input.flagId) : null) ??
    flagsForRoom.find((flag) => !flag.resolvedAt) ??
    null;
  const linkedId = activeFlag?.disputeCaseId ?? null;
  const activeCase =
    (linkedId
      ? db.disputes.find((item) => item.id === linkedId && isActiveDispute(item)) ?? null
      : null) ??
    db.disputes.find((item) => isActiveDispute(item) && disputeMatchesRoom(item, input.roomKey)) ??
    null;

  let caseId: string;
  let created = false;
  let nextDisputes = db.disputes;

  if (activeCase) {
    caseId = activeCase.id;
    const needsCard = !activeCase.staffCard || activeCase.staffCard.roomKey !== input.roomKey;
    const existingCard = activeCase.staffCard?.roomKey === input.roomKey ? activeCase.staffCard : null;
    const updatedCase: DisputeCase = {
      ...activeCase,
      staffCard: existingCard
        ? { ...existingCard, updatedAt: now }
        : {
            id: uid('sdc'),
            caseId,
            roomKey: input.roomKey,
            matchId,
            source: input.source,
            conflictReason: cleanReason,
            createdAt: now,
            updatedAt: now,
          },
      messages: needsCard
        ? [
            ...activeCase.messages,
            {
              id: uid('dm'),
              sender: 'system' as const,
              senderName: 'VANTA',
              body: `Internal staff case linked (${DISPUTE_CARD_SOURCE_LABEL[input.source]}): ${cleanReason}`,
              at: now,
            },
          ]
        : activeCase.messages,
    };
    nextDisputes = db.disputes.map((item) => (item.id === caseId ? updatedCase : item));
  } else {
    caseId = `dsp_${uid('d').slice(2, 8)}`;
    created = true;
    const scenarioLabel = DISPUTE_CARD_SOURCE_LABEL[input.source];
    const newCase: DisputeCase = {
      id: caseId,
      matchId: scope.kind === 'h2h' ? matchId : null,
      ...(tournamentId ? { tournamentId, bracketMatchId } : {}),
      game,
      format,
      entryFee,
      pot,
      playerA,
      playerB,
      reason: cleanReason.slice(0, 140),
      details: `Auto-created staff case from ${scenarioLabel}. ${cleanReason}`.trim(),
      vodUrl: existingMatch?.dispute?.vodUrl ?? '',
      vodTimestamp: existingMatch?.dispute?.vodTimestamp ?? '',
      evidenceFiles: existingMatch?.dispute?.evidenceFiles ?? [],
      status: 'open',
      flags: [],
      messages: [
        {
          id: uid('dm'),
          sender: 'system',
          senderName: 'VANTA',
          body: `Internal staff case created — ${scenarioLabel}: ${cleanReason}`,
          at: now,
        },
      ],
      openedAt: now,
      isUserMatch,
      staffCard: {
        id: uid('sdc'),
        caseId,
        roomKey: input.roomKey,
        matchId,
        source: input.source,
        conflictReason: cleanReason,
        createdAt: now,
        updatedAt: now,
      },
    };
    nextDisputes = [newCase, ...db.disputes];
  }

  /* ---------- 2) Link or create the single active admin flag row ---------- */
  let flagLinked = false;
  let nextFlags = db.chat.adminFlags.map((flag) => {
    if (flag.roomKey !== input.roomKey || flag.resolvedAt) return flag;
    flagLinked = true;
    return {
      ...flag,
      disputeCaseId: caseId,
      source: flag.source ?? input.source,
      note: flag.note?.trim() ? flag.note : cleanReason,
    };
  });
  if (!flagLinked) {
    const newFlag: ChatAdminFlag = {
      id: uid('cflag'),
      roomKey: input.roomKey,
      requestedBy: actor.id,
      requestedByName: actor.name,
      note: cleanReason,
      createdAt: now,
      resolvedAt: null,
      resolvedBy: null,
      disputeCaseId: caseId,
      source: input.source,
    };
    nextFlags = [newFlag, ...nextFlags];
  }

  let nextDb: AppDatabase = {
    ...db,
    disputes: nextDisputes,
    chat: { ...db.chat, adminFlags: nextFlags },
  };

  /* ---------- 3) Ensure the private system message exists once ---------- */
  if (created && scope.kind === 'h2h') {
    const body =
      input.source === 'call_admin'
        ? 'Admin requested — support notified. Chat stays open as evidence.'
        : input.source === 'score_conflict' || input.source === 'duplicate_score'
          ? 'Conflicting score submission flagged for staff review.'
          : 'Dispute opened — Admin notified. Chat stays open as evidence.';
    const existingMessages = privateMessagesFor(nextDb, input.roomKey);
    const duplicate = existingMessages.some(
      (message) =>
        message.kind === 'system' && message.body === body && Math.abs(message.createdAt - now) < 10_000,
    );
    if (!duplicate) {
      nextDb = {
        ...nextDb,
        chat: {
          ...nextDb.chat,
          privateMessages: {
            ...nextDb.chat.privateMessages,
            [input.roomKey]: [
              ...(nextDb.chat.privateMessages[input.roomKey] ?? []),
              {
                id: uid('pc'),
                roomKey: input.roomKey,
                senderId: 'system',
                senderName: 'VANTA',
                senderRole: 'system',
                body,
                kind: 'system',
                createdAt: now,
              },
            ],
          },
        },
      };
    }
  }

  return { db: nextDb, caseId, created };
}

/** Resolve a room key for a legacy dispute (used by staff-driven flows). */
export function roomKeyForDispute(dispute: Pick<DisputeCase, 'matchId' | 'tournamentId' | 'bracketMatchId' | 'staffCard'>): string | null {
  if (dispute.staffCard?.roomKey) return dispute.staffCard.roomKey;
  if (dispute.tournamentId && dispute.bracketMatchId) {
    return tournamentRoomKey(dispute.tournamentId, dispute.bracketMatchId);
  }
  if (dispute.matchId) return h2hRoomKey(dispute.matchId);
  return null;
}
