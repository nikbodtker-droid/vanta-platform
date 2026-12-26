import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Bell,
  BellRing,
  CheckCheck,
  Clock3,
  Radio,
  ShieldAlert,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useBackend } from '../context/BackendContext';
import { activeStaffRole } from '../lib/rbac';
import { claimDisputeCase } from '../lib/staffAiCases';
import {
  fetchStaffNotifications,
  fetchUnclaimedCaseCount,
  markAllStaffNotificationsRead,
  markStaffNotificationRead,
  subscribeDisputeCases,
  subscribeStaffNotifications,
  type StaffNotificationKind,
  type StaffNotificationRow,
} from '../lib/finalPolish';
import { playAlertChime } from '../lib/chime';
import { relativeTime } from '../lib/format';

const CHIME_KEY = 'vanta.staffNotifChime';

const KIND_META: Record<StaffNotificationKind, { label: string; tone: string }> = {
  DISPUTED: { label: 'DISPUTED', tone: 'amber' },
  INTERRUPTED_REVIEW: { label: 'INTERRUPTED REVIEW', tone: 'crimson' },
  HOST_STALL_REVIEW: { label: 'HOST STALL REVIEW', tone: 'violet' },
};

interface ToastItem {
  notification: StaffNotificationRow;
  at: number;
}

function confidenceLabel(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'n/a';
  return `${Math.round(Number(value) * 100)}%`;
}

function playersLabel(row: StaffNotificationRow): string {
  return `${row.player_1_name || 'Player 1'} vs ${row.player_2_name || 'Player 2'}`;
}

function gameFormatLabel(row: StaffNotificationRow): string {
  return `${row.game_label || 'Unknown game'} · ${row.format_label || 'Match'}`;
}

function readChimePref(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(CHIME_KEY) !== 'off';
  } catch {
    return true;
  }
}

/**
 * Staff Console real-time notification center: header bell with live unread
 * badge, slide-in toasts with optional chime, and one-click jump to the case
 * in Disputes & Anti-Cheat (claiming/locking it for the signed-in staff member).
 * Also keeps the Disputes tab unclaimed-case counter live.
 */
export function StaffNotificationCenter({
  onUnclaimedChange,
}: {
  onUnclaimedChange?: (count: number) => void;
}) {
  const backend = useBackend();
  const navigate = useNavigate();
  const live = backend.ready && backend.signedIn;
  const userId = backend.user?.id ?? null;
  const staffRole = activeStaffRole(backend.profile);
  const canReceive = Boolean(live && userId && staffRole && ['support', 'manager', 'owner'].includes(staffRole));

  const [items, setItems] = useState<StaffNotificationRow[]>([]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [open, setOpen] = useState(false);
  const [chime, setChime] = useState<boolean>(() => readChimePref());
  const [unclaimed, setUnclaimed] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const chimeRef = useRef(chime);
  const timersRef = useRef<number[]>([]);
  chimeRef.current = chime;

  const refreshUnclaimed = useCallback(async () => {
    if (!canReceive) return;
    try {
      const count = await fetchUnclaimedCaseCount();
      setUnclaimed(count);
      onUnclaimedChange?.(count);
    } catch {
      // RLS/permission or migration errors are non-fatal for the bell.
    }
  }, [canReceive, onUnclaimedChange]);

  // Load inbox + live notifications for this staff member.
  useEffect(() => {
    if (!canReceive || !userId) {
      setItems([]);
      setToasts([]);
      return;
    }
    let cancelled = false;
    fetchStaffNotifications(userId)
      .then((rows) => {
        if (!cancelled) setItems(rows);
      })
      .catch(() => undefined);

    const unsubscribe = subscribeStaffNotifications(userId, {
      onInsert: (row) => {
        setItems((prev) => [row, ...prev.filter((item) => item.id !== row.id)].slice(0, 80));
        setToasts((prev) => [{ notification: row, at: Date.now() }, ...prev.filter((t) => t.notification.id !== row.id)].slice(0, 4));
        if (chimeRef.current) playAlertChime('staff');
        const timer = window.setTimeout(() => {
          setToasts((prev) => prev.filter((t) => t.notification.id !== row.id));
        }, 16000);
        timersRef.current.push(timer);
      },
      onUpdate: (row) => {
        setItems((prev) => prev.map((item) => (item.id === row.id ? row : item)));
      },
      onDelete: (row) => {
        setItems((prev) => prev.filter((item) => item.id !== row.id));
        setToasts((prev) => prev.filter((t) => t.notification.id !== row.id));
      },
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [canReceive, userId]);

  // Clear toast timers on unmount.
  useEffect(
    () => () => {
      timersRef.current.forEach((timer) => window.clearTimeout(timer));
      timersRef.current = [];
    },
    [],
  );

  // Live unclaimed case counter on the Disputes & Anti-Cheat tab.
  useEffect(() => {
    if (!canReceive) return;
    void refreshUnclaimed();
    const unsubscribe = subscribeDisputeCases(() => {
      void refreshUnclaimed();
    });
    const timer = window.setInterval(() => void refreshUnclaimed(), 25000);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [canReceive, refreshUnclaimed]);

  // Close the dropdown on outside click or Escape.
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

  const unread = useMemo(() => items.filter((item) => !item.read_at).length, [items]);

  const toggleChime = () => {
    setChime((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(CHIME_KEY, next ? 'on' : 'off');
      } catch {
        // Storage may be unavailable in private mode.
      }
      if (next) playAlertChime('staff');
      return next;
    });
  };

  const openCase = async (row: StaffNotificationRow) => {
    setBusyId(row.id);
    setError(null);
    setToasts((prev) => prev.filter((t) => t.notification.id !== row.id));
    try {
      // Jumping from a toast/notification automatically claims & locks the case.
      await claimDisputeCase(row.case_id).catch(() => undefined);
      if (!row.read_at) {
        await markStaffNotificationRead(row.id).catch(() => undefined);
        const now = new Date().toISOString();
        setItems((prev) => prev.map((item) => (item.id === row.id ? { ...item, read_at: item.read_at ?? now } : item)));
      }
      setOpen(false);
      navigate(`/admin?tab=disputes&case=${encodeURIComponent(row.case_id)}&claim=1&t=${Date.now()}`);
    } finally {
      setBusyId(null);
    }
  };

  const markAllRead = async () => {
    setError(null);
    try {
      await markAllStaffNotificationsRead();
      const now = new Date().toISOString();
      setItems((prev) => prev.map((item) => (item.read_at ? item : { ...item, read_at: now })));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not mark notifications read.');
    }
  };

  const dismissToast = async (row: StaffNotificationRow) => {
    setToasts((prev) => prev.filter((t) => t.notification.id !== row.id));
    if (!row.read_at) {
      await markStaffNotificationRead(row.id).catch(() => undefined);
    }
  };

  if (!canReceive) return null;

  return (
    <>
      <div className="fp-staff-notif" ref={wrapRef}>
        <button
          type="button"
          className={`fp-staff-bell ${open ? 'active' : ''} ${unread > 0 ? 'has-unread' : ''}`}
          onClick={() => setOpen((value) => !value)}
          aria-label={`Staff notifications${unread ? `: ${unread} unread` : ''}`}
          aria-expanded={open}
          aria-haspopup="dialog"
          title="Staff notifications — disputes, interrupted reviews and host stalls"
        >
          {unread > 0 ? <BellRing size={18} /> : <Bell size={18} />}
          {unread > 0 && <span className="fp-staff-bell-badge">{unread > 99 ? '99+' : unread}</span>}
        </button>

        {open && (
          <div className="fp-staff-panel" role="dialog" aria-label="Staff notification center">
            <header className="fp-staff-panel-head">
              <div>
                <span className="eyebrow">STAFF NOTIFICATION CENTER // LIVE</span>
                <strong>
                  {unread > 0 ? `${unread} unread alert${unread === 1 ? '' : 's'}` : 'All caught up'}
                  <span className="fp-staff-unclaimed">
                    <ShieldAlert size={12} /> {unclaimed} unclaimed case{unclaimed === 1 ? '' : 's'}
                  </span>
                </strong>
              </div>
              <div className="fp-staff-panel-tools">
                <button
                  type="button"
                  className={`fp-icon-btn ${chime ? 'on' : ''}`}
                  onClick={toggleChime}
                  title={chime ? 'Sound chime is ON — click to mute' : 'Sound chime is OFF — click to enable'}
                  aria-pressed={chime}
                  aria-label={chime ? 'Mute notification chime' : 'Enable notification chime'}
                >
                  {chime ? <Volume2 size={15} /> : <VolumeX size={15} />}
                </button>
                <button
                  type="button"
                  className="fp-icon-btn"
                  onClick={() => void markAllRead()}
                  disabled={unread === 0}
                  title="Mark all read"
                  aria-label="Mark all staff notifications read"
                >
                  <CheckCheck size={15} />
                </button>
              </div>
            </header>

            {error && <p className="fp-staff-error" role="alert">{error}</p>}

            {items.length === 0 ? (
              <p className="fp-staff-empty">
                <Radio size={15} /> No staff alerts yet. Disputed, interrupted and host-stall cases appear here in real time.
              </p>
            ) : (
              <ul className="fp-staff-list">
                {items.map((row) => {
                  const meta = KIND_META[row.kind] ?? KIND_META.DISPUTED;
                  return (
                    <li key={row.id} className={row.read_at ? '' : 'is-unread'}>
                      <button
                        type="button"
                        className="fp-staff-item"
                        onClick={() => void openCase(row)}
                        disabled={busyId === row.id}
                        title="Open this case in Disputes & Anti-Cheat and claim it"
                      >
                        <span className={`fp-kind-chip tone-${meta.tone}`}>{meta.label}</span>
                        <span className="fp-staff-item-title">
                          <strong>{row.title}</strong>
                          {!row.read_at && <i className="fp-unread-dot" aria-label="Unread" />}
                        </span>
                        <span className="fp-staff-item-body">{row.body}</span>
                        <span className="fp-staff-item-meta">
                          <b>{row.case_label || `#${row.case_id.slice(0, 8).toUpperCase()}`}</b>
                          <span>{gameFormatLabel(row)}</span>
                          <span>{playersLabel(row)}</span>
                          <span>AI {confidenceLabel(row.ai_confidence)}</span>
                        </span>
                        <em>{row.created_at ? relativeTime(Date.parse(row.created_at)) : 'just now'}</em>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>

      {toasts.length > 0 && (
        <div className="fp-staff-toasts" aria-live="assertive" aria-atomic="false">
          {toasts.map(({ notification: row }) => {
            const meta = KIND_META[row.kind] ?? KIND_META.DISPUTED;
            return (
              <div key={row.id} className={`fp-staff-toast tone-${meta.tone}`} role="alert">
                <button
                  type="button"
                  className="fp-staff-toast-main"
                  onClick={() => void openCase(row)}
                  title="Jump to this case and claim it"
                >
                  <span className="fp-staff-toast-head">
                    <span className={`fp-kind-chip tone-${meta.tone}`}>
                      <BellRing size={11} /> {meta.label}
                    </span>
                    <b>{row.case_label || `#${row.case_id.slice(0, 8).toUpperCase()}`}</b>
                    <span className="fp-staff-toast-time">
                      <Clock3 size={11} /> {row.created_at ? relativeTime(Date.parse(row.created_at)) : 'now'}
                    </span>
                  </span>
                  <strong>{row.title}</strong>
                  <span className="fp-staff-toast-grid">
                    <span>
                      <i>GAME &amp; FORMAT</i>
                      {gameFormatLabel(row)}
                    </span>
                    <span>
                      <i>PLAYERS</i>
                      {playersLabel(row)}
                    </span>
                    <span>
                      <i>AI CONFIDENCE</i>
                      {confidenceLabel(row.ai_confidence)}
                    </span>
                  </span>
                  <span className="fp-staff-toast-cta">Open case &amp; claim →</span>
                </button>
                <button
                  type="button"
                  className="fp-staff-toast-x"
                  onClick={() => void dismissToast(row)}
                  aria-label="Dismiss toast"
                >
                  <X size={14} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
