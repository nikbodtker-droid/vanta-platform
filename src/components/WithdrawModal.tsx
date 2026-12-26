import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  BadgeCheck,
  CheckCircle2,
  Clock,
  Info,
  Landmark,
  Mail,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import {
  effectiveWithdrawalFee,
  freeWithdrawalsPerMonth,
  freeWithdrawalsRemaining,
} from '../lib/monetization';
import { pctLabel } from '../lib/fees';
import { backendErrorMessage, fetchWithdrawalQuote, type WithdrawalQuote } from '../lib/backend';
import { formatDateTime, money, monthKey, round2 } from '../lib/format';
import { irsW9ThresholdOf, w9RowFor } from '../lib/treasury';
import { creatorCommissionsCash, creatorPartnerForUser } from '../lib/creatorProgram';
import { Modal, ModalClose, StepIndicator } from './ui';
import { W9Form } from './W9Form';

const STEPS = ['Method & Amount', 'Review', 'Submitted'];
const QUICK = [25, 50, 100];

function isValidPayPal(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim());
}

function isValidVenmo(value: string): boolean {
  const clean = value.trim();
  if (clean.startsWith('@')) {
    return /^@[A-Za-z0-9_-]{5,30}$/.test(clean);
  }
  const digits = clean.replace(/\D/g, '');
  if (digits.length === 10) return true;
  return digits.length === 11 && digits.startsWith('1');
}

interface SubmittedWithdrawal {
  id: string;
  method: 'paypal' | 'venmo';
  destination: string;
  amount: number;
  fee: number;
  net: number;
  createdAt: number;
}

interface ReviewSnapshot {
  quote: WithdrawalQuote | null;
  amount: number;
  method: 'paypal' | 'venmo';
  destination: string;
}

export function WithdrawModal() {
  const { db, ui, closeWithdraw, submitWithdrawal, toast } = useApp();
  const backend = useBackend();
  const navigate = useNavigate();

  const [step, setStep] = useState(0);
  const [method, setMethod] = useState<'paypal' | 'venmo'>('paypal');
  const [destination, setDestination] = useState('');
  const [amountStr, setAmountStr] = useState('50');
  const [error, setError] = useState('');
  const [submitted, setSubmitted] = useState<SubmittedWithdrawal | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [liveQuote, setLiveQuote] = useState<WithdrawalQuote | null>(null);
  const [reviewSnapshot, setReviewSnapshot] = useState<ReviewSnapshot | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState('');
  const [quoteTick, setQuoteTick] = useState(0);
  const quoteSeq = useRef(0);
  const liveMode = backend.signedIn;

  useEffect(() => {
    if (ui.withdrawOpen) {
      setStep(0);
      setMethod('paypal');
      setDestination('');
      setAmountStr('50');
      setError('');
      setSubmitted(null);
      setSubmitting(false);
      setLiveQuote(null);
      setReviewSnapshot(null);
      setQuoteError('');
      setQuoteLoading(false);
    }
  }, [ui.withdrawOpen]);

  // Refresh live terms while the modal is open, and when the window regains focus.
  useEffect(() => {
    if (!ui.withdrawOpen || !liveMode) return undefined;
    const refresh = () => setQuoteTick((tick) => tick + 1);
    window.addEventListener('focus', refresh);
    const interval = window.setInterval(refresh, 15000);
    return () => {
      window.removeEventListener('focus', refresh);
      window.clearInterval(interval);
    };
  }, [ui.withdrawOpen, liveMode]);

  const key = monthKey();
  // Signed in: limits, fees, allowance, balances and W-9 state come from the server quote.
  const liveWallet = liveMode ? backend.walletState : null;
  const wallet = liveWallet ?? db.wallet;
  const parsed = Number.parseFloat(amountStr);
  const hasValue = amountStr.trim() !== '' && Number.isFinite(parsed);
  const amount = hasValue ? round2(parsed) : 0;
  const currentQuote =
    liveMode && liveQuote && Math.abs(liveQuote.amount - amount) < 0.005 ? liveQuote : null;

  const fetchLiveQuote = useCallback(async (value: number) => {
    const seq = ++quoteSeq.current;
    setQuoteLoading(true);
    setQuoteError('');
    try {
      const quote = await fetchWithdrawalQuote(value);
      if (seq !== quoteSeq.current) return;
      setLiveQuote(quote);
      setQuoteError('');
    } catch (err) {
      if (seq !== quoteSeq.current) return;
      setLiveQuote(null);
      setQuoteError(backendErrorMessage(err));
    } finally {
      if (seq === quoteSeq.current) setQuoteLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!ui.withdrawOpen || !liveMode) {
      quoteSeq.current += 1;
      setLiveQuote(null);
      setQuoteLoading(false);
      setQuoteError('');
      return undefined;
    }
    setQuoteError('');
    const timer = window.setTimeout(() => {
      void fetchLiveQuote(amount);
    }, 140);
    return () => window.clearTimeout(timer);
  }, [
    ui.withdrawOpen,
    liveMode,
    amount,
    fetchLiveQuote,
    backend.wallet?.withdrawals_this_month,
    backend.wallet?.available_balance,
    quoteTick,
  ]);

  const usedThisMonth = wallet.withdrawalMonthKey === key ? wallet.withdrawalsThisMonth : 0;
  // Demo (signed out): withdrawal limits and fees come from local Platform Settings.
  const { settings, monetization: plan } = db;
  const isVip = liveMode ? Boolean(currentQuote?.isVip) : db.membership.active;
  const tierName = db.membership.plan || plan.tierName || 'VIP Pass';
  // Live mode never shows demo limits/fees/allowance, and never reuses a quote for another amount.
  const showPolicyDetails = !liveMode || Boolean(currentQuote);
  const EXTRA_WITHDRAWAL_FEE = liveMode ? (currentQuote?.extraWithdrawalFee ?? 0) : settings.extraWithdrawalFee;
  const fee = liveMode ? (currentQuote?.fee ?? 0) : effectiveWithdrawalFee(usedThisMonth, isVip, settings, plan);
  const allowance = liveMode ? (currentQuote ? currentQuote.allowance : 0) : freeWithdrawalsPerMonth(isVip, settings, plan);
  const freeRemaining = liveMode ? (currentQuote ? currentQuote.freeRemaining : 0) : freeWithdrawalsRemaining(usedThisMonth, isVip, settings, plan);
  // Withdrawals pull ONLY from withdrawable_balance (available / Available Cash).
  const available = liveMode ? (currentQuote?.availableBalance ?? wallet.withdrawableBalance ?? wallet.available) : wallet.available;
  const playCredits = liveMode ? (currentQuote?.playCreditsBalance ?? wallet.playCredits) : wallet.playCredits;
  const unplayedDepositBalance = liveMode ? (liveWallet?.unplayedDeposit ?? 0) : (wallet.unplayedDeposit ?? 0);
  const playableBalance = liveMode
    ? (liveWallet?.playableBalance ?? round2(unplayedDepositBalance + playCredits + available))
    : (wallet.playableBalance ?? round2((wallet.unplayedDeposit ?? 0) + wallet.playCredits + wallet.available));
  const net = liveMode ? (currentQuote ? Math.max(0, currentQuote.net) : 0) : round2(Math.max(0, amount - fee));
  const liveTermsReady = !liveMode || Boolean(currentQuote && !quoteLoading && !quoteError);
  const liveAccountHolder = (quote: WithdrawalQuote | null) =>
    quote?.legalName || backend.profile?.display_name || backend.profile?.username || 'Your profile name';
  const accountHolder = liveMode ? liveAccountHolder(currentQuote) : db.profile.legalName;

  // W-9 gate: dynamic platform_settings.irs_w9_threshold. Live state comes from the server quote.
  const w9Row = w9RowFor(db, db.profile.id);
  const irsThreshold = liveMode ? (currentQuote?.w9Threshold ?? irsW9ThresholdOf(db)) : irsW9ThresholdOf(db);
  const warningThreshold = round2(irsThreshold * 0.8);
  const annualNet = liveMode
    ? (currentQuote?.netWinnings ?? liveWallet?.annualNetWinnings ?? 0)
    : (w9Row?.netWinnings ?? wallet.annualNetWinnings ?? 0);
  const w9Verified = liveMode
    ? Boolean(currentQuote?.w9OnFile)
    : Boolean(w9Row?.hasW9 || db.wallet.w9Status === 'verified');
  const w9HardLock =
    liveMode
      ? Boolean(currentQuote?.w9Required) || (annualNet >= irsThreshold && !w9Verified)
      : Boolean(w9Row?.payoutBlocked) || (annualNet >= irsThreshold && !w9Verified);
  const w9EarlyWarning = !w9HardLock && annualNet >= warningThreshold && annualNet < irsThreshold;
  const w9ProgressPct = irsThreshold > 0 ? Math.min(100, round2((annualNet / irsThreshold) * 100)) : 100;
  const w9Blocked = w9HardLock;
  const creatorPartner = creatorPartnerForUser(db, db.profile.id);
  const liveCreatorPartner = liveMode ? backend.creatorPortal?.partner ?? null : null;
  const creatorCash = liveMode
    ? Math.max(0, currentQuote?.creatorCommissionCash ?? 0)
    : creatorCommissionsCash(db, db.profile.id);
  const showCreatorNotice = liveMode ? Boolean(liveCreatorPartner) : Boolean(creatorPartner);
  const creatorPaused = liveMode ? liveCreatorPartner?.status === 'paused' : creatorPartner?.status === 'paused';

  // Freeze the values shown on the review step. Submit compares a fresh quote to this snapshot,
  // so a background refresh cannot change the reviewed totals without returning to step 1.
  const reviewQuote = liveMode ? (reviewSnapshot?.quote ?? currentQuote) : null;
  const reviewAmount = liveMode ? (reviewSnapshot?.amount ?? amount) : amount;
  const reviewMethod = reviewSnapshot?.method ?? method;
  const reviewDestination = reviewSnapshot?.destination ?? destination.trim();
  const reviewFee = liveMode ? (reviewQuote?.fee ?? fee) : fee;
  const reviewNet = liveMode ? Math.max(0, reviewQuote?.net ?? net) : net;
  const reviewAccountHolder = liveMode ? liveAccountHolder(reviewQuote) : db.profile.legalName;

  const destinationValid =
    method === 'paypal' ? isValidPayPal(destination) : isValidVenmo(destination);
  const amountValid =
    hasValue && (!liveMode || Boolean(currentQuote)) && amount > 0 && amount <= available && amount > fee;
  const canContinue = amountValid && destinationValid && !w9Blocked && liveTermsReady;

  const amountMessage = !hasValue || (liveMode && !currentQuote)
    ? ''
    : amount <= 0
      ? 'Enter a withdrawal amount greater than $0.00.'
      : amount > available
        ? playCredits > 0
          ? `Amount exceeds your Available Cash of ${money(available)}. Play Credits (${money(playCredits)}) are non-withdrawable and cannot be withdrawn.`
          : `Amount exceeds your Available Cash of ${money(available)}.`
        : fee > 0 && amount <= fee
          ? `Amount must be greater than the ${money(fee)} withdrawal fee.`
          : '';

  const destinationMessage =
    destination.trim() === ''
      ? ''
      : !destinationValid
        ? method === 'paypal'
          ? 'Enter a valid PayPal email address.'
          : 'Use @username (5–30 characters) or a 10-digit U.S. phone number.'
        : '';

  const handleMethod = (next: 'paypal' | 'venmo') => {
    setMethod(next);
    setDestination('');
    setError('');
  };

  const goReview = () => {
    if (w9Blocked) {
      setError('Form W-9 required before your next withdrawal can be submitted.');
      return;
    }
    if (liveMode && (!liveTermsReady || !currentQuote)) {
      setError(quoteError || 'Loading current withdrawal terms from the server. Try again in a moment.');
      return;
    }
    if (!canContinue) {
      setError('Complete the amount and withdrawal destination before continuing.');
      return;
    }
    setError('');
    setReviewSnapshot({
      quote: liveMode ? currentQuote : null,
      amount,
      method,
      destination: destination.trim(),
    });
    setStep(1);
  };

  const handleSubmit = async () => {
    if (submitting) return;
    if (w9Blocked) {
      setError('Form W-9 required before your next withdrawal can be submitted.');
      setStep(0);
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      const snapshot = liveMode ? reviewSnapshot : null;
      const request = snapshot
        ? {
            method: snapshot.method,
            destination: snapshot.destination,
            amount: snapshot.amount,
          }
        : { method, destination: destination.trim(), amount };
      const fallbackFee = snapshot?.quote?.fee ?? fee;
      const fallbackNet = snapshot?.quote?.net ?? net;
      if (liveMode) {
        if (!snapshot?.quote) {
          setReviewSnapshot(null);
          setError('Review the current withdrawal terms again.');
          setStep(0);
          return;
        }
        const quoted = snapshot.quote;
        // Re-quote right before submit so the review totals match the server's current terms.
        const fresh = await fetchWithdrawalQuote(request.amount);
        if (fresh.w9Required) {
          setLiveQuote(fresh);
          setReviewSnapshot(null);
          setError('Form W-9 required before your next withdrawal can be approved.');
          setStep(0);
          return;
        }
        if (
          Math.abs(fresh.amount - request.amount) >= 0.005 ||
          fresh.fee !== quoted.fee ||
          fresh.net !== quoted.net ||
          fresh.allowance !== quoted.allowance ||
          fresh.freeRemaining !== quoted.freeRemaining ||
          fresh.extraWithdrawalFee !== quoted.extraWithdrawalFee ||
          fresh.availableBalance < request.amount ||
          request.amount <= 0
        ) {
          setLiveQuote(fresh);
          setReviewSnapshot(null);
          setError('Withdrawal terms were updated from the server. Review the new fee and submit again.');
          setStep(0);
          return;
        }
      }
      // Live mode waits for request_withdrawal before showing the pending-review receipt.
      const result = await submitWithdrawal(request);
      if (!result.ok) {
        setError(result.reason ?? 'Withdrawal request could not be submitted.');
        return;
      }
      await backend.refresh().catch(() => {});
      setSubmitted({
        id: result.id ?? 'wd_request',
        method: request.method,
        destination: request.destination,
        amount: result.amount ?? request.amount,
        fee: result.fee ?? fallbackFee,
        net: result.net ?? fallbackNet,
        createdAt: result.createdAt ?? Date.now(),
      });
      setStep(2);
      toast(`Withdrawal request submitted. ${money(result.net ?? fallbackNet)} is pending review.`, 'success');
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Withdrawal request could not be submitted.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={ui.withdrawOpen}
      onClose={closeWithdraw}
      size="lg"
      labelledBy="withdraw-title"
      className="money-modal"
    >
      <div className="modal-head">
        <div>
          <span className="eyebrow">WALLET // WITHDRAWAL</span>
          <h2 id="withdraw-title">Withdraw your prizes</h2>
        </div>
        <ModalClose onClose={closeWithdraw} />
      </div>

      <div className="modal-body">
        <StepIndicator steps={STEPS} current={step} className="modal-steps" />

        {step === 0 && (
          <div className="withdraw-step">
            <div className="withdraw-grid">
              <div className="withdraw-left">
                <div className="withdraw-balance-summary" aria-label="Withdrawal balance summary">
                  <div>
                    <span>Playable Balance</span>
                    <strong>{money(playableBalance)}</strong>
                  </div>
                  <div>
                    <span>Unplayed Deposit Balance (1x Playthrough Required)</span>
                    <strong>{money(unplayedDepositBalance)}</strong>
                  </div>
                  <div>
                    <span>Available to Withdraw</span>
                    <strong className="emerald">{money(available)}</strong>
                  </div>
                </div>
                <div className="w9-progress-card">
                  <div className="fee-disclosure-head">
                    <span className="eyebrow">IRS W-9 &amp; 1099 REPORTING PROGRESS</span>
                    <span className={`badge ${w9Verified ? 'badge-cyan' : w9Blocked ? 'badge-crimson' : 'badge-amber'}`}>
                      {w9Verified ? 'W-9 VERIFIED' : w9Blocked ? 'W-9 REQUIRED' : `${w9ProgressPct.toFixed(0)}% OF THRESHOLD`}
                    </span>
                  </div>
                  <div className="w9-progress-labels">
                    <span>Annual Net Winnings: <strong>{money(annualNet)}</strong></span>
                    <span>IRS Threshold: <strong>{money(irsThreshold)}</strong></span>
                  </div>
                  <div
                    className="w9-progress-track"
                    role="progressbar"
                    aria-label="IRS W-9 threshold progress"
                    aria-valuemin={0}
                    aria-valuemax={irsThreshold}
                    aria-valuenow={annualNet}
                  >
                    <span
                      className={w9Blocked ? 'danger' : w9EarlyWarning ? 'warning' : ''}
                      style={{ width: `${w9ProgressPct}%` }}
                    />
                  </div>
                  <div className="w9-progress-meta">
                    <span>{Math.min(100, w9ProgressPct).toFixed(0)}% toward {money(irsThreshold)}</span>
                    <span>80% early-warning trigger: {money(warningThreshold)}</span>
                  </div>
                  {w9EarlyWarning && (
                    <div className="w9-early-warning" role="status">
                      <ShieldAlert size={15} />
                      <span>
                        <strong>Early warning:</strong> your {new Date().getFullYear()} annual net winnings ({money(annualNet)})
                        reached 80% of the {money(irsThreshold)} IRS W-9 reporting threshold. Submit your
                        Electronic Form W-9 before reaching {money(irsThreshold)} to avoid a withdrawal lock.
                      </span>
                    </div>
                  )}
                  {w9Blocked && (
                    <div className="w9-early-warning danger" role="alert">
                      <ShieldAlert size={15} />
                      <span>
                        <strong>Withdrawal locked:</strong> annual net winnings reached the {money(irsThreshold)}
                        IRS W-9 threshold and your W-9 status is not verified. Complete the Electronic Form W-9 below.
                      </span>
                    </div>
                  )}
                </div>
                <div className="field-block">
                  <span className="field-label">Withdrawal amount</span>
                  <div className="money-input">
                    <span className="money-prefix">$</span>
                    <input
                      id="withdraw-amount"
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      aria-label="Withdrawal amount (USD)"
                      value={amountStr}
                      onChange={(event) => {
                        const next = event.target.value.replace(/[^0-9.]/g, '');
                        setAmountStr(next);
                        setError('');
                      }}
                      placeholder="0.00"
                    />
                    <button
                      type="button"
                      className="money-max"
                      onClick={() => {
                        setAmountStr(available.toFixed(2));
                        setError('');
                      }}
                    >
                      MAX
                    </button>
                  </div>
                  <div className="quick-row">
                    {QUICK.filter((value) => value <= Math.max(available, 0)).map((value) => (
                      <button
                        key={value}
                        type="button"
                        className={`mini-chip ${amountStr === String(value) ? 'active' : ''}`}
                        onClick={() => {
                          setAmountStr(String(value));
                          setError('');
                        }}
                      >
                        {money(value)}
                      </button>
                    ))}
                    <span className="field-hint inline">
                      Available Cash {money(available)} ·{' '}
                      {liveMode && !currentQuote ? 'Loading limits…' : 'Minimum $0.00 · any positive amount'}
                    </span>
                  </div>
                  {amountMessage && <p className="field-hint danger">{amountMessage}</p>}
                  <div className="withdraw-bucket-note">
                    <Info size={14} />
                    <span>
                      Only <strong>Available Cash</strong> can be withdrawn to your linked payout bank account.
                      {playCredits > 0 && (
                        <>
                          {' '}
                          Your <strong>{money(playCredits)} Play Credits</strong> are non-withdrawable —
                          they are applied first on paid entries and never count toward withdrawals.
                        </>
                      )}
                    </span>
                  </div>
                  {showCreatorNotice && (
                    <div className="withdraw-bucket-note withdraw-creator-note">
                      <BadgeCheck size={14} />
                      <span>
                        <strong>Creator Match Commission • 0x Play-Through</strong> —{' '}
                        {creatorCash > 0
                          ? `${money(creatorCash)} is already inside your Available Cash and is 100% eligible to withdraw now 1:1.`
                          : 'your creator commissions land in Available Cash with zero play-through and are 100% eligible to withdraw now 1:1.'}
                        {creatorPaused && ' Your code is paused: new credits are blocked until reactivated.'}
                      </span>
                    </div>
                  )}
                </div>

                <div className="field-block">
                  <span className="field-label">Withdrawal method</span>
                  <div className="method-toggle" role="group" aria-label="Withdrawal method">
                    <span className={`method-thumb ${method === 'venmo' ? 'right' : ''}`} />
                    <button
                      type="button"
                      className={method === 'paypal' ? 'active' : ''}
                      onClick={() => handleMethod('paypal')}
                      aria-pressed={method === 'paypal'}
                    >
                      <span className="method-glyph paypal">PP</span>
                      <span>
                        <strong>PayPal</strong>
                        <em>Email withdrawal</em>
                      </span>
                    </button>
                    <button
                      type="button"
                      className={method === 'venmo' ? 'active' : ''}
                      onClick={() => handleMethod('venmo')}
                      aria-pressed={method === 'venmo'}
                    >
                      <span className="method-glyph venmo">V</span>
                      <span>
                        <strong>Venmo</strong>
                        <em>@username or U.S. phone</em>
                      </span>
                    </button>
                  </div>
                </div>

                <label className="field-block" htmlFor="withdraw-destination">
                  <span className="field-label">
                    {method === 'paypal' ? 'PayPal email' : 'Venmo @username or U.S. phone number'}
                  </span>
                  <div className={`input-with-icon ${destinationMessage ? 'invalid' : ''}`}>
                    {method === 'paypal' ? <Mail size={16} /> : <Smartphone size={16} />}
                    <input
                      id="withdraw-destination"
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      value={destination}
                      onChange={(event) => {
                        setDestination(event.target.value);
                        setError('');
                      }}
                      placeholder={
                        method === 'paypal'
                          ? 'you@example.com'
                          : '@yourhandle or (415) 555-0132'
                      }
                    />
                  </div>
                  {destinationMessage ? (
                    <p className="field-hint danger">{destinationMessage}</p>
                  ) : (
                    <p className="field-hint">
                      Your linked payout bank account must match your verified legal name.
                    </p>
                  )}
                </label>

                <div className="name-match">
                  <span className="name-match-icon">
                    <ShieldCheck size={18} />
                  </span>
                  <div>
                    <strong>Your linked payout bank account must match your verified legal name.</strong>
                    <span>
                      Verified payout account holder: <b>{accountHolder}</b>. Mismatched names delay or
                      block withdrawal.
                    </span>
                  </div>
                </div>
              </div>

              <div className="withdraw-right">
                <div className="policy-card">
                  <div className="fee-disclosure-head">
                    <span className="eyebrow">WITHDRAWAL POLICY</span>
                    <span className={`badge ${isVip ? 'vip-gold-badge' : 'badge-cyan'}`}>
                      {isVip
                        ? liveMode
                          ? 'VIP PASS'
                          : `${tierName.toUpperCase()} · ${pctLabel(plan.cashbackPct)} CASHBACK`
                        : 'STANDARD'}
                    </span>
                  </div>
                  {liveMode && !currentQuote && !quoteError && (
                    <p className="fee-note">Loading current limits, fees, and allowance from the server…</p>
                  )}
                  {liveMode && quoteError && (
                    <div className="form-error" role="alert">
                      <Info size={15} />
                      {quoteError}
                    </div>
                  )}
                  {showPolicyDetails && (
                    <>
                  <div className="policy-highlight">
                    <span className="policy-number">{freeRemaining === null ? '∞' : allowance ?? 0}</span>
                    <div>
                      <strong>
                        {freeRemaining === null
                          ? 'Unlimited free standard withdrawals'
                          : `Free standard withdrawal${allowance === 1 ? '' : 's'} every month`}
                      </strong>
                      <span>$0.00 fee · arrives in 1–5 business days after approval</span>
                    </div>
                  </div>
                  <ul className="policy-list">
                    <li>
                      <span>Additional withdrawals this month</span>
                      <strong>{money(EXTRA_WITHDRAWAL_FEE)} each</strong>
                    </li>
                    <li>
                      <span>Free withdrawals remaining</span>
                      <strong className={freeRemaining === null || freeRemaining > 0 ? 'emerald' : 'amber'}>
                        {freeRemaining === null ? 'Unlimited (VIP perk)' : `${freeRemaining} of ${allowance ?? 0}`}
                      </strong>
                    </li>
                    <li>
                      <span>Payout network</span>
                      <strong>Payment Processor</strong>
                    </li>
                    <li>
                      <span>Request status after submit</span>
                      <strong>Pending Review</strong>
                    </li>
                  </ul>
                  <div className="policy-fee-now">
                    <span>{fee === 0 ? 'Withdrawal Fee: $0.00 (Covered by VANTA)' : 'Withdrawal Fee'}</span>
                    <strong className={fee === 0 ? 'emerald' : 'amber'}>{fee === 0 ? '$0.00' : money(fee)}</strong>
                  </div>
                  <p className="fee-note">
                    {freeRemaining === null
                      ? `${liveMode ? 'VIP Pass' : tierName} perk: unlimited free standard withdrawals — no withdrawal fee applies this month or any month.`
                      : fee === 0
                        ? 'You are using one of your free standard withdrawals for this month. VANTA covers the Payment Processor payout fee.'
                        : `Your free withdrawal allowance is used. A ${money(EXTRA_WITHDRAWAL_FEE)} fee applies to each additional withdrawal this month; VANTA covers the Payment Processor payout fee.`}
                  </p>
                    </>
                  )}
                </div>
                {showPolicyDetails && (
                <div className="payout-preview">
                  <span>You&apos;ll receive</span>
                  <strong>{money(net)}</strong>
                  <em>
                    {money(amount)} requested − {money(fee)} fee
                  </em>
                </div>
                )}
              </div>
            </div>

            {w9Blocked && (liveMode ? currentQuote : w9Row) && (
              <div className="w9-gate" role="status">
                <div className="w9-gate-banner">
                  <ShieldAlert size={18} />
                  <div>
                    <strong>W-9 Required — submit before your next withdrawal can be approved.</strong>
                    <span>
                      {liveMode && currentQuote ? (
                        <>
                          Your {currentQuote.taxYear} Net Prizes ({money(currentQuote.netWinnings)}) or
                          Affiliate Commissions ({money(currentQuote.affiliateCommissions)}) reached the{' '}
                          {money(currentQuote.w9Threshold)} reporting threshold. Complete the digital Form W-9
                          below to unlock withdrawal approval.
                        </>
                      ) : w9Row ? (
                        <>
                          Your {new Date().getFullYear()} Net Prizes ({money(w9Row.netWinnings)}) or
                          Affiliate Commissions ({money(w9Row.affiliateCommissions)}) reached the{' '}
                          {money(w9Row.threshold)} reporting threshold. Complete the digital Form W-9
                          below to unlock withdrawal approval.
                        </>
                      ) : null}
                    </span>
                  </div>
                </div>
                <W9Form
                  prefillName={liveMode ? (backend.profile?.display_name || backend.profile?.username || '') : db.profile.legalName}
                  submitLabel="Submit W-9 & Unlock Withdrawals"
                  onDone={
                    liveMode
                      ? () => {
                          void fetchLiveQuote(amount);
                        }
                      : undefined
                  }
                />
              </div>
            )}
            {!w9Blocked && (liveMode ? currentQuote?.w9OnFile : w9Row?.hasW9) && (
              <div className="w9-onfile">
                <ShieldCheck size={14} /> Form W-9 on file for{' '}
                {liveMode ? (currentQuote?.taxYear ?? new Date().getFullYear()) : new Date().getFullYear()} —
                withdrawal approval is cleared.
              </div>
            )}

            {error && (
              <div className="form-error" role="alert">
                <Info size={15} />
                {error}
              </div>
            )}

            <div className="modal-foot">
              <button type="button" className="btn btn-ghost" onClick={closeWithdraw}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!canContinue}
                onClick={goReview}
              >
                {w9Blocked
                  ? 'Form W-9 Required'
                  : liveMode && !liveTermsReady
                    ? quoteError
                      ? 'Live terms unavailable'
                      : 'Loading live terms…'
                    : 'Review Withdrawal'}
                <ArrowRight size={16} />
              </button>
            </div>
          </div>
        )}

        {step === 1 && (
          <div className="withdraw-review">
            <div className="review-grid">
              <div className="review-card">
                <span className="eyebrow">WITHDRAWAL SUMMARY</span>
                <dl className="review-rows">
                  <div>
                    <dt>Method</dt>
                    <dd>{reviewMethod === 'paypal' ? 'PayPal' : 'Venmo'}</dd>
                  </div>
                  <div>
                    <dt>Destination</dt>
                    <dd className="mono">{reviewDestination}</dd>
                  </div>
                  <div>
                    <dt>Account holder</dt>
                    <dd>{reviewAccountHolder}</dd>
                  </div>
                  <div>
                    <dt>Withdrawal amount</dt>
                    <dd>{money(reviewAmount)}</dd>
                  </div>
                  <div>
                    <dt>Withdrawal Fee: {reviewFee === 0 ? '$0.00 (Covered by VANTA)' : money(reviewFee)}</dt>
                    <dd className={reviewFee === 0 ? 'emerald' : 'amber'}>{money(reviewFee)}</dd>
                  </div>
                  <div className="review-total">
                    <dt>You&apos;ll receive</dt>
                    <dd>{money(reviewNet)}</dd>
                  </div>
                </dl>
              </div>
              <div className="review-side">
                <div className="review-side-item">
                  <Clock size={17} />
                  <div>
                    <strong>1–5 business days</strong>
                    <span>After approval, funds arrive in your {reviewMethod === 'paypal' ? 'PayPal' : 'Venmo'} account.</span>
                  </div>
                </div>
                <div className="review-side-item">
                  <Landmark size={17} />
                  <div>
                    <strong>Pending Review</strong>
                    <span>Your request is logged in the ledger now. An admin reviews and releases payment.</span>
                  </div>
                </div>
                <div className="name-match compact">
                  <ShieldCheck size={17} />
                  <span>
                    Account holder <b>{reviewAccountHolder}</b> must match your{' '}
                    {reviewMethod === 'paypal' ? 'PayPal' : 'Venmo'} account.
                    {liveMode && !reviewQuote?.w9OnFile
                      ? ' Your Form W-9 legal name is used for tax reporting once submitted.'
                      : ''}
                  </span>
                </div>
              </div>
            </div>

            {error && (
              <div className="form-error" role="alert">
                <Info size={15} />
                {error}
              </div>
            )}

            <div className="modal-foot">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setError('');
                  setReviewSnapshot(null);
                  setStep(0);
                }}
                disabled={submitting}
              >
                <ArrowLeft size={16} />
                Back
              </button>
              <button
                type="button"
                className="btn btn-cash"
                onClick={() => {
                  void handleSubmit();
                }}
                disabled={submitting || w9Blocked}
              >
                <ArrowUpRight size={17} />
                {submitting ? 'Submitting…' : w9Blocked ? 'Form W-9 Required' : 'Submit Withdrawal Request'}
              </button>
            </div>
          </div>
        )}

        {step === 2 && submitted && (
          <div className="receipt-step">
            <div className="receipt-hero">
              <span className="success-orb">
                <CheckCircle2 size={34} />
              </span>
              <div>
                <h3>Request received. Pending review.</h3>
                <p>
                  {money(submitted.net)} is on its way to your{' '}
                  {submitted.method === 'paypal' ? 'PayPal' : 'Venmo'} after approval. You can
                  track this request in your wallet ledger.
                </p>
              </div>
            </div>

            <div className="receipt-card">
              <div className="receipt-head">
                <div>
                  <span className="eyebrow">WITHDRAWAL REQUEST</span>
                  <strong className="mono">{submitted.id.replace(/_/g, '-').toUpperCase()}</strong>
                </div>
                <div className="receipt-meta">
                  <span>{formatDateTime(submitted.createdAt)}</span>
                  <span>1–5 business days after approval</span>
                </div>
              </div>
              <dl className="fee-rows receipt-rows">
                <div>
                  <dt>Method</dt>
                  <dd>{submitted.method === 'paypal' ? 'PayPal' : 'Venmo'}</dd>
                </div>
                <div>
                  <dt>Destination</dt>
                  <dd>{submitted.destination}</dd>
                </div>
                <div>
                  <dt>Withdrawal amount</dt>
                  <dd>{money(submitted.amount)}</dd>
                </div>
                <div>
                  <dt>Withdrawal Fee</dt>
                  <dd>
                    {submitted.fee === 0
                      ? 'Withdrawal Fee: $0.00 (Covered by VANTA)'
                      : money(submitted.fee)}
                  </dd>
                </div>
                <div className="fee-total">
                  <dt>Net withdrawal</dt>
                  <dd>{money(submitted.net)}</dd>
                </div>
              </dl>
              <div className="receipt-status-row">
                <span className="status-pill amber">
                  <span className="status-dot" /> PENDING REVIEW
                </span>
                <span className="mono-muted">Updated in transaction ledger</span>
              </div>
            </div>

            <div className="modal-foot receipt-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  closeWithdraw();
                  navigate('/wallet');
                }}
              >
                View Wallet
              </button>
              <button type="button" className="btn btn-primary" onClick={closeWithdraw}>
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
