import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  BellRing,
  CheckCircle2,
  ChevronDown,
  Hourglass,
  Radio,
  RotateCcw,
  ShieldAlert,
  Swords,
  Volume2,
  VolumeX,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useBackend } from '../context/BackendContext';
import {
  fetchPlayerMatchAlerts,
  markPlayerMatchAlertRead,
  subscribePlayerMatchAlerts,
  type PlayerAlertMilestone,
  type PlayerMatchAlertRow,
} from '../lib/finalPolish';
import { playAlertChime } from '../lib/chime';

const PREFS_KEY = 'vanta.playerMatchAlerts.v1';
const PREFS_EVENT = 'vanta:player-match-alerts-prefs';

export interface PlayerAlertPrefs {
  enabled: boolean;
  chime: boolean;
}

function readPrefs(): PlayerAlertPrefs {
  if (typeof window === 'undefined') return { enabled: false, chime: true };
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return { enabled: false, chime: true };
    const parsed = JSON.parse(raw) as Partial<PlayerAlertPrefs>;
    return { enabled: parsed.enabled === true, chime: parsed.chime !== false };
  } catch {
    return { enabled: false, chime: true };
  }
}

function writePrefs(next: PlayerAlertPrefs): void {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {
    // Private mode: keep in-memory prefs for this tab.
  }
  window.dispatchEvent(new CustomEvent(PREFS_EVENT, { detail: next }));
}

function usePlayerAlertPrefs(): [PlayerAlertPrefs, (patch: Partial<PlayerAlertPrefs>) => void] {
  const [prefs, setPrefs] = useState<PlayerAlertPrefs>(() => readPrefs());
  useEffect(() => {
    const sync = () => setPrefs(readPrefs());
    window.addEventListener(PREFS_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(PREFS_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  const update = useCallback((patch: Partial<PlayerAlertPrefs>) => {
    const next = { ...readPrefs(), ...patch };
    writePrefs(next);
    setPrefs(next);
  }, []);
  return [prefs, update];
}

type PushPermission = NotificationPermission | 'unsupported';

function currentPermission(): PushPermission {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

const MILESTONE_META: Record<PlayerAlertMilestone, { icon: LucideIcon; tone: string }> = {
  MATCH_READY: { icon: Swords, tone: 'cyan' },
  LIVE: { icon: Radio, tone: 'emerald' },
  BLIND_SUBMISSION: { icon: Hourglass, tone: 'amber' },
  OPPONENT_SUBMITTED: { icon: BellRing, tone: 'amber' },
  AI_AUTO_SUBMITTED: { icon: ShieldAlert, tone: 'violet' },
  TIEBREAKER: { icon: RotateCcw, tone: 'violet' },
  SETTLED: { icon: CheckCircle2, tone: 'emerald' },
  ESCALATED: { icon: ShieldAlert, tone: 'crimson' },
};

const COUNTDOWN_MILESTONES = new Set<PlayerAlertMilestone>(['BLIND_SUBMISSION', 'OPPONENT_SUBMITTED', 'AI_AUTO_SUBMITTED', 'TIEBREAKER']);

function hasLiveCountdown(alert: PlayerMatchAlertRow): boolean {
  return COUNTDOWN_MILESTONES.has(alert.milestone) && Boolean(alert.deadline) && Date.parse(String(alert.deadline)) > Date.now();
}

function countdownLabel(alert: PlayerMatchAlertRow, nowMs: number): string | null {
  if (!alert.deadline) return null;
  const remaining = Math.max(0, Date.parse(alert.deadline) - nowMs);
  const totalSeconds = Math.ceil(remaining / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function showBrowserNotification(alert: PlayerMatchAlertRow): void {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  try {
    const notification = new Notification(alert.title, {
      body: alert.body,
      tag: `vanta-match-alert-${alert.id}`,
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch {
    // Some browsers require a Service Worker for system notifications; in-app alerts still work.
  }
}

/**
 * Player lobby/profile header control: opt-in toggle (stored per browser),
 * optional sound chime and browser notification permission request.
 */
export function PlayerMatchAlertsControl() {
  const backend = useBackend();
  const live = backend.ready && backend.signedIn && Boolean(backend.user?.id);
  const [prefs, update] = usePlayerAlertPrefs();
  const [permission, setPermission] = useState<PushPermission>(() => currentPermission());
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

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

  if (!live) return null;

  const enableAlerts = async () => {
    const next = !prefs.enabled;
    if (next) {
      if (currentPermission() === 'default') {
        try {
          const result = await Notification.requestPermission();
          setPermission(result);
        } catch {
          setPermission(currentPermission());
        }
      }
      if (prefs.chime) playAlertChime('player');
      setOpen(true);
    }
    update({ enabled: next });
  };

  const requestPush = async () => {
    if (currentPermission() === 'unsupported') return;
    try {
      const result = await Notification.requestPermission();
      setPermission(result);
      if (result === 'granted' && prefs.chime) playAlertChime('player');
    } catch {
      setPermission(currentPermission());
    }
  };

  const toggleChime = () => {
    const next = !prefs.chime;
    update({ chime: next });
    if (next) playAlertChime('player');
  };

  return (
    <div className="fp-alert-control" ref={wrapRef}>
      <button
        type="button"
        className={`fp-alert-toggle ${prefs.enabled ? 'active' : ''}`}
        onClick={() => void enableAlerts()}
        aria-pressed={prefs.enabled}
        aria-label={`Player Match Alerts ${prefs.enabled ? 'on' : 'off'}`}
        title={prefs.enabled ? 'Player Match Alerts are ON — click to turn off' : 'Turn on Player Match Alerts (in-app + optional chime + browser push)'}
      >
        {prefs.enabled ? <BellRing size={15} /> : <Bell size={15} />}
        <span className="fp-alert-toggle-label">Match Alerts</span>
        <i>{prefs.enabled ? 'ON' : 'OFF'}</i>
      </button>
      <button
        type="button"
        className="fp-alert-caret"
        onClick={() => setOpen((value) => !value)}
        aria-label="Player Match Alert settings"
        aria-expanded={open}
        title="Alert sound & browser push settings"
      >
        <ChevronDown size={13} />
      </button>
      {open && (
        <div className="fp-alert-pop" role="dialog" aria-label="Player Match Alert settings">
          <span className="eyebrow">PLAYER MATCH ALERTS // OPT-IN</span>
          <strong>{prefs.enabled ? 'Alerts are ON for this browser' : 'Alerts are OFF'}</strong>
          <p>
            Get real-time alerts for Opponent Found, Match Started, Match Ended with the 10:00 submission countdown,
            Opponent Submitted, Tie-Breaker and Match Settled or escalated to Staff Dispute.
          </p>
          <button type="button" className="fp-alert-row" onClick={toggleChime} aria-pressed={prefs.chime}>
            <span>
              {prefs.chime ? <Volume2 size={15} /> : <VolumeX size={15} />} Sound chime
            </span>
            <b>{prefs.chime ? 'ON' : 'OFF'}</b>
          </button>
          <div className="fp-alert-row fp-alert-push">
            <span>
              <Bell size={15} /> Browser push notifications
            </span>
            {permission === 'granted' ? (
              <b className="ok">ENABLED</b>
            ) : permission === 'denied' ? (
              <b className="bad">BLOCKED</b>
            ) : permission === 'unsupported' ? (
              <b>NOT SUPPORTED</b>
            ) : (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void requestPush()}>
                Enable
              </button>
            )}
          </div>
          {permission === 'denied' && (
            <em className="fp-alert-note">Browser notifications are blocked in this site&apos;s permission settings. In-app alerts still work.</em>
          )}
          <em className="fp-alert-note">Submitted numbers stay hidden until both players lock in.</em>
        </div>
      )}
    </div>
  );
}

/**
 * Global player alert watcher: subscribes to this player's own
 * player_match_alerts rows (RLS own-row read), shows in-app slide-in cards,
 * plays the optional chime, sends a browser notification and shows the live
 * 10:00 BLIND_SUBMISSION countdown + "Opponent Submitted — Waiting on You".
 */
export function PlayerMatchAlertsWatcher() {
  const backend = useBackend();
  const live = backend.ready && backend.signedIn && Boolean(backend.user?.id);
  const userId = backend.user?.id ?? null;
  const [prefs] = usePlayerAlertPrefs();
  const [cards, setCards] = useState<PlayerMatchAlertRow[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const prefsRef = useRef(prefs);
  const seenRef = useRef<Set<string>>(new Set());
  const resolvedSettlementsRef = useRef<Set<string>>(new Set());
  const timersRef = useRef<number[]>([]);
  prefsRef.current = prefs;

  useEffect(() => {
    if (!live || !userId || !prefs.enabled) {
      setCards([]);
      return;
    }
    let cancelled = false;
    seenRef.current = new Set();
    resolvedSettlementsRef.current = new Set();
    const autoDismiss = (id: string) => {
      const timer = window.setTimeout(() => {
        setCards((prev) => prev.filter((card) => card.id !== id));
      }, 14000);
      timersRef.current.push(timer);
    };
    const receive = (alert: PlayerMatchAlertRow, initial = false) => {
      if (!alert?.id || seenRef.current.has(alert.id)) return;
      seenRef.current.add(alert.id);
      const sid = alert.settlement_id;
      const terminal = alert.milestone === 'SETTLED' || alert.milestone === 'ESCALATED';
      if (terminal && sid) resolvedSettlementsRef.current.add(sid);
      // Older unread countdown rows for an already-settled match are never re-shown.
      if (initial && sid && resolvedSettlementsRef.current.has(sid) && !terminal) return;
      // A tie-breaker, AI auto-submission or final outcome replaces stale blind-submission countdown cards.
      const aiAuto = alert.milestone === 'AI_AUTO_SUBMITTED';
      const clears = aiAuto || alert.milestone === 'TIEBREAKER' || terminal;
      if (clears && sid) {
        setCards((prev) =>
          prev.filter((card) => {
            if (card.settlement_id !== sid) return true;
            if (terminal) return false;
            return !['MATCH_READY', 'MATCH_STARTED', 'BLIND_SUBMISSION', 'OPPONENT_SUBMITTED', 'AI_AUTO_SUBMITTED', 'TIEBREAKER'].includes(card.milestone);
          }),
        );
      }
      const countdown = hasLiveCountdown(alert);
      if (initial && !countdown) return;
      if (initial && alert.read_at) return;
      setCards((prev) => {
        const next = [alert, ...prev.filter((card) => card.id !== alert.id)];
        return next.sort((a, b) => Number(hasLiveCountdown(b)) - Number(hasLiveCountdown(a))).slice(0, 4);
      });
      if (!initial) {
        if (prefsRef.current.chime) playAlertChime('player');
        showBrowserNotification(alert);
        if (!countdown) autoDismiss(alert.id);
      }
    };

    const unsubscribe = subscribePlayerMatchAlerts(
      userId,
      (alert) => receive(alert, false),
      (alert) => {
        // Opponent submission / own submission marks the alert read server-side;
        // remove the "Waiting on You" card as soon as that happens.
        if (alert.read_at) {
          setCards((prev) => prev.filter((card) => card.id !== alert.id));
        }
      },
    );
    fetchPlayerMatchAlerts(userId, 30)
      .then((rows) => {
        if (cancelled) return;
        // Oldest first so the newest unread countdown card ends up on top.
        [...rows].reverse().forEach((row) => receive(row, true));
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      unsubscribe();
      timersRef.current.forEach((timer) => window.clearTimeout(timer));
      timersRef.current = [];
    };
  }, [live, userId, prefs.enabled]);

  const hasDeadlines = useMemo(() => cards.some((card) => Boolean(card.deadline)), [cards]);

  useEffect(() => {
    if (!hasDeadlines) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasDeadlines]);

  if (!live || !prefs.enabled || cards.length === 0) return null;

  const dismiss = (alert: PlayerMatchAlertRow) => {
    setCards((prev) => prev.filter((card) => card.id !== alert.id));
    if (!alert.read_at) void markPlayerMatchAlertRead(alert.id).catch(() => undefined);
  };

  return (
    <div className="fp-player-alerts" aria-live="polite" aria-atomic="false">
      {cards.map((alert) => {
        const meta = MILESTONE_META[alert.milestone] ?? MILESTONE_META.MATCH_READY;
        const Icon = meta.icon;
        const timer = COUNTDOWN_MILESTONES.has(alert.milestone) ? countdownLabel(alert, nowMs) : null;
        const expired = timer !== null && alert.deadline ? Date.parse(alert.deadline) <= nowMs : false;
        const waitingOnYou = alert.milestone === 'OPPONENT_SUBMITTED';
        return (
          <article key={alert.id} className={`fp-player-alert tone-${meta.tone} ${timer ? 'has-countdown' : ''}`} role="status">
            <header>
              <span className={`fp-player-alert-kind tone-${meta.tone}`}>
                <Icon size={12} /> {alert.milestone.replace(/_/g, ' ')}
              </span>
              <button type="button" className="fp-player-alert-x" onClick={() => dismiss(alert)} aria-label="Dismiss match alert">
                <X size={14} />
              </button>
            </header>
            <strong>{alert.title}</strong>
            <p>{alert.body}</p>
            {waitingOnYou && (
              <span className="fp-player-waiting">
                <BellRing size={12} /> Opponent Submitted — Waiting on You
              </span>
            )}
            {timer && (
              <div className={`fp-player-countdown ${expired ? 'expired' : ''}`}>
                <span>
                  <Hourglass size={13} />{' '}
                  {alert.milestone === 'AI_AUTO_SUBMITTED' ? 'AI score dispute window' : 'Submission countdown'}
                </span>
                <b>{expired ? '00:00' : timer}</b>
              </div>
            )}
            {alert.milestone === 'AI_AUTO_SUBMITTED' && (
              <em className="fp-player-hidden-note">Press Dispute AI Score before 00:00 or the match finalizes automatically.</em>
            )}
            {((timer && alert.milestone !== 'AI_AUTO_SUBMITTED') || waitingOnYou) && (
              <em className="fp-player-hidden-note">Submitted numbers stay hidden until both players lock in.</em>
            )}
            <footer>
              <span>{alert.opponent_name ? `vs ${alert.opponent_name}` : 'Match alert'}</span>
              {alert.game_label && <span>{alert.game_label}</span>}
            </footer>
          </article>
        );
      })}
    </div>
  );
}
