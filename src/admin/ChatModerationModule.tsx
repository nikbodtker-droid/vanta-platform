import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowUpRight,
  Ban,
  CheckCircle2,
  Flag,
  Lock,
  MessageSquare,
  ShieldAlert,
  VolumeX,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { Avatar, Badge } from '../components/ui';
import { channelLabel } from '../lib/chat';
import { relativeTime } from '../lib/format';

function roomLink(roomKey: string): string {
  if (roomKey.startsWith('h2h:')) return `/matches/${roomKey.slice(4)}`;
  if (roomKey.startsWith('tournament:')) {
    const [, tournamentId, matchId] = roomKey.split(':');
    return `/tournaments/${tournamentId}?match=${encodeURIComponent(matchId ?? '')}`;
  }
  return '/chat';
}

function roomLabel(roomKey: string): string {
  if (roomKey.startsWith('h2h:')) return `1v1 Match · ${roomKey.slice(4)}`;
  if (roomKey.startsWith('tournament:')) {
    const [, tournamentId, matchId] = roomKey.split(':');
    return `Bracket Match · ${tournamentId} / ${matchId}`;
  }
  return roomKey;
}

export function ChatModerationModule() {
  const { db, moderateChatUser, resolvePrivateChatFlag } = useApp();
  const now = Date.now();
  const openReports = db.chat.reports.filter((item) => item.status === 'open');
  const closedReports = db.chat.reports.filter((item) => item.status !== 'open').slice(0, 8);
  const openFlags = db.chat.adminFlags.filter((item) => !item.resolvedAt);
  const closedFlags = db.chat.adminFlags.filter((item) => item.resolvedAt).slice(0, 5);
  const activeMutes = db.chat.mutes.filter((item) => item.mutedUntil > now);
  const bans = db.chat.bans;

  const messageFor = (messageId: string) =>
    db.chat.publicMessages.find((item) => item.id === messageId) ?? null;
  const gameForChannelId = (channelId: string) => db.games.find((item) => item.id === channelId) ?? null;

  return (
    <div className="chat-mod-module">
      <div className="chat-mod-stats">
        <div className="chat-mod-stat">
          <span className="chat-mod-stat-icon amber">
            <Flag size={17} />
          </span>
          <div>
            <span>Open Reports</span>
            <strong>{openReports.length}</strong>
          </div>
        </div>
        <div className="chat-mod-stat">
          <span className="chat-mod-stat-icon crimson">
            <AlertTriangle size={17} />
          </span>
          <div>
            <span>Match Room Flags</span>
            <strong>{openFlags.length}</strong>
          </div>
        </div>
        <div className="chat-mod-stat">
          <span className="chat-mod-stat-icon violet">
            <VolumeX size={17} />
          </span>
          <div>
            <span>Active Mutes</span>
            <strong>{activeMutes.length}</strong>
          </div>
        </div>
        <div className="chat-mod-stat">
          <span className="chat-mod-stat-icon cyan">
            <Ban size={17} />
          </span>
          <div>
            <span>Public Chat Bans</span>
            <strong>{bans.length}</strong>
          </div>
        </div>
      </div>

      {/* ============ MATCH ROOM SUPPORT FLAGS ============ */}
      <section className="glass-panel chat-mod-panel">
        <div className="chat-mod-panel-head">
          <div>
            <span className="eyebrow">
              <Lock size={12} /> PRIVATE MATCH CHAT // CALL ADMIN / DISPUTE FLAGS
            </span>
            <h3>Active Match Room Flags</h3>
            <p>
              Rooms flagged by players with “Call Admin / Dispute”. Open the private match room to review locked
              evidence and post as <strong>[ADMIN]</strong> while the match is disputed.
            </p>
          </div>
          <Badge tone={openFlags.length > 0 ? 'amber' : 'emerald'}>
            {openFlags.length} active
          </Badge>
        </div>
        {openFlags.length === 0 ? (
          <div className="chat-mod-empty">
            <CheckCircle2 size={18} /> No match rooms need support right now.
          </div>
        ) : (
          <div className="chat-mod-list">
            {openFlags.map((flag) => (
              <div key={flag.id} className="chat-mod-card flag">
                <div className="chat-mod-card-main">
                  <div className="chat-mod-card-top">
                    <strong>{roomLabel(flag.roomKey)}</strong>
                    <Badge tone="amber">
                      <ShieldAlert size={11} /> Admin Notified
                    </Badge>
                  </div>
                  <p className="chat-mod-quote">{flag.note}</p>
                  <span className="chat-mod-meta">
                    Requested by {flag.requestedByName} · {relativeTime(flag.createdAt, now)}
                  </span>
                </div>
                <div className="chat-mod-card-actions">
                  <Link to={roomLink(flag.roomKey)} className="chat-btn ghost">
                    Open Room <ArrowUpRight size={14} />
                  </Link>
                  <button
                    type="button"
                    className="chat-btn primary"
                    onClick={() => resolvePrivateChatFlag(flag.id)}
                  >
                    <CheckCircle2 size={14} /> Mark Resolved
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        {closedFlags.length > 0 && (
          <div className="chat-mod-history">
            <span className="chat-mod-history-label">Recently resolved</span>
            {closedFlags.map((flag) => (
              <div key={flag.id} className="chat-mod-history-row">
                <CheckCircle2 size={13} />
                <span>{roomLabel(flag.roomKey)}</span>
                <em>
                  by {flag.resolvedBy ?? 'Staff'} · {flag.resolvedAt ? relativeTime(flag.resolvedAt, now) : ''}
                </em>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ============ PUBLIC CHAT REPORTS ============ */}
      <section className="glass-panel chat-mod-panel">
        <div className="chat-mod-panel-head">
          <div>
            <span className="eyebrow">
              <MessageSquare size={12} /> PUBLIC GAME MASTER CHATS // REPORT USER QUEUE
            </span>
            <h3>Reported Messages</h3>
            <p>Mute or ban disruptive players from all public game chats. Mutes and bans never block private match rooms.</p>
          </div>
          <Badge tone={openReports.length > 0 ? 'amber' : 'emerald'}>{openReports.length} open</Badge>
        </div>
        {openReports.length === 0 && closedReports.length === 0 ? (
          <div className="chat-mod-empty">
            <CheckCircle2 size={18} /> No public chat reports yet. Reports from players will appear here instantly.
          </div>
        ) : (
          <div className="chat-mod-list">
            {[...openReports, ...closedReports].map((report) => {
              const message = messageFor(report.messageId);
              const channelGame = gameForChannelId(report.channelId);
              const isOpen = report.status === 'open';
              const banned = db.chat.bans.some((item) => item.userId === report.reportedUserId);
              const muted = db.chat.mutes.some(
                (item) => item.userId === report.reportedUserId && item.mutedUntil > now,
              );
              return (
                <div key={report.id} className={`chat-mod-card ${isOpen ? '' : 'resolved'}`}>
                  <div className="chat-mod-card-main">
                    <div className="chat-mod-card-top">
                      <span className="chat-mod-user">
                        <Avatar name={report.reportedUsername} accent="#ff4560" size={26} />
                        <strong>{report.reportedUsername}</strong>
                        <em>reported by {report.reporterName}</em>
                      </span>
                      <Badge tone={isOpen ? 'amber' : report.status === 'resolved' ? 'emerald' : 'neutral'}>
                        {isOpen ? 'Open' : report.status === 'resolved' ? 'Resolved' : 'Dismissed'}
                      </Badge>
                    </div>
                    <div className="chat-mod-tags">
                      <span>{report.reason}</span>
                      {channelGame && <span>{channelLabel(channelGame)}</span>}
                      {muted && <span className="violet">Muted</span>}
                      {banned && <span className="crimson">Banned</span>}
                      <span>{relativeTime(report.createdAt, now)}</span>
                    </div>
                    <p className="chat-mod-quote">
                      {message?.body ?? 'Original message is no longer available in the public feed.'}
                    </p>
                    {report.details && <p className="chat-mod-details">Reporter note: {report.details}</p>}
                    {!isOpen && (
                      <span className="chat-mod-meta">
                        {report.status === 'resolved' ? 'Resolved' : 'Dismissed'} by {report.resolvedBy ?? 'Staff'}
                        {report.resolvedAt ? ` · ${relativeTime(report.resolvedAt, now)}` : ''}
                      </span>
                    )}
                  </div>
                  <div className="chat-mod-card-actions">
                    {isOpen && (
                      <>
                        {muted ? (
                          <button
                            type="button"
                            className="chat-btn ghost"
                            onClick={() =>
                              moderateChatUser({
                                userId: report.reportedUserId,
                                username: report.reportedUsername,
                                action: 'unmute',
                              })
                            }
                          >
                            <CheckCircle2 size={14} /> Unmute
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="chat-btn ghost"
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
                            <VolumeX size={14} /> Mute 1h
                          </button>
                        )}
                        {banned ? (
                          <button
                            type="button"
                            className="chat-btn ghost"
                            onClick={() =>
                              moderateChatUser({
                                userId: report.reportedUserId,
                                username: report.reportedUsername,
                                action: 'unban',
                              })
                            }
                          >
                            <CheckCircle2 size={14} /> Unban
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="chat-btn danger"
                            onClick={() =>
                              moderateChatUser({
                                userId: report.reportedUserId,
                                username: report.reportedUsername,
                                action: 'ban',
                                reason: `Public chat report: ${report.reason}`,
                              })
                            }
                          >
                            <Ban size={14} /> Ban User
                          </button>
                        )}
                        <button
                          type="button"
                          className="chat-btn primary"
                          onClick={() =>
                            moderateChatUser({
                              userId: report.reportedUserId,
                              username: report.reportedUsername,
                              action: 'resolve_report',
                              reportId: report.id,
                              reason: 'Action taken by moderation team.',
                            })
                          }
                        >
                          <CheckCircle2 size={14} /> Resolve
                        </button>
                        <button
                          type="button"
                          className="chat-btn ghost"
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
                          Dismiss
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* ============ MUTES & BANS ============ */}
      <div className="chat-mod-two-col">
        <section className="glass-panel chat-mod-panel">
          <div className="chat-mod-panel-head">
            <div>
              <span className="eyebrow">
                <VolumeX size={12} /> PUBLIC GAME CHATS ONLY
              </span>
              <h3>Active Mutes</h3>
            </div>
            <Badge tone={activeMutes.length > 0 ? 'violet' : 'emerald'}>{activeMutes.length}</Badge>
          </div>
          {activeMutes.length === 0 ? (
            <div className="chat-mod-empty">
              <CheckCircle2 size={18} /> No players are muted in public chat.
            </div>
          ) : (
            <div className="chat-mod-compact-list">
              {activeMutes.map((mute) => (
                <div key={mute.id} className="chat-mod-compact-row">
                  <div>
                    <strong>{mute.username}</strong>
                    <span>
                      Muted by {mute.mutedBy} · {mute.reason}
                    </span>
                    <em>{Math.max(1, Math.ceil((mute.mutedUntil - now) / 60_000))} min remaining</em>
                  </div>
                  <button
                    type="button"
                    className="chat-btn ghost"
                    onClick={() =>
                      moderateChatUser({ userId: mute.userId, username: mute.username, action: 'unmute' })
                    }
                  >
                    Unmute
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="glass-panel chat-mod-panel">
          <div className="chat-mod-panel-head">
            <div>
              <span className="eyebrow">
                <Ban size={12} /> PUBLIC GAME CHATS ONLY
              </span>
              <h3>Banned Users</h3>
            </div>
            <Badge tone={bans.length > 0 ? 'crimson' : 'emerald'}>{bans.length}</Badge>
          </div>
          {bans.length === 0 ? (
            <div className="chat-mod-empty">
              <CheckCircle2 size={18} /> No players are banned from public chat.
            </div>
          ) : (
            <div className="chat-mod-compact-list">
              {bans.map((ban) => (
                <div key={ban.id} className="chat-mod-compact-row">
                  <div>
                    <strong>{ban.username}</strong>
                    <span>
                      Banned by {ban.bannedBy} · {ban.reason}
                    </span>
                    <em>{relativeTime(ban.createdAt, now)}</em>
                  </div>
                  <button
                    type="button"
                    className="chat-btn ghost"
                    onClick={() =>
                      moderateChatUser({ userId: ban.userId, username: ban.username, action: 'unban' })
                    }
                  >
                    Unban
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
