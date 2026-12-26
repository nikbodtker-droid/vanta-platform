import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Ban,
  Banknote,
  Building2,
  Clock,
  Coins,
  Crown,
  Gavel,
  Gift,
  Info,
  Lock,
  Percent,
  Plus,
  RotateCcw,
  ShieldCheck,
  Ticket,
  TrendingUp,
  Trophy,
  Wallet,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { breakerNotice, emergencyControlsOf } from '../lib/emergency';
import {
  backendErrorMessage,
  createCardCheckout,
  fetchWithdrawalQuote,
  type WithdrawalQuote,
} from '../lib/backend';
import { GeoRestrictionBadge } from '../components/GeoRestrictionBadge';
import { StaffCardHolds } from '../components/StaffCardHolds';
import type { Transaction, TxType } from '../types';
import { USER_ID } from '../data/seed';
import {
  bucketLabel,
  effectiveWithdrawalFee,
  freeWithdrawalsPerMonth,
  freeWithdrawalsRemaining,
} from '../lib/monetization';
import { pctLabel } from '../lib/fees';
import {
  formatDate,
  formatDateTime,
  money,
  monthKey,
  signedMoney,
} from '../lib/format';
import {
  isPendingTransaction,
  pendingTxDetails,
} from '../lib/walletPending';
import { Badge } from '../components/ui';

type LedgerFilter = 'all' | 'pending' | TxType;

const TX_ICONS: Record<TxType, LucideIcon> = {
  deposit: ArrowDownLeft,
  entry: Ticket,
  winnings: Trophy,
  fee: Percent,
  withdrawal: ArrowUpRight,
  refund: RotateCcw,
  cashback: Coins,
  commission: Gift,
  vip: Crown,
  adjustment: RotateCcw,
  false_report_penalty: Gavel,
  ban_forfeiture: Ban,
};

const STATUS_TONE: Record<
  Transaction['status'],
  'neutral' | 'cyan' | 'emerald' | 'amber' | 'crimson'
> = {
  Completed: 'emerald',
  'Pending ACH': 'amber',
  'Card Verification / Hold': 'amber',
  'Pending Review': 'amber',
  Processing: 'cyan',
  Rejected: 'crimson',
  Voided: 'neutral',
};

/** Compact labels for the ledger status column (long statuses would overflow). */
function statusBadgeLabel(status: Transaction['status']): string {
  if (status === 'Card Verification / Hold') return 'CARD HOLD';
  return status.toUpperCase();
}

const TYPE_TABS: Array<{ id: LedgerFilter; label: string }> = [
  { id: 'deposit', label: 'Deposits' },
  { id: 'entry', label: 'Match Entries' },
  { id: 'winnings', label: 'Match Prizes' },
  { id: 'cashback', label: 'VIP Cashback' },
  { id: 'commission', label: 'Affiliate Commissions' },
  { id: 'vip', label: 'VIP Subscription' },
  { id: 'fee', label: 'Platform Fees' },
  { id: 'withdrawal', label: 'Withdrawals' },
];

export function WalletPage() {
  const { db, openDeposit, openWithdraw, openVip, clearPendingTransaction, geoAccess, toast } = useApp();
  const backend = useBackend();
  const [filter, setFilter] = useState<LedgerFilter>('all');
  const [clearingId, setClearingId] = useState<string | null>(null);
  const [payingCardId, setPayingCardId] = useState<string | null>(null);
  const redirectingRef = useRef(false);
  const [liveSummary, setLiveSummary] = useState<WithdrawalQuote | null>(null);
  const [summaryError, setSummaryError] = useState(false);
  const [summaryTick, setSummaryTick] = useState(0);
  const [returnCheckout] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    return params.get('card_checkout') === 'success' ? (params.get('reference') ?? '') : null;
  });
  const refreshBackend = backend.refresh;
  // Restricted state (no paid modes ON): the Deposit button is locked.
  // VPN / unverified: the button stays clickable so the geo notice modal can open.
  const depositAccess = geoAccess('deposit');
  const depositStateLocked = depositAccess.reason === 'state';

  // Signed in with a Supabase wallet row: show live balances + ledger. Otherwise keep the demo data.
  const liveWallet = backend.signedIn ? backend.walletState : null;
  const useLiveWallet = liveWallet !== null;
  const emergencyControls =
    backend.signedIn && backend.emergencyControls ? backend.emergencyControls : emergencyControlsOf(db.settings);
  const depositPaused = emergencyControls.pauseDeposits;
  const depositPauseNotice = breakerNotice(emergencyControls, 'pauseDeposits');
  const wallet = liveWallet ?? db.wallet;
  const txSource = useLiveWallet ? backend.transactions : db.transactions;
  const { playCredits, available } = wallet;
  const { settings, monetization: plan } = db;
  const isStaff =
    useLiveWallet &&
    backend.profile?.staff_status === 'active' &&
    (backend.profile?.role === 'owner' || backend.profile?.role === 'manager');
  const returnTx = returnCheckout ? txSource.find((tx) => tx.reference === returnCheckout) : undefined;
  const returnSettled = returnTx?.status === 'Completed';

  // Returning from Polar checkout: refresh until the signed webhook settles the hold.
  useEffect(() => {
    if (returnCheckout === null || !backend.signedIn || returnSettled) return undefined;
    void refreshBackend().catch(() => {});
    const poll = window.setInterval(() => {
      void refreshBackend().catch(() => {});
    }, 4000);
    const stop = window.setTimeout(() => window.clearInterval(poll), 32000);
    return () => {
      window.clearInterval(poll);
      window.clearTimeout(stop);
    };
  }, [returnCheckout, backend.signedIn, returnSettled, refreshBackend]);
  // Refresh the live withdrawal summary while open, and when the window regains focus.
  useEffect(() => {
    if (!useLiveWallet) return undefined;
    const refresh = () => setSummaryTick((tick) => tick + 1);
    window.addEventListener('focus', refresh);
    const interval = window.setInterval(refresh, 20000);
    return () => {
      window.removeEventListener('focus', refresh);
      window.clearInterval(interval);
    };
  }, [useLiveWallet]);

  // Live wallet: use the server's current withdrawal limits, fee, and allowance summary.
  useEffect(() => {
    if (!useLiveWallet) {
      setLiveSummary(null);
      setSummaryError(false);
      return undefined;
    }
    let active = true;
    void fetchWithdrawalQuote(0)
      .then((quote) => {
        if (!active) return;
        setLiveSummary(quote);
        setSummaryError(false);
      })
      .catch(() => {
        if (!active) return;
        setLiveSummary(null);
        setSummaryError(true);
      });
    return () => {
      active = false;
    };
  }, [useLiveWallet, wallet.withdrawalsThisMonth, wallet.withdrawalMonthKey, wallet.available, wallet.playCredits, summaryTick]);
  const summary = useLiveWallet ? liveSummary : null;
  const isVip = summary ? summary.isVip : useLiveWallet ? false : db.membership.active;

  const usedThisMonth =
    wallet.withdrawalMonthKey === monthKey() ? wallet.withdrawalsThisMonth : 0;
  // VIPs get the Owner-configured free-withdrawal allowance (unlimited by default).
  const allowance = summary
    ? summary.allowance
    : freeWithdrawalsPerMonth(isVip, settings, plan);
  const freeRemaining = summary
    ? summary.freeRemaining
    : freeWithdrawalsRemaining(usedThisMonth, isVip, settings, plan);
  const feeIfWithdrawnNow = summary
    ? summary.fee
    : effectiveWithdrawalFee(usedThisMonth, isVip, settings, plan);
  const minWithdrawal = summary ? summary.minWithdrawal : settings.minWithdrawal;
  const extraWithdrawalFee = summary ? summary.extraWithdrawalFee : settings.extraWithdrawalFee;
  // Staff withdrawal queues for other players live in the same table; the wallet shows only yours.
  const pendingWithdrawalsTotal = useLiveWallet
    ? backend.transactions
        .filter(
          (tx) =>
            tx.type === 'withdrawal' &&
            ['Pending ACH', 'Pending Review', 'Processing'].includes(tx.status),
        )
        .reduce((sum, tx) => sum + Math.abs(tx.amount), 0)
    : db.withdrawals
        .filter((item) => !item.playerId || item.playerId === USER_ID)
        .filter((item) =>
          ['Pending Review', 'Pending Owner Approval', 'Approved'].includes(item.status),
        )
        .reduce((sum, item) => sum + item.amount, 0);
  // Teammate-attributed 2v2 ledger rows are platform records, not demo-user wallet activity.
  const isPersonalTx = (tx: Transaction) => !tx.playerId || tx.playerId === USER_ID;
  const netWon = txSource
    .filter(
      (tx) =>
        isPersonalTx(tx) && tx.status === 'Completed' && (tx.type === 'winnings' || tx.type === 'fee'),
    )
    .reduce((sum, tx) => sum + tx.amount, 0);

  const sorted = useMemo(
    () => txSource.filter(isPersonalTx).sort((a, b) => b.createdAt - a.createdAt),
    [txSource],
  );
  const pendingTxs = useMemo(() => sorted.filter(isPendingTransaction), [sorted]);
  const filtered = useMemo(() => {
    if (filter === 'all') return sorted;
    if (filter === 'pending') return pendingTxs;
    return sorted.filter((tx) => tx.type === filter);
  }, [sorted, pendingTxs, filter]);

  const handleClearPending = (tx: Transaction) => {
    if (clearingId || useLiveWallet) return;
    clearPendingTransaction(tx.id);
  };

  const handlePayCardHold = async (tx: Transaction) => {
    if (payingCardId || !useLiveWallet) return;
    setPayingCardId(tx.id);
    try {
      const checkout = await createCardCheckout(tx.id);
      redirectingRef.current = true;
      window.location.assign(checkout.url);
    } catch (error) {
      redirectingRef.current = false;
      const code = (error as { code?: string } | null)?.code ?? '';
      toast(
        code === 'CARD_PROCESSOR_NOT_CONFIGURED'
          ? 'Card checkout is not configured yet. Staff can still settle this hold.'
          : backendErrorMessage(error),
        'error',
      );
    } finally {
      if (!redirectingRef.current) setPayingCardId(null);
    }
  };

  const ledgerTabs = useMemo<Array<{ id: LedgerFilter; label: string }>>(
    () => [
      { id: 'all', label: 'All Activity' },
      {
        id: 'pending',
        label: pendingTxs.length > 0 ? `Pending (${pendingTxs.length})` : 'Pending',
      },
      ...TYPE_TABS,
    ],
    [pendingTxs.length],
  );

  return (
    <div className="page wallet-page">
      <div className="container">
        <header className="wallet-head">
          <div>
            <span className="eyebrow">
              <span className="live-dot" /> WALLET // COMMAND CENTER
            </span>
            <h1>
              YOUR ACCOUNT BALANCE<span className="grad-emerald">.</span>
            </h1>
            <p>
              Two active balance buckets, one clear view: Play Credits (spent first,
              non-withdrawable) and Available Cash (spent second, withdrawable). ACH bank deposits
              take up to 5 business days to clear before becoming available — clearing deposits,
              card holds and pending withdrawals live in Transaction History → Pending.
            </p>
          </div>
          <div className="wallet-head-actions">
            <button
              type="button"
              className="btn btn-ghost btn-lg"
              onClick={openWithdraw}
              disabled={depositStateLocked}
              title={depositStateLocked ? depositAccess.message : undefined}
            >
              {depositStateLocked ? <Lock size={17} /> : <ArrowUpRight size={17} />}
              {depositStateLocked ? 'Withdraw Locked' : 'Withdraw'}
            </button>
            <button
              type="button"
              className={`btn btn-cash btn-lg ${depositStateLocked || depositPaused ? 'is-locked' : ''}`}
              onClick={() => openDeposit()}
              disabled={depositStateLocked || depositPaused}
              title={depositPaused ? depositPauseNotice : depositStateLocked ? depositAccess.message : undefined}
            >
              {depositStateLocked || depositPaused ? <Lock size={17} /> : <Plus size={18} />}
              {depositPaused ? 'Deposits Paused' : depositStateLocked ? 'Deposit Locked' : 'Deposit'}
            </button>
          </div>
        </header>

        {depositPaused && (
          <div className="ecb-maintenance-banner ecb-wallet-banner" role="alert">
            <span className="ecb-maintenance-icon">
              <AlertTriangle size={20} />
            </span>
            <div>
              <strong>CASH DEPOSITS TEMPORARILY PAUSED</strong>
              <span>{depositPauseNotice}</span>
              <em>New cash deposit checkouts are disabled. Your balance and existing pending deposits are not changed.</em>
            </div>
          </div>
        )}

        <GeoRestrictionBadge className="geo-badge-wallet" />

        {returnCheckout !== null && (
          <div className={`wallet-return-note ${returnSettled ? 'is-settled' : ''}`} role="status">
            <Info size={16} />
            <span>
              {returnSettled && returnTx
                ? `Card payment confirmed. ${money(returnTx.amount)} moved into Available Cash.`
                : `Card payment received${returnCheckout ? ` for ${returnCheckout}` : ''}. Settlement is confirmed by Polar's signed webhook and moves into Available Cash automatically.`}
            </span>
          </div>
        )}

        <section className="balance-grid two" aria-label="Active wallet balances">
          <div className="balance-card credits">
            <div className="balance-glow gold" aria-hidden="true" />
            <div className="balance-top">
              <span className="balance-label">
                <span className="balance-icon gold">
                  <Coins size={18} />
                </span>
                PLAY CREDITS
              </span>
              <span className="balance-chip gold">
                <Zap size={12} /> SPENT FIRST
              </span>
            </div>
            <div className="balance-value gold">{money(playCredits)}</div>
            <p className="balance-caption">
              Non-withdrawable cashback &amp; bonus credits. Always applied <strong>first</strong> on
              paid H2H and tournament entries before any Available Cash is touched. Win a match
              entered with Play Credits and the prize lands in Available Cash.
            </p>
            <div className="balance-foot">
              <span>
                <Crown size={14} /> {pctLabel(plan.cashbackPct)} VIP cashback → {bucketLabel(plan.cashbackBucket)}
              </span>
              <span>
                <ShieldCheck size={14} /> Non-withdrawable
              </span>
            </div>
          </div>

          <div className="balance-card available">
            <div className="balance-glow" aria-hidden="true" />
            <div className="balance-top">
              <span className="balance-label">
                <span className="balance-icon">
                  <Wallet size={18} />
                </span>
                AVAILABLE CASH
              </span>
              <span className="balance-chip">
                <span className="live-dot emerald" /> USED SECOND · WITHDRAWABLE
              </span>
            </div>
            <div className="balance-value">{money(available)}</div>
            <p className="balance-caption">
              Withdrawable cash — cleared deposits, match prizes and VIP affiliate commissions. Only
              deducted for entries after Play Credits reach {money(0)}. Withdraw via PayPal or Venmo.
            </p>
            <div className="balance-foot">
              <span>
                <ShieldCheck size={14} /> Instant entry lock
              </span>
              <span>
                <Banknote size={14} /> Withdraw from {useLiveWallet && !summary ? '—' : money(minWithdrawal)}
              </span>
            </div>
          </div>
        </section>

        <section className="wallet-metrics">
          <div className="wallet-metric glass-panel">
            <span className="wallet-metric-icon amber">
              <Clock size={17} />
            </span>
            <div>
              <span>PENDING WITHDRAWALS</span>
              <strong>{money(pendingWithdrawalsTotal)}</strong>
              <em>
                {pendingWithdrawalsTotal > 0 ? 'Pending admin review' : 'No requests in review'}
              </em>
            </div>
          </div>
          <div className="wallet-metric glass-panel">
            <span className="wallet-metric-icon emerald">
              <TrendingUp size={17} />
            </span>
            <div>
              <span>NET PRIZES · DEMO HISTORY</span>
              <strong className="emerald">{money(netWon)}</strong>
              <em>Match and tournament prizes after fees</em>
            </div>
          </div>
          <div className="wallet-metric glass-panel">
            <span className="wallet-metric-icon cyan">
              {isVip ? <Crown size={17} /> : <Building2 size={17} />}
            </span>
            <div>
              <span>
                WITHDRAWAL ALLOWANCE {useLiveWallet && !summary ? '· …' : isVip ? `· ${summary ? 'VIP PASS' : (db.membership.plan || plan.tierName).toUpperCase()}` : '· STANDARD'}
              </span>
              <strong>
                {useLiveWallet && !summary ? (
                  '—'
                ) : freeRemaining === null ? (
                  <>
                    Unlimited <em className="inline-em">free withdrawals</em>
                  </>
                ) : (
                  <>
                    {freeRemaining} of {allowance ?? 0}{' '}
                    <em className="inline-em">free left</em>
                  </>
                )}
              </strong>
              <em>
                {useLiveWallet && !summary
                  ? summaryError
                    ? 'Live withdrawal terms unavailable. Retrying automatically…'
                    : 'Loading current withdrawal terms from the server…'
                  : isVip
                    ? `VIP perk active · fee on your next withdrawal: ${money(feeIfWithdrawnNow)}`
                    : `Standard withdrawals take 1–5 business days · ${money(extraWithdrawalFee)} each additional`}
                {!isVip && !(useLiveWallet && !summary) && plan.vipActive ? ` · ${plan.tierName} unlocks ${plan.vipFreeWithdrawalsUnlimited ? 'unlimited free withdrawals' : `${plan.vipFreeWithdrawals} free withdrawals/mo`}` : ''}
              </em>
              {!isVip && !(useLiveWallet && !summary) && (
                <button type="button" className="wallet-vip-link" onClick={openVip}>
                  <Crown size={12} /> {plan.vipActive ? `Upgrade to ${plan.tierName} · ${money(plan.priceMonthly)}/mo` : `${plan.tierName} paused`}
                </button>
              )}
            </div>
          </div>
        </section>

        {isStaff && <StaffCardHolds />}

        <section className="glass-panel ledger-panel">
          <div className="ledger-head">
            <div>
              <span className="eyebrow">LEDGER // REAL-TIME MOCK DATABASE</span>
              <h2>Transaction history</h2>
              <p>
                Every deposit, entry, fee, cashback credit, affiliate commission, subscription,
                prize, and withdrawal appears here the moment it happens. Use Pending to track
                deposits clearing, card holds and withdrawals awaiting approval.
              </p>
            </div>
            <span className="ledger-count">
              {filtered.length} {filtered.length === 1 ? 'entry' : 'entries'}
            </span>
          </div>

          <div className="ledger-tabs" role="tablist" aria-label="Filter transactions">
            {ledgerTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={filter === tab.id}
                className={`ledger-tab ${tab.id === 'pending' ? 'pending-tab' : ''} ${filter === tab.id ? 'active' : ''}`}
                onClick={() => setFilter(tab.id)}
              >
                {tab.id === 'pending' && <Clock size={13} />}
                {tab.label}
              </button>
            ))}
          </div>

          <div className="ledger-table">
            {filter === 'pending' ? (
              pendingTxs.length > 0 ? (
                pendingTxs.map((tx) => {
                  const details = pendingTxDetails(tx);
                  if (!details) return null;
                  const Icon = TX_ICONS[tx.type] ?? Wallet;
                  return (
                    <article
                      className={`ledger-pending-row kind-${details.kind}`}
                      key={tx.id}
                    >
                      <span className={`ledger-icon type-${tx.type}`}>
                        <Icon size={17} />
                      </span>
                      <div className="ledger-pending-body">
                        <div className="ledger-pending-head">
                          <div className="ledger-pending-title">
                            <span className="ledger-pending-method">{details.method}</span>
                            <span className="ledger-pending-sub">
                              {tx.title}
                              {tx.reference ? <code> · {tx.reference}</code> : null}
                            </span>
                          </div>
                          <div className="ledger-pending-side">
                            <Badge tone="amber" className="status-badge pending-badge">
                              <span className="status-dot" /> PENDING
                            </Badge>
                            <strong className="ledger-amount pending">
                              {signedMoney(tx.amount)}
                            </strong>
                          </div>
                        </div>

                        <div className="ledger-pending-meta">
                          <div>
                            <span>{details.etaLabel}</span>
                            <strong>{formatDate(details.eta)}</strong>
                          </div>
                          <div>
                            <span>SUBMITTED</span>
                            <strong>{formatDateTime(tx.createdAt)}</strong>
                          </div>
                          <div>
                            <span>AMOUNT HELD</span>
                            <strong>{money(Math.abs(tx.amount))}</strong>
                          </div>
                        </div>

                        <p className="ledger-pending-note">
                          <Info size={13} /> {details.note}
                        </p>

                        {useLiveWallet && details.kind === 'card' && (
                          <div className="ledger-pending-actions">
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm ledger-clear-btn"
                              onClick={() => {
                                void handlePayCardHold(tx);
                              }}
                              disabled={payingCardId === tx.id}
                            >
                              <Zap size={14} />
                              {payingCardId === tx.id
                                ? 'Starting secure checkout…'
                                : `Pay card hold · ${money(Math.abs(tx.amount))}`}
                            </button>
                            <span className="ledger-pending-helper">
                              Polar hosted checkout settles this hold into Available Cash automatically
                              after payment confirmation. Staff can still review holds.
                            </span>
                          </div>
                        )}
                        {!useLiveWallet && details.canSimulateClear && (
                          <div className="ledger-pending-actions">
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm ledger-clear-btn"
                              onClick={() => {
                                handleClearPending(tx);
                              }}
                              disabled={clearingId === tx.id}
                              title="Sandbox tool: simulate this deposit clearing into Available Cash"
                            >
                              <Zap size={14} />
                              {clearingId === tx.id ? 'Settling…' : 'Simulate Clear → Move to Available Cash'}
                            </button>
                            <span className="ledger-pending-helper">
                              Sandbox tool — no real bank or card settlement occurs.
                            </span>
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })
              ) : (
                <div className="ledger-empty">
                  <Clock size={22} />
                  <span>
                    Nothing pending right now. Clearing ACH deposits, card holds and withdrawals
                    awaiting approval will appear here.
                  </span>
                </div>
              )
            ) : (
              <>
                <div className="ledger-row ledger-row-head">
                  <span />
                  <span>TRANSACTION</span>
                  <span>DATE</span>
                  <span>STATUS</span>
                  <span>AMOUNT</span>
                </div>
                {filtered.map((tx) => {
                  const Icon = TX_ICONS[tx.type] ?? Wallet;
                  const pending = tx.status !== 'Completed';
                  const amountClass = tx.amount >= 0 ? (pending ? 'pending' : 'credit') : 'debit';
                  return (
                    <div className="ledger-row" key={tx.id}>
                      <span className={`ledger-icon type-${tx.type}`}>
                        <Icon size={17} />
                      </span>
                      <div className="ledger-copy">
                        <strong>{tx.title}</strong>
                        <span>
                          {tx.detail}
                          {tx.reference ? <code> · {tx.reference}</code> : null}
                        </span>
                        <em className="ledger-date-mobile">{formatDateTime(tx.createdAt)}</em>
                      </div>
                      <span className="ledger-date">{formatDateTime(tx.createdAt)}</span>
                      <span>
                        <Badge tone={STATUS_TONE[tx.status] ?? 'neutral'} className="status-badge">
                          <span className="status-dot" />
                          {statusBadgeLabel(tx.status)}
                        </Badge>
                      </span>
                      <strong className={`ledger-amount ${amountClass}`}>
                        {signedMoney(tx.amount)}
                      </strong>
                    </div>
                  );
                })}
                {filtered.length === 0 && (
                  <div className="ledger-empty">
                    <Ticket size={22} />
                    <span>No transactions in this category yet.</span>
                  </div>
                )}
              </>
            )}
          </div>

          <div className="ledger-foot">
            <Info size={14} />
            <span>
              Sandbox ledger. Two active buckets: Play Credits (non-withdrawable, always spent first)
              and Available Cash (withdrawable, spent second). GoCardless ACH deposits (up to 5
              business days), card deposits flagged for verification (Card Hold — Under Review) and
              withdrawals awaiting staff approval stay in Pending until settled. Use Simulate Clear →
              Move to Available Cash inside a Pending deposit row to release held funds in demo mode.
              Refunds return Play Credits to Play Credits and cash to Available Cash; requests above{' '}
              {money(settings.highDollarPayoutThreshold)} need Owner final approval. Balances and
              histories are demo data.
            </span>
          </div>
        </section>
      </div>
    </div>
  );
}
