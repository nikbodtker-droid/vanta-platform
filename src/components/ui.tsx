import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Copy,
  Gamepad2,
  Globe2,
  Monitor,
  Sparkles,
  X,
} from 'lucide-react';
import type { FormResult, PlatformId, TierName } from '../types';
import { PLATFORM_META, TIER_META, getTier } from '../data/games';
import { initials } from '../lib/format';

/* ------------------------------------------------------------------ */
/* Modal                                                               */
/* ------------------------------------------------------------------ */

export function Modal({
  open,
  onClose,
  children,
  size = 'md',
  className = '',
  dismissible = true,
  labelledBy,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  dismissible?: boolean;
  labelledBy?: string;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  // Keep callbacks fresh without re-running the dialog effect on every parent render.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;

  useEffect(() => {
    if (!open) return;
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.style.overflow = 'hidden';

    const getFocusable = (): HTMLElement[] => {
      const card = cardRef.current;
      if (!card) return [];
      return Array.from(
        card.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => {
        if (el.closest('[hidden]')) return false;
        const style = window.getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none' && el.getClientRects().length > 0;
      });
    };

    // Only the top-most dialog should trap focus (modals can stack).
    const isTopMost = (card: HTMLElement): boolean => {
      const cards = document.querySelectorAll<HTMLElement>('.modal-card');
      return cards.length === 0 || cards[cards.length - 1] === card;
    };

    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && dismissibleRef.current) {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const card = cardRef.current;
      if (!card || !isTopMost(card)) return;
      const focusable = getFocusable();
      if (focusable.length === 0) {
        event.preventDefault();
        card.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || active === card || !card.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !card.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    // Safety net: if focus still lands outside the dialog, pull it back inside.
    const handleFocusIn = (event: FocusEvent) => {
      const card = cardRef.current;
      if (!card || !isTopMost(card)) return;
      const target = event.target as Node | null;
      if (target && card.contains(target)) return;
      const focusable = getFocusable();
      (focusable[0] ?? card).focus();
    };

    window.addEventListener('keydown', handleKey);
    document.addEventListener('focusin', handleFocusIn);
    const focusTimer = window.setTimeout(() => cardRef.current?.focus(), 40);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKey);
      document.removeEventListener('focusin', handleFocusIn);
      window.clearTimeout(focusTimer);
      if (previousFocus && document.contains(previousFocus)) previousFocus.focus();
    };
  }, [open]);

  if (!open) return null;

  const handleBackdrop = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && dismissible) onClose();
  };

  return createPortal(
    <div className="modal-overlay" onMouseDown={handleBackdrop}>
      <div
        ref={cardRef}
        className={`modal-card modal-${size} ${className}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function ModalClose({ onClose, label = 'Close' }: { onClose: () => void; label?: string }) {
  return (
    <button type="button" className="modal-x" onClick={onClose} aria-label={label}>
      <X size={18} />
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Player atoms                                                        */
/* ------------------------------------------------------------------ */

export function Avatar({
  name,
  accent = '#ff4655',
  size = 40,
  className = '',
}: {
  name: string;
  accent?: string;
  size?: number;
  className?: string;
}) {
  return (
    <span
      className={`avatar ${className}`}
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        fontSize: Math.max(10, size * 0.33),
        background: `linear-gradient(135deg, ${accent} 0%, ${accent}b8 55%, #18181c 130%)`,
      }}
    >
      {initials(name)}
    </span>
  );
}

export function TierBadge({ tier }: { tier: TierName }) {
  const meta = TIER_META[tier];
  return (
    <span
      className="tier-badge"
      style={{
        color: meta.color,
        background: meta.bg,
        borderColor: meta.border,
      }}
    >
      <span className="tier-gem" style={{ background: meta.color }} />
      {tier}
    </span>
  );
}

export function SrPill({
  sr,
  showTier = true,
  className = '',
}: {
  sr: number;
  showTier?: boolean;
  className?: string;
}) {
  const tier = getTier(sr);
  const meta = TIER_META[tier];
  return (
    <span
      className={`sr-pill ${className}`}
      style={{
        color: meta.color,
        background: meta.bg,
        borderColor: meta.border,
      }}
      title={`${sr} Skill Rating · ${tier} tier`}
    >
      <span className="tier-gem" style={{ background: meta.color }} />
      <span className="sr-num">{sr}</span>
      <span className="sr-unit">SR</span>
      {showTier && (
        <>
          <span className="sr-sep" />
          <span className="sr-tier">{tier}</span>
        </>
      )}
    </span>
  );
}

export function PlatformChip({
  platform,
  showLabel = true,
  className = '',
}: {
  platform: PlatformId;
  showLabel?: boolean;
  className?: string;
}) {
  const meta = PLATFORM_META[platform];
  const Icon = platform === 'PC' ? Monitor : platform === 'Crossplay' ? Globe2 : Gamepad2;
  return (
    <span
      className={`platform-chip ${showLabel ? '' : 'compact'} ${className}`}
      style={{
        color: meta.color,
        background: `${meta.color}14`,
        borderColor: `${meta.color}33`,
      }}
      title={meta.label}
    >
      <Icon size={12} strokeWidth={2.2} />
      {showLabel && <span>{meta.label}</span>}
    </span>
  );
}

export function NewPlayerBadge({ label = 'New Player' }: { label?: string }) {
  return (
    <span className="badge badge-new">
      <Sparkles size={11} />
      {label}
    </span>
  );
}

export function RecentForm({ form }: { form: FormResult[] }) {
  const slots: Array<FormResult | null> = Array.from({ length: 5 }, (_, index) => form[index] ?? null);
  return (
    <span className="recent-form" aria-label="Recent form, last 5 matches">
      {slots.map((result, index) => (
        <span
          key={index}
          className={`form-chip ${result === 'W' ? 'win' : result === 'L' ? 'loss' : 'empty'}`}
          title={result === 'W' ? 'Win' : result === 'L' ? 'Loss' : 'No match played'}
        >
          {result ?? '·'}
        </span>
      ))}
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Copy button                                                         */
/* ------------------------------------------------------------------ */

export function CopyButton({
  value,
  label = 'Copy',
  compact = false,
  className = '',
}: {
  value: string;
  label?: string;
  compact?: boolean;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = value;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
      } catch {
        // Clipboard may be blocked; the label still gives quick feedback.
      }
      document.body.removeChild(textarea);
    }
    setCopied(true);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <button
      type="button"
      className={`copy-btn ${compact ? 'compact' : ''} ${copied ? 'copied' : ''} ${className}`}
      onClick={handleCopy}
      aria-label={`Copy ${value}`}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
      {!compact && <span>{copied ? 'Copied' : label}</span>}
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Progress atoms                                                      */
/* ------------------------------------------------------------------ */

export type Tone = 'cyan' | 'emerald' | 'amber' | 'crimson' | 'violet';

export function ProgressBar({
  value,
  tone = 'cyan',
  height = 8,
  className = '',
  glow = false,
}: {
  value: number;
  tone?: Tone;
  height?: number;
  className?: string;
  glow?: boolean;
}) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div
      className={`progress ${className}`}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
      style={{ height }}
    >
      <span
        className={`progress-fill tone-${tone} ${glow ? 'glow' : ''}`}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

export function StepIndicator({
  steps,
  current,
  className = '',
}: {
  steps: string[];
  current: number;
  className?: string;
}) {
  return (
    <div
      className={`step-indicator ${className}`}
      aria-label={current >= steps.length ? 'All steps complete' : `Step ${current + 1} of ${steps.length}`}
    >
      {steps.map((step, index) => {
        const state = index < current ? 'done' : index === current ? 'active' : 'todo';
        return (
          <div key={step} className={`step-item ${state}`}>
            <div className="step-track">
              <span className="step-fill" />
            </div>
            <div className="step-copy">
              <span className="step-index">{String(index + 1).padStart(2, '0')}</span>
              <span className="step-name">{step}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function Badge({
  children,
  tone = 'neutral',
  className = '',
  style,
}: {
  children: ReactNode;
  tone?: 'neutral' | 'cyan' | 'emerald' | 'amber' | 'crimson' | 'violet';
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span className={`badge badge-${tone} ${className}`} style={style}>
      {children}
    </span>
  );
}
