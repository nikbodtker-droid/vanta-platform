import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowUpRight,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Flag,
  Inbox,
  LifeBuoy,
  Lock,
  MessageSquare,
  Send,
  ShieldAlert,
  Tag,
  User,
  VolumeX,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type {
  DisputeCase,
  StaffDisputeCard as StaffDisputeCardData,
  SupportQueueKind,
  SupportResolutionTag,
} from '../types';
import { EmptyState, Panel, StatCard, StatusPill } from './AdminUi';
import { StaffDisputeCard } from '../components/StaffDisputeCard';
import { Avatar } from '../components/ui';
import { can } from '../lib/rbac';
import {
  SUPPORT_FILTERS,
  SUPPORT_RESOLUTION_TAGS,
  buildSupportQueue,
  disputeConsoleLink,
  filterSupportItems,
  formatResolutionMins,
  isSupportStaffRole,
  roomLinkFor,
  supportKpis,
  type SupportFilterId,
  type SupportQueueItem,
} from '../lib/supportHub';
import { channelLabel, privateMessagesFor } from '../lib/chat';
import { formatDateTime, relativeTime } from '../lib/format';

interface ThreadMessage {
  id: string;
  author: string;
  role: 'player' | 'staff' | 'system';
  body: string;
  at: number;
  adminTag?: boolean;
  internal?: boolean;
}

function kindLabel(kind: SupportQueueKind): string {
  if (kind === 'live_chat') return 'Live Chat';
  if (kind === 'ticket') return 'Ticket';
  if (kind === 'match_flag') return 'Match Room Flag';
  return 'Public Chat Report';
}

function kindIcon(kind: SupportQueueKind) {
  if (kind === 'live_chat') return MessageSquare;
  if (kind === 'ticket') return LifeBuoy;
  if (kind === 'match_flag') return ShieldAlert;
  return Flag;
}

function statusTone(item: SupportQueueItem): 'amber' | 'emerald' | 'cyan' {
  if (item.status === 'open') return 'amber';
  if (item.status === 'resolved') return 'emerald';
  return 'cyan';
}

function statusLabel(item: SupportQueueItem): string {
  if (item.status === 'open') return 'OPEN';
  if (item.status === 'resolved') return 'RESOLVED';
  return 'DISMISSED';
}

function ticketThreadMessages(item: SupportQueueItem): ThreadMessage[] {
  const ticket = item.ticket;
  if (!ticket) return [];
  const source =
    ticket.messages && ticket.messages.length > 0
      ? ticket.messages
      : [
          {
            id: `seed_${ticket.id}`,
            senderId: ticket.playerId ?? 'player',
            senderName: ticket.player,
            senderRole: 'player' as const,
            body: ticket.subject,
            createdAt: ticket.openedAt,
          },
        ];
  return source.map((message) => ({
    id: message.id,
    author: message.senderName,
    role: message.senderRole === 'system' ? 'system' : message.senderRole === 'staff' ? 'staff' : 'player',
    body: message.body,
    at: message.createdAt,
    internal: Boolean(message.internal),
  }));
}

function matchThreadMessages(item: SupportQueueItem, db: ReturnType<typeof useApp>['db']): ThreadMessage[] {
  if (!item.roomKey) return [];
  return privateMessagesFor(db, item.roomKey).map((message) => ({
    id: message.id,
    author: message.senderName,
    role: message.senderRole === 'system' ? 'system' : message.senderRole === 'admin' ? 'staff' : 'player',
    body: message.body,
    at: message.createdAt,
    adminTag: message.senderRole === 'admin',
  }));
}

function reportThreadMessages(item: SupportQueueItem): ThreadMessage[] {
  const report = item.report;
  if (!report) return [];
  return (report.messages ?? []).map((message) => ({
    id: message.id,
    author: message.senderName,
    role: message.senderRole === 'system' ? 'system' : message.senderRole === 'staff' ? 'staff' : 'player',
    body: message.body,
    at: message.createdAt,
    internal: Boolean(message.internal),
  }));
}

function cardForItem(item: SupportQueueItem): { card: StaffDisputeCardData; dispute: DisputeCase } | null {
  if (item.kind !== 'match_flag') return null;
  const dispute = item.dispute ?? null;
  if (!dispute) return null;
  if (dispute.staffCard) return { card: dispute.staffCard, dispute };
  if (!item.roomKey) return null;
  return {
    card: {
      id: `sdc_${dispute.id}`,
      caseId: dispute.id,
      roomKey: item.roomKey,
      matchId: item.matchId,
      source: item.flag?.source ?? (dispute.tournamentId ? 'bracket_dispute' : 'match_disputed'),
      conflictReason: item.preview || dispute.reason,
      createdAt: item.createdAt,
      updatedAt: item.createdAt,
    },
    dispute,
  };
}

/**
 * Unified Support & Live Chat workspace. Replaces the old Support Desk and
 * Chat Moderation tabs with one queue, one two-way thread and one resolution
 * flow. Match-room staff cards are rendered only for Support / Manager / HR /
 * Owner views (players never receive this data in the sandbox; live views are
 * protected by RLS in 20261225000012_support_live_chat_hub.sql).
 */
export function SupportLiveChatModule() {
  const {
    db,
    viewRole,
    sendSupportReply,
    resolveSupportItem,
    moderateChatUser,
  } = useApp();
  const [filter, setFilter] = useState<SupportFilterId>('all');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [reply, setReply] = useState('');
  const [replyError, setReplyError] = useState<string | null>(null);
  const [sendingReply, setSendingReply] = useState(false);
  const [tag, setTag] = useState<SupportResolutionTag | ''>('');
  const [note, setNote] = useState('');
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [bottomOpen, setBottomOpen] = useState(true);
  const [bottomTab, setBottomTab] = useState<'mutes' | 'bans' | 'coverage'>('mutes');
  const [now, setNow] = useState(() => Date.now());
  const threadEndRef = useRef<HTMLDivElement>(null);

  const canUse = isSupportStaffRole(viewRole) && can(viewRole, 'tickets.manage');
  const canModerate = can(viewRole, 'chat.moderate');

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const items = useMemo(() => buildSupportQueue(db), [db]);
  const kpis = useMemo(() => supportKpis(items, now), [items, now]);
  const filtered = useMemo(() => filterSupportItems(items, filter), [items, filter]);
  const selected = useMemo(
    () => filtered.find((item) => item.key === selectedKey) ?? filtered[0] ?? null,
    [filtered, selectedKey],
  );

  const filterCounts = useMemo(() => {
    const counts: Record<SupportFilterId, number> = {
      all: items.length,
      live_chat: 0,
      ticket: 0,
      match_flag: 0,
      public_report: 0,
    };
    for (const item of items) counts[item.kind] += 1;
    return counts;
  }, [items]);

  useEffect(() => {
    setReply('');
    setReplyError(null);
    setTag('');
    setNote('');
    setResolveError(null);
  }, [selected?.key]);

  const threadMessages: ThreadMessage[] = useMemo(() => {
    if (!selected) return [];
    if (selected.kind === 'match_flag') return matchThreadMessages(selected, db);
    if (selected.kind === 'public_report') return reportThreadMessages(selected);
    return ticketThreadMessages(selected);
  }, [selected, db]);

  useEffect(() => {
    const el = threadEndRef.current;
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [selected?.key, threadMessages.length]);

  if (!canUse) {
    return (
      <Panel eyebrow="SUPPORT & LIVE CHAT" title="Access restricted">
        <EmptyState
          icon={Lock}
          title="Staff access only."
          hint="Support & Live Chat is available to Support, Manager, HR and Owner accounts."
        />
      </Panel>
    );
  }

  const activeMutes = db.chat.mutes
    .filter((mute) => mute.mutedUntil > now)
    .sort((a, b) => a.mutedUntil - b.mutedUntil);
  const bans = [...db.chat.bans].sort((a, b) => b.createdAt - a.createdAt);

  const handleSelect = (item: SupportQueueItem) => {
    setSelectedKey(item.key);
  };

  const submitReply = () => {
    if (!selected || !selected.id || sendingReply) return;
    const body = reply.trim();
    if (!body) {
      setReplyError('Write a reply before sending.');
      return;
    }
    setSendingReply(true);
    const result = sendSupportReply(selected.kind, selected.id, body);
    setSendingReply(false);
    if (!result.ok) {
      setReplyError(result.error ?? 'Could not send that reply.');
      return;
    }
    setReply('');
    setReplyError(null);
  };

  const submitResolution = () => {
    if (!selected || !selected.id || resolving) return;
    if (!tag) {
      setResolveError('Select a resolution tag first.');
      return;
    }
    setResolving(true);
    const result = resolveSupportItem(selected.kind, selected.id, tag, note);
    setResolving(false);
    if (!result.ok) {
      setResolveError(result.error ?? 'Could not resolve this case.');
      return;
    }
    setResolveError(null);
  };

  const threadPlaceholder = !selected
    ? 'Select a queue item.'
    : selected.kind === 'match_flag'
      ? 'Reply as [ADMIN] in Private Match Chat…'
      : selected.kind === 'public_report'
        ? `Reply to reporter ${selected.playerName}…`
        : `Reply to ${selected.playerName}…`;

  const cardBundle = selected ? cardForItem(selected) : null;
  const linkedCase = selected?.dispute ?? (selected?.disputeCaseId ? db.disputes.find((item) => item.id === selected.disputeCaseId) ?? null : null);
  const report = selected?.report ?? null;
  const reportedMessage = report
    ? db.chat.publicMessages.find((message) => message.id === report.messageId) ?? null
    : null;
  const reportChannelGame = report ? db.games.find((game) => game.id === report.channelId) ?? null : null;
  const reportMuted = report
    ? db.chat.mutes.some((mute) => mute.userId === report.reportedUserId && mute.mutedUntil > now)
    : false;
  const reportBanned = report
    ? db.chat.bans.some((ban) => ban.userId === report.reportedUserId)
    : false;

  const renderThreadBody = () => {
    if (!selected) {
      return (
        <div className="slc-thread-empty">
          <span className="slc-thread-empty-icon">
            <Inbox size={22} />
          </span>
          <strong>Select an item from the queue.</strong>
          <p>Live chats, tickets, match room flags and public chat reports open here as one two-way thread.</p>
        </div>
      );
    }
    return (
      <>
        <header className="slc-thread-head">
          <div className="slc-thread-title">
            <span className="eyebrow">
              {kindLabel(selected.kind)} · {selected.channelLabel}
            </span>
            <h3>{selected.title}</h3>
            <div className="slc-thread-meta">
              <span>
                <User size={12} /> {selected.playerName}
              </span>
              <span>
                <Clock size={12} /> Opened {relativeTime(selected.createdAt, now)}
              </span>
              {selected.assigneeName && <span>Assigned to {selected.assigneeName}</span>}
              {selected.duplicateCount > 1 && (
                <span className="slc-dedupe-pill">
                  <CheckCircle2 size={11} /> {selected.duplicateCount - 1} duplicate
                  {selected.duplicateCount - 1 === 1 ? '' : 's'} merged
                </span>
              )}
              {selected.linkedTicketIds.length > 0 && (
                <span className="slc-dedupe-pill">
                  {selected.linkedTicketIds.length} linked ticket
                  {selected.linkedTicketIds.length === 1 ? '' : 's'} folded in
                </span>
              )}
            </div>
          </div>
          <div className="slc-thread-actions">
            <StatusPill tone={statusTone(selected)}>{statusLabel(selected)}</StatusPill>
            {selected.roomKey && (
              <Link to={roomLinkFor(selected.roomKey)} className="btn btn-ghost btn-sm">
                Open Match Room <ArrowUpRight size={13} />
              </Link>
            )}
          </div>
        </header>

        {selected.status !== 'open' && (
          <div className="slc-resolved-banner" role="status">
            <CheckCircle2 size={16} />
            <div>
              <strong>
                {selected.status === 'dismissed' ? 'Dismissed' : 'Marked resolved'}
                {selected.resolvedBy ? ` by ${selected.resolvedBy}` : ''}
                {selected.resolvedAt ? ` · ${relativeTime(selected.resolvedAt, now)}` : ''}
              </strong>
              {selected.resolutionTag && (
                <span className="slc-tag-pill">
                  <Tag size={11} /> {selected.resolutionTag}
                </span>
              )}
              {selected.resolutionNote && (
                <p className="slc-internal-note">
                  <Lock size={11} /> Internal note: {selected.resolutionNote}
                </p>
              )}
            </div>
          </div>
        )}

        {selected.kind === 'public_report' && report && (
          <div className="slc-report-context">
            <div className="slc-report-quote">
              <span className="eyebrow">
                <Flag size={11} /> REPORTED MESSAGE ·{' '}
                {reportChannelGame ? channelLabel(reportChannelGame) : `#${report.channelId}`}
              </span>
              <p>
                {reportedMessage?.body ??
                  'Original message is no longer available in the public feed.'}
              </p>
              <span className="slc-report-by">
                Reported by {report.reporterName} · {report.reason}
              </span>
            </div>
            {report.details && (
              <p className="slc-report-details">
                <strong>Reporter note:</strong> {report.details}
              </p>
            )}
            {report.status === 'open' && (
              <div className="slc-report-actions">
                {canModerate ? (
                  <>
                    {reportMuted ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() =>
                          moderateChatUser({
                            userId: report.reportedUserId,
                            username: report.reportedUsername,
                            action: 'unmute',
                          })
                        }
                      >
                        <CheckCircle2 size={13} /> Unmute
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() =>
                          moderateChatUser({
                            userId: report.reportedUserId,
                            username: report.reportedUsername,
                            action: 'mute',
                            durationMins: 60,
                            reason: `Report: ${report.reason}`,
                          })
                        }
                      >
                        <VolumeX size={13} /> Mute 1h
                      </button>
                    )}
                    {reportBanned ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() =>
                          moderateChatUser({
                            userId: report.reportedUserId,
                            username: report.reportedUsername,
                            action: 'unban',
                          })
                        }
                      >
                        <CheckCircle2 size={13} /> Unban
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm slc-danger"
                        onClick={() =>
                          moderateChatUser({
                            userId: report.reportedUserId,
                            username: report.reportedUsername,
                            action: 'ban',
                            reason: `Public chat report: ${report.reason}`,
                          })
                        }
                      >
                        <Ban size={13} /> Ban user
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() =>
                        moderateChatUser({
                          userId: report.reportedUserId,
                          username: report.reportedUsername,
                          action: 'dismiss_report',
                          reportId: report.id,
                          reason: 'No rule break found.',
                        })
                      }
                    >
                      Dismiss report
                    </button>
                  </>
                ) : (
                  <span className="slc-readonly-note">
                    <Lock size={12} /> Mute, ban and dismiss actions require Support, Manager or Owner
                    access. HR can reply and resolve with a tag.
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {cardBundle && (
          <div className="slc-card-wrap">
            <StaffDisputeCard
              card={cardBundle.card}
              dispute={cardBundle.dispute}
              resolved={selected.status !== 'open'}
              resolvedBy={selected.resolvedBy}
              role={viewRole}
              variant="hub"
            />
            {linkedCase && (
              <div className="slc-case-strip">
                <div>
                  <span className="slc-label">Linked Dispute Case ID</span>
                  <strong className="mono">{linkedCase.id}</strong>
                </div>
                <div>
                  <span className="slc-label">Dispute status</span>
                  <strong>{linkedCase.status.toUpperCase()}</strong>
                </div>
                <div>
                  <span className="slc-label">Conflict reason</span>
                  <strong>{linkedCase.staffCard?.conflictReason ?? linkedCase.reason}</strong>
                </div>
                {can(viewRole, 'disputes.view') ? (
                  <Link
                    to={disputeConsoleLink(linkedCase.id)}
                    className="btn btn-ghost btn-sm slc-case-link"
                  >
                    Open case <ArrowUpRight size={13} />
                  </Link>
                ) : (
                  <span className="slc-readonly-note">
                    <Lock size={12} /> HR cannot rule on disputes; ask Support, a Manager or the Owner.
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        <div className="slc-thread-scroll" aria-label="Live Chat & Ticket Thread">
          {threadMessages.length === 0 && (
            <div className="slc-thread-empty slim">
              <MessageSquare size={18} />
              <p>
                No messages in this thread yet. Send the first reply below — it is delivered to{' '}
                {selected.kind === 'match_flag'
                  ? 'the Private Match Chat as [ADMIN].'
                  : `${selected.playerName}.`}
              </p>
            </div>
          )}
          {threadMessages.map((message) => {
            if (message.role === 'system') {
              return (
                <div key={message.id} className="slc-sys" role="note">
                  <span>{message.body}</span>
                  <time title={formatDateTime(message.at)}>{relativeTime(message.at, now)}</time>
                </div>
              );
            }
            const staff = message.role === 'staff';
            const isAdmin = staff && (message.adminTag || selected.kind === 'match_flag');
            return (
              <div
                key={message.id}
                className={`slc-msg ${staff ? 'from-staff' : 'from-player'} ${
                  message.internal ? 'is-internal' : ''
                }`}
              >
                {!staff && <Avatar name={message.author} accent="#9b8cff" size={28} />}
                <div className="slc-bubble-wrap">
                  <div className="slc-msg-meta">
                    <strong>
                      {staff && isAdmin && <span className="slc-admin-tag">[ADMIN]</span>}
                      {message.author}
                    </strong>
                    {staff && !isAdmin && <span className="slc-role-pill">Staff</span>}
                    {message.internal && (
                      <span className="slc-role-pill internal">
                        <Lock size={10} /> Internal note
                      </span>
                    )}
                    {!staff && selected.kind === 'match_flag' && (
                      <span className="slc-role-pill">Player</span>
                    )}
                    <time title={formatDateTime(message.at)}>{relativeTime(message.at, now)}</time>
                  </div>
                  <div className={`slc-bubble ${staff ? 'staff' : ''} ${message.internal ? 'internal' : ''}`}>
                    {message.body}
                  </div>
                </div>
                {staff && <Avatar name={message.author} accent="#ff4560" size={28} />}
              </div>
            );
          })}
          <div ref={threadEndRef} />
        </div>

        {selected.status === 'open' && selected.id ? (
          <div className="slc-composer">
            {replyError && (
              <div className="slc-inline-error" role="alert">
                <AlertTriangle size={13} /> {replyError}
              </div>
            )}
            <textarea
              className="slc-reply-input"
              rows={2}
              maxLength={1000}
              placeholder={threadPlaceholder}
              aria-label="Reply in thread"
              value={reply}
              onChange={(event) => {
                setReply(event.target.value);
                if (replyError) setReplyError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  submitReply();
                }
              }}
            />
            <div className="slc-composer-foot">
              <span>
                {selected.kind === 'match_flag'
                  ? 'Posts to the Private Match Chat as [ADMIN]. Players see the reply, never the internal card.'
                  : `Sends a real-time reply to ${selected.playerName}.`}{' '}
                {reply.length}/1000
              </span>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={submitReply}
                disabled={sendingReply || !reply.trim()}
              >
                <Send size={14} /> Send reply
              </button>
            </div>
          </div>
        ) : selected.status === 'open' ? (
          <div className="slc-composer-closed">
            <AlertTriangle size={14} /> This match flag needs a linked admin flag row before replies are
            available.
          </div>
        ) : (
          <div className="slc-composer-closed">
            <Lock size={14} /> This thread is {selected.status}. Replies are closed.
          </div>
        )}

        <section className="slc-resolve-box" aria-label="Resolve support item">
          <div className="slc-resolve-head">
            <div>
              <span className="eyebrow">
                <Tag size={12} /> RESOLUTION TAG &amp; INTERNAL NOTE
              </span>
              <h4>Mark Resolved</h4>
              <p>
                Resolving credits {viewRole === 'hr' ? 'HR' : 'your'} Support Coverage shift metrics
                automatically and closes this item in the queue.
              </p>
            </div>
            {selected.status !== 'open' && <StatusPill tone="emerald">CLOSED</StatusPill>}
          </div>

          {selected.status === 'open' ? (
            <>
              <div className="slc-resolve-grid">
                <label className="slc-field" htmlFor="slc-resolution-tag">
                  <span>Resolution tag</span>
                  <select
                    id="slc-resolution-tag"
                    value={tag}
                    onChange={(event) => {
                      setTag(event.target.value as SupportResolutionTag | '');
                      if (resolveError) setResolveError(null);
                    }}
                  >
                    <option value="">Select a resolution tag…</option>
                    {SUPPORT_RESOLUTION_TAGS.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="slc-field slc-field-note" htmlFor="slc-resolution-note">
                  <span>
                    Internal note <em>optional · staff only</em>
                  </span>
                  <textarea
                    id="slc-resolution-note"
                    rows={2}
                    maxLength={500}
                    placeholder="Add context for HR and future shifts. This note is never sent to the player."
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                  />
                </label>
              </div>
              {resolveError && (
                <div className="slc-inline-error" role="alert">
                  <AlertTriangle size={13} /> {resolveError}
                </div>
              )}
              <div className="slc-resolve-foot">
                <span className="slc-resolve-hint">
                  {selected.kind === 'match_flag'
                    ? 'The linked AI dispute case stays open until it is ruled in Disputes & Anti-Cheat.'
                    : selected.kind === 'public_report'
                      ? 'Resolving the report does not mute or ban the player — use the moderation buttons above.'
                      : 'The player receives the resolution tag as the closing summary.'}
                </span>
                <button
                  type="button"
                  className="btn btn-emerald-outline btn-sm slc-resolve-btn"
                  disabled={resolving || !tag || !selected.id}
                  onClick={submitResolution}
                >
                  <CheckCircle2 size={14} /> Mark Resolved
                </button>
              </div>
            </>
          ) : (
            <div className="slc-resolve-closed">
              <CheckCircle2 size={15} />
              <span>
                Resolved{selected.resolvedBy ? ` by ${selected.resolvedBy}` : ''}
                {selected.resolutionTag ? ` · ${selected.resolutionTag}` : ''}
              </span>
            </div>
          )}
        </section>
      </>
    );
  };

  return (
    <div className="slc-module" data-testid="support-live-chat">
      <div className="adm-stat-grid four slc-kpis">
        <StatCard
          label="Open Queue"
          value={kpis.openQueue}
          sub="Live chats, tickets, flags & reports"
          tone="cyan"
          icon={Inbox}
        />
        <StatCard
          label="Active Match Flags"
          value={kpis.activeMatchFlags}
          sub="Private match rooms awaiting staff"
          tone="amber"
          icon={ShieldAlert}
        />
        <StatCard
          label="Resolved Today"
          value={kpis.resolvedToday}
          sub="Closed across all support sources"
          tone="emerald"
          icon={CheckCircle2}
        />
        <StatCard
          label="Avg Resolution Time"
          value={formatResolutionMins(kpis.avgResolutionMins)}
          sub="Resolved tickets, flags & reports"
          tone="violet"
          icon={Clock}
        />
      </div>

      <div className="slc-filter-bar">
        <div className="adm-chip-row slc-filters" role="tablist" aria-label="Support queue filters">
          {SUPPORT_FILTERS.map((option) => (
            <button
              key={option.id}
              type="button"
              role="tab"
              aria-selected={filter === option.id}
              className={`adm-chip slc-filter-pill ${filter === option.id ? 'active' : ''}`}
              data-testid={`support-filter-${option.id}`}
              onClick={() => setFilter(option.id)}
            >
              {option.label}
              <em>{filterCounts[option.id]}</em>
            </button>
          ))}
        </div>
        <span className="adm-hint slc-filter-hint">
          Deduplicated: repeated Call Admin / Dispute and match-level tickets stay in one active case.
        </span>
      </div>

      <div className="slc-layout">
        <section className="glass-panel slc-queue-panel" aria-label="Support and live chat queue">
          <header className="slc-queue-head">
            <div>
              <span className="eyebrow">UNIFIED QUEUE</span>
              <h3>{SUPPORT_FILTERS.find((option) => option.id === filter)?.label}</h3>
            </div>
            <Badge count={filtered.filter((item) => item.status === 'open').length} />
          </header>
          {filtered.length === 0 ? (
            <EmptyState
              icon={CheckCircle2}
              title="Queue is clear."
              hint="No items match this filter. New live chats, tickets, match flags and reports appear here in real time."
            />
          ) : (
            <div className="slc-queue-list" role="listbox" aria-label="Support queue items">
              {filtered.map((item) => {
                const Icon = kindIcon(item.kind);
                const active = selected?.key === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`slc-queue-item ${active ? 'active' : ''} ${
                      item.status !== 'open' ? 'resolved' : ''
                    }`}
                    data-testid={`support-queue-item-${item.kind}`}
                    data-queue-key={item.key}
                    onClick={() => handleSelect(item)}
                  >
                    <span className={`slc-kind-icon kind-${item.kind}`}>
                      <Icon size={16} />
                    </span>
                    <span className="slc-queue-copy">
                      <span className="slc-queue-top">
                        <strong>{item.title}</strong>
                        <em>{relativeTime(item.status === 'open' ? item.createdAt : item.resolvedAt ?? item.createdAt, now)}</em>
                      </span>
                      <span className="slc-queue-sub">{item.subtitle}</span>
                      <span className="slc-queue-preview">{item.preview}</span>
                      <span className="slc-queue-tags">
                        <StatusPill tone={statusTone(item)}>{statusLabel(item)}</StatusPill>
                        {item.status === 'open' && (item.priority === 'High' || item.priority === 'Urgent') && (
                          <span className="slc-mini-tag danger">{item.priority.toUpperCase()}</span>
                        )}
                        {item.kind === 'match_flag' && item.disputeCaseId && (
                          <span className="slc-mini-tag mono">{item.disputeCaseId}</span>
                        )}
                        {item.duplicateCount > 1 && (
                          <span className="slc-mini-tag">×{item.duplicateCount} merged</span>
                        )}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        <section className="glass-panel slc-thread-panel" aria-label="Live Chat & Ticket Thread">
          {selected ? (
            <div className="slc-thread-kicker">
              <span className="eyebrow">
                <LifeBuoy size={12} /> LIVE CHAT &amp; TICKET THREAD
              </span>
              <span className="slc-thread-id">
                {selected.flag?.id ?? selected.ticket?.id ?? selected.report?.id ?? 'thread'}
              </span>
            </div>
          ) : null}
          {renderThreadBody()}
        </section>
      </div>

      <section className="glass-panel slc-bottom-panel" aria-label="Active mutes, banned users and support coverage">
        <header className="slc-bottom-head">
          <button
            type="button"
            className="slc-collapse-btn"
            aria-expanded={bottomOpen}
            aria-controls="slc-moderation-body"
            onClick={() => setBottomOpen((open) => !open)}
          >
            <span>
              <span className="eyebrow">
                <VolumeX size={12} /> PUBLIC CHAT MODERATION &amp; SHIFT METRICS
              </span>
              <h3>Active Mutes &amp; Banned Users</h3>
            </span>
            <span className="slc-collapse-state">
              {bottomOpen ? 'Collapse' : 'Expand'}
              {bottomOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
            </span>
          </button>
          <div className="slc-bottom-tabs" role="tablist" aria-label="Moderation and coverage">
            <button
              type="button"
              role="tab"
              aria-selected={bottomTab === 'mutes'}
              className={`adm-chip ${bottomTab === 'mutes' ? 'active' : ''}`}
              onClick={() => {
                setBottomTab('mutes');
                setBottomOpen(true);
              }}
            >
              <VolumeX size={13} /> Active Mutes ({activeMutes.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={bottomTab === 'bans'}
              className={`adm-chip ${bottomTab === 'bans' ? 'active' : ''}`}
              onClick={() => {
                setBottomTab('bans');
                setBottomOpen(true);
              }}
            >
              <Ban size={13} /> Banned Users ({bans.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={bottomTab === 'coverage'}
              className={`adm-chip ${bottomTab === 'coverage' ? 'active' : ''}`}
              onClick={() => {
                setBottomTab('coverage');
                setBottomOpen(true);
              }}
            >
              <Clock size={13} /> Support Coverage
            </button>
          </div>
        </header>

        {bottomOpen && (
          <div className="slc-bottom-body" id="slc-moderation-body">
            {bottomTab === 'mutes' && (
              <>
                <p className="slc-bottom-hint">
                  Public game chats only — mutes never block private match rooms. HR has read-only
                  visibility here; Support, Manager and Owner can unmute.
                </p>
                {activeMutes.length === 0 ? (
                  <div className="slc-bottom-empty">
                    <CheckCircle2 size={16} /> No players are muted in public chat.
                  </div>
                ) : (
                  <div className="slc-manage-list">
                    {activeMutes.map((mute) => (
                      <div key={mute.id} className="slc-manage-row">
                        <Avatar name={mute.username} accent="#9b8cff" size={30} />
                        <div className="slc-manage-copy">
                          <strong>{mute.username}</strong>
                          <span>
                            Muted by {mute.mutedBy} · {mute.reason}
                          </span>
                          <em>
                            {Math.max(1, Math.ceil((mute.mutedUntil - now) / 60_000))} min remaining ·{' '}
                            {relativeTime(mute.createdAt, now)}
                          </em>
                        </div>
                        {canModerate ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() =>
                              moderateChatUser({
                                userId: mute.userId,
                                username: mute.username,
                                action: 'unmute',
                              })
                            }
                          >
                            Unmute
                          </button>
                        ) : (
                          <span className="slc-readonly-note">Read-only for HR</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}

            {bottomTab === 'bans' && (
              <>
                <p className="slc-bottom-hint">
                  Public game chats only — bans never block private match rooms or wallet access.
                </p>
                {bans.length === 0 ? (
                  <div className="slc-bottom-empty">
                    <CheckCircle2 size={16} /> No players are banned from public chat.
                  </div>
                ) : (
                  <div className="slc-manage-list">
                    {bans.map((ban) => (
                      <div key={ban.id} className="slc-manage-row">
                        <Avatar name={ban.username} accent="#ff4560" size={30} />
                        <div className="slc-manage-copy">
                          <strong>{ban.username}</strong>
                          <span>
                            Banned by {ban.bannedBy} · {ban.reason}
                          </span>
                          <em>{relativeTime(ban.createdAt, now)}</em>
                        </div>
                        {canModerate ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() =>
                              moderateChatUser({
                                userId: ban.userId,
                                username: ban.username,
                                action: 'unban',
                              })
                            }
                          >
                            Unban
                          </button>
                        ) : (
                          <span className="slc-readonly-note">Read-only for HR</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}

            {bottomTab === 'coverage' && (
              <>
                <p className="slc-bottom-hint">
                  Support Coverage shift metrics update automatically whenever a ticket, flag or
                  report is marked resolved with a tag.
                </p>
                <div className="adm-shift-grid slc-coverage-grid">
                  {db.staff.map((member) => (
                    <div key={member.id} className="adm-shift-card">
                      <div className="adm-shift-top">
                        <strong>{member.name}</strong>
                        <StatusPill
                          tone={
                            member.role === 'owner'
                              ? 'crimson'
                              : member.role === 'manager'
                                ? 'emerald'
                                : member.role === 'hr'
                                  ? 'violet'
                                  : 'amber'
                          }
                        >
                          {member.role.toUpperCase()}
                        </StatusPill>
                      </div>
                      <span className="adm-shift-window">
                        <Clock size={13} /> {member.shift}
                      </span>
                      <div className="adm-shift-stats">
                        <div>
                          <span>RESOLVED</span>
                          <strong>{member.ticketsResolved}</strong>
                        </div>
                        <div>
                          <span>AVG RESOLUTION</span>
                          <strong>
                            {member.avgResolutionMins ? `${member.avgResolutionMins} min` : '—'}
                          </strong>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

function Badge({ count }: { count: number }) {
  return <span className={`slc-count-badge ${count > 0 ? 'has-open' : ''}`}>{count} open</span>;
}
