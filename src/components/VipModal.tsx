import { useEffect, useState } from 'react';
import {
  ArrowRight,
  BadgeCheck,
  Banknote,
  Check,
  Crown,
  Gift,
  Headset,
  Shield,
  Sparkles,
  Star,
  Zap,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import {
  bucketLabel,
  freeWithdrawalsPerMonth,
  netH2hPlatformFeePct,
} from '../lib/monetization';
import { pctLabel } from '../lib/fees';
import { formatDate, money } from '../lib/format';
import { Modal, ModalClose } from './ui';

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

/**
 * Player-facing VIP Membership modal. Price, tier name, cashback rate, reward
 * buckets, withdrawal allowance and the perk list are all pulled live from the
 * Owner's monetization settings.
 */
export function VipModal() {
  const { db, ui, closeVip, subscribeVip, cancelVip } = useApp();
  const [error, setError] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const open = ui.vipOpen;

  useEffect(() => {
    if (open) {
      setError('');
      setConfirmCancel(false);
    }
  }, [open]);

  const plan = db.monetization;
  const membership = db.membership;
  const active = membership.active;
  const settings = db.settings;
  const tierName = plan.tierName || 'VIP Pass';
  // Active subscribers keep the plan name and price they signed up at (grandfathered).
  const planLabel = active ? membership.plan || tierName : tierName;
  const priceShown = active ? membership.priceMonthly : plan.priceMonthly;
  const netFee = netH2hPlatformFeePct(settings, plan);
  const configuredPerks = plan.perks.filter((perk) => perk.enabled && perk.label.trim().length > 0);
  const hasWithdrawalPerk = configuredPerks.some((perk) => /withdraw/i.test(perk.label));
  const vipAllowance = freeWithdrawalsPerMonth(true, settings, plan);
  const withdrawalLabel = Number.isFinite(vipAllowance)
    ? `${vipAllowance} Free Standard Withdrawal${vipAllowance === 1 ? '' : 's'} / month`
    : 'Unlimited Free Standard Withdrawals';
  const withdrawalDetail = Number.isFinite(vipAllowance)
    ? `Your first ${vipAllowance} payout bank withdrawal${vipAllowance === 1 ? '' : 's'} each month are fee-free. After that, ${money(settings.extraWithdrawalFee)} each.`
    : `Withdraw to your linked payout bank account as often as you like — ${money(0)} withdrawal fees, every time.`;

  const handleSubscribe = () => {
    const result = subscribeVip();
    if (!result.ok) {
      setError(result.error ?? 'Could not activate the subscription.');
      return;
    }
    setError('');
    setConfirmCancel(false);
  };

  const handleCancel = () => {
    if (!confirmCancel) {
      setConfirmCancel(true);
      return;
    }
    const result = cancelVip();
    if (!result.ok) setError(result.error ?? 'Could not cancel the subscription.');
    setConfirmCancel(false);
  };

  return (
    <Modal open={open} onClose={closeVip} size="lg" labelledBy="vip-modal-title" className="vip-modal">
      <div className="modal-head vip-head">
        <div>
          <span className="eyebrow">
            <Crown size={13} /> VIP MEMBERSHIP // {active ? 'ACTIVE SUBSCRIBER' : plan.vipActive ? 'UPGRADE AVAILABLE' : 'SUBSCRIPTIONS PAUSED'}
          </span>
          <h2 id="vip-modal-title">
            {planLabel} <span className="vip-price-inline">{money(priceShown)}<em>/month</em></span>
          </h2>
          <p className="vip-sub">
            {active
              ? `You're an active ${membership.plan || tierName} member. Cashback, instant affiliate program access, withdrawal perks and your badge are live.`
              : `Upgrade for ${pctLabel(plan.cashbackPct)} cashback on every paid H2H match and tournament entry, instant affiliate program access, VIP withdrawal perks and a gold profile badge.`}
          </p>
        </div>
        <ModalClose onClose={closeVip} />
      </div>

      <div className="modal-body vip-body">
        {!plan.vipActive && (
          <div className="vip-paused-note" role="status">
            <Shield size={15} />
            <span>
              <strong>{tierName} subscriptions are paused right now.</strong>{' '}
              {active
                ? 'Your existing membership stays active with all perks until you cancel.'
                : 'New subscriptions are disabled until the Owner reactivates the program. Standard play and affiliate rules still apply.'}
            </span>
          </div>
        )}

        <div className="vip-grid">
          <section className="vip-perks-col">
            <div className="vip-col-head">
              <span className="eyebrow">WHAT YOU GET</span>
              <span className="vip-gold-pill">
                <Crown size={12} /> {pctLabel(plan.cashbackPct)} CASHBACK
              </span>
            </div>
            <ul className="vip-perk-list">
              <li className="vip-perk">
                <span className="vip-perk-icon">
                  <Sparkles size={17} />
                </span>
                <div>
                  <strong>
                    {plan.cashbackPct > 0
                      ? `${pctLabel(plan.cashbackPct)} play-through cashback`
                      : 'Play-through cashback (currently 0%)'}
                  </strong>
                  <span>
                    Earned on every completed paid H2H match (win or loss) — {pctLabel(plan.cashbackPct)} of your own
                    entry fee, capped at the {pctLabel(settings.h2hFeePct)} H2H cut — and every paid tournament entry.
                    Credited to <b>{bucketLabel(plan.cashbackBucket)}</b>
                    {plan.cashbackBucket === 'play_credits'
                      ? ' — used first on your next entry, non-withdrawable.'
                      : ' — immediately withdrawable to your linked payout bank account.'}{' '}
                    Funded out of the platform&apos;s {pctLabel(settings.h2hFeePct)} H2H cut, leaving{' '}
                    {pctLabel(netFee)} net.
                  </span>
                </div>
              </li>
              <li className="vip-perk">
                <span className="vip-perk-icon">
                  <Zap size={17} />
                </span>
                <div>
                  <strong>Instant affiliate access — no waiting</strong>
                  <span>
                    Your referral link unlocks the moment you subscribe — skip the 10 settled paid H2H matches or 10
                    settled paid tournament entries wait. Standard referral commissions are paid to{' '}
                    <b>Play Credits (Bonus Balance)</b> automatically after your friend finishes and the score is
                    confirmed. Play-through in paid matches is required before winnings can be withdrawn.
                  </span>
                </div>
              </li>
              {!hasWithdrawalPerk && (
                <li className="vip-perk">
                  <span className="vip-perk-icon">
                    <Banknote size={17} />
                  </span>
                  <div>
                    <strong>{withdrawalLabel}</strong>
                    <span>{withdrawalDetail}</span>
                  </div>
                </li>
              )}
              {configuredPerks.map((perk) => {
                const Icon = PERK_ICONS[perk.icon] ?? Star;
                return (
                  <li key={perk.id} className="vip-perk">
                    <span className="vip-perk-icon">
                      <Icon size={17} />
                    </span>
                    <div>
                      <strong>{perk.label}</strong>
                      {perk.detail && <span>{perk.detail}</span>}
                    </div>
                  </li>
                );
              })}
              {configuredPerks.length === 0 && plan.cashbackPct <= 0 && (
                <li className="vip-perk muted">
                  <span className="vip-perk-icon">
                    <Gift size={17} />
                  </span>
                  <div>
                    <strong>Perks are being refreshed</strong>
                    <span>The Owner has not published any active VIP perks yet.</span>
                  </div>
                </li>
              )}
            </ul>
          </section>

          <aside className="vip-side-col">
            <div className="vip-compare">
              <span className="eyebrow">STANDARD vs {tierName.toUpperCase()}</span>
              <div className="vip-compare-row vip-compare-head">
                <span />
                <strong>STANDARD</strong>
                <strong className="gold">{tierName}</strong>
              </div>
              <div className="vip-compare-row">
                <span>H2H platform fee</span>
                <em>{pctLabel(settings.h2hFeePct)}</em>
                <em className="gold">
                  {pctLabel(settings.h2hFeePct)} − {pctLabel(Math.min(plan.cashbackPct, settings.h2hFeePct))} ={' '}
                  {pctLabel(netFee)} net
                </em>
              </div>
              <div className="vip-compare-row">
                <span>Cashback on paid entries</span>
                <em>0%</em>
                <em className="gold">
                  {pctLabel(plan.cashbackPct)} → {bucketLabel(plan.cashbackBucket)}
                </em>
              </div>
              <div className="vip-compare-row">
                <span>Free standard withdrawals</span>
                <em>
                  {settings.freeMonthlyWithdrawals} / month
                </em>
                <em className="gold">
                  {Number.isFinite(vipAllowance) ? `${vipAllowance} / month` : 'Unlimited'}
                </em>
              </div>
              <div className="vip-compare-row">
                <span>Affiliate reward bucket</span>
                <em>Play Credits (play-through required)</em>
                <em className="gold">Play Credits (play-through required)</em>
              </div>
              <div className="vip-compare-row">
                <span>Affiliate unlock gate</span>
                <em>10 H2H or 10 tourney entries</em>
                <em className="gold">Instant · no wait</em>
              </div>
            </div>

            {active ? (
              <div className="vip-active-card">
                <div className="vip-active-top">
                  <BadgeCheck size={18} />
                  <div>
                    <strong>{membership.plan || tierName} is active</strong>
                    <span>
                      {membership.renewsAt
                        ? `Renews ${formatDate(membership.renewsAt)} at ${money(membership.priceMonthly)}/month`
                        : `Started ${membership.startedAt ? formatDate(membership.startedAt) : 'today'}`}
                    </span>
                  </div>
                </div>
                <div className="vip-active-stats">
                  <div>
                    <span>CASHBACK EARNED</span>
                    <strong className="gold">{money(membership.cashbackEarned)}</strong>
                  </div>
                  <div>
                    <span>NEXT BILLING</span>
                    <strong>{money(membership.priceMonthly)}</strong>
                  </div>
                </div>
                {confirmCancel ? (
                  <div className="vip-cancel-confirm">
                    <p>
                      Cancel {planLabel}? Instant affiliate access, perks, cashback and your gold badge end
                      immediately. Already-earned Play Credits and Available Cash stay in your wallet. Your
                      referral link returns to the Standard unlock gate.
                    </p>
                    <div className="vip-cta-row">
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmCancel(false)}>
                        Keep {planLabel}
                      </button>
                      <button type="button" className="btn btn-danger btn-sm" onClick={handleCancel}>
                        Confirm cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <button type="button" className="btn btn-ghost vip-cancel-btn" onClick={handleCancel}>
                    Cancel subscription
                  </button>
                )}
              </div>
            ) : (
              <div className="vip-cta-card">
                <div className="vip-cta-price">
                  <strong>{money(plan.priceMonthly)}</strong>
                  <span>per month · cancel anytime</span>
                </div>
                <ul className="vip-cta-points">
                  <li>
                    <Check size={13} /> Billed from Available Cash only ({money(db.wallet.available)}{' '}
                    available)
                  </li>
                  <li>
                    <Check size={13} /> Play Credits cannot be used for subscriptions
                  </li>
                  <li>
                    <Check size={13} /> Affiliate program unlocks immediately — no wait
                  </li>
                  <li>
                    <Check size={13} /> Perks unlock the moment you subscribe
                  </li>
                </ul>
                <button
                  type="button"
                  className="btn vip-cta-btn"
                  onClick={handleSubscribe}
                  disabled={!plan.vipActive}
                >
                  <Crown size={17} />
                  {plan.vipActive
                    ? `Subscribe to ${tierName} · ${money(plan.priceMonthly)}/month`
                    : `${tierName} is paused`}
                  {plan.vipActive && <ArrowRight size={16} />}
                </button>
                {error && (
                  <p className="form-error" role="alert">
                    {error}
                  </p>
                )}
              </div>
            )}
          </aside>
        </div>

        <p className="vip-foot-note">
          Play Credits (non-withdrawable cashback &amp; bonus) are always spent before Available Cash.
          Prizes from matches entered with Play Credits are paid into Available Cash. Sandbox demo:
          subscriptions bill from the mock Available Cash balance instantly.
        </p>
      </div>
    </Modal>
  );
}
