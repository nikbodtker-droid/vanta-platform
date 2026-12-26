import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  CreditCard,
  Download,
  Info,
  Landmark,
  Loader2,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { breakerNotice, emergencyControlsOf } from '../lib/emergency';
import { achDepositFee, pctLabel } from '../lib/fees';
import {
  backendErrorMessage,
  createCardCheckout,
  fetchDepositQuote,
  type DepositQuote,
} from '../lib/backend';
import { addBusinessDays, formatDate, money, round2 } from '../lib/format';
import type { DepositMethod } from '../types';
import { PENDING_METHOD } from '../lib/walletPending';
import { Modal, ModalClose, StepIndicator } from './ui';

const QUICK_AMOUNTS = [10, 25, 50, 100];
const STEPS_ACH = ['Amount', 'Authorize ACH', 'Receipt'];
const STEPS_CARD = ['Amount', 'Verify Card', 'Receipt'];

interface Receipt {
  reference: string;
  method: DepositMethod;
  amount: number;
  fee: number;
  total: number;
  createdAt: number;
  clearsBy: number;
}

function randomReference(method: DepositMethod): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789';
  let mid = '';
  for (let i = 0; i < 6; i += 1) mid += chars[Math.floor(Math.random() * chars.length)];
  return method === 'card' ? `CARD-VRF-${mid}` : `GC-ACH-${mid}`;
}

function buildReceiptHtml(receipt: Receipt, feeNote: string): string {
  const isCard = receipt.method === 'card';
  const methodLine = isCard ? PENDING_METHOD.card : PENDING_METHOD.ach;
  const title = isCard ? 'VANTA Card Deposit Receipt' : 'VANTA ACH Deposit Receipt';
  const rail = isCard ? 'Card Deposit' : 'ACH Deposit';
  const heading = isCard ? 'Card deposit under review' : 'Deposit initiated';
  const totalLabel = isCard ? 'Total Card Charge' : 'Total Bank Debit';
  const feeRow = isCard
    ? '<tr><td>Card Processing Fee</td><td>$0.00</td></tr>'
    : `<tr><td>${feeNote}</td><td>${money(receipt.fee)}</td></tr>`;
  const note = isCard
    ? `Funds are not yet available to play or withdraw until card verification completes and the hold settles into Available Cash. This is a sandbox receipt. No real card charge occurred.`
    : `Funds are not yet available to play or withdraw until the ACH debit clears and settles into Available Cash. The ACH processing fee is paid at checkout and is not added to your wallet balance. This is a sandbox receipt. No real bank debit occurred.`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${title} ${receipt.reference}</title>
<style>
  body { margin: 0; padding: 40px; background: #0e0e10; color: #f5f5f7; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif; }
  .card { max-width: 620px; margin: 0 auto; background: #18181c; border: 1px solid #26262b; border-radius: 12px; padding: 34px; }
  .brand { font-size: 22px; font-weight: 800; letter-spacing: .14em; color: #ff4655; }
  .muted { color: #8e8e93; font-size: 13px; }
  h1 { font-size: 24px; margin: 22px 0 4px; }
  table { width: 100%; border-collapse: collapse; margin-top: 24px; }
  td { padding: 13px 0; border-bottom: 1px solid rgba(255,255,255,.09); font-size: 14px; }
  td:last-child { text-align: right; font-family: ui-monospace, Menlo, monospace; font-weight: 600; }
  tr.total td { border-bottom: none; padding-top: 18px; font-size: 17px; font-weight: 800; color: #e5a93b; }
  .status { display: inline-block; margin-top: 22px; padding: 8px 12px; border-radius: 999px; background: rgba(229,169,59,.12); color: #e5a93b; font-size: 12px; font-weight: 700; letter-spacing: .06em; }
  .note { margin-top: 18px; color: #8e8e93; font-size: 12px; line-height: 1.6; }
</style>
</head>
<body>
  <div class="card">
    <div class="brand">VANTA.</div>
    <div class="muted">Skill Arena · ${rail} Receipt (Sandbox)</div>
    <h1>${heading}</h1>
    <div class="muted">Receipt ${receipt.reference} · ${new Date(receipt.createdAt).toLocaleString('en-US')}</div>
    <table>
      <tr><td>Wallet Deposit Credit</td><td>${money(receipt.amount)}</td></tr>
      ${feeRow}
      <tr class="total"><td>${totalLabel}</td><td>${money(receipt.total)}</td></tr>
    </table>
    <div class="status">PENDING · ${methodLine}</div>
    <p class="note">Estimated clearing date: ${formatDate(receipt.clearsBy)}. ${note}</p>
  </div>
</body>
</html>`;
}

export function DepositModal() {
  const { db, ui, closeDeposit, recordDeposit, toast } = useApp();
  const backend = useBackend();
  const navigate = useNavigate();

  const [step, setStep] = useState(0);
  const [method, setMethod] = useState<DepositMethod>('gocardless_ach');
  const [amountStr, setAmountStr] = useState('50');
  const [authorized, setAuthorized] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [receiptNotice, setReceiptNotice] = useState('');
  const [pendingCheckout, setPendingCheckout] = useState<{ ledgerId: string; reference: string } | null>(null);
  const [redirecting, setRedirecting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [liveQuote, setLiveQuote] = useState<DepositQuote | null>(null);
  const [authQuote, setAuthQuote] = useState<DepositQuote | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState('');
  const [quoteTick, setQuoteTick] = useState(0);
  const quoteSeq = useRef(0);
  const redirectingRef = useRef(false);
  const liveMode = backend.signedIn;
  const emergencyControls =
    liveMode && backend.emergencyControls ? backend.emergencyControls : emergencyControlsOf(db.settings);
  const depositPaused = emergencyControls.pauseDeposits;
  const depositPauseNotice = breakerNotice(emergencyControls, 'pauseDeposits');

  useEffect(() => {
    if (ui.depositOpen) {
      setStep(0);
      setMethod('gocardless_ach');
      setAmountStr(ui.depositPreset ? String(ui.depositPreset) : '50');
      setAuthorized(false);
      setProcessing(false);
      setReceipt(null);
      setReceiptNotice('');
      setPendingCheckout(null);
      setRedirecting(false);
      redirectingRef.current = false;
      setSubmitError('');
      setLiveQuote(null);
      setAuthQuote(null);
      setQuoteError('');
      setQuoteLoading(false);
    }
  }, [ui.depositOpen, ui.depositPreset]);

  // Refresh live terms while the modal is open, and when the window regains focus.
  useEffect(() => {
    if (!ui.depositOpen || !liveMode) return undefined;
    const refresh = () => setQuoteTick((tick) => tick + 1);
    window.addEventListener('focus', refresh);
    const interval = window.setInterval(refresh, 15000);
    return () => {
      window.removeEventListener('focus', refresh);
      window.clearInterval(interval);
    };
  }, [ui.depositOpen, liveMode]);

  const parsed = Number.parseFloat(amountStr);
  const hasValue = amountStr.trim() !== '' && Number.isFinite(parsed);
  const amount = hasValue ? round2(parsed) : 0;
  const isAch = method === 'gocardless_ach';

  // Live: limits and fees come from the server quote RPC (current platform settings).
  // Demo (signed out): keep the local sandbox settings.
  useEffect(() => {
    if (!ui.depositOpen || !liveMode) {
      quoteSeq.current += 1;
      setLiveQuote(null);
      setQuoteLoading(false);
      setQuoteError('');
      return undefined;
    }
    const seq = ++quoteSeq.current;
    setQuoteLoading(true);
    setQuoteError('');
    const timer = window.setTimeout(() => {
      void fetchDepositQuote(method, amount)
        .then((quote) => {
          if (seq !== quoteSeq.current) return;
          setLiveQuote(quote);
          setQuoteError('');
        })
        .catch((err) => {
          if (seq !== quoteSeq.current) return;
          setLiveQuote(null);
          setQuoteError(backendErrorMessage(err));
        })
        .finally(() => {
          if (seq === quoteSeq.current) setQuoteLoading(false);
        });
    }, 140);
    return () => window.clearTimeout(timer);
  }, [ui.depositOpen, liveMode, method, amount, quoteTick]);

  // Live mode never shows local/demo limits or fees: display only a quote that matches the
  // current amount and method. Hide values while a new quote loads or after an error.
  const liveCurrentQuote =
    liveMode &&
    liveQuote &&
    liveQuote.method === (isAch ? 'gocardless_ach' : 'card') &&
    Math.abs(liveQuote.amount - amount) < 0.005
      ? liveQuote
      : null;
  const limitsKnown = !liveMode || Boolean(liveCurrentQuote);
  const MIN_DEPOSIT = liveMode ? (liveCurrentQuote?.minDeposit ?? 0) : db.settings.minDeposit;
  const MAX_DEPOSIT = liveMode ? (liveCurrentQuote?.maxDeposit ?? 0) : db.settings.maxDeposit;
  const achFeePct = liveMode ? (liveCurrentQuote?.achFeePct ?? 0) : db.settings.achFeePct;
  const achFeeCap = liveMode ? (liveCurrentQuote?.achFeeCap ?? 0) : db.settings.achFeeCap;
  const quickList = limitsKnown
    ? QUICK_AMOUNTS.filter((value) => value >= MIN_DEPOSIT && value <= MAX_DEPOSIT)
    : [];
  const quickAmounts = limitsKnown ? (quickList.length > 0 ? quickList : [MIN_DEPOSIT]) : [];
  const belowMin = limitsKnown && hasValue && amount < MIN_DEPOSIT;
  const aboveMax = limitsKnown && hasValue && amount > MAX_DEPOSIT;
  const amountValid = limitsKnown && hasValue && amount >= MIN_DEPOSIT && amount <= MAX_DEPOSIT;
  // Card deposits carry no processing fee in sandbox; ACH uses the server/current fee.
  const fee = liveMode ? (liveCurrentQuote?.fee ?? 0) : isAch ? achDepositFee(amount, db.settings) : 0;
  const total = liveMode ? (liveCurrentQuote?.total ?? 0) : round2(amount + fee);
  const liveTermsReady = !liveMode || Boolean(liveCurrentQuote && !quoteLoading && !quoteError);
  const steps = isAch ? STEPS_ACH : STEPS_CARD;
  // Freeze the quote shown on the authorization step. A background refresh must not change the
  // displayed total without sending the user back; authorize compares the fresh quote to this snapshot.
  const displayAchFeePct = step === 1 && authQuote ? authQuote.achFeePct : achFeePct;
  const displayAchFeeCap = step === 1 && authQuote ? authQuote.achFeeCap : achFeeCap;
  const displayFee = step === 1 && authQuote ? authQuote.fee : fee;
  const displayTotal = step === 1 && authQuote ? authQuote.total : total;
  const receiptAchFeePct = authQuote?.achFeePct ?? achFeePct;
  const receiptAchFeeCap = authQuote?.achFeeCap ?? achFeeCap;

  const changeAmount = (next: string) => {
    setAmountStr(next);
    setAuthorized(false);
    setAuthQuote(null);
  };

  const changeMethod = (next: DepositMethod) => {
    if (next === method) return;
    setMethod(next);
    setAuthorized(false);
    setAuthQuote(null);
  };

  const goAuthorize = () => {
    if (!amountValid) return;
    if (liveMode && (!liveTermsReady || !liveCurrentQuote)) return;
    setSubmitError('');
    setAuthorized(false);
    setAuthQuote(liveMode ? liveCurrentQuote : null);
    setStep(1);
  };

  const handleBack = () => {
    setAuthorized(false);
    setAuthQuote(null);
    setStep(0);
  };

  const authorize = async () => {
    if (!authorized || processing) return;
    if (!liveMode && !amountValid) return;
    setProcessing(true);
    setSubmitError('');
    try {
      const quoted = liveMode ? (authQuote ?? liveCurrentQuote) : null;
      if (liveMode) {
        if (
          !quoted ||
          quoted.method !== (isAch ? 'gocardless_ach' : 'card') ||
          Math.abs(quoted.amount - amount) >= 0.005
        ) {
          setAuthQuote(null);
          setAuthorized(false);
          setStep(0);
          setSubmitError('Deposit terms changed. Review the current total, then authorize again.');
          return;
        }
        // Re-quote right before charging so the authorized total matches the server's current terms.
        const fresh = await fetchDepositQuote(method, amount);
        if (
          fresh.method !== quoted.method ||
          fresh.fee !== quoted.fee ||
          fresh.total !== quoted.total ||
          fresh.minDeposit !== quoted.minDeposit ||
          fresh.maxDeposit !== quoted.maxDeposit ||
          amount < fresh.minDeposit ||
          amount > fresh.maxDeposit
        ) {
          setLiveQuote(fresh);
          setQuoteError('');
          setAuthQuote(null);
          setAuthorized(false);
          setStep(0);
          setSubmitError(
            amount < fresh.minDeposit || amount > fresh.maxDeposit
              ? 'The server deposit limits changed. Enter a new amount, then continue.'
              : 'Deposit terms were updated from the server. Review the new total, then authorize again.',
          );
          return;
        }
      }
      const clientReference = randomReference(method);
      const createdAt = Date.now();
      const expectedFee = liveMode ? (quoted?.fee ?? 0) : fee;
      const expectedTotal = liveMode ? (quoted?.total ?? 0) : total;
      // Live mode waits for the server approval RPC before a success receipt can appear.
      const recorded = await recordDeposit(amount, expectedFee, clientReference, method);
      if (!recorded.ok) {
        setSubmitError(recorded.message ?? 'The server did not approve this deposit.');
        return;
      }
      let checkoutNotice = '';
      if (method === 'card' && liveMode && recorded.ledgerId) {
        try {
          const checkout = await createCardCheckout(recorded.ledgerId);
          redirectingRef.current = true;
          setRedirecting(true);
          window.location.assign(checkout.url);
          return;
        } catch (error) {
          redirectingRef.current = false;
          setRedirecting(false);
          const code = (error as { code?: string } | null)?.code ?? '';
          // Missing processor credentials keep the existing pending-hold / staff-review path.
          if (code !== 'CARD_PROCESSOR_NOT_CONFIGURED') {
            setPendingCheckout({
              ledgerId: recorded.ledgerId,
              reference: recorded.reference ?? clientReference,
            });
            checkoutNotice = backendErrorMessage(error);
          }
        }
      }
      await backend.refresh().catch(() => {});
      const nextReceipt: Receipt = {
        reference: recorded.reference ?? clientReference,
        method,
        amount,
        fee: recorded.fee ?? expectedFee,
        total: recorded.total ?? expectedTotal,
        createdAt: recorded.createdAt ?? createdAt,
        clearsBy: recorded.clearsAt ?? addBusinessDays(recorded.createdAt ?? createdAt, isAch ? 5 : 2),
      };
      setReceipt(nextReceipt);
      setReceiptNotice(checkoutNotice);
      setStep(2);
      if (checkoutNotice) {
        toast(checkoutNotice, 'error');
      } else {
        toast(
          isAch
            ? `Deposit initiated. ${money(nextReceipt.amount)} is pending GoCardless ACH clearing in Pending.`
            : `Card deposit received. ${money(nextReceipt.amount)} is on hold for verification review in Pending.`,
          'success',
        );
      }
    } catch (error) {
      setSubmitError(
        error instanceof Error && error.message
          ? error.message
          : 'The server did not approve this deposit. Try again.',
      );
    } finally {
      // Keep the modal busy while the browser navigates to Polar so a second click cannot create another hold.
      if (!redirectingRef.current) {
        setProcessing(false);
        setRedirecting(false);
      }
    }
  };

  const retryCardCheckout = async () => {
    if (!pendingCheckout || processing) return;
    setProcessing(true);
    setReceiptNotice('');
    try {
      const checkout = await createCardCheckout(pendingCheckout.ledgerId);
      redirectingRef.current = true;
      setRedirecting(true);
      window.location.assign(checkout.url);
    } catch (error) {
      redirectingRef.current = false;
      setRedirecting(false);
      const code = (error as { code?: string } | null)?.code ?? '';
      setReceiptNotice(
        code === 'CARD_PROCESSOR_NOT_CONFIGURED'
          ? 'Card checkout is not configured yet. Your hold stays pending for staff review.'
          : backendErrorMessage(error),
      );
    } finally {
      if (!redirectingRef.current) {
        setProcessing(false);
        setRedirecting(false);
      }
    }
  };

  const downloadReceipt = () => {
    if (!receipt) return;
    const isCardReceipt = receipt.method === 'card';
    const feeNote = `ACH Processing Fee (${pctLabel(receiptAchFeePct)}, ${money(receiptAchFeeCap)} max)`;
    const blob = new Blob([buildReceiptHtml(receipt, feeNote)], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `VANTA-${isCardReceipt ? 'Card' : 'ACH'}-Receipt-${receipt.reference}.html`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('Itemized receipt downloaded.', 'success');
  };

  const handleClose = () => {
    if (processing) return;
    closeDeposit();
  };

  const feeRows = (
    <dl className="fee-rows">
      <div>
        <dt>Wallet Deposit Credit:</dt>
        <dd>{money(amount)}</dd>
      </div>
      {isAch ? (
        <div>
          <dt>
            ACH Processing Fee ({pctLabel(displayAchFeePct)},{' '}
            {money(displayAchFeeCap)} max):
          </dt>
          <dd>{money(displayFee)}</dd>
        </div>
      ) : (
        <div>
          <dt>Card Processing Fee:</dt>
          <dd>{money(0)}</dd>
        </div>
      )}
      <div className="fee-total">
        <dt>{isAch ? 'Total Bank Debit:' : 'Total Card Charge:'}</dt>
        <dd>{money(displayTotal)}</dd>
      </div>
    </dl>
  );

  return (
    <Modal
      open={ui.depositOpen}
      onClose={handleClose}
      size="lg"
      dismissible={!processing}
      labelledBy="deposit-title"
      className="money-modal"
    >
      <div className="modal-head">
        <div>
          <span className="eyebrow">WALLET // DEPOSIT</span>
          <h2 id="deposit-title">{isAch ? 'Add funds with ACH' : 'Add funds with card'}</h2>
        </div>
        <ModalClose onClose={handleClose} />
      </div>

      <div className="modal-body">
        {depositPaused && (
          <div className="ecb-maintenance-banner" role="alert">
            <span className="ecb-maintenance-icon">
              <AlertTriangle size={20} />
            </span>
            <div>
              <strong>CASH DEPOSITS TEMPORARILY PAUSED</strong>
              <span>{depositPauseNotice}</span>
              <em>New ACH and card deposit checkouts are disabled. Your balance and existing deposits are not changed.</em>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={handleClose}>
              Close
            </button>
          </div>
        )}
        {!depositPaused && <StepIndicator steps={steps} current={step} className="modal-steps" />}

        {!depositPaused && ui.depositNote && step === 0 && (
          <div className="modal-context-note">
            <Info size={16} />
            <span>{ui.depositNote}</span>
          </div>
        )}

        {!depositPaused && step === 0 && (
          <div className="deposit-step">
            <div className="deposit-grid">
              <div className="deposit-left">
                <div className="field-label">Funding method</div>
                <div className="deposit-methods" role="radiogroup" aria-label="Deposit method">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={isAch}
                    className={`deposit-method ${isAch ? 'active' : ''}`}
                    onClick={() => changeMethod('gocardless_ach')}
                  >
                    <span className="deposit-method-icon">
                      <Landmark size={18} />
                    </span>
                    <span className="deposit-method-copy">
                      <strong>Bank transfer (ACH)</strong>
                      <em>GoCardless · clears in up to 5 business days</em>
                    </span>
                    <span className="deposit-method-radio" aria-hidden="true">
                      {isAch && <Check size={13} strokeWidth={3} />}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!isAch}
                    className={`deposit-method ${!isAch ? 'active card' : ''}`}
                    onClick={() => changeMethod('card')}
                  >
                    <span className="deposit-method-icon card">
                      <CreditCard size={18} />
                    </span>
                    <span className="deposit-method-copy">
                      <strong>Debit / credit card</strong>
                      <em>
                        {liveMode
                          ? 'Polar secure checkout · settles automatically after payment'
                          : 'May be held as Card Hold — Under Review'}
                      </em>
                    </span>
                    <span className="deposit-method-radio" aria-hidden="true">
                      {!isAch && <Check size={13} strokeWidth={3} />}
                    </span>
                  </button>
                </div>

                <div className="field-label">Choose an amount</div>
                <div className="amount-tiles">
                  {quickAmounts.length === 0 && (
                    <span className="field-hint">
                      {quoteError ? 'Live deposit amounts unavailable.' : 'Loading live deposit amounts…'}
                    </span>
                  )}
                  {quickAmounts.map((value) => (
                    <button
                      key={value}
                      type="button"
                      className={`amount-tile ${amountStr === String(value) ? 'active' : ''}`}
                      onClick={() => changeAmount(String(value))}
                    >
                      <span className="amount-tile-currency">$</span>
                      {value}
                    </button>
                  ))}
                </div>

                <label className="field-block" htmlFor="deposit-custom">
                  <span className="field-label">Or enter a custom amount</span>
                  <div className={`money-input ${belowMin || aboveMax ? 'invalid' : ''}`}>
                    <span className="money-prefix">$</span>
                    <input
                      id="deposit-custom"
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      value={amountStr}
                      onChange={(event) => {
                        const next = event.target.value.replace(/[^0-9.]/g, '');
                        const parts = next.split('.');
                        changeAmount(
                          parts.length > 2 ? `${parts[0]}.${parts.slice(1).join('')}` : next,
                        );
                      }}
                      placeholder="0.00"
                      aria-describedby="deposit-amount-help"
                    />
                    <span className="money-suffix">USD</span>
                  </div>
                </label>
                <p id="deposit-amount-help" className={`field-hint ${belowMin || aboveMax ? 'danger' : ''}`}>
                  {liveMode && !liveCurrentQuote
                    ? quoteError
                      ? 'Live deposit limits are unavailable.'
                      : 'Loading current deposit limits from the server…'
                    : belowMin
                      ? `Minimum deposit is ${money(MIN_DEPOSIT)}.`
                      : aboveMax
                        ? `Maximum sandbox deposit is ${money(MAX_DEPOSIT)}.`
                        : isAch
                          ? `Minimum ${money(MIN_DEPOSIT)} · ACH deposits clear in up to 5 business days.`
                          : `Minimum ${money(MIN_DEPOSIT)} · Card deposits may be held for verification review.`}
                </p>

                <div className="bank-rail">
                  <span className="bank-rail-icon">
                    {isAch ? <Landmark size={18} /> : <CreditCard size={18} />}
                  </span>
                  <div>
                    {isAch ? (
                      <>
                        <strong>ACH Direct Debit via GoCardless</strong>
                        <span>Connect your U.S. bank account in the secure checkout step.</span>
                      </>
                    ) : liveMode ? (
                      <>
                        <strong>Card payment via Polar</strong>
                        <span>Finish on Polar&apos;s secure checkout. A signed payment webhook settles your hold into Available Cash automatically.</span>
                      </>
                    ) : (
                      <>
                        <strong>Card payment · verification review</strong>
                        <span>Card deposits may be held for payment/verification review before funds unlock.</span>
                      </>
                    )}
                  </div>
                  <span className={`badge ${isAch || !liveMode ? 'badge-amber' : 'badge-cyan'}`}>
                    {isAch || !liveMode ? 'SANDBOX' : 'LIVE'}
                  </span>
                </div>
              </div>

              <div className="deposit-right">
                <div className="fee-disclosure">
                  <div className="fee-disclosure-head">
                    <span className="eyebrow">ITEMIZED FEE DISCLOSURE</span>
                    <span className="live-chip">
                      <span className="live-dot" /> LIVE
                    </span>
                  </div>
                  {(!liveMode || liveCurrentQuote) ? (
                    <>
                      {feeRows}
                      <p className="fee-note">
                        {isAch ? (
                          <>
                            Fee = min(amount × {pctLabel(achFeePct)}, {money(achFeeCap)}{' '}
                            max). The ACH processing fee is paid at checkout and is not added to your
                            wallet balance.                         ACH deposits stay in Transaction History → Pending ({PENDING_METHOD.ach})
                            until they settle into Available Cash.
                          </>
                        ) : liveMode ? (
                          <>
                            No card processing fee. Card deposits stay out of your active balances and
                            appear in Transaction History → Pending as {PENDING_METHOD.card} until
                            Polar confirms payment by signed webhook, then settle automatically into
                            Available Cash.
                          </>
                        ) : (
                          <>
                            No card processing fee in sandbox. Card deposits flagged for
                            payment/verification review stay out of your active balances and appear in
                            Transaction History → Pending as {PENDING_METHOD.card}.
                          </>
                        )}
                      </p>
                    </>
                  ) : (
                    <p className="fee-note">
                      {quoteError
                        ? 'Live deposit terms are unavailable.'
                        : 'Loading current limits and fees from the server…'}
                    </p>
                  )}
                </div>
              </div>
            </div>

            {(submitError || (liveMode && quoteError)) && (
              <div className="form-error" role="alert">
                <Info size={15} />
                {submitError || quoteError}
              </div>
            )}
            <div className="modal-foot">
              <button type="button" className="btn btn-ghost" onClick={handleClose}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!amountValid || (liveMode && !liveTermsReady)}
                onClick={goAuthorize}
              >
                {liveMode && !liveTermsReady
                  ? quoteError
                    ? 'Live terms unavailable'
                    : 'Loading live terms…'
                  : isAch
                    ? 'Continue to Authorization'
                    : 'Continue to Card Review'}
                <ArrowRight size={16} />
              </button>
            </div>
          </div>
        )}

        {!depositPaused && step === 1 && (
          <div className="deposit-step">
            <div className="deposit-grid">
              <div className="deposit-left">
                <div className="checkout-card">
                  <div className="checkout-head">
                    <div className="checkout-brand">
                      <span className="checkout-logo">
                        {isAch ? <Building2 size={19} /> : <CreditCard size={19} />}
                      </span>
                      <div>
                        <strong>{isAch ? 'GoCardless' : liveMode ? 'Polar Checkout' : 'Card Payment'}</strong>
                        <span>
                          {isAch
                            ? 'Secure bank debit checkout'
                            : liveMode
                              ? 'Secure hosted card checkout'
                              : 'Secure card checkout (sandbox)'}
                        </span>
                      </div>
                    </div>
                    <span className={`badge ${!isAch && liveMode ? 'badge-cyan' : 'badge-amber'}`}>
                      {!isAch && liveMode ? 'HOSTED CHECKOUT' : 'SANDBOX CHECKOUT'}
                    </span>
                  </div>
                  <div className="checkout-body">
                    <div className="checkout-row">
                      <span>Payment method</span>
                      <strong>{isAch ? 'ACH Direct Debit' : 'Debit / Credit Card'}</strong>
                    </div>
                    <div className="checkout-row">
                      <span>{isAch ? 'Bank account' : liveMode ? 'Processor' : 'Card'}</span>
                      <strong>
                        {isAch
                          ? 'Checking ···· 4821 (simulated)'
                          : liveMode
                            ? 'Polar secure checkout'
                            : 'Visa ···· 4821 (simulated)'}
                      </strong>
                    </div>
                    <div className="checkout-row">
                      <span>{isAch ? 'Debit amount' : 'Card charge'}</span>
                      <strong className="emerald">{money(displayTotal)}</strong>
                    </div>
                    <div className="checkout-row">
                      <span>Wallet credit</span>
                      <strong>{money(amount)}</strong>
                    </div>
                  </div>
                  <div className="checkout-secure">
                    <Lock size={13} />{' '}
                    {isAch
                      ? 'Simulated checkout — no real bank details are needed.'
                      : liveMode
                        ? "You will enter card details on Polar's secure hosted checkout. Settlement happens automatically after payment confirmation."
                        : 'Simulated checkout — no real card details are needed.'}
                  </div>
                </div>

                <label className={`auth-check ${authorized ? 'checked' : ''}`}>
                  <input
                    type="checkbox"
                    checked={authorized}
                    onChange={(event) => setAuthorized(event.target.checked)}
                  />
                  <span className="custom-check" aria-hidden="true">
                    {authorized && <Check size={15} strokeWidth={3} />}
                  </span>
                  <span>
                    {isAch
                      ? 'I authorize an ACH bank debit for the exact Total Bank Debit above and understand ACH deposits take up to 5 business days to clear before unlocking for play.'
                      : liveMode
                        ? 'I authorize a card charge for the exact Total Card Charge above on Polar\'s secure checkout and understand the hold settles into Available Cash automatically after payment confirmation.'
                        : 'I authorize a card charge for the exact Total Card Charge above and understand card deposits may be held for payment/verification review before unlocking for play or withdrawal.'}
                  </span>
                </label>
              </div>

              <div className="deposit-right">
                <div className="fee-disclosure">
                  <div className="fee-disclosure-head">
                    <span className="eyebrow">ITEMIZED FEE DISCLOSURE</span>
                    <span className="live-chip">
                      <span className="live-dot" /> LIVE
                    </span>
                  </div>
                  {feeRows}
                  <p className="fee-note">
                    {isAch ? (
                      <>
                        Current rate: {pctLabel(displayAchFeePct)} of deposit, capped at{' '}
                        {money(displayAchFeeCap)}. ACH deposits appear in Transaction History
                        → Pending as {PENDING_METHOD.ach} until they settle into Available Cash.
                      </>
                    ) : liveMode ? (
                      <>
                        Card deposits appear in Transaction History → Pending as{' '}
                        {PENDING_METHOD.card} until Polar confirms payment by signed webhook, then
                        settle automatically into Available Cash.
                      </>
                    ) : (
                      <>
                        Card deposits flagged for payment/verification review appear in Transaction
                        History → Pending as {PENDING_METHOD.card} until verification clears and
                        funds move to Available Cash.
                      </>
                    )}
                  </p>
                </div>
              </div>
            </div>

            {submitError && (
              <div className="form-error" role="alert">
                <Info size={15} />
                {submitError}
              </div>
            )}
            <div className="modal-foot">
              <button type="button" className="btn btn-ghost" onClick={handleBack} disabled={processing}>
                <ArrowLeft size={16} />
                Back
              </button>
              <button
                type="button"
                className="btn btn-cash"
                disabled={!authorized || processing}
                onClick={() => {
                  void authorize();
                }}
              >
                {processing ? (
                  <>
                    <Loader2 size={17} className="spin" />
                    {isAch
                      ? 'Confirming with GoCardless…'
                      : redirecting
                        ? 'Redirecting to secure card checkout…'
                        : liveMode
                          ? 'Starting secure card checkout…'
                          : 'Running card verification review…'}
                  </>
                ) : (
                  <>
                    <ShieldCheck size={17} />
                    {isAch
                      ? `Authorize ${money(displayTotal)} via GoCardless`
                      : liveMode
                        ? `Continue to secure card checkout · ${money(displayTotal)}`
                        : `Authorize ${money(displayTotal)} card deposit`}
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        {!depositPaused && step === 2 && receipt && (
          <div className="receipt-step">
            <div className="receipt-hero">
              <span className="success-orb">
                <CheckCircle2 size={34} />
              </span>
              <div>
                <h3>{receipt.method === 'card' ? 'Card deposit under review' : 'Deposit initiated'}</h3>
                <p>
                  {receipt.method === 'card'
                    ? `${money(receipt.amount)} is on hold for card verification review. It appears in Transaction History → Pending as ${PENDING_METHOD.card} and unlocks for play and withdrawal once payment verification clears.`
                    : `${money(receipt.amount)} is pending GoCardless ACH clearing in Transaction History → Pending. It unlocks for play and withdrawal once the bank debit settles (up to 5 business days).`}
                </p>
              </div>
            </div>

            {receiptNotice && (
              <div className="form-error" role="alert">
                <Info size={15} />
                {receiptNotice}
              </div>
            )}

            <div className="receipt-card">
              <div className="receipt-head">
                <div>
                  <span className="eyebrow">VANTA // ITEMIZED RECEIPT</span>
                  <strong>{receipt.reference}</strong>
                </div>
                <div className="receipt-meta">
                  <span>{formatDate(receipt.createdAt)}</span>
                  <span>
                    {receipt.method === 'card'
                      ? 'Card · Verification review'
                      : 'ACH via GoCardless · Sandbox'}
                  </span>
                </div>
              </div>
              <dl className="fee-rows receipt-rows">
                <div>
                  <dt>Wallet Deposit Credit:</dt>
                  <dd>{money(receipt.amount)}</dd>
                </div>
                {receipt.method === 'card' ? (
                  <div>
                    <dt>Card Processing Fee:</dt>
                    <dd>{money(0)}</dd>
                  </div>
                ) : (
                  <div>
                    <dt>
                      ACH Processing Fee ({pctLabel(receiptAchFeePct)},{' '}
                      {money(receiptAchFeeCap)} max):
                    </dt>
                    <dd>{money(receipt.fee)}</dd>
                  </div>
                )}
                <div className="fee-total">
                  <dt>{receipt.method === 'card' ? 'Total Card Charge:' : 'Total Bank Debit:'}</dt>
                  <dd>{money(receipt.total)}</dd>
                </div>
              </dl>
              <div className="receipt-status-row">
                <span className="status-pill amber">
                  <span className="status-dot" /> PENDING
                </span>
                <span className="mono-muted">
                  {receipt.method === 'card' ? PENDING_METHOD.card : PENDING_METHOD.ach} · Est. clear
                  date {formatDate(receipt.clearsBy)}
                </span>
              </div>
            </div>

            <div className="modal-foot receipt-actions">
              {pendingCheckout && (
                <button
                  type="button"
                  className="btn btn-cash"
                  onClick={() => {
                    void retryCardCheckout();
                  }}
                  disabled={processing}
                >
                  {processing ? <Loader2 size={16} className="spin" /> : <CreditCard size={16} />}
                  {processing ? 'Starting secure checkout…' : 'Retry secure card checkout'}
                </button>
              )}
              <button type="button" className="btn btn-ghost" onClick={downloadReceipt}>
                <Download size={16} />
                Download Receipt
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  closeDeposit();
                  navigate('/wallet');
                }}
              >
                View Wallet
              </button>
              <button type="button" className="btn btn-primary" onClick={closeDeposit}>
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
