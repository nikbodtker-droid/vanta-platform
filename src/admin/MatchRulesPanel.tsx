import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Clock,
  Gavel,
  Percent,
  Plus,
  RotateCcw,
  Save,
  ShieldAlert,
  Timer,
  Trash2,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { MatchRulesSettings, PenaltyFineType, StrikeAction, StrikeTier } from '../types';
import {
  DEFAULT_MATCH_RULES,
  MAX_STRIKE_TIERS,
  STRIKE_ACTION_OPTIONS,
  falseReportWarning,
  ordinal,
  rulesSnapshot,
  suspensionDays,
  tierBannerLabel,
  validateMatchRules,
} from '../lib/penalties';
import { money, relativeTime } from '../lib/format';
import { Panel, ReasonDialog } from './AdminUi';

function cloneRules(source: MatchRulesSettings): MatchRulesSettings {
  return {
    ...source,
    strikeTiers: source.strikeTiers.map((tier) => ({ ...tier })),
  };
}

const SIGNUP_TIER: Omit<StrikeTier, 'id'> = {
  fineType: 'fixed',
  fineValue: 50,
  srDeduction: 75,
  action: 'suspend_7d',
};

/**
 * Owner-only "Match Rules, Timers & Penalty Ladder" editor. Every save is
 * written to staff_audit_logs as `rules.update` with before/after snapshots.
 */
export function MatchRulesPanel() {
  const { db, saveMatchRules } = useApp();
  const [draft, setDraft] = useState<MatchRulesSettings>(() => cloneRules(db.rules));
  const [dialogOpen, setDialogOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(cloneRules(db.rules));
  }, [db.rules]);

  const set = <K extends keyof MatchRulesSettings>(key: K, value: MatchRulesSettings[K]) => {
    setFormError(null);
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const setTier = <K extends keyof StrikeTier>(index: number, key: K, value: StrikeTier[K]) => {
    setFormError(null);
    setDraft((prev) => ({
      ...prev,
      strikeTiers: prev.strikeTiers.map((tier, i) => (i === index ? { ...tier, [key]: value } : tier)),
    }));
  };

  const addTier = () => {
    setFormError(null);
    setDraft((prev) => {
      if (prev.strikeTiers.length >= MAX_STRIKE_TIERS) return prev;
      const nextNumber = prev.strikeTiers.length + 1;
      return {
        ...prev,
        strikeTiers: [
          ...prev.strikeTiers,
          { ...SIGNUP_TIER, id: `strike_${Date.now()}_${nextNumber}` },
        ],
      };
    });
  };

  const removeTier = (index: number) => {
    setFormError(null);
    setDraft((prev) =>
      prev.strikeTiers.length <= 1
        ? prev
        : { ...prev, strikeTiers: prev.strikeTiers.filter((_, i) => i !== index) },
    );
  };

  const discard = () => {
    setDraft(cloneRules(db.rules));
    setFormError(null);
  };

  const loadDefaults = () => {
    setFormError(null);
    setDraft({
      ...DEFAULT_MATCH_RULES,
      strikeTiers: DEFAULT_MATCH_RULES.strikeTiers.map((tier) => ({ ...tier })),
      updatedAt: db.rules.updatedAt,
      updatedBy: db.rules.updatedBy,
    });
  };

  const beforeSnap = useMemo(() => JSON.stringify(rulesSnapshot(db.rules)), [db.rules]);
  const afterSnap = useMemo(() => JSON.stringify(rulesSnapshot(draft)), [draft]);
  const dirty = beforeSnap !== afterSnap;

  const bannerText = useMemo(() => falseReportWarning(draft.strikeTiers), [draft.strikeTiers]);
  const validationError = useMemo(() => validateMatchRules(draft), [draft]);

  const requestSave = () => {
    const error = validateMatchRules(draft);
    if (error) {
      setFormError(error);
      return;
    }
    setDialogOpen(true);
  };

  return (
    <div className="mr-panel">
      <Panel
        eyebrow="OWNER ONLY // MATCH RULES, TIMERS & PENALTY LADDER"
        title="Match Rules, Timers & Penalty Ladder"
        subtitle="No-code control over the H2H Match Expiration Timer (default 2 hours / 120 mins), the Score Auto-Confirm Fallback Timer (default 10 mins, silent-opponent fallback only — mutual confirmation and matching scores settle instantly), zero-wait asynchronous bracket advancement, dispute evidence windows and the false-report strike ladder. The Rules page, Match Room and player warning banners update live from these values."
        actions={
          <span className={`adm-pill status-pill ${dirty ? 'amber' : 'emerald'}`}>
            <span className="status-dot" />
            {dirty ? 'UNSAVED CHANGES' : 'LIVE RULES'}
          </span>
        }
      >
        <div className="mr-section">
          <div className="mr-section-head">
            <h3>
              <Timer size={16} /> Automated Match Timers
            </h3>
            <span>Applied to every new H2H match and score/dispute window.</span>
          </div>
          <div className="mr-grid">
            <label className="mr-field">
              <span>H2H Match Expiration Timer (mins)</span>
              <div className="mr-input-wrap">
                <input
                  className="field-input"
                  type="number"
                  min={5}
                  max={720}
                  step={5}
                  value={draft.matchExpirationMins}
                  onChange={(event) => set('matchExpirationMins', event.target.value === '' ? 0 : Math.round(Number(event.target.value)))}
                  aria-label="H2H Match Expiration Timer (mins)"
                />
                <em>min</em>
              </div>
              <small>Default 120 (2 hours / 02:00:00). Countdown starts the moment a match is accepted and drives the Match Room timer and Rules page copy. If no score is submitted when the countdown reaches 00:00:00, the match expires and both players automatically receive a 100% full refund ($0 fee, no SR penalty). A score submitted before 00:00:00 keeps the match active through normal confirmation.</small>
            </label>

            <label className="mr-field">
              <span>Score Auto-Confirm Fallback Timer (mins)</span>
              <div className="mr-input-wrap">
                <input
                  className="field-input"
                  type="number"
                  min={1}
                  max={60}
                  step={1}
                  value={draft.scoreConfirmMins}
                  onChange={(event) => set('scoreConfirmMins', event.target.value === '' ? 0 : Math.round(Number(event.target.value)))}
                  aria-label="Score Auto-Confirm Fallback Timer (mins)"
                />
                <em>min</em>
              </div>
              <small>Default 10. Silent-opponent fallback only — mutual confirmation or a matching score settles instantly with zero wait (H2H prize releases to Available Cash, bracket winner advances, SR updates and 2% VIP Play Credits credit). If the second player never responds, the score auto-confirms at 00:00. Conflicting scores open the Dispute Evidence Modal.</small>
            </label>

            <label className="mr-field">
              <span>Dispute Evidence Window (mins)</span>
              <div className="mr-input-wrap">
                <input
                  className="field-input"
                  type="number"
                  min={1}
                  max={120}
                  step={1}
                  value={draft.disputeEvidenceMins}
                  onChange={(event) => set('disputeEvidenceMins', event.target.value === '' ? 0 : Math.round(Number(event.target.value)))}
                  aria-label="Dispute Evidence Window (mins)"
                />
                <em>min</em>
              </div>
              <small>Default 10. Time allowed to upload VOD / screenshot evidence after a dispute opens.</small>
            </label>

          </div>
        </div>

        <div className="mr-section">
          <div className="mr-section-head">
            <h3>
              <Timer size={16} /> Score Confirmation &amp; Asynchronous Bracket Advancement
            </h3>
            <span>Global defaults for every paid and free tournament bracket. 100% of tournaments are Win-and-Advance Single-Elimination brackets.</span>
          </div>
          <div className="mr-toggle-row">
            <div>
              <strong>Zero-Wait Bracket Advancement — always on</strong>
              <small>
                Single-Elimination brackets (paid and free) never stall: the moment both players or duos confirm or submit matching scores, the winner advances into the next slot instantly with zero countdown wait. A silent-opponent fallback auto-confirms at 00:00, and the next-round match room unlocks as soon as the next opponent is decided. This rule is fixed and cannot be turned off.
              </small>
            </div>
            <span className="adm-mini-tag" role="status">
              ALWAYS ON
            </span>
          </div>
        </div>

        <div className="mr-section">
          <div className="mr-section-head">
            <h3>
              <Clock size={16} /> Match Expiration &amp; 100% Refund Rule
            </h3>
            <span>Fixed rule applied when neither player submits a score before the H2H Match Expiration Timer ends.</span>
          </div>
          <div className="mr-abandon">
            <div className="mr-abandon-preview">
              <span className="eyebrow">
                EXACT EXPIRATION RULE // {draft.matchExpirationMins} MIN ({draft.matchExpirationMins % 60 === 0 ? draft.matchExpirationMins / 60 : (draft.matchExpirationMins / 60).toFixed(2)} HOURS)
              </span>
              <strong>
                00:00:00 reached with 0 score reports: the match expires automatically and both players receive a 100% full refund of their entry fee back to their original wallet buckets (Play Credits / Available Cash) with $0 platform fee and no SR penalty. Transaction History logs “Match Expired (Unplayed) — 100% Refund”.
              </strong>
              <em style={{ display: 'block', marginTop: 8 }}>
                If a score was submitted before 00:00:00, no refund is issued — the match stays active through normal score confirmation (instant when both players agree, otherwise the silent-opponent fallback auto-confirms).
              </em>
            </div>
          </div>
        </div>

        <div className="mr-section">
          <div className="mr-section-head">
            <h3>
              <Gavel size={16} /> Dynamic Strike Ladder Builder
            </h3>
            <span>
              Active tiers: {draft.strikeTiers.length} of {MAX_STRIKE_TIERS} · false-report fines come from Available Cash first, then Play
              Credits.
            </span>
          </div>

          <div className="mr-tiers">
            {draft.strikeTiers.map((tier, index) => {
              const days = suspensionDays(tier.action);
              const exampleFine =
                tier.fineType === 'fixed'
                  ? money(Number(tier.fineValue) || 0)
                  : `${Math.min(100, Math.max(0, Number(tier.fineValue) || 0))}% of wallet balance`;
              return (
                <article key={tier.id} className={`mr-tier mr-tier-${tier.action}`}>
                  <header className="mr-tier-head">
                    <div className="mr-tier-title">
                      <span className="mr-tier-badge">{ordinal(index + 1)} Strike</span>
                      <strong>{tierBannerLabel(tier)}</strong>
                    </div>
                    <button
                      type="button"
                      className="mr-icon-btn"
                      onClick={() => removeTier(index)}
                      disabled={draft.strikeTiers.length <= 1}
                      aria-label={`Delete Strike ${index + 1}`}
                      title={draft.strikeTiers.length <= 1 ? 'Keep at least one strike tier' : `Delete Strike ${index + 1}`}
                    >
                      <Trash2 size={15} />
                    </button>
                  </header>
                  <div className="mr-tier-fields">
                    <label className="mr-field">
                      <span>Fine Type</span>
                      <select
                        className="field-input"
                        value={tier.fineType}
                        onChange={(event) => setTier(index, 'fineType', event.target.value as PenaltyFineType)}
                        aria-label={`Strike ${index + 1} Fine Type`}
                      >
                        <option value="fixed">Fixed Dollar Amount $</option>
                        <option value="percent">% of Wallet Balance</option>
                      </select>
                    </label>
                    <label className="mr-field">
                      <span>Fine Value</span>
                      <div className="mr-input-wrap">
                        {tier.fineType === 'fixed' && <i>$</i>}
                        <input
                          className="field-input"
                          type="number"
                          min={tier.fineType === 'fixed' ? 0.01 : 0}
                          max={tier.fineType === 'fixed' ? 100000 : 100}
                          step={tier.fineType === 'fixed' ? 1 : 5}
                          value={tier.fineValue}
                          onChange={(event) => {
                            const raw = event.target.value;
                            setTier(index, 'fineValue', raw === '' ? 0 : Number(raw));
                          }}
                          aria-label={`Strike ${index + 1} Fine Value`}
                        />
                        {tier.fineType === 'percent' && <em>%</em>}
                      </div>
                    </label>
                    <label className="mr-field">
                      <span>SR Rating Deduction</span>
                      <div className="mr-input-wrap">
                        <i>-</i>
                        <input
                          className="field-input"
                          type="number"
                          min={0}
                          max={1000}
                          step={5}
                          value={tier.srDeduction}
                          onChange={(event) => {
                            const raw = event.target.value;
                            setTier(index, 'srDeduction', raw === '' ? 0 : Math.round(Math.abs(Number(raw))));
                          }}
                          aria-label={`Strike ${index + 1} SR Rating Deduction`}
                        />
                        <em>SR</em>
                      </div>
                    </label>
                    <label className="mr-field">
                      <span>Account Action / Suspension</span>
                      <select
                        className="field-input"
                        value={tier.action}
                        onChange={(event) => setTier(index, 'action', event.target.value as StrikeAction)}
                        aria-label={`Strike ${index + 1} Account Action / Suspension`}
                      >
                        {STRIKE_ACTION_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <footer className="mr-tier-foot">
                    <span>
                      <Percent size={13} /> Fine: <strong>{exampleFine}</strong> · SR: <strong>-{tier.srDeduction}</strong> ·{' '}
                      {tier.action === 'ban' ? (
                        <strong>Permanent ban + blacklist + 100% remaining balance forfeited</strong>
                      ) : days ? (
                        <strong>{days}-day suspension</strong>
                      ) : (
                        <strong>Warning only</strong>
                      )}
                    </span>
                    {tier.fineType === 'percent' && Number(tier.fineValue) >= 100 && tier.action !== 'ban' && (
                      <em className="mr-warn">
                        <AlertTriangle size={12} /> 100% wallet removal without a ban tier
                      </em>
                    )}
                  </footer>
                </article>
              );
            })}
          </div>

          <div className="mr-tier-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={addTier}
              disabled={draft.strikeTiers.length >= MAX_STRIKE_TIERS}
            >
              <Plus size={15} /> Add Strike Tier
            </button>
            <span className="adm-hint">
              Add tiers to expand to 4+ strikes, or delete tiers to tighten the ladder to 2. Staff dispute tools read the ladder live.
            </span>
          </div>

          <div className="mr-banner-preview">
            <span className="eyebrow">PLAYER WARNING BANNER PREVIEW // H2H &amp; BRACKET SCORE REPORTING</span>
            <div className="mr-warning-banner" role="note">
              <ShieldAlert size={20} />
              <p>{bannerText}</p>
            </div>
          </div>
        </div>

        {(formError || validationError) && (
          <p className="mr-error" role="alert">
            <AlertTriangle size={14} /> {formError ?? validationError}
          </p>
        )}

        <div className="mr-save glass-panel">
          <div>
            <span className="eyebrow">UNSAVED CHANGES // {dirty ? 'YES' : 'NONE'}</span>
            <strong>
              {dirty
                ? 'Saving updates the Rules page copy, match timers, async bracket advancement, player warning banners and staff dispute/penalty tools immediately.'
                : 'Draft matches the live rules.'}
            </strong>
            <em>
              {db.rules.updatedAt
                ? `Last saved ${relativeTime(db.rules.updatedAt)} by ${db.rules.updatedBy}`
                : 'No saved changes yet — using seeded defaults (120 / 10 / 10 min · 100% expiry refund · 10 min bracket auto-confirm fallback · async brackets ON · 3 strike tiers)'}
            </em>
          </div>
          <div className="mr-save-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={discard} disabled={!dirty}>
              <RotateCcw size={14} /> Discard
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={loadDefaults}>
              <RotateCcw size={14} /> Load defaults
            </button>
            <button type="button" className="btn btn-primary" onClick={requestSave}>
              <Save size={15} /> Save Match Rules
            </button>
          </div>
        </div>
      </Panel>

      <ReasonDialog
        open={dialogOpen}
        title="Save Match Rules, Timers & Penalty Ladder"
        description="This applies the H2H Match Expiration Timer, Score Auto-Confirm Fallback Timer, zero-wait asynchronous bracket advancement and strike ladder live to every H2H match, Rules page section, bracket match room, player warning banner and staff dispute tool. The before/after snapshot is written to the audit log as rules.update."
        confirmLabel="Save & apply live"
        onConfirm={(reason) => {
          const result = saveMatchRules(draft, reason);
          return result.ok ? null : result.error ?? 'Could not save the match rules.';
        }}
        onClose={() => setDialogOpen(false)}
      />
    </div>
  );
}
