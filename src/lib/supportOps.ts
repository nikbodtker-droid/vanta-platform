import type {
  AppDatabase,
  ChatAdminFlag,
  ChatReport,
  PrivateChatMessage,
  StaffMember,
  StaffRole,
  SupportQueueKind,
  SupportResolutionTag,
  SupportTicket,
  SupportThreadMessage,
} from '../types';
import { can } from './rbac';
import {
  SUPPORT_RESOLUTION_TAGS,
  canUseSupportHub,
  formatResolutionMins,
  isActiveDispute,
  isSupportStaffRole,
} from './supportHub';
import { isChatLocked, withPrivateSystemMessage, type MatchChatStatus } from './chat';
import { staffActor, withAudit, fail, ok, type OpResult } from './staffOps';
import { uid } from './format';

const MIN = 60_000;
const MAX_SUPPORT_REPLY = 1000;

type ReplyKind = SupportQueueKind;
type ResolveKind = SupportQueueKind;

export type SupportReplyKind = Extract<ReplyKind, 'live_chat' | 'ticket' | 'match_flag' | 'public_report'>;

function normalizeKind(kind: ReplyKind): 'ticket' | 'match_flag' | 'public_report' {
  return kind === 'live_chat' ? 'ticket' : kind;
}

function staffOnlyError(db: AppDatabase): string | null {
  if (!canUseSupportHub(db.viewRole)) {
    return 'Support & Live Chat requires a Support, Manager, HR or Owner role.';
  }
  return null;
}

/** Resolve a private room's chat status for lock enforcement (mirrors AppContext). */
function roomChatStatus(db: AppDatabase, roomKey: string): MatchChatStatus | null {
  if (roomKey.startsWith('h2h:')) {
    const match = db.matches.find((item) => item.id === roomKey.slice(4));
    if (!match) return null;
    if (match.status === 'in_progress' || match.status === 'awaiting_confirmation') return 'in_progress';
    if (match.status === 'disputed') return 'disputed';
    if (match.status === 'completed') return 'completed';
    if (match.status === 'cancelled' || match.status === 'voided' || match.status === 'expired') return 'canceled';
    return 'scheduled';
  }
  if (roomKey.startsWith('tournament:')) {
    const [, tournamentId, matchId] = roomKey.split(':');
    const tournament = db.tournaments.find((item) => item.id === tournamentId);
    const match = tournament?.bracket.find((item) => item.id === matchId);
    if (!tournament || !match) return null;
    if (tournament.status === 'cancelled') return 'canceled';
    if (tournament.status === 'live' || tournament.status === 'completed') {
      if (match.status === 'ready' || match.status === 'awaiting_confirmation') return 'in_progress';
      if (match.status === 'disputed') return 'disputed';
      if (match.status === 'completed') return 'completed';
    }
    return 'scheduled';
  }
  return null;
}

function creditSupportMetric(
  member: StaffMember,
  openedAt: number,
  now: number,
): StaffMember {
  const minutes = Math.max(1, Math.round((now - openedAt) / MIN));
  const resolvedCount = member.ticketsResolved + 1;
  const avgResolutionMins = Math.round(
    (member.avgResolutionMins * member.ticketsResolved + minutes) / resolvedCount,
  );
  return { ...member, ticketsResolved: resolvedCount, avgResolutionMins, lastActiveAt: now };
}

function withSupportMetric(db: AppDatabase, actorId: string, openedAt: number, now: number): AppDatabase {
  return {
    ...db,
    staff: db.staff.map((member) =>
      member.id === actorId ? creditSupportMetric(member, openedAt, now) : member,
    ),
  };
}

function supportActorInfo(db: AppDatabase): { id: string; name: string; role: StaffRole } {
  const actor = staffActor(db, db.viewRole);
  return { ...actor, role: db.viewRole };
}

function appendTicketMessage(ticket: SupportTicket, message: SupportThreadMessage): SupportTicket {
  return { ...ticket, messages: [...(ticket.messages ?? []), message] };
}

/* ------------------------------------------------------------------ */
/* Two-way replies                                                     */
/* ------------------------------------------------------------------ */

export function opSendSupportReply(
  db: AppDatabase,
  kind: ReplyKind,
  id: string,
  rawBody: string,
): OpResult {
  const denied = staffOnlyError(db);
  if (denied) return fail(denied);
  const target = normalizeKind(kind);
  const body = rawBody.replace(/\s+/g, ' ').trim();
  if (!body) return fail('Write a reply before sending.');
  if (body.length > MAX_SUPPORT_REPLY) {
    return fail(`Keep replies under ${MAX_SUPPORT_REPLY} characters.`);
  }
  const actor = supportActorInfo(db);
  const now = Date.now();

  if (target === 'ticket') {
    const ticket = db.supportTickets.find((item) => item.id === id);
    if (!ticket) return fail('Ticket not found.');
    if (ticket.status === 'resolved') return fail('This thread is resolved. Replies are closed.');
    const message: SupportThreadMessage = {
      id: uid('stm'),
      senderId: actor.id,
      senderName: actor.name,
      senderRole: 'staff',
      body,
      createdAt: now,
    };
    const updated: SupportTicket = {
      ...appendTicketMessage(ticket, message),
      assigneeId: ticket.assigneeId ?? actor.id,
      assigneeName: ticket.assigneeName ?? actor.name,
      lastReplyAt: now,
      playerId: ticket.playerId ?? (ticket.player === db.profile.username ? db.profile.id : ticket.playerId ?? null),
    };
    const next = withAudit(
      { ...db, supportTickets: db.supportTickets.map((item) => (item.id === id ? updated : item)) },
      {
        actionType: 'support.reply',
        targetTable: 'support_tickets',
        targetId: id,
        summary: `Replied to ${ticket.player} on ticket "${ticket.subject}".`,
        reason: body.slice(0, 180),
        beforeState: { lastReplyAt: ticket.lastReplyAt ?? null },
        afterState: { lastReplyAt: now, assignee: updated.assigneeName },
      },
    );
    return ok(next, `Reply sent to ${ticket.player}.`, 'success');
  }

  if (target === 'match_flag') {
    let flag = db.chat.adminFlags.find((item) => item.id === id) ?? null;
    let roomKey = flag?.roomKey ?? null;
    if (!flag) {
      // Defensive: resolve by dispute case id for a staff-only card row without a flag.
      return fail('Match room support flag not found.');
    }
    if (!roomKey) return fail('Match room not found.');
    if (flag.resolvedAt) return fail('This support request is resolved. Replies are closed.');
    const status = roomChatStatus(db, roomKey);
    if (!status) return fail('Match chat room not found.');
    if (status === 'scheduled') return fail('Chat opens when the match starts.');
    if (isChatLocked(status)) return fail('This match has ended. Chat is closed and read-only.');
    const message: PrivateChatMessage = {
      id: uid('pc'),
      roomKey,
      senderId: actor.id,
      senderName: actor.name,
      senderRole: 'admin',
      body,
      kind: 'text',
      createdAt: now,
    };
    let next: AppDatabase = {
      ...db,
      chat: {
        ...db.chat,
        privateMessages: {
          ...db.chat.privateMessages,
          [roomKey]: [...(db.chat.privateMessages[roomKey] ?? []), message],
        },
      },
    };
    next = withAudit(next, {
      actionType: 'support.reply',
      targetTable: 'chat_admin_flags',
      targetId: flag.id,
      summary: `Posted as [ADMIN] in Private Match Chat (${roomKey}).`,
      reason: body.slice(0, 180),
      beforeState: { messages: (db.chat.privateMessages[roomKey] ?? []).length },
      afterState: { messages: (next.chat.privateMessages[roomKey] ?? []).length, sender: actor.name },
    });
    return ok(next, `Posted as [ADMIN] in the private match chat.`, 'success');
  }

  // Public chat report thread — reply to the reporting player.
  const report = db.chat.reports.find((item) => item.id === id);
  if (!report) return fail('Chat report not found.');
  if (report.status !== 'open') return fail('This report is closed. Replies are closed.');
  const message: SupportThreadMessage = {
    id: uid('stm'),
    senderId: actor.id,
    senderName: actor.name,
    senderRole: 'staff',
    body,
    createdAt: now,
  };
  const next = withAudit(
    {
      ...db,
      chat: {
        ...db.chat,
        reports: db.chat.reports.map((item) =>
          item.id === id ? { ...item, messages: [...(item.messages ?? []), message] } : item,
        ),
      },
    },
    {
      actionType: 'support.reply',
      targetTable: 'public_chat_reports',
      targetId: id,
      summary: `Replied to ${report.reporterName} about ${report.reportedUsername}'s reported message.`,
      reason: body.slice(0, 180),
      beforeState: { messages: (report.messages ?? []).length },
      afterState: { messages: (report.messages ?? []).length + 1 },
    },
  );
  return ok(next, `Reply sent to ${report.reporterName}.`, 'success');
}

/* ------------------------------------------------------------------ */
/* Resolution with structured tag + optional internal note            */
/* ------------------------------------------------------------------ */

export function opResolveSupportItem(
  db: AppDatabase,
  kind: ReplyKind,
  id: string,
  tag: SupportResolutionTag,
  rawNote?: string | null,
): OpResult {
  const denied = staffOnlyError(db);
  if (denied) return fail(denied);
  if (!SUPPORT_RESOLUTION_TAGS.includes(tag)) return fail('Select a valid resolution tag.');
  const target = normalizeKind(kind);
  const note = (rawNote ?? '').trim().slice(0, 500);
  const actor = supportActorInfo(db);
  const now = Date.now();

  if (target === 'ticket') {
    const ticket = db.supportTickets.find((item) => item.id === id);
    if (!ticket) return fail('Ticket not found.');
    if (ticket.status === 'resolved') return fail('This ticket is already resolved.');
    // Resolve duplicate open tickets for the same dedupe group in one action.
    const duplicateIds = new Set(
      db.supportTickets
        .filter(
          (item) =>
            item.status === 'open' &&
            (item.id === ticket.id ||
              (ticket.matchId && item.matchId === ticket.matchId) ||
              (ticket.roomKey && item.roomKey === ticket.roomKey) ||
              (ticket.dedupeKey && item.dedupeKey === ticket.dedupeKey)),
        )
        .map((item) => item.id),
    );
    const updateTicket = (item: SupportTicket, primary: boolean): SupportTicket => {
      if (!duplicateIds.has(item.id)) return item;
      const systemMessage: SupportThreadMessage = {
        id: uid('stm'),
        senderId: actor.id,
        senderName: actor.name,
        senderRole: 'system',
        body: primary
          ? `Marked resolved by ${actor.name} — ${tag}.`
          : `Merged and resolved with the primary thread by ${actor.name} — ${tag}.`,
        createdAt: now,
      };
      const withMessages: SupportTicket = {
        ...appendTicketMessage(item, systemMessage),
        status: 'resolved' as const,
        resolvedAt: now,
        resolvedBy: actor.name,
        resolutionTag: tag,
        resolutionNote: primary ? note || null : `Resolved with ${ticket.id}.`,
        assigneeId: item.assigneeId ?? actor.id,
        assigneeName: item.assigneeName ?? actor.name,
        lastReplyAt: now,
      };
      if (primary && note) {
        return appendTicketMessage(withMessages, {
          id: uid('stm'),
          senderId: actor.id,
          senderName: actor.name,
          senderRole: 'staff',
          body: `Internal note: ${note}`,
          createdAt: now,
          internal: true,
        });
      }
      return withMessages;
    };
    let next: AppDatabase = {
      ...db,
      supportTickets: db.supportTickets.map((item) => updateTicket(item, item.id === id)),
    };
    next = withSupportMetric(next, actor.id, ticket.openedAt, now);
    next = withAudit(next, {
      actionType: 'ticket.resolve',
      targetTable: 'support_tickets',
      targetId: id,
      summary: `Resolved support ticket "${ticket.subject}" for ${ticket.player} · ${tag}.${
        duplicateIds.size > 1 ? ` Merged ${duplicateIds.size - 1} duplicate ticket(s).` : ''
      }`,
      reason: note || tag,
      beforeState: { status: ticket.status, resolutionTag: ticket.resolutionTag ?? null },
      afterState: {
        status: 'resolved',
        resolutionTag: tag,
        assignee: ticket.assigneeName ?? actor.name,
        duplicatesResolved: duplicateIds.size,
      },
    });
    return ok(next, `Ticket resolved · ${tag}. Support coverage updated for ${actor.name}.`, 'success');
  }

  if (target === 'match_flag') {
    const flag = db.chat.adminFlags.find((item) => item.id === id);
    if (!flag) return fail('Match room support flag not found.');
    if (flag.resolvedAt) return fail('This support request is already resolved.');
    const linkedCaseId = flag.disputeCaseId ?? null;
    const updatedFlag: ChatAdminFlag = {
      ...flag,
      resolvedAt: now,
      resolvedBy: actor.name,
      resolvedByRole: actor.role,
      resolutionTag: tag,
      resolutionNote: note || null,
    };
    let next: AppDatabase = {
      ...db,
      chat: {
        ...db.chat,
        adminFlags: db.chat.adminFlags.map((item) =>
          item.id === flag.id
            ? updatedFlag
            : // Close any duplicate active flags for the same room as part of dedupe.
              item.roomKey === flag.roomKey && !item.resolvedAt
              ? {
                  ...item,
                  resolvedAt: now,
                  resolvedBy: actor.name,
                  resolvedByRole: actor.role,
                  resolutionTag: tag,
                  resolutionNote: note || null,
                }
              : item,
        ),
      },
    };
    const roomKey = flag.roomKey;
    if (roomChatStatus(next, roomKey)) {
      next = withPrivateSystemMessage(
        next,
        roomKey,
        `Admin ${actor.name} resolved the support request — ${tag}.`,
        now,
      );
    }
    next = withSupportMetric(next, actor.id, flag.createdAt, now);
    next = withAudit(next, {
      actionType: 'support.resolve',
      targetTable: 'chat_admin_flags',
      targetId: flag.id,
      summary: `Resolved match room support flag (${roomKey}) · ${tag}.${
        linkedCaseId ? ` Linked dispute case ${linkedCaseId}; review it in Disputes & Anti-Cheat.` : ''
      }`,
      reason: note || tag,
      beforeState: { status: 'open', roomKey },
      afterState: { status: 'resolved', resolutionTag: tag, resolvedBy: actor.name, linkedCaseId },
    });
    return ok(next, `Support request resolved · ${tag}. Support coverage updated for ${actor.name}.`, 'success');
  }

  const report = db.chat.reports.find((item) => item.id === id);
  if (!report) return fail('Chat report not found.');
  if (report.status !== 'open') return fail('This report is already closed.');
  const systemMessage: SupportThreadMessage = {
    id: uid('stm'),
    senderId: actor.id,
    senderName: actor.name,
    senderRole: 'system',
    body: `Report resolved by ${actor.name} — ${tag}.`,
    createdAt: now,
  };
  const updatedReport: ChatReport = {
    ...report,
    status: 'resolved',
    resolvedBy: actor.name,
    resolvedAt: now,
    resolution: note || tag,
    resolutionTag: tag,
    resolutionNote: note || null,
    messages: [
      ...(report.messages ?? []),
      systemMessage,
      ...(note
        ? [
            {
              id: uid('stm'),
              senderId: actor.id,
              senderName: actor.name,
              senderRole: 'staff' as const,
              body: `Internal note: ${note}`,
              createdAt: now,
              internal: true,
            },
          ]
        : []),
    ],
  };
  let next: AppDatabase = {
    ...db,
    chat: {
      ...db.chat,
      reports: db.chat.reports.map((item) => (item.id === report.id ? updatedReport : item)),
    },
  };
  next = withSupportMetric(next, actor.id, report.createdAt, now);
  next = withAudit(next, {
    actionType: 'support.resolve',
    targetTable: 'public_chat_reports',
    targetId: report.id,
    summary: `Resolved public chat report on ${report.reportedUsername} (${report.reason}) · ${tag}.`,
    reason: note || tag,
    beforeState: { status: report.status },
    afterState: { status: 'resolved', resolutionTag: tag, resolvedBy: actor.name },
  });
  return ok(next, `Chat report resolved · ${tag}. Support coverage updated for ${actor.name}.`, 'success');
}

/* ------------------------------------------------------------------ */
/* Ticket submission with match/room dedupe                            */
/* ------------------------------------------------------------------ */

export interface SubmitSupportTicketInput {
  subject: string;
  channel: SupportTicket['channel'];
  priority: SupportTicket['priority'];
  message?: string;
  playerId?: string;
  playerName?: string;
  matchId?: string | null;
  roomKey?: string | null;
  disputeCaseId?: string | null;
}

export function opSubmitSupportTicket(
  db: AppDatabase,
  input: SubmitSupportTicketInput,
): OpResult {
  const subject = input.subject.replace(/\s+/g, ' ').trim();
  const messageBody = (input.message ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_SUPPORT_REPLY);
  if (subject.length < 3) return fail('Describe the issue in at least 3 characters.');
  const now = Date.now();
  const playerId = input.playerId ?? db.profile.id;
  const playerName = input.playerName ?? db.profile.username;
  const dedupeKey = input.matchId
    ? `match:${input.matchId}`
    : input.roomKey
      ? `room:${input.roomKey}`
      : `subject:${playerId}:${subject.toLowerCase()}`;

  const existing = db.supportTickets.find(
    (ticket) =>
      ticket.status === 'open' &&
      (ticket.dedupeKey === dedupeKey ||
        (input.matchId && ticket.matchId === input.matchId && ticket.status === 'open') ||
        (input.roomKey && ticket.roomKey === input.roomKey && ticket.status === 'open') ||
        (!input.matchId && !input.roomKey && ticket.playerId === playerId && ticket.subject.toLowerCase() === subject.toLowerCase())),
  );
  if (existing) {
    if (!messageBody) {
      return ok(db, `Existing open thread ${existing.id} reused — no duplicate ticket created.`, 'info', existing.id);
    }
    const playerMessage: SupportThreadMessage = {
      id: uid('stm'),
      senderId: playerId,
      senderName: playerName,
      senderRole: 'player',
      body: messageBody,
      createdAt: now,
    };
    const updated = appendTicketMessage({ ...existing, lastReplyAt: now }, playerMessage);
    const next: AppDatabase = {
      ...db,
      supportTickets: db.supportTickets.map((item) => (item.id === existing.id ? updated : item)),
    };
    return ok(next, `Added to existing open thread ${existing.id} — no duplicate ticket created.`, 'info', existing.id);
  }

  const newId = uid('tkt');
  const messages: SupportThreadMessage[] = messageBody
    ? [
        {
          id: uid('stm'),
          senderId: playerId,
          senderName: playerName,
          senderRole: 'player',
          body: messageBody,
          createdAt: now,
        },
      ]
    : [];
  const ticket: SupportTicket = {
    id: newId,
    subject,
    player: playerName,
    playerId,
    channel: input.channel,
    priority: input.priority,
    status: 'open',
    openedAt: now,
    resolvedAt: null,
    assigneeId: null,
    assigneeName: null,
    matchId: input.matchId ?? null,
    roomKey: input.roomKey ?? null,
    disputeCaseId: input.disputeCaseId ?? null,
    dedupeKey,
    resolutionTag: null,
    resolutionNote: null,
    lastReplyAt: messageBody ? now : null,
    messages,
  };
  const next: AppDatabase = { ...db, supportTickets: [ticket, ...db.supportTickets] };
  return ok(next, `Ticket ${newId} created.`, 'success', newId);
}

/* ------------------------------------------------------------------ */
/* Sandbox dispute auto-claim / lock                                   */
/* ------------------------------------------------------------------ */

const DISPUTE_CLAIM_TTL_MS = 10 * MIN;

export function opClaimLocalDispute(db: AppDatabase, id: string): OpResult {
  if (!isSupportStaffRole(db.viewRole) || !can(db.viewRole, 'disputes.view')) {
    return fail('Dispute review requires a Support, Manager or Owner role.');
  }
  const dispute = db.disputes.find((item) => item.id === id);
  if (!dispute) return fail('Dispute case not found.');
  if (!isActiveDispute(dispute)) return ok(db, undefined, 'info', id);
  const actor = supportActorInfo(db);
  const now = Date.now();
  const lockActive =
    Boolean(dispute.claimedBy) &&
    dispute.claimedBy !== actor.id &&
    Boolean(dispute.claimedAt) &&
    now - (dispute.claimedAt ?? 0) < DISPUTE_CLAIM_TTL_MS;
  if (lockActive) {
    return ok(db, undefined, 'info', id);
  }
  const next: AppDatabase = {
    ...db,
    disputes: db.disputes.map((item) =>
      item.id === id
        ? { ...item, claimedBy: actor.id, claimedByName: actor.name, claimedAt: now }
        : item,
    ),
  };
  return ok(next, undefined, 'info', id);
}

/* ------------------------------------------------------------------ */
/* Support coverage summary                                            */
/* ------------------------------------------------------------------ */

export function supportCoverageSummary(staff: StaffMember[]): string {
  const active = staff.filter((member) => member.status === 'active');
  const resolved = active.reduce((sum, member) => sum + member.ticketsResolved, 0);
  const avg =
    resolved > 0
      ? Math.round(
          active.reduce((sum, member) => sum + member.avgResolutionMins * member.ticketsResolved, 0) /
            resolved,
        )
      : 0;
  return `${active.length} active · ${resolved} resolved · avg ${formatResolutionMins(avg)}`;
}
