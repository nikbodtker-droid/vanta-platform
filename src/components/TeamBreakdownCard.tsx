import type { ReactNode } from 'react';
import { Info } from 'lucide-react';

export interface TeamBreakdownRow {
  label: string;
  value: string;
  hint?: string;
  tone?: 'amber' | 'emerald' | 'cyan';
}

interface TeamBreakdownCardProps {
  eyebrow?: string;
  rows: TeamBreakdownRow[];
  /** Full-width dynamic explanation copy for the selected payment option. */
  note?: ReactNode;
  /** Optional content rendered below the note (share slider, prize preview). */
  children?: ReactNode;
  className?: string;
}

/**
 * Full-width, single-column entry breakdown card shared by 2v2 Head-to-Head
 * creation, teammate invites, Team Tournament registration and duo invites.
 * Each row keeps its label + hint and value together; the explanation is one
 * flowing paragraph so text never breaks into narrow vertical columns.
 */
export function TeamBreakdownCard({ eyebrow, rows, note, children, className }: TeamBreakdownCardProps) {
  return (
    <div className={`tm-breakdown${className ? ` ${className}` : ''}`}>
      {eyebrow && <span className="tm-breakdown-eyebrow">{eyebrow}</span>}
      <div className="tm-breakdown-rows">
        {rows.map((row) => (
          <div key={row.label} className={`tm-breakdown-row${row.tone ? ` is-${row.tone}` : ''}`}>
            <div className="tm-breakdown-row-copy">
              <span className="tm-breakdown-row-label">{row.label}</span>
              {row.hint && <em className="tm-breakdown-row-hint">{row.hint}</em>}
            </div>
            <strong className="tm-breakdown-row-value">{row.value}</strong>
          </div>
        ))}
      </div>
      {note && (
        <div className="tm-breakdown-note">
          <Info size={14} aria-hidden="true" />
          <p>{note}</p>
        </div>
      )}
      {children}
    </div>
  );
}
