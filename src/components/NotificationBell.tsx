import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bell, CheckCheck, CheckCircle2, Hourglass, Mail, Swords, XCircle, type LucideIcon } from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { AppNotification } from '../types';
import { findPlayer } from '../data/seed';
import { relativeTime } from '../lib/format';
import { useNow } from '../hooks/useNow';

function iconFor(kind: AppNotification['kind']): LucideIcon {
  switch (kind) {
    case 'duo_invite':
      return Mail;
    case 'duo_locked':
      return CheckCircle2;
    case 'duo_declined':
    case 'duo_cancelled':
      return XCircle;
    default:
      return Hourglass;
  }
}

/**
 * HUD notification bell + activity feed. Shows the in-app notifications for the
 * active viewer: the demo player, or the invited partner during the sandbox
 * partner preview.
 */
export function NotificationBell() {
  const { db, viewingAsPartnerId, markNotificationsRead } = useApp();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const now = useNow(30000);
  const viewerId = viewingAsPartnerId ?? db.profile.id;
  const partner = viewingAsPartnerId ? findPlayer(viewingAsPartnerId) : undefined;
  const viewerName = partner?.username ?? db.profile.username;

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Close the panel when the demo viewer switches between captain and partner.
  useEffect(() => {
    setOpen(false);
  }, [viewerId]);

  const items = db.notifications.filter((item) => item.recipientId === viewerId);
  const unread = items.filter((item) => !item.readAt).length;

  return (
    <div className="notif-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`notif-bell ${open ? 'active' : ''} ${unread > 0 ? 'has-unread' : ''}`}
        onClick={() => setOpen((value) => !value)}
        aria-label={`Notifications and activity feed${unread ? `: ${unread} unread` : ''}`}
        aria-expanded={open}
        aria-haspopup="true"
        title="Notifications & activity feed"
      >
        <Bell size={17} />
        {unread > 0 && <span className="notif-badge">{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && (
        <div className="notif-panel" role="dialog" aria-label="Notifications and activity feed">
          <div className="notif-head">
            <div>
              <span className="eyebrow">ACTIVITY FEED</span>
              <strong>{partner ? `@${viewerName} · partner view` : 'Notifications'}</strong>
            </div>
            {unread > 0 && (
              <button type="button" className="notif-mark" onClick={() => markNotificationsRead(viewerId)}>
                <CheckCheck size={14} /> Mark all read
              </button>
            )}
          </div>
          {items.length === 0 ? (
            <p className="notif-empty">
              <Swords size={15} /> No notifications yet. Duo invites, bracket locks and refunds appear here.
            </p>
          ) : (
            <ul className="notif-list">
              {items.slice(0, 24).map((item) => {
                const Icon = iconFor(item.kind);
                const to = item.tournamentId
                  ? `/tournaments/${item.tournamentId}${
                      item.actionable && item.inviteId ? `?invite=${item.inviteId}` : ''
                    }`
                  : null;
                const body = (
                  <>
                    <span className={`notif-icon kind-${item.kind}`}>
                      <Icon size={15} />
                    </span>
                    <span className="notif-copy">
                      <strong>{item.title}</strong>
                      <span>{item.body}</span>
                      <em>{relativeTime(item.createdAt, now)}</em>
                    </span>
                    {!item.readAt && <span className="notif-unread-dot" aria-label="Unread" />}
                  </>
                );
                return (
                  <li key={item.id} className={item.readAt ? '' : 'is-unread'}>
                    {to ? (
                      <Link to={to} className="notif-item" onClick={() => setOpen(false)}>
                        {body}
                      </Link>
                    ) : (
                      <div className="notif-item">{body}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
