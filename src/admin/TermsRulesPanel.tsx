import { useEffect, useMemo, useState } from 'react';
import { FileText, Lock, ScrollText, ShieldCheck } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { nextTermsVersion } from '../lib/prePlayOnboarding';
import type { StaffRole } from '../types';

function formatUpdated(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return 'Not published';
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return 'Not published';
  return `${new Date(ms).toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

/**
 * Owner-only Terms of Service / Skill-Gaming Rules editor.
 * Content is never auto-generated: the Owner pastes lawyer-drafted text, sets a
 * new version tag, and publishing writes an immutable Audit Log row.
 */
export function TermsRulesPanel({ role }: { role: StaffRole }) {
  const { db, publishPlatformTerms } = useApp();
  const backend = useBackend();
  const live = backend.ready && backend.signedIn;
  const activeVersion = live
    ? backend.terms?.version ?? '1.0'
    : db.settings.termsVersion ?? '1.0';
  const activeContent = live ? backend.terms?.content ?? '' : db.settings.termsContent ?? '';
  const activeUpdatedAt = live
    ? backend.terms?.updatedAt ?? null
    : db.settings.termsUpdatedAt ?? null;

  const [version, setVersion] = useState('');
  const [content, setContent] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setVersion(nextTermsVersion(activeVersion));
    setContent(activeContent);
    setReason('');
    setError('');
    setNotice('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeVersion, activeUpdatedAt, live]);

  const auditRows = useMemo(
    () => db.auditLogs.filter((entry) => entry.actionType === 'TERMS_PUBLISHED').slice(0, 6),
    [db.auditLogs],
  );

  if (role !== 'owner') {
    return (
      <section className="glass-panel adm-panel">
        <div className="adm-empty">
          <Lock size={20} />
          <strong>Owner access required</strong>
          <span>Only the platform Owner can edit or publish Terms &amp; Skill-Gaming Rules.</span>
        </div>
      </section>
    );
  }

  const handlePublish = async () => {
    if (saving) return;
    setError('');
    setNotice('');
    if (version.trim() === activeVersion) {
      setError(`Version ${activeVersion} is already active. Enter a new version tag to publish updated Terms.`);
      return;
    }
    if (content.trim().length < 1) {
      setError('Paste the lawyer-drafted Terms & Skill-Gaming Rules text before publishing.');
      return;
    }
    if (reason.trim().length < 4) {
      setError('Add a short audit reason (4+ characters).');
      return;
    }
    setSaving(true);
    const result = await publishPlatformTerms({ version: version.trim(), content: content.trim() }, reason.trim());
    setSaving(false);
    if (!result.ok) {
      setError(result.error ?? 'Could not publish Terms & Skill-Gaming Rules.');
      return;
    }
    setNotice(
      `Terms & Skill-Gaming Rules v${version.trim().replace(/^v/i, '')} published. Returning players must review and re-sign before their next deposit, H2H match, or tournament entry.`,
    );
    setReason('');
  };

  return (
    <div className="adm-terms">
      <section className="glass-panel adm-panel">
        <header className="adm-panel-head">
          <div>
            <span className="eyebrow">
              <FileText size={13} /> OWNER-ONLY // TERMS OF SERVICE &amp; SKILL-GAMING RULES
            </span>
            <h2>Terms &amp; Skill-Gaming Rules</h2>
            <p>
              Paste lawyer-drafted text, assign a new version tag, and publish. VANTA does not generate legal copy.
              Publishing writes an immutable Audit Log entry and triggers the returning-player e-sign gate.
            </p>
          </div>
        </header>

        <div className="adm-terms-status">
          <div>
            <span>ACTIVE VERSION</span>
            <strong>v{activeVersion}</strong>
          </div>
          <div>
            <span>LAST PUBLISHED</span>
            <strong>{formatUpdated(activeUpdatedAt)}</strong>
          </div>
          <div>
            <span>CONTENT STATE</span>
            <strong>{activeContent.trim() ? `${activeContent.trim().length.toLocaleString()} characters published` : 'Empty placeholder — awaiting Owner text'}</strong>
          </div>
        </div>

        <div className="adm-terms-editor">
          <label className="field-block">
            <span className="field-label">New Terms version tag</span>
            <input
              className="field-input"
              type="text"
              value={version}
              maxLength={20}
              placeholder="e.g. 1.1 or 2.0"
              onChange={(event) => {
                setVersion(event.target.value);
                setError('');
              }}
            />
            <span className="field-hint">Must be different from the active version (v{activeVersion}).</span>
          </label>

          <label className="field-block">
            <span className="field-label">Terms of Service / Skill-Gaming Rules text</span>
            <textarea
              className="field-input adm-terms-textarea"
              rows={16}
              value={content}
              placeholder="Paste the Owner-approved, lawyer-drafted Terms of Service and Skill-Gaming Rules here. No legal text is generated by VANTA."
              onChange={(event) => {
                setContent(event.target.value);
                setError('');
              }}
            />
            <span className="field-hint">
              This exact text appears in the scrollable Terms box inside the 2-Step Pre-Play Onboarding Gate and the
              returning-player re-sign modal.
            </span>
          </label>

          <label className="field-block">
            <span className="field-label">Audit Log reason (required)</span>
            <input
              className="field-input"
              type="text"
              value={reason}
              maxLength={220}
              placeholder="e.g. Counsel-approved annual Terms update"
              onChange={(event) => {
                setReason(event.target.value);
                setError('');
              }}
            />
          </label>
        </div>

        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div className="adm-terms-notice" role="status">
            <ShieldCheck size={15} /> {notice}
          </div>
        )}

        <div className="adm-terms-actions">
          <button type="button" className="btn btn-primary" onClick={() => void handlePublish()} disabled={saving}>
            <ScrollText size={15} /> {saving ? 'Publishing…' : 'Publish Terms Version'}
          </button>
          <span className="field-hint">
            Publishing is Owner-only and logs TERMS_PUBLISHED to the immutable Audit Log (actor, role, reason,
            before/after state).
          </span>
        </div>
      </section>

      <section className="glass-panel adm-panel">
        <header className="adm-panel-head">
          <div>
            <span className="eyebrow">AUDIT LOG // RECENT TERMS PUBLICATIONS</span>
            <h3>Immutable publication history</h3>
          </div>
        </header>
        {auditRows.length === 0 ? (
          <p className="adm-hint">No Terms publications yet. The initial empty placeholder is awaiting Owner text.</p>
        ) : (
          <ul className="adm-terms-audit">
            {auditRows.map((entry) => (
              <li key={entry.id}>
                <strong>{entry.actionType}</strong>
                <span>{entry.summary}</span>
                <em>
                  {entry.actorName} ({entry.actorRole}) · {new Date(entry.createdAt).toISOString().replace('T', ' ').slice(0, 19)} UTC
                </em>
                <code>Reason: {entry.reason}</code>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
