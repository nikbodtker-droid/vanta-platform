import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Banknote,
  CheckCircle2,
  Crown,
  Gift,
  Headset,
  Plus,
  RotateCcw,
  Save,
  Shield,
  Sparkles,
  Star,
  Trash2,
  Zap,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { MonetizationSettings, PayoutBucket, VipPerk } from '../types';
import {
  DEFAULT_MONETIZATION_SETTINGS,
  DEFAULT_VIP_PERKS,
  effectiveWithdrawalFee,
  h2hVipCashback,
  monetizationSnapshot,
  netH2hPlatformFeePct,
  tournamentVipCashback,
  validateMonetization,
} from '../lib/monetization';
import { money, relativeTime, uid } from '../lib/format';
import { pctLabel } from '../lib/fees';
import { Panel, ReasonDialog } from './AdminUi';

const PERK_ICONS: Record<string, typeof Crown> = {
  crown: Crown,
  banknote: Banknote,
  shield: Shield,
  headset: Headset,
  sparkles: Sparkles,
  zap: Zap,
  gift: Gift,
  star: Star,
};

const PERK_ICON_OPTIONS: Array<{ id: string; label: string }> = [
  { id: 'crown', label: 'Crown' },
  { id: 'banknote', label: 'Cash' },
  { id: 'shield', label: 'Shield' },
  { id: 'headset', label: 'Support' },
  { id: 'sparkles', label: 'Sparkles' },
  { id: 'zap', label: 'Boost' },
  { id: 'gift', label: 'Gift' },
  { id: 'star', label: 'Star' },
];

function cloneMonetization(source: MonetizationSettings): MonetizationSettings {
  return {
    ...source,
    perks: source.perks.map((perk) => ({ ...perk })),
  };
}

function BucketChoice({
  value,
  onChange,
  playLabel,
  cashLabel,
  name,
}: {
  value: PayoutBucket;
  onChange: (bucket: PayoutBucket) => void;
  playLabel: string;
  cashLabel: string;
  name: string;
}) {
  return (
    <div className="mono-segment" role="radiogroup" aria-label={name}>
      <button
        type="button"
        role="radio"
        aria-checked={value === 'play_credits'}
        className={`mono-segment-btn ${value === 'play_credits' ? 'active' : ''}`}
        onClick={() => onChange('play_credits')}
      >
        <span className="mono-segment-dot" aria-hidden="true" />
        <span>
          <strong>{playLabel}</strong>
          <em>Non-withdrawable · spent first on entries</em>
        </span>
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={value === 'available_cash'}
        className={`mono-segment-btn ${value === 'available_cash' ? 'active' : ''}`}
        onClick={() => onChange('available_cash')}
      >
        <span className="mono-segment-dot" aria-hidden="true" />
        <span>
          <strong>{cashLabel}</strong>
          <em>Withdrawable via PayPal / Venmo</em>
        </span>
      </button>
    </div>
  );
}

/**
 * Owner-only "Monetization, VIP & Affiliate Settings" panel.
 * Every save requires an audit reason and writes before/after snapshots to
 * staff_audit_logs (mock: db.auditLogs, backend: audit-log RPC).
 */
export function MonetizationPanel() {
  const { db, saveMonetizationSettings } = useApp();
  const [draft, setDraft] = useState<MonetizationSettings>(() => cloneMonetization(db.monetization));
  const [dialogOpen, setDialogOpen] = useState(false);

  const set = <K extends keyof MonetizationSettings>(key: K, value: MonetizationSettings[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value }));

  const setPerk = (id: string, patch: Partial<VipPerk>) =>
    setDraft((prev) => ({
      ...prev,
      perks: prev.perks.map((perk) => (perk.id === id ? { ...perk, ...patch } : perk)),
    }));

  const addPerk = () =>
    setDraft((prev) => ({
      ...prev,
      perks: [
        ...prev.perks,
        {
          id: `perk_${uid('p').slice(2, 8)}`,
          icon: 'star',
          label: '',
          detail: '',
          enabled: true,
        },
      ],
    }));

  const removePerk = (id: string) =>
    setDraft((prev) => ({ ...prev, perks: prev.perks.filter((perk) => perk.id !== id) }));

  const resetPerks = () =>
    setDraft((prev) => ({ ...prev, perks: DEFAULT_VIP_PERKS.map((perk) => ({ ...perk })) }));

  const beforeSnap = useMemo(() => JSON.stringify(monetizationSnapshot(db.monetization)), [db.monetization]);
  const afterSnap = useMemo(() => JSON.stringify(monetizationSnapshot(draft)), [draft]);
  const dirty = beforeSnap !== afterSnap;
  const validationError = validateMonetization(draft, db.settings);

  const sampleEntry = 25;
  const cashbackH2h = h2hVipCashback(sampleEntry, db.settings, draft);
  const cashbackTour = tournamentVipCashback(sampleEntry, db.settings, draft);
  const netFee = netH2hPlatformFeePct(db.settings, draft);
  const usedThisMonth = db.wallet.withdrawalsThisMonth;
  const vipFeeNow = effectiveWithdrawalFee(1, true, db.settings, draft);
  const standardFeeNow = effectiveWithdrawalFee(1, false, db.settings, draft);

  const reset = () => setDraft(cloneMonetization(db.monetization));
  const resetDefaults = () =>
    setDraft((prev) => ({
      ...DEFAULT_MONETIZATION_SETTINGS,
      perks: DEFAULT_VIP_PERKS.map((perk) => ({ ...perk })),
      updatedAt: prev.updatedAt,
      updatedBy: prev.updatedBy,
    }));

  const activePerkCount = draft.perks.filter((perk) => perk.enabled && perk.label.trim()).length;

  return (
    <div className="mono-panel">
      <Panel
        eyebrow="MONETIZATION, VIP & AFFILIATE SETTINGS"
        title="Subscription & perks configurator"
        subtitle="Owner-only controls for the VIP subscription, play-through cashback, withdrawal perks and the two-tier affiliate program. Changes apply live to player modals, wallet math and reward buckets, and every save is written to staff_audit_logs with before/after values."
        actions={
          <span className={`mono-status ${draft.vipActive ? 'live' : 'paused'}`}>
            <span className="live-dot" /> {draft.vipActive ? 'VIP PROGRAM ACTIVE' : 'VIP PROGRAM PAUSED'}
          </span>
        }
      >
        <div className="mono-live-grid">
          <div className="mono-live-card">
            <span>VIP PRICE</span>
            <strong>{money(draft.priceMonthly)}<em>/month</em></strong>
            <em>{draft.tierName.trim() || 'Unnamed tier'} · {draft.vipActive ? 'available to players' : 'subscriptions paused'}</em>
          </div>
          <div className="mono-live-card">
            <span>VIP CASHBACK</span>
            <strong>{pctLabel(draft.cashbackPct)}</strong>
            <em>
              {draft.cashbackPct > 0
                ? `${pctLabel(netFee)} net H2H fee after cashback · credited to ${draft.cashbackBucket === 'play_credits' ? 'Play Credits' : 'Available Cash'}`
                : 'Cashback disabled — platform keeps the full fee'}
            </em>
          </div>
          <div className="mono-live-card">
            <span>SAMPLE CASHBACK</span>
            <strong>{money(cashbackH2h)} <em className="mono-inline">H2H</em></strong>
            <em>
              {money(sampleEntry)} H2H entry → {money(cashbackH2h)} · {money(sampleEntry)} tournament → {money(cashbackTour)}
            </em>
          </div>
          <div className="mono-live-card">
            <span>AFFILIATE</span>
            <strong>{pctLabel(draft.affiliateCommissionPct)}</strong>
            <em>
              Unlock at {draft.affiliateUnlockH2h} paid H2H or {draft.affiliateUnlockTournaments} paid tournament
              {draft.affiliateUnlockTournaments === 1 ? '' : 's'}
            </em>
          </div>
        </div>
      </Panel>

      <div className="mono-grid">
        {/* ---------------- Subscription price & billing ---------------- */}
        <Panel
          eyebrow="SUBSCRIPTION PRICE & BILLING"
          title="VIP plan"
          subtitle="Shown on the player-facing VIP Membership modal, profile badge and subscription receipts."
        >
          <div className="mono-form-grid">
            <label className="adm-field mono-field-wide">
              <span>TIER NAME</span>
              <input
                className="field-input"
                type="text"
                maxLength={28}
                value={draft.tierName}
                onChange={(event) => set('tierName', event.target.value)}
                placeholder="VIP Pass"
              />
              <em className="adm-hint">Example: VIP Pass, Vanta Elite, Pro Circuit Pass.</em>
            </label>
            <label className="adm-field">
              <span>MONTHLY PRICE (USD)</span>
              <div className="mono-input-affix">
                <i>$</i>
                <input
                  className="field-input"
                  type="number"
                  min={0.99}
                  max={199.99}
                  step={0.5}
                  value={draft.priceMonthly}
                  onChange={(event) => set('priceMonthly', Number(event.target.value))}
                />
                <em>/month</em>
              </div>
              <em className="adm-hint">Default $19.99. Charged from Available Cash only.</em>
            </label>
          </div>

          <div className={`mono-toggle-row ${draft.vipActive ? 'on' : 'off'}`}>
            <div>
              <strong>VIP subscriptions {draft.vipActive ? 'active' : 'paused'}</strong>
              <span>
                {draft.vipActive
                  ? 'Players can subscribe and see the upgrade call-to-action across the HUD, wallet and profile.'
                  : 'New subscriptions are blocked and the upgrade button shows a paused notice. Existing VIP members keep their perks until cancelled.'}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={draft.vipActive}
              aria-label="VIP program active or paused"
              className={`mono-switch ${draft.vipActive ? 'on' : ''}`}
              onClick={() => set('vipActive', !draft.vipActive)}
            >
              <span />
            </button>
          </div>
        </Panel>

        {/* ---------------- Withdrawal perks ---------------- */}
        <Panel
          eyebrow="WITHDRAWAL PERKS"
          title="Free standard withdrawals"
          subtitle="Standard users keep the platform default. VIPs receive the allowance configured here."
        >
          <div className="mono-toggle-row subtle">
            <div>
              <strong>Unlimited free standard withdrawals for VIPs</strong>
              <span>
                Standard users: {db.settings.freeMonthlyWithdrawals} free withdrawal
                {db.settings.freeMonthlyWithdrawals === 1 ? '' : 's'} per month, then{' '}
                {money(db.settings.extraWithdrawalFee)} each (current fee: {money(standardFeeNow)}). VIPs with unlimited:{' '}
                {money(vipFeeNow)} fee, always.
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={draft.vipFreeWithdrawalsUnlimited}
              aria-label="Unlimited free withdrawals for VIPs"
              className={`mono-switch ${draft.vipFreeWithdrawalsUnlimited ? 'on' : ''}`}
              onClick={() => set('vipFreeWithdrawalsUnlimited', !draft.vipFreeWithdrawalsUnlimited)}
            >
              <span />
            </button>
          </div>
          <label className="adm-field mono-field-narrow">
            <span>VIP FREE STANDARD WITHDRAWALS PER MONTH</span>
            <input
              className="field-input"
              type="number"
              min={0}
              max={100}
              step={1}
              disabled={draft.vipFreeWithdrawalsUnlimited}
              value={draft.vipFreeWithdrawals}
              onChange={(event) => set('vipFreeWithdrawals', Number(event.target.value))}
            />
            <em className="adm-hint">
              {draft.vipFreeWithdrawalsUnlimited
                ? 'Unlimited is on — VIPs pay $0.00 withdrawal fees.'
                : `VIPs get ${draft.vipFreeWithdrawals} free withdrawal${draft.vipFreeWithdrawals === 1 ? '' : 's'} per month, then ${money(db.settings.extraWithdrawalFee)} each.`}
            </em>
          </label>
          <p className="adm-hint">
            <AlertTriangle size={13} /> Play Credits are never withdrawable, regardless of VIP status. Only Available
            Cash can be paid out to the player's linked payout bank account.
          </p>
        </Panel>
      </div>

      {/* ---------------- Cashback ---------------- */}
      <Panel
        eyebrow="VIP PLAY-THROUGH CASHBACK"
        title="Cashback rate & reward bucket"
        subtitle="Funded from the platform's cut on each paid entry. Standard users always earn 0% cashback."
      >
        <div className="mono-form-grid">
          <label className="adm-field">
            <span>VIP CASHBACK %</span>
            <div className="mono-input-affix">
              <input
                className="field-input"
                type="number"
                min={0}
                max={50}
                step={0.1}
                value={draft.cashbackPct}
                onChange={(event) => set('cashbackPct', Number(event.target.value))}
              />
              <em>%</em>
            </div>
            <em className="adm-hint">
              Default 2.0% of each VIP player&apos;s own entry fee. Taken out of the {pctLabel(db.settings.h2hFeePct)} H2H
              platform cut — capped at that cut per entry, leaving {pctLabel(netFee)} net. The prize pool is not used as the base.
            </em>
          </label>
          <div className="adm-field mono-field-wide">
            <span>CASHBACK REWARD BUCKET</span>
            <BucketChoice
              name="Cashback reward bucket"
              value={draft.cashbackBucket}
              onChange={(bucket) => set('cashbackBucket', bucket)}
              playLabel="Play Credits — Used First, Non-Withdrawable"
              cashLabel="Available Cash — Withdrawable"
            />
            <em className="adm-hint">
              {draft.cashbackBucket === 'play_credits'
                ? 'Recommended: cashback lands in Play Credits and is automatically spent before Available Cash on the next entry. Prizes still convert to Available Cash.'
                : 'Cashback lands directly in withdrawable Available Cash.'}
            </em>
          </div>
        </div>
        <div className="mono-formula">
          <CheckCircle2 size={15} />
          <span>
            <strong>How the math works:</strong> paid H2H cashback = {pctLabel(draft.cashbackPct)} × player entry fee
            (capped at the {pctLabel(db.settings.h2hFeePct)} H2H cut on that entry, so each VIP player earns 2% of their
            own entry fee and the platform retains {pctLabel(netFee)} net). Example: a {money(sampleEntry)} entry earns{' '}
            {money(cashbackH2h)} for the VIP player. Paid tournament cashback = {pctLabel(draft.cashbackPct)} × entry fee
            (capped at the {pctLabel(db.settings.tournamentFeePct)} tournament cut). Free tournaments and free entries never
            earn cashback. Applies on completed paid H2H matches (win or loss) and at paid tournament registration.
          </span>
        </div>
      </Panel>

      {/* ---------------- Affiliate rules ---------------- */}
      <Panel
        eyebrow="AFFILIATE PROGRAM RULES"
        title="Unlock gate, commission & reward buckets"
        subtitle="Commissions come out of the platform's cut and are calculated automatically once a referred friend finishes a paid H2H match or paid tournament and the score is in."
      >
        <div className="mono-form-grid three">
          <label className="adm-field">
            <span>REQUIRED PAID H2H MATCHES TO UNLOCK</span>
            <input
              className="field-input"
              type="number"
              min={1}
              max={100}
              step={1}
              value={draft.affiliateUnlockH2h}
              onChange={(event) => set('affiliateUnlockH2h', Number(event.target.value))}
            />
            <em className="adm-hint">Default 10. Completed paid H2H matches only. Active VIP Pass members skip this wait.</em>
          </label>
          <label className="adm-field">
            <span>REQUIRED PAID TOURNAMENTS TO UNLOCK</span>
            <input
              className="field-input"
              type="number"
              min={1}
              max={50}
              step={1}
              value={draft.affiliateUnlockTournaments}
              onChange={(event) => set('affiliateUnlockTournaments', Number(event.target.value))}
            />
            <em className="adm-hint">Default 1. Free-entry tournaments never count. Active VIP Pass members skip this wait.</em>
          </label>
          <label className="adm-field">
            <span>AFFILIATE COMMISSION %</span>
            <div className="mono-input-affix">
              <input
                className="field-input"
                type="number"
                min={0}
                max={10}
                step={0.1}
                value={draft.affiliateCommissionPct}
                onChange={(event) => set('affiliateCommissionPct', Number(event.target.value))}
              />
              <em>%</em>
            </div>
            <em className="adm-hint">
              Default 2.0% of the referred prize pool (H2H) or entry fee (tournament), paid from the platform cut.
            </em>
          </label>
        </div>

        <div className="mono-form-grid">
          <div className="adm-field mono-field-wide">
            <span>STANDARD USER AFFILIATE BUCKET</span>
            <BucketChoice
              name="Standard affiliate reward bucket"
              value={draft.standardAffiliateBucket}
              onChange={(bucket) => set('standardAffiliateBucket', bucket)}
              playLabel="Play Credits — Used First"
              cashLabel="Available Cash"
            />
            <em className="adm-hint">
              Where unlocked Standard (free) referrers receive commissions. VIP referrers use their own bucket below.
            </em>
          </div>
          <div className="adm-field mono-field-wide">
            <span>AFFILIATE COMMISSION REWARD BUCKET FOR VIPS</span>
            <BucketChoice
              name="VIP affiliate reward bucket"
              value={draft.vipAffiliateBucket}
              onChange={(bucket) => set('vipAffiliateBucket', bucket)}
              playLabel="Play Credits"
              cashLabel="Available Cash — Withdrawable"
            />
            <em className="adm-hint">
              Default: Available Cash so VIP referrers can withdraw commissions to their linked payout bank account immediately.
            </em>
          </div>
        </div>
        <div className="mono-formula">
          <Shield size={15} />
          <span>
            <strong>Anti-abuse rules:</strong> same-IP and self-referrals never pay commission; free-entry tournaments
            never pay commission; commissions are calculated automatically only after a referred friend finishes a
            paid H2H match ({pctLabel(draft.affiliateCommissionPct)} of the prize pool, when the score is confirmed) or a paid
            tournament ({pctLabel(draft.affiliateCommissionPct)} of the entry fee, when the event completes). Active
            VIP Pass members skip both unlock milestones and get affiliate access immediately when they subscribe.
          </span>
        </div>
      </Panel>

      {/* ---------------- Perks builder ---------------- */}
      <Panel
        eyebrow="VIP PERKS BUILDER"
        title="Player-facing perk list"
        subtitle="Toggle, edit, reorder by adding/removing or delete perks shown on the VIP Membership modal and profile. Core cashback, withdrawal and badge perks are computed from the controls above."
        actions={
          <span className="adm-hint">
            {activePerkCount} active of {draft.perks.length} perk{draft.perks.length === 1 ? '' : 's'}
          </span>
        }
      >
        <div className="mono-perks">
          {draft.perks.map((perk, index) => {
            const Icon = PERK_ICONS[perk.icon] ?? Star;
            return (
              <div key={perk.id} className={`mono-perk-row ${perk.enabled ? '' : 'disabled'}`}>
                <div className="mono-perk-top">
                  <label className="mono-check">
                    <input
                      type="checkbox"
                      checked={perk.enabled}
                      onChange={(event) => setPerk(perk.id, { enabled: event.target.checked })}
                    />
                    <span className="mono-check-box">
                      <CheckCircle2 size={13} />
                    </span>
                    <span>Show on VIP modal</span>
                  </label>
                  <span className="mono-perk-index">PERK {String(index + 1).padStart(2, '0')}</span>
                </div>
                <div className="mono-perk-fields">
                  <span className="mono-perk-icon" aria-hidden="true">
                    <Icon size={17} />
                  </span>
                  <label className="adm-field mono-perk-icon-select">
                    <span>ICON</span>
                    <select
                      className="field-input"
                      value={perk.icon}
                      onChange={(event) => setPerk(perk.id, { icon: event.target.value })}
                      aria-label={`Icon for perk ${index + 1}`}
                    >
                      {PERK_ICON_OPTIONS.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="adm-field mono-perk-label">
                    <span>PERK LABEL</span>
                    <input
                      className="field-input"
                      type="text"
                      maxLength={60}
                      value={perk.label}
                      placeholder="e.g. Priority Dispute Review"
                      onChange={(event) => setPerk(perk.id, { label: event.target.value })}
                    />
                  </label>
                  <label className="adm-field mono-perk-detail">
                    <span>PLAYER-FACING DESCRIPTION</span>
                    <input
                      className="field-input"
                      type="text"
                      maxLength={160}
                      value={perk.detail}
                      placeholder="Short sentence shown under the perk label"
                      onChange={(event) => setPerk(perk.id, { detail: event.target.value })}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm mono-perk-delete"
                    onClick={() => removePerk(perk.id)}
                    aria-label={`Delete perk ${perk.label || index + 1}`}
                  >
                    <Trash2 size={14} /> Delete
                  </button>
                </div>
              </div>
            );
          })}
          {draft.perks.length === 0 && (
            <div className="mono-perks-empty">
              <Gift size={18} /> No custom perks yet. Add a perk to show it on the VIP Membership modal.
            </div>
          )}
        </div>
        <div className="mono-perks-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={addPerk} disabled={draft.perks.length >= 12}>
            <Plus size={15} /> Add Perk
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={resetPerks}>
            <RotateCcw size={14} /> Reset default perks
          </button>
        </div>
      </Panel>

      {/* ---------------- Save bar ---------------- */}
      <div className="glass-panel adm-fee-save mono-save">
        <div>
          <span className="eyebrow">UNSAVED CHANGES // {dirty ? 'YES' : 'NONE'}</span>
          <strong>
            {validationError
              ? validationError
              : dirty
                ? `${draft.tierName.trim() || 'VIP tier'} · ${money(draft.priceMonthly)}/mo · ${pctLabel(draft.cashbackPct)} cashback → ${draft.cashbackBucket === 'play_credits' ? 'Play Credits' : 'Available Cash'} · ${pctLabel(draft.affiliateCommissionPct)} affiliate commission · unlocks at ${draft.affiliateUnlockH2h} paid H2H or ${draft.affiliateUnlockTournaments} paid tournament`
                : 'Monetization settings match the live platform configuration.'}
          </strong>
          <em>
            {db.monetization.updatedAt
              ? `Last saved ${relativeTime(db.monetization.updatedAt)} by ${db.monetization.updatedBy} · ${db.affiliate.commissions.length} affiliate event${db.affiliate.commissions.length === 1 ? '' : 's'} logged · ${usedThisMonth} withdrawal${usedThisMonth === 1 ? '' : 's'} this month`
              : 'Using default monetization configuration'}
          </em>
        </div>
        <div className="adm-fee-save-actions">
          <button type="button" className="btn btn-ghost" onClick={reset} disabled={!dirty}>
            <RotateCcw size={15} /> Discard
          </button>
          <button type="button" className="btn btn-ghost" onClick={resetDefaults}>
            <RotateCcw size={15} /> Load defaults
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setDialogOpen(true)}
            disabled={!dirty || Boolean(validationError)}
          >
            <Save size={15} /> Save VIP &amp; Affiliate Settings
          </button>
        </div>
      </div>

      {dirty && !validationError && (
        <p className="adm-hint adm-fee-warning">
          <AlertTriangle size={13} /> Unsaved changes: player-facing VIP modal, wallet math and affiliate rules update
          the moment you save with an audit reason.
        </p>
      )}
      {dirty && validationError && (
        <p className="adm-hint adm-fee-warning mono-error" role="alert">
          <AlertTriangle size={13} /> {validationError}
        </p>
      )}

      <ReasonDialog
        open={dialogOpen}
        title="Save monetization, VIP & affiliate settings"
        description={
          dirty
            ? `This updates the live ${draft.tierName.trim() || 'VIP'} subscription, cashback and affiliate rules for every player. Before/after values are written to the audit log.`
            : ''
        }
        confirmLabel="Save & apply live"
        onConfirm={(reason) => {
          const result = saveMonetizationSettings(draft, reason);
          return result.ok ? null : result.error ?? 'Could not save monetization settings.';
        }}
        onClose={() => setDialogOpen(false)}
      />
    </div>
  );
}
