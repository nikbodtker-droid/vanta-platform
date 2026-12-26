import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import {
  ArrowUpRight,
  BadgeCheck,
  Banknote,
  CalendarClock,
  Check,
  Copy,
  Hash,
  Loader2,
  MessageCircle,
  Share2,
  ShieldCheck,
  Swords,
  Trophy,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { fetchPublicWinReceipt } from '../lib/backend';
import { money } from '../lib/format';
import {
  buildDemoWinReceipt,
  demoWinReceiptEligibility,
  receiptConfidenceLabel,
  receiptFinalScore,
  receiptShareText,
  receiptShareUrl,
  receiptXShareText,
  type WinReceipt,
} from '../lib/winReceipts';

export function receiptTimestampLabel(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  try {
    return new Date(ms).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy textarea copy.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

/** High-contrast VANTA Victory Card: public-safe fields only. */
export function VictoryReceiptCard({ receipt }: { receipt: WinReceipt }) {
  const score = receiptFinalScore(receipt);
  return (
    <article className="wr-card" aria-label="VANTA Victory Card">
      <div className="wr-card-glow" aria-hidden="true" />
      <header className="wr-card-head">
        <span className="wr-type-pill">
          {receipt.matchType === 'TOURNAMENT' ? <Trophy size={12} /> : <Swords size={12} />}
          OFFICIAL WIN RECEIPT · {receipt.matchType === 'TOURNAMENT' ? 'TOURNAMENT' : 'H2H'}
        </span>
        <span className="wr-verified-badge">
          <ShieldCheck size={14} />
          VERIFIED BY VANTA AI WATCHER
        </span>
      </header>

      <div className="wr-confidence">
        <BadgeCheck size={16} />
        <strong>{receiptConfidenceLabel(receipt.aiConfidence)}</strong>
        <span>AI optical review complete · final settled</span>
      </div>

      <div className="wr-winner-block">
        <span className="wr-kicker">WINNER</span>
        <h2>{receipt.winnerGamertag}</h2>
        <p>{receipt.gameTitle}{receipt.formatLabel ? ` · ${receipt.formatLabel}` : ''}</p>
      </div>

      <div className="wr-stats">
        <div className="wr-stat wr-stat-score">
          <span>{receipt.scoreLabel ? receipt.scoreLabel.toUpperCase() : 'FINAL SCORE'}</span>
          <strong>{score}</strong>
        </div>
        <div className="wr-stat wr-stat-payout">
          <span>NET PAYOUT WON</span>
          <strong className="wr-payout">{money(receipt.netPayout)}</strong>
        </div>
      </div>

      <dl className="wr-details">
        <div>
          <dt>
            <Hash size={12} /> MATCH ID
          </dt>
          <dd className="mono">{receipt.matchId}</dd>
        </div>
        <div>
          <dt>
            <CalendarClock size={12} /> SETTLED
          </dt>
          <dd>{receiptTimestampLabel(receipt.settledAt)}</dd>
        </div>
        <div>
          <dt>
            <Banknote size={12} /> PAYOUT
          </dt>
          <dd>{money(receipt.netPayout)} · net after platform fee</dd>
        </div>
      </dl>

      {receipt.creatorCode ? (
        <div className="wr-creator-cta">
          <span className="wr-creator-kicker">CREATOR AFFILIATE</span>
          <Link to={`/refer?c=${encodeURIComponent(receipt.creatorCode)}`} className="wr-creator-link">
            Join VANTA with Code: <strong>{receipt.creatorCode}</strong> <ArrowUpRight size={15} />
          </Link>
        </div>
      ) : null}

      <footer className="wr-card-foot">
        <span>VANTA AI Watcher verified</span>
        <span>No personal or payment details shown · vanta.gg</span>
      </footer>
    </article>
  );
}

/** One-click copy link + Share to X / Discord copy-text buttons. */
export function WinReceiptActions({
  receipt,
  onClose,
  publicView = false,
  demo = false,
  toast,
}: {
  receipt: WinReceipt;
  onClose?: () => void;
  publicView?: boolean;
  /** Demo receipts use an explicit ?demo=1 marker on share links. */
  demo?: boolean;
  toast?: (message: string, tone?: 'success' | 'error' | 'info' | 'warn') => void;
}) {
  const [copied, setCopied] = useState<'link' | 'x' | 'discord' | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const flash = useCallback((kind: 'link' | 'x' | 'discord') => {
    setCopied(kind);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(null), 2200);
  }, []);

  const shareUrl = receiptShareUrl(receipt.receiptKey, undefined, demo);
  const shareText = receiptShareText(receipt, undefined, demo);

  const handleCopyLink = useCallback(async () => {
    const ok = await copyText(shareUrl);
    if (ok) {
      flash('link');
      toast?.('Share link copied to clipboard.', 'success');
    } else {
      toast?.('Could not copy automatically. Copy the link from the address bar.', 'error');
    }
  }, [flash, shareUrl, toast]);

  const handleShareX = useCallback(async () => {
    await copyText(shareText);
    flash('x');
    const intent = `https://twitter.com/intent/tweet?text=${encodeURIComponent(receiptXShareText(receipt))}&url=${encodeURIComponent(shareUrl)}`;
    window.open(intent, '_blank', 'noopener,noreferrer');
    toast?.('Share text copied and X opened in a new tab.', 'info');
  }, [flash, receipt, shareText, shareUrl, toast]);

  const handleShareDiscord = useCallback(async () => {
    const ok = await copyText(shareText);
    if (ok) {
      flash('discord');
      toast?.('Share text copied — paste it into Discord (link included).', 'success');
    } else {
      toast?.('Could not copy the Discord text automatically.', 'error');
    }
  }, [flash, shareText, toast]);

  return (
    <div className="wr-actions">
      <button type="button" className="btn btn-primary wr-action-btn" onClick={() => void handleCopyLink()}>
        {copied === 'link' ? <Check size={15} /> : <Copy size={15} />}
        {copied === 'link' ? 'Link Copied' : 'Copy Share Link'}
      </button>
      <button type="button" className="btn btn-ghost wr-action-btn" onClick={() => void handleShareX()}>
        {copied === 'x' ? <Check size={15} /> : <Share2 size={15} />}
        {copied === 'x' ? 'Opening X…' : 'Share to X'}
      </button>
      <button type="button" className="btn btn-ghost wr-action-btn" onClick={() => void handleShareDiscord()}>
        {copied === 'discord' ? <Check size={15} /> : <MessageCircle size={15} />}
        {copied === 'discord' ? 'Copied for Discord' : 'Discord Copy Text'}
      </button>
      {!publicView && (
        <Link
          to={`/receipt/${encodeURIComponent(receipt.receiptKey)}${demo ? '?demo=1' : ''}`}
          className="btn btn-ghost wr-action-btn"
        >
          Public Page <ArrowUpRight size={14} />
        </Link>
      )}
      {onClose && (
        <button type="button" className="btn btn-ghost wr-action-btn wr-close-btn" onClick={onClose}>
          <X size={15} /> Close
        </button>
      )}
    </div>
  );
}

export function WinReceiptModal({
  receipt,
  notice,
  loading,
  onClose,
  demo = false,
  toast,
}: {
  receipt: WinReceipt | null;
  notice: string | null;
  loading: boolean;
  onClose: () => void;
  demo?: boolean;
  toast?: (message: string, tone?: 'success' | 'error' | 'info' | 'warn') => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div className="wr-overlay" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="wr-modal" role="dialog" aria-modal="true" aria-label="VANTA Win Receipt">
        <button type="button" className="wr-modal-x" onClick={onClose} aria-label="Close Win Receipt">
          <X size={18} />
        </button>
        {loading ? (
          <div className="wr-state">
            <Loader2 size={26} className="spin" />
            <strong>Loading verified receipt…</strong>
            <p>Checking final settlement, the 10-minute grace window and open disputes.</p>
          </div>
        ) : receipt ? (
          <>
            <VictoryReceiptCard receipt={receipt} />
            <WinReceiptActions receipt={receipt} onClose={onClose} demo={demo} toast={toast} />
          </>
        ) : (
          <div className="wr-state wr-state-unavailable">
            <ShieldCheck size={26} />
            <strong>Win Receipt unavailable</strong>
            <p>{notice ?? 'This receipt is not available yet or is no longer valid.'}</p>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
              Close
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

/**
 * "Share Win Receipt" action.
 * - Demo H2H: matchId; the button appears only after final settled status + closed 10-minute grace window.
 * - Live: liveKey (already eligible in live history); liveGraceUntil shows a disabled countdown during grace.
 * A match that is not a final cash win, or that was overturned, renders nothing.
 */
export function WinReceiptButton({
  matchId,
  liveKey,
  liveGraceUntil,
  compact = false,
  className = '',
}: {
  matchId?: string;
  liveKey?: string | null;
  liveGraceUntil?: number | null;
  compact?: boolean;
  className?: string;
}) {
  const app = useApp();
  const [open, setOpen] = useState(false);
  const [receipt, setReceipt] = useState<WinReceipt | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const liveMode = Boolean(liveKey) || Boolean(liveGraceUntil);
  const demoEligibility = useMemo(
    () => (!liveMode && matchId ? demoWinReceiptEligibility(app.db, matchId, now) : null),
    [app.db, liveMode, matchId, now],
  );

  const inGraceUntil =
    liveGraceUntil && liveGraceUntil > now
      ? liveGraceUntil
      : demoEligibility?.state === 'grace'
        ? demoEligibility.eligibleAt
        : null;

  useEffect(() => {
    if (inGraceUntil === null) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, [inGraceUntil]);

  if (!liveMode) {
    if (!demoEligibility) return null;
    if (demoEligibility.state === 'unavailable' || demoEligibility.state === 'not_found') return null;
  }

  // Live mode unlocks at the grace deadline; the server RPC re-checks settlement, grace and disputes.
  const enabled = liveMode
    ? Boolean(liveKey) && (!liveGraceUntil || now >= liveGraceUntil)
    : demoEligibility?.state === 'eligible';
  const minutesLeft = inGraceUntil ? Math.max(1, Math.ceil((inGraceUntil - now) / 60000)) : 0;
  const graceLabel = inGraceUntil
    ? `Receipt unlocks in ${minutesLeft}m`
    : liveGraceUntil
      ? 'Receipt unlocks after grace'
      : 'Share Win Receipt';

  const handleOpen = async () => {
    if (!enabled) return;
    setNotice(null);
    setReceipt(null);
    setOpen(true);
    if (liveKey) {
      setLoading(true);
      try {
        const liveReceipt = await fetchPublicWinReceipt(liveKey);
        if (liveReceipt) setReceipt(liveReceipt);
        else
          setNotice(
            'This receipt is not available. It unlocks only after final SETTLED status and the 10-minute AI Auto-Settled Grace Window, with no open disputes. Overturned matches are invalidated.',
          );
      } catch {
        setNotice('Could not load this receipt right now. Try again in a moment.');
      } finally {
        setLoading(false);
      }
      return;
    }
    if (matchId) {
      const next = buildDemoWinReceipt(app.db, matchId, Date.now());
      if (next) setReceipt(next);
      else setNotice('This receipt is not available yet or is no longer valid.');
    }
  };

  const label = enabled ? 'Share Win Receipt' : graceLabel;

  return (
    <>
      <button
        type="button"
        className={`btn ${compact ? 'btn-ghost btn-sm' : 'btn-primary'} wr-launch-btn ${className}`}
        onClick={() => void handleOpen()}
        disabled={!enabled}
        title={
          enabled
            ? 'Open your public Verified by VANTA AI Win Receipt'
            : `Available after the 10-minute AI Auto-Settled Grace Window closes${minutesLeft ? ` (about ${minutesLeft} min left)` : ''}`
        }
      >
        {compact ? <BadgeCheck size={15} /> : <ShieldCheck size={16} />}
        {label}
      </button>
      {open && (
        <WinReceiptModal
          receipt={receipt}
          notice={notice}
          loading={loading}
          demo={!liveMode}
          onClose={() => setOpen(false)}
          toast={app.toast}
        />
      )}
    </>
  );
}
