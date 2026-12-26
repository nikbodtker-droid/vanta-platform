import { useEffect, useState, type ReactNode } from 'react';
import { AlertTriangle, Inbox, ShieldCheck, type LucideIcon } from 'lucide-react';
import { Modal, ModalClose } from '../components/ui';

export type AdmTone = 'cyan' | 'emerald' | 'amber' | 'crimson' | 'violet';

export function Panel({
  eyebrow,
  title,
  subtitle,
  actions,
  children,
  className = '',
  id,
}: {
  eyebrow?: string;
  title?: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section className={`glass-panel adm-panel ${className}`} id={id}>
      {(eyebrow || title || actions) && (
        <header className="adm-panel-head">
          <div>
            {eyebrow && <span className="eyebrow">{eyebrow}</span>}
            {title && <h2>{title}</h2>}
            {subtitle && <p>{subtitle}</p>}
          </div>
          {actions && <div className="adm-panel-actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function StatCard({
  label,
  value,
  sub,
  tone = 'cyan',
  icon: Icon,
}: {
  label: string;
  value: ReactNode;
  sub?: string;
  tone?: AdmTone;
  icon?: LucideIcon;
}) {
  return (
    <div className={`adm-stat adm-stat-${tone}`}>
      <div className="adm-stat-top">
        <span>{label}</span>
        {Icon && (
          <i className="adm-stat-icon">
            <Icon size={16} />
          </i>
        )}
      </div>
      <strong className="adm-stat-value">{value}</strong>
      {sub && <em className="adm-stat-sub">{sub}</em>}
    </div>
  );
}

export function StatusPill({ tone, children }: { tone: AdmTone; children: ReactNode }) {
  return (
    <span className={`status-pill ${tone} adm-pill`}>
      <span className="status-dot" />
      {children}
    </span>
  );
}

export function EmptyState({ icon: Icon = Inbox, title, hint }: { icon?: LucideIcon; title: string; hint?: string }) {
  return (
    <div className="adm-empty">
      <span className="adm-empty-icon">
        <Icon size={22} />
      </span>
      <strong>{title}</strong>
      {hint && <span>{hint}</span>}
    </div>
  );
}

export function ReasonDialog({
  open,
  title,
  description,
  confirmLabel = 'Confirm',
  tone = 'primary',
  requireReason = true,
  placeholder = 'Why are you taking this action? This is written to the immutable audit log.',
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  tone?: 'primary' | 'danger';
  requireReason?: boolean;
  placeholder?: string;
  /** Return an error string to keep the dialog open and show the failure. */
  onConfirm: (reason: string) => string | null | void | Promise<string | null | void>;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setReason('');
      setError('');
      setBusy(false);
    }
  }, [open]);

  const submit = async () => {
    if (busy) return;
    if (requireReason && reason.trim().length < 3) {
      setError('Add a short reason (at least 3 characters). Every staff action is audited.');
      return;
    }
    setBusy(true);
    try {
      const failure = await onConfirm(reason.trim());
      if (failure) {
        setError(failure);
        return;
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Action failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      labelledBy="adm-reason-title"
      className="adm-reason-modal"
    >
      <div className="adm-reason">
        <ModalClose onClose={onClose} />
        <span className={`adm-reason-icon ${tone === 'danger' ? 'danger' : ''}`}>
          <ShieldCheck size={20} />
        </span>
        <span className="eyebrow">AUDITABLE STAFF ACTION</span>
        <h2 id="adm-reason-title">{title}</h2>
        {description && <p className="adm-reason-desc">{description}</p>}
        <label className="adm-field">
          <span>REASON {requireReason ? '*' : '(OPTIONAL)'}</span>
          <textarea
            className="field-input adm-textarea"
            rows={3}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
              setError('');
            }}
            placeholder={placeholder}
            autoFocus
          />
        </label>
        {error && (
          <p className="adm-error" role="alert">
            <AlertTriangle size={14} /> {error}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className={`btn ${tone === 'danger' ? 'btn-adm-danger' : 'btn-primary'}`}
            onClick={() => {
              void submit();
            }}
            disabled={busy}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
