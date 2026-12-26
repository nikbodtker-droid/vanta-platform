import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  BadgeCheck,
  Banknote,
  CheckCircle2,
  Clock,
  Cpu,
  CreditCard,
  Download,
  FileCheck2,
  FileText,
  History,
  Landmark,
  Link2,
  Lock,
  Pencil,
  Percent,
  Plus,
  Save,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import type { W9VerificationStatus } from '../types';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { saveIrsW9Threshold } from '../lib/backend';
import { Avatar, Modal, ModalClose } from '../components/ui';
import { W9Form } from '../components/W9Form';
import { pctLabel } from '../lib/fees';
import { formatDate, formatDateTime, money, relativeTime, round2 } from '../lib/format';
import {
  W9_VERIFICATION_LABELS,
  W9_VERIFICATION_ORDER,
  build1099MiscCsv,
  build1099NecCsv,
  buildCustodySnapshotCsv,
  buildMonthlyLedger,
  buildMonthlyLedgerCsv,
  buildW9Tracker,
  computeCustodyAuditCounters,
  computeOperatingExpenseTotals,
  computePlayerCustody,
  downloadCsv,
  irsW9ThresholdOf,
  operatingExpenseForMonth,
  sweepStatusLabel,
  type OperatingExpenseFields,
  type TreasuryMonthBreakdown,
  type W9TrackerRow,
} from '../lib/treasury';
import { Panel, ReasonDialog, StatusPill } from './AdminUi';

type TrackerFilter = 'all' | 'reportable' | 'missing';

const QUICK_NAV = [
  { id: 'tr-custody', label: 'Custody & Profit Split' },
  { id: 'tr-operating-expenses', label: 'Operating Expenses' },
  { id: 'tr-monthly-ledger', label: 'Monthly Ledger' },
  { id: 'tr-sweep-log', label: 'Sweep Log' },
  { id: 'tr-w9-1099', label: 'W-9 & 1099 Gate' },
  { id: 'tr-treasury-settings', label: 'Treasury Settings' },
] as const;

function formatUtcStamp(timestamp: number): string {
  return new Date(timestamp).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

function w9VerifyTone(status: W9VerificationStatus): 'emerald' | 'amber' | 'crimson' {
  if (status === 'verified') return 'emerald';
  if (status === 'pending_tin') return 'amber';
  return 'crimson';
}

function signedMoney(value: number): string {
  if (Math.abs(value) < 0.005) return money(0);
  return `${value > 0 ? '+' : '−'}${money(Math.abs(value))}`;
}

/** Local calendar date as YYYY-MM-DD for the default bank statement date field. */
function todayIsoDate(timestamp = Date.now()): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Show a stored YYYY-MM-DD statement date without timezone drift. */
function formatStatementDate(value: string | null | undefined): string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return '—';
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(timestamp)) return value;
  return new Date(timestamp).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function w9StatusMeta(row: W9TrackerRow): { label: string; tone: 'emerald' | 'crimson' | 'cyan' } {
  if (row.hasW9) return { label: 'W-9 On File', tone: 'emerald' };
  if (row.w9Required) return { label: 'W-9 Required', tone: 'crimson' };
  return { label: 'Not Required Yet', tone: 'cyan' };
}

/**
 * Owner-only "Treasury & CPA Tax" module in /admin.
 * Two-account bank split (Player Custody vs Safe-to-Withdraw Owner Profit),
 * Jan–Dec profit & custody ledger, Owner sweeps, W-9 gate + 1099 tracker and
 * one-click CPA CSV exports.
 */
export function TreasuryPanel() {
  const {
    db,
    viewRole,
    recordOwnerTransfer,
    saveTreasurySettings,
    saveOperatingExpense,
    logCustodyBankBalance,
    logChargebackMtd,
    setW9VerificationStatus,
    toast,
  } = useApp();
  const backend = useBackend();

  const now = useMemo(() => Date.now(), [db]);
  const year = new Date(now).getFullYear();
  const ledger = useMemo(() => buildMonthlyLedger(db, now), [db, now]);
  const custody = useMemo(() => computePlayerCustody(db, now), [db, now]);
  const tracker = useMemo(() => buildW9Tracker(db, now), [db, now]);
  const custodyAudit = useMemo(() => computeCustodyAuditCounters(db, now), [db, now]);
  const current = ledger.find((row) => row.isCurrent) ?? ledger[0];
  const ownerName = db.staff.find((member) => member.role === 'owner')?.name ?? 'Marcus Vale';
  const threshold = irsW9ThresholdOf(db);
  const warningThreshold = round2(threshold * 0.8);
  const reportableRows = tracker.filter((row) => row.w9Required);
  const missingRows = tracker.filter((row) => row.payoutBlocked);

  const [transfer, setTransfer] = useState<{
    monthKey: string;
    amountStr: string;
    note: string;
    bankReference: string;
  } | null>(null);
  const [transferError, setTransferError] = useState('');
  const [w9Target, setW9Target] = useState<W9TrackerRow | null>(null);
  const [trackerFilter, setTrackerFilter] = useState<TrackerFilter>('all');
  const [settingsDraft, setSettingsDraft] = useState({
    w9Threshold: irsW9ThresholdOf(db),
    payoutApiFee: db.treasury.payoutApiFee,
  });
  const [settingsDialogOpen, setSettingsDialogOpen] = useState(false);
  const [bankModal, setBankModal] = useState<{
    balance: string;
    statementDate: string;
    note: string;
  } | null>(null);
  const [bankError, setBankError] = useState('');
  const [expenseDraft, setExpenseDraft] = useState<OperatingExpenseFields>(() =>
    operatingExpenseForMonth(db.treasury, current.monthKey),
  );
  const [expenseModal, setExpenseModal] = useState<{
    monthKey: string;
    processorPct: string;
    processorFlatFee: string;
    runpodGpu: string;
    cloudHosting: string;
    note: string;
  } | null>(null);
  const [expenseError, setExpenseError] = useState('');
  const [chargebackModal, setChargebackModal] = useState<{
    amount: string;
    count: string;
    note: string;
  } | null>(null);
  const [chargebackError, setChargebackError] = useState('');

  useEffect(() => {
    setSettingsDraft({
      w9Threshold: irsW9ThresholdOf(db),
      payoutApiFee: db.treasury.payoutApiFee,
    });
  }, [db.settings.irsW9Threshold, db.treasury.w9Threshold, db.treasury.payoutApiFee, db]);

  useEffect(() => {
    setExpenseDraft(operatingExpenseForMonth(db.treasury, current.monthKey));
  }, [db.treasury.operatingExpenses, current.monthKey]);

  if (viewRole !== 'owner') {
    return (
      <div className="tr-shell">
        <Panel eyebrow="TREASURY & CPA TAX" title="Owner access required">
          <p className="adm-hint">
            Only the platform Owner can view Player Custody balances, Owner profit sweeps, W-9 records
            and the annual 1099 tracker. Switch to Owner in the Demo View Switcher.
          </p>
        </Panel>
        <Panel
          eyebrow="TREASURY & CPA TAX // READ-ONLY"
          title="IRS W-9 & 1099 Reporting Threshold"
          actions={
            <StatusPill tone="cyan">
              <Lock size={12} /> READ-ONLY · {viewRole.toUpperCase()} VIEW
            </StatusPill>
          }
        >
          <div className="tr-setting-card" aria-readonly="true">
            <span className="eyebrow">IRS W-9 &amp; 1099 REPORTING THRESHOLD</span>
            <strong>{money(threshold)} per calendar year</strong>
            <span className="adm-hint">
              80% early-warning trigger: {money(warningThreshold)}. Only the platform Owner can change
              this setting in Treasury &amp; CPA Tax.
            </span>
          </div>
        </Panel>
      </div>
    );
  }

  const transferRow = transfer ? ledger.find((row) => row.monthKey === transfer.monthKey) ?? null : null;
  // Locked, read-only last verified bank statement balance. Variance is always
  // computed live against Player Custody Liability Total; liability math is untouched.
  const verifiedBankBalance = db.treasury.custodyBankBalance;
  const bankVerified = verifiedBankBalance !== null && Number.isFinite(Number(verifiedBankBalance));
  const bankVariance = bankVerified ? round2(Number(verifiedBankBalance) - custody.totalPlayerMoney) : null;
  const bankBalanced = bankVerified && Math.abs(bankVariance ?? 0) < 0.005;
  const bankDraftValue = bankModal ? Number.parseFloat(bankModal.balance) : Number.NaN;
  const bankDraftValid = bankModal !== null && Number.isFinite(bankDraftValue) && bankDraftValue >= 0;
  const bankDraftVariance = bankDraftValid ? round2(bankDraftValue - custody.totalPlayerMoney) : null;
  const savedExpense = operatingExpenseForMonth(db.treasury, current.monthKey);
  const draftOpex = computeOperatingExpenseTotals(
    db,
    current.monthKey,
    current.vipSubscriptions,
    current.netProfit,
    expenseDraft,
  );
  const expenseDirty =
    round2(expenseDraft.processorPct) !== round2(savedExpense.processorPct) ||
    round2(expenseDraft.processorFlatFee) !== round2(savedExpense.processorFlatFee) ||
    round2(expenseDraft.runpodGpu) !== round2(savedExpense.runpodGpu) ||
    round2(expenseDraft.cloudHosting) !== round2(savedExpense.cloudHosting);

  const scrollToSection = (id: string) => {
    const target = document.getElementById(id);
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const openBankModal = () => {
    setBankError('');
    setBankModal({
      balance: (db.treasury.custodyBankBalance ?? custody.totalPlayerMoney).toFixed(2),
      statementDate: db.treasury.custodyBankStatementDate ?? todayIsoDate(),
      note: db.treasury.custodyBankNote ?? '',
    });
  };

  const closeBankModal = () => {
    setBankModal(null);
    setBankError('');
  };

  const saveBankModal = () => {
    if (!bankModal) return;
    const parsed = Number.parseFloat(bankModal.balance);
    if (!Number.isFinite(parsed) || parsed < 0) {
      setBankError('Enter a valid custody bank statement balance of $0.00 or more.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(bankModal.statementDate)) {
      setBankError('Choose a valid bank statement date.');
      return;
    }
    const rounded = round2(parsed);
    const varianceNow = round2(rounded - custody.totalPlayerMoney);
    const result = logCustodyBankBalance({
      actualBalance: rounded,
      statementDate: bankModal.statementDate,
      note: bankModal.note.trim() || undefined,
    });
    if (!result.ok) {
      setBankError(result.error ?? 'Could not verify the custody bank balance.');
      return;
    }
    setBankModal(null);
    setBankError('');
    const balancedNow = Math.abs(varianceNow) < 0.005;
    toast(
      balancedNow
        ? 'Custody bank balance verified: $0.00 variance — balanced.'
        : `Custody bank balance verified: variance ${signedMoney(varianceNow)}.`,
      balancedNow ? 'success' : 'warn',
    );
  };

  const openExpenseModal = (monthKey: string) => {
    const fields = operatingExpenseForMonth(db.treasury, monthKey);
    const saved = db.treasury.operatingExpenses?.[monthKey];
    setExpenseError('');
    setExpenseModal({
      monthKey,
      processorPct: String(fields.processorPct),
      processorFlatFee: String(fields.processorFlatFee),
      runpodGpu: String(fields.runpodGpu),
      cloudHosting: String(fields.cloudHosting),
      note: saved?.note ?? '',
    });
  };

  const saveExpenseModal = () => {
    if (!expenseModal) return;
    const row = ledger.find((entry) => entry.monthKey === expenseModal.monthKey);
    const result = saveOperatingExpense({
      monthKey: expenseModal.monthKey,
      processorPct: Number.parseFloat(expenseModal.processorPct),
      processorFlatFee: Number.parseFloat(expenseModal.processorFlatFee),
      runpodGpu: Number.parseFloat(expenseModal.runpodGpu),
      cloudHosting: Number.parseFloat(expenseModal.cloudHosting),
      note: expenseModal.note.trim() || undefined,
    });
    if (!result.ok) {
      setExpenseError(result.error ?? 'Could not save the monthly operating expense.');
      return;
    }
    setExpenseModal(null);
    setExpenseError('');
    toast(`Operating expenses saved for ${row ? `${row.monthName} ${row.year}` : expenseModal.monthKey}.`, 'success');
  };

  const saveInlineExpenses = () => {
    const result = saveOperatingExpense({
      monthKey: current.monthKey,
      processorPct: expenseDraft.processorPct,
      processorFlatFee: expenseDraft.processorFlatFee,
      runpodGpu: expenseDraft.runpodGpu,
      cloudHosting: expenseDraft.cloudHosting,
      note: db.treasury.operatingExpenses?.[current.monthKey]?.note,
    });
    if (!result.ok) {
      toast(result.error ?? 'Could not save the operating deductions.', 'error');
      return;
    }
    toast(`${current.monthName} ${year} operating deductions saved to the tax-shield view.`, 'success');
  };

  const openChargebackModal = () => {
    const saved = db.treasury.chargebacksByMonth?.[current.monthKey];
    setChargebackError('');
    setChargebackModal({
      amount: custodyAudit.chargebacksMtd.toFixed(2),
      count: String(custodyAudit.chargebackCountMtd),
      note: saved?.note ?? '',
    });
  };

  const saveChargebackModal = () => {
    if (!chargebackModal) return;
    const result = logChargebackMtd({
      amount: Number.parseFloat(chargebackModal.amount),
      count: Number.parseInt(chargebackModal.count, 10),
      note: chargebackModal.note.trim() || undefined,
    });
    if (!result.ok) {
      setChargebackError(result.error ?? 'Could not log the chargeback counter.');
      return;
    }
    setChargebackModal(null);
    setChargebackError('');
    toast('Chargebacks & deposit reversals audit counter updated.', 'success');
  };

  const cycleW9Status = (row: W9TrackerRow) => {
    const currentStatus = row.w9Record?.verificationStatus ?? 'pending_tin';
    const index = W9_VERIFICATION_ORDER.indexOf(currentStatus);
    const next = W9_VERIFICATION_ORDER[(index + 1) % W9_VERIFICATION_ORDER.length];
    const result = setW9VerificationStatus(row.userId, next);
    if (!result.ok) {
      toast(result.error ?? 'Could not change the W-9 verification status.', 'error');
      return;
    }
    toast(`W-9 verification status for ${row.username}: ${W9_VERIFICATION_LABELS[next]}.`, 'success');
  };

  const openTransfer = (monthKey: string) => {
    const row = ledger.find((entry) => entry.monthKey === monthKey);
    if (!row || row.availableToTransfer <= 0) {
      toast('No profit is available to transfer for that month.', 'info');
      return;
    }
    setTransferError('');
    setTransfer({
      monthKey,
      amountStr: row.availableToTransfer.toFixed(2),
      note: '',
      bankReference: '',
    });
  };

  const submitTransfer = () => {
    if (!transfer || !transferRow) return;
    const amount = Number.parseFloat(transfer.amountStr);
    if (!Number.isFinite(amount) || amount <= 0) {
      setTransferError('Enter a transfer amount greater than $0.00.');
      return;
    }
    if (amount > transferRow.availableToTransfer + 0.004) {
      setTransferError(
        `Amount cannot exceed the ${transferRow.monthName} available profit of ${money(transferRow.availableToTransfer)}.`,
      );
      return;
    }
    const note = transfer.note.trim();
    if (note.length < 4) {
      setTransferError('Add a short transfer note (4+ characters) for the audit log.');
      return;
    }
    const bankReference = transfer.bankReference.trim();
    const result = recordOwnerTransfer(
      { monthKey: transfer.monthKey, amount: round2(amount), note, bankReference: bankReference || undefined },
      note,
    );
    if (!result.ok) {
      setTransferError(result.error ?? 'Could not record the owner transfer.');
      return;
    }
    setTransfer(null);
    setTransferError('');
  };

  const settingsDirty =
    settingsDraft.w9Threshold !== threshold ||
    settingsDraft.payoutApiFee !== db.treasury.payoutApiFee;

  const exportProfitLoss = () => {
    downloadCsv('Monthly_Profit_And_Loss_Ledger.csv', buildMonthlyLedgerCsv(ledger));
    toast('Monthly_Profit_And_Loss_Ledger.csv downloaded for your CPA.', 'success');
  };
  const exportCustody = () => {
    downloadCsv(
      'Player_Custody_Liability_Snapshot.csv',
      buildCustodySnapshotCsv(custody, { generatedAt: now, generatedBy: ownerName, year }),
    );
    toast('Player_Custody_Liability_Snapshot.csv downloaded.', 'success');
  };
  const export1099Misc = () => {
    const filename = `1099-MISC_Player_Prizes_${year}.csv`;
    downloadCsv(filename, build1099MiscCsv(tracker, year, threshold));
    toast(`${filename} downloaded — player prizes only.`, 'success');
  };
  const export1099Nec = () => {
    const filename = `1099-NEC_Affiliate_Payouts_${year}.csv`;
    downloadCsv(filename, build1099NecCsv(tracker, year, threshold));
    toast(`${filename} downloaded — affiliate payouts only.`, 'success');
  };

  const totals = ledger.reduce(
    (acc, row) => ({
      gross: acc.gross + row.grossFees,
      deductions: acc.deductions + row.deductions,
      net: acc.net + row.netProfit,
      processor: acc.processor + row.processorFees,
      runpod: acc.runpod + row.runpodGpu,
      cloud: acc.cloud + row.cloudHosting,
      taxable: acc.taxable + row.estimatedNetTaxableProfit,
      transferred: acc.transferred + row.transferred,
      available: acc.available + row.availableToTransfer,
    }),
    {
      gross: 0,
      deductions: 0,
      net: 0,
      processor: 0,
      runpod: 0,
      cloud: 0,
      taxable: 0,
      transferred: 0,
      available: 0,
    },
  );

  const transfers = [...db.treasury.transfers].sort((a, b) => b.transferredAt - a.transferredAt);
  const visibleTracker = tracker.filter((row) => {
    if (trackerFilter === 'reportable') return row.w9Required;
    if (trackerFilter === 'missing') return row.payoutBlocked;
    return true;
  });
  const filterOptions: Array<{ id: TrackerFilter; label: string; count: number }> = [
    { id: 'all', label: 'All users', count: tracker.length },
    { id: 'reportable', label: `Reportable (${money(threshold)}+)`, count: reportableRows.length },
    { id: 'missing', label: 'W-9 missing', count: missingRows.length },
  ];

  return (
    <div className="adm-treasury">
      {/* ------------------------- Header & CPA exports ------------------------ */}
      <section className="glass-panel tr-hero">
        <div className="tr-hero-main">
          <span className="eyebrow">
            <span className="live-dot" /> OWNER TREASURY // CPA-READY BOOKS // {year}
          </span>
          <h2>
            Treasury &amp; <span className="grad-cyan">CPA Tax</span>
          </h2>
          <p>
            Live two-account split: every dollar owed to players stays in the Player Custody bank
            account, and only the net Owner profit after fees, affiliate commissions, cashback and
            withdrawal API costs is safe to sweep to the Operating account.
          </p>
        </div>
        <div className="tr-hero-actions">
          <span className="tr-export-label">ONE-CLICK CPA CSV EXPORTS</span>
          <div className="tr-export-grid">
            <button type="button" className="btn btn-ghost btn-sm tr-export-btn" onClick={exportProfitLoss}>
              <Download size={14} />
              <span>
                <strong>Monthly_Profit_And_Loss_Ledger.csv</strong>
                <em>Jan–Dec gross, deductions, net &amp; sweep status</em>
              </span>
            </button>
            <button type="button" className="btn btn-ghost btn-sm tr-export-btn" onClick={exportCustody}>
              <Download size={14} />
              <span>
                <strong>Player_Custody_Liability_Snapshot.csv</strong>
                <em>Every dollar owed to players right now</em>
              </span>
            </button>
            <button type="button" className="btn btn-ghost btn-sm tr-export-btn" onClick={export1099Misc}>
              <Download size={14} />
              <span>
                <strong>1099-MISC CSV (PLAYER PRIZES)</strong>
                <em>Net prizes at {money(threshold)}+ · W-9 e-sign proof · no affiliate payouts</em>
              </span>
            </button>
            <button type="button" className="btn btn-ghost btn-sm tr-export-btn" onClick={export1099Nec}>
              <Download size={14} />
              <span>
                <strong>1099-NEC CSV (AFFILIATE PAYOUTS)</strong>
                <em>Affiliate commissions at {money(threshold)}+ · W-9 e-sign proof · no player prizes</em>
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* ------------------------- Quick-jump pill bar ------------------------ */}
      <nav className="tr-quick-nav" aria-label="Treasury section quick links">
        {QUICK_NAV.map((item, index) => (
          <span key={item.id} className="tr-quick-nav-item">
            {index > 0 && <i aria-hidden="true">•</i>}
            <button type="button" className="tr-quick-pill" onClick={() => scrollToSection(item.id)}>
              {item.label}
            </button>
          </span>
        ))}
      </nav>

      {/* ------------------------- Two-account bank split --------------------- */}
      <div className="tr-split-grid" id="tr-custody">
        {/* Card 1 — Player Money */}
        <section className="glass-panel tr-card tr-card-custody">
          <header className="tr-card-head">
            <span className="tr-card-icon custody">
              <Lock size={19} />
            </span>
            <div>
              <span className="eyebrow">CARD 1 · PLAYER MONEY · CUSTODY BANK ACCOUNT</span>
              <h3>Player Money</h3>
              <p>MUST STAY in Player Custody Bank Account — Do Not Touch</p>
            </div>
            <StatusPill tone="amber">DO NOT TOUCH</StatusPill>
          </header>

          <div className="tr-total-row custody">
            <div>
              <span>TOTAL PLAYER MONEY · 100% OWED TO PLAYERS</span>
              <strong>{money(custody.totalPlayerMoney)}</strong>
            </div>
            <div className="tr-lock-badge">
              <Lock size={15} />
              <span>100% Owed to Players — Keep in Custody Account.</span>
            </div>
          </div>

          <ul className="tr-breakdown">
            <li>
              <span className="tr-line-label">
                <Wallet size={14} /> All Players&apos; Available Cash
                <em>Demo wallet + sandbox player wallets</em>
              </span>
              <strong>{money(custody.availableCash)}</strong>
            </li>
            <li>
              <span className="tr-line-label">
                <History size={14} /> Active Match/Tournament Locked Escrow
                <em>
                  {money(custody.matchEscrow)} match escrow + {money(custody.tournamentEscrow)}{' '}
                  tournament escrow
                </em>
              </span>
              <strong>{money(custody.lockedEscrow)}</strong>
            </li>
            <li>
              <span className="tr-line-label">
                <Clock size={14} /> Pending Withdrawals
                <em>Pending Review, Pending Owner Approval &amp; Approved awaiting release</em>
              </span>
              <strong>{money(custody.pendingWithdrawals)}</strong>
            </li>
            <li>
              <span className="tr-line-label">
                <Percent size={14} /> Unclaimed Cash Affiliate Balances
                <em>
                  Standard referrers {money(custody.standardUnclaimedAffiliateCash)} + Creator Partners{' '}
                  {money(custody.creatorUnclaimedAffiliateCash)} (Creator Partner cash, 0x play-through) not yet withdrawn
                </em>
              </span>
              <strong>{money(custody.unclaimedAffiliateCash)}</strong>
            </li>
            <li className="tr-breakdown-total">
              <span className="tr-line-label">
                <Landmark size={14} /> Player Custody Liability Total
                <em>Keep this balance untouched in the Player Custody Bank Account</em>
              </span>
              <strong>{money(custody.totalPlayerMoney)}</strong>
            </li>
            <li className="tr-recon-row">
              <div className="tr-recon-top">
                <span className="tr-recon-title">
                  <Landmark size={14} /> Bank Statement Reconciliation Check
                </span>
                <span
                  className={`tr-recon-pill ${
                    !bankVerified
                      ? 'is-unverified'
                      : bankBalanced
                        ? 'is-balanced'
                        : (bankVariance ?? 0) < 0
                          ? 'is-danger'
                          : 'is-variance'
                  }`}
                >
                  {!bankVerified
                    ? 'Not verified yet'
                    : bankBalanced
                      ? '✅ $0.00 Variance — Balanced'
                      : `⚠️ Variance: ${signedMoney(bankVariance ?? 0)}`}
                </span>
              </div>

              <div className="tr-recon-locked">
                <div className="tr-recon-verified">
                  <span>LAST VERIFIED BANK STATEMENT BALANCE</span>
                  <strong>{bankVerified ? money(Number(verifiedBankBalance)) : '—'}</strong>
                  <em>
                    <Lock size={11} /> Locked · read-only
                  </em>
                </div>
                <dl className="tr-recon-facts">
                  <div>
                    <dt>STATEMENT DATE</dt>
                    <dd>{formatStatementDate(db.treasury.custodyBankStatementDate)}</dd>
                  </div>
                  <div>
                    <dt>LIABILITY TOTAL</dt>
                    <dd>{money(custody.totalPlayerMoney)}</dd>
                  </div>
                  {db.treasury.custodyBankCheckedAt && (
                    <div>
                      <dt>LAST VERIFIED</dt>
                      <dd>{formatDateTime(db.treasury.custodyBankCheckedAt)}</dd>
                    </div>
                  )}
                </dl>
                <button
                  type="button"
                  className="tr-recon-verify-btn"
                  onClick={openBankModal}
                  title="Owner only: verify or update the custody bank statement balance"
                  aria-label="Owner only: Verify or Update Bank Balance"
                >
                  <Lock size={12} />
                  <span>Verify / Update Bank Balance</span>
                  <em>OWNER ONLY</em>
                </button>
              </div>

              {db.treasury.custodyBankNote && (
                <p className="tr-recon-ref">
                  <FileText size={11} /> Reference note: {db.treasury.custodyBankNote}
                </p>
              )}
              <em className="tr-recon-note">
                Variance compares the last verified bank statement balance with the live Player Custody
                Liability Total. This display is locked; update it only through an Owner-only
                verification, which writes to the immutable Audit Log.
                {db.treasury.custodyBankCheckedAt
                  ? ` Last verified ${formatDateTime(db.treasury.custodyBankCheckedAt)}${
                      db.treasury.custodyBankCheckedBy ? ` by ${db.treasury.custodyBankCheckedBy}` : ''
                    }.`
                  : ' No bank statement balance has been verified yet.'}
              </em>
            </li>
            <li className="tr-breakdown-info">
              <span className="tr-line-label">
                <FileText size={14} /> Outstanding Non-Withdrawable Play Credits
                <em>Informational only — never part of the cash custody liability</em>
              </span>
              <strong>{money(custody.playCredits)}</strong>
            </li>
          </ul>
          <div className="tr-audit-counters">
            <div className="tr-audit-counter">
              <div className="tr-audit-counter-top">
                <span>
                  <AlertTriangle size={13} /> Chargebacks &amp; Deposit Reversals (MTD)
                </span>
                <button type="button" className="tr-audit-edit" onClick={openChargebackModal}>
                  <Pencil size={11} /> Log / Edit
                </button>
              </div>
              <strong>{money(custodyAudit.chargebacksMtd)}</strong>
              <em>
                Dispute rate {custodyAudit.disputeRatePct.toFixed(2)}% · {custodyAudit.chargebackCountMtd}{' '}
                dispute{custodyAudit.chargebackCountMtd === 1 ? '' : 's'} against{' '}
                {custodyAudit.depositCountMtd} completed deposit
                {custodyAudit.depositCountMtd === 1 ? '' : 's'} ({money(custodyAudit.depositVolumeMtd)}) MTD.
                Informational only — custody math unchanged.
              </em>
            </div>
            <div className="tr-audit-counter">
              <div className="tr-audit-counter-top">
                <span>
                  <ShieldAlert size={13} /> TOS-Forfeited Fraud/Cheat Balances (MTD)
                </span>
                <Link to="/admin?tab=audit" className="tr-audit-link">
                  Audit log <ArrowRight size={11} />
                </Link>
              </div>
              <strong>{money(custodyAudit.tosForfeitedMtd)}</strong>
              <em>
                {custodyAudit.forfeitureCountMtd} logged ban forfeiture
                {custodyAudit.forfeitureCountMtd === 1 ? '' : 's'} MTD · linked to the staff audit log.
                Informational only — custody math unchanged.
              </em>
            </div>
          </div>
          <p className="tr-card-note">
            <ShieldCheck size={13} /> Snapshot generated {formatDateTime(custody.generatedAt)}. This
            card is the source of truth for the CPA custody liability export.
          </p>
        </section>

        {/* Card 2 — Safe-to-Withdraw Owner Profit */}
        <section className="glass-panel tr-card tr-card-profit">
          <header className="tr-card-head">
            <span className="tr-card-icon profit">
              <TrendingUp size={19} />
            </span>
            <div>
              <span className="eyebrow">CARD 2 · SAFE-TO-WITHDRAW OWNER PROFIT</span>
              <h3>Safe-to-Withdraw Owner Profit</h3>
              <p>100% Yours — Safe to Transfer Out This Month</p>
            </div>
            <StatusPill tone="emerald">{current.monthName.toUpperCase()} {year}</StatusPill>
          </header>

          <div className="tr-total-row profit">
            <div>
              <span>EXACT NET MONTHLY PROFIT SAFE TO TRANSFER OUT</span>
              <strong>{money(current.netProfit)}</strong>
            </div>
            <div className={`tr-sweep-state ${current.status}`}>
              <span>{sweepStatusLabel(current.status)}</span>
              <em>
                Already transferred {money(current.transferred)} · Available{' '}
                {money(current.availableToTransfer)}
              </em>
            </div>
          </div>

          <ul className="tr-breakdown tr-profit-lines">
            <li>
              <span className="tr-line-label">
                <span className="tr-sign plus">+</span> H2H Platform Fees Collected{' '}
                ({pctLabel(db.settings.h2hFeePct)})
                <em>Completed paid head-to-head matches settled this month</em>
              </span>
              <strong className="emerald">{money(current.h2hFees)}</strong>
            </li>
            <li>
              <span className="tr-line-label">
                <span className="tr-sign plus">+</span> Tournament Platform Fees Collected{' '}
                ({pctLabel(db.settings.tournamentFeePct)})
                <em>Dynamic prize pools award {pctLabel(Math.max(0, 100 - db.settings.tournamentFeePct))} of entry fees to winners</em>
              </span>
              <strong className="emerald">{money(current.tournamentFees)}</strong>
            </li>
            <li>
              <span className="tr-line-label">
                <span className="tr-sign plus">+</span> VIP Subscriptions Billed (
                {money(db.monetization.priceMonthly)}/mo)
                <em>
                  {db.treasury.vipSubscribers} active subscribers × {money(db.monetization.priceMonthly)}
                  {current.vipSubscriptions > round2(db.treasury.vipSubscribers * db.monetization.priceMonthly)
                    ? ' + demo subscription billings'
                    : ''}
                </em>
              </span>
              <strong className="emerald">{money(current.vipSubscriptions)}</strong>
            </li>
            <li>
              <span className="tr-line-label">
                <span className="tr-sign plus">+</span> False-Report Penalties &amp; Extra Withdrawal
                Fees
                <em>Strike fines collected + non-free withdrawal fees on paid withdrawals</em>
              </span>
              <strong className="emerald">{money(current.penaltiesAndFees)}</strong>
            </li>
            <li>
              <span className="tr-line-label">
                <span className="tr-sign minus">−</span> {pctLabel(db.monetization.affiliateCommissionPct)}{' '}
                Affiliate Commissions Earned
                <em>
                  Affiliate Commissions Earned this month (Standard Player Referral + Creator Partner cash
                  match commissions) — owed to affiliates
                </em>
              </span>
              <strong className="crimson">−{money(current.affiliateCommissions)}</strong>
            </li>
            <li>
              <span className="tr-line-label">
                <span className="tr-sign minus">−</span> Redeemed VIP Play-Credit Cashback &amp; Withdrawal
                API Fees ({money(db.treasury.payoutApiFee)}/withdrawal)
                <em>
                  Cashback {money(current.cashbackRedeemed)} + {current.payoutCount} withdrawal
                  {current.payoutCount === 1 ? '' : 's'} × {money(db.treasury.payoutApiFee)} (
                  {money(current.payoutApiFees)}) ={' '}
                  {money(round2(current.cashbackRedeemed + current.payoutApiFees))}
                </em>
              </span>
              <strong className="crimson">
                −{money(round2(current.cashbackRedeemed + current.payoutApiFees))}
              </strong>
            </li>
            <li className="tr-breakdown-total">
              <span className="tr-line-label">
                <span className="tr-sign equals">=</span> Exact Net Monthly Profit Safe to Transfer Out
                <em>Gross {money(current.grossFees)} − deductions {money(current.deductions)}</em>
              </span>
              <strong>{money(current.netProfit)}</strong>
            </li>
          </ul>

          <div className="tr-opex" id="tr-operating-expenses">
            <div className="tr-opex-head">
              <div>
                <span className="eyebrow">OPERATING &amp; INFRASTRUCTURE DEDUCTIONS (TAX SHIELD)</span>
                <p>
                  Informational tax-shield view only — these deductions never change Safe-to-Withdraw
                  Profit, Player Custody Liability, fees or payouts.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm tr-opex-edit"
                onClick={() => openExpenseModal(current.monthKey)}
              >
                <Pencil size={13} /> Monthly details
              </button>
            </div>

            <div className="tr-opex-grid">
              <div className="tr-opex-item tr-opex-item-processor">
                <span className="tr-opex-title">
                  <CreditCard size={14} /> Payment Processor Deposit &amp; VIP Fees
                </span>
                <div className="tr-opex-fields">
                  <label>
                    <em>Percent %</em>
                    <div className="tr-opex-input">
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step={0.1}
                        value={expenseDraft.processorPct}
                        onChange={(event) =>
                          setExpenseDraft((prev) => ({
                            ...prev,
                            processorPct: event.target.value === '' ? 0 : Number(event.target.value),
                          }))
                        }
                        aria-label="Payment processor percent fee"
                      />
                      <i>%</i>
                    </div>
                  </label>
                  <label>
                    <em>Flat / txn</em>
                    <div className="tr-opex-input">
                      <i>$</i>
                      <input
                        type="number"
                        min={0}
                        step={0.01}
                        value={expenseDraft.processorFlatFee}
                        onChange={(event) =>
                          setExpenseDraft((prev) => ({
                            ...prev,
                            processorFlatFee: event.target.value === '' ? 0 : Number(event.target.value),
                          }))
                        }
                        aria-label="Payment processor flat fee per transaction"
                      />
                    </div>
                  </label>
                </div>
                <small>
                  {money(draftOpex.processorFees)} est. on {money(round2(draftOpex.depositVolume + draftOpex.vipBillings))}{' '}
                  deposits + VIP billings ({draftOpex.depositCount + draftOpex.vipCount} txns)
                  {(savedExpense.processorFeeDeductions ?? 0) > 0 && (
                    <>
                      {' '}· Pass-through processor fees logged in Operating Deductions:{' '}
                      {money(savedExpense.processorFeeDeductions ?? 0)}
                    </>
                  )}
                </small>
              </div>

              <div className="tr-opex-item">
                <span className="tr-opex-title">
                  <Banknote size={14} /> Withdrawal Payment Processor Fees Absorbed by VANTA
                </span>
                <div className="tr-opex-fields">
                  <label>
                    <em>Paid withdrawals</em>
                    <div className="tr-opex-input">
                      <input type="number" value={current.payoutCount} readOnly aria-label="Paid withdrawals this month" />
                    </div>
                  </label>
                  <label>
                    <em>Absorbed total</em>
                    <div className="tr-opex-input">
                      <i>$</i>
                      <input
                        type="number"
                        value={current.payoutApiFees}
                        readOnly
                        aria-label="Withdrawal Payment Processor fees absorbed by VANTA"
                      />
                    </div>
                  </label>
                </div>
                <small>
                  {current.payoutCount} paid withdrawal{current.payoutCount === 1 ? '' : 's'} ×{' '}
                  {money(db.treasury.payoutApiFee)} Payment Processor fee paid by VANTA. Players see
                  Withdrawal Fee: $0.00 (Covered by VANTA). Player Custody Liability unchanged.
                </small>
              </div>

              <div className="tr-opex-item">
                <span className="tr-opex-title">
                  <Cpu size={14} /> RunPod GPU AI Vision Compute
                </span>
                <label className="tr-opex-single">
                  <em>Monthly spend</em>
                  <div className="tr-opex-input">
                    <i>$</i>
                    <input
                      type="number"
                      min={0}
                      step={0.01}
                      value={expenseDraft.runpodGpu}
                      onChange={(event) =>
                        setExpenseDraft((prev) => ({
                          ...prev,
                          runpodGpu: event.target.value === '' ? 0 : Number(event.target.value),
                        }))
                      }
                      aria-label="RunPod GPU AI Vision compute monthly spend"
                    />
                  </div>
                </label>
                <small>AI referee / vision compute invoices for {current.monthName} {year}</small>
              </div>

              <div className="tr-opex-item">
                <span className="tr-opex-title">
                  <Server size={14} /> Cloud Hosting &amp; APIs
                </span>
                <label className="tr-opex-single">
                  <em>Monthly spend</em>
                  <div className="tr-opex-input">
                    <i>$</i>
                    <input
                      type="number"
                      min={0}
                      step={0.01}
                      value={expenseDraft.cloudHosting}
                      onChange={(event) =>
                        setExpenseDraft((prev) => ({
                          ...prev,
                          cloudHosting: event.target.value === '' ? 0 : Number(event.target.value),
                        }))
                      }
                      aria-label="Cloud hosting and APIs monthly spend"
                    />
                  </div>
                </label>
                <small>Netlify, Supabase, Twitch / infrastructure APIs for {current.monthName} {year}</small>
              </div>
            </div>

            <div className="tr-opex-summary">
              <div>
                <span>Safe-to-Withdraw Profit</span>
                <strong>{money(current.netProfit)}</strong>
                <em>Sweepable cash — unchanged</em>
              </div>
              <div>
                <span>Operating Expenses (Tax Shield)</span>
                <strong className="crimson">−{money(draftOpex.total)}</strong>
                <em>Processor + RunPod + hosting</em>
              </div>
              <div className="tr-opex-summary-total">
                <span>Estimated Net Taxable Profit (After Operating Expenses)</span>
                <strong>{money(draftOpex.estimatedNetTaxableProfit)}</strong>
                <em>For CPA tax planning only</em>
              </div>
            </div>
            <div className="tr-opex-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={saveInlineExpenses}
                disabled={!expenseDirty}
              >
                <Save size={13} /> Save {current.monthName} deductions
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => openExpenseModal(current.monthKey)}
              >
                <Plus size={13} /> Add / Edit Monthly Operating Expense
              </button>
              <span className="tr-opex-hint">
                {expenseDirty
                  ? 'Unsaved changes — save to include these figures in the ledger and CPA CSV.'
                  : 'Saved to the tax-shield ledger. Use Monthly details to edit any month of this year.'}
              </span>
            </div>
          </div>

          <div className="tr-sweep-actions">
            <button
              type="button"
              className="btn btn-primary tr-transfer-btn"
              onClick={() => openTransfer(current.monthKey)}
              disabled={current.availableToTransfer <= 0 || current.netProfit <= 0}
            >
              <ArrowRight size={16} /> Record Owner Transfer to Operating Account
            </button>
            <span className="tr-sweep-hint">
              {current.availableToTransfer > 0 && current.netProfit > 0
                ? `${money(current.availableToTransfer)} is newly available to sweep for ${current.monthName} ${year}.`
                : current.status === 'transferred'
                  ? `${current.monthName} ${year} profit is fully swept — see the transfer log below.`
                  : 'No net profit is available to transfer this month.'}
            </span>
          </div>
          <p className="tr-card-note">
            <Lock size={13} /> Transfers are logged with date, amount, month, reference and Owner
            signature in the audit trail. Player Custody funds are never part of this number.
          </p>
        </section>
      </div>

      {/* ------------------------- Month-by-month ledger ---------------------- */}
      <Panel
        id="tr-monthly-ledger"
        eyebrow={`MONTH-BY-MONTH PROFIT & BANK RESERVE HISTORY // JANUARY–DECEMBER ${year}`}
        title="Owner profit & Player Custody reserve ledger"
        subtitle="Each month shows Gross Fees & Subscriptions, Affiliate/Cashback/Withdrawal Deductions, Net Profit Yours to Take Out, Operating Expense tax-shield figures, the End-of-Month Player Custody Reserve Required, and whether the profit is still Available to Transfer or already Transferred."
        actions={
          <div className="tr-panel-actions">
            <StatusPill tone="emerald">AVAILABLE {money(totals.available)}</StatusPill>
            <button type="button" className="btn btn-ghost btn-sm" onClick={exportProfitLoss}>
              <Download size={14} /> CSV
            </button>
          </div>
        }
      >
        <div className="tr-table-wrap">
          <table className="tr-table tr-ledger-table">
            <thead>
              <tr>
                <th scope="col">Month</th>
                <th scope="col">Gross Fees &amp; Subscriptions</th>
                <th scope="col">Affiliate / Cashback / Withdrawal Deductions</th>
                <th scope="col">Net Profit Yours to Take Out</th>
                <th scope="col">Payment Processor Fees (Tax Shield)</th>
                <th scope="col">RunPod GPU AI Vision Compute</th>
                <th scope="col">Cloud Hosting &amp; APIs</th>
                <th scope="col">Estimated Net Taxable Profit (After Operating Expenses)</th>
                <th scope="col">End-of-Month Player Custody Reserve Required</th>
                <th scope="col">Sweep Status</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {ledger.map((row) => {
                const monthTransfers = transfers.filter((item) => item.monthKey === row.monthKey);
                return (
                  <tr
                    key={row.monthKey}
                    className={`${row.isCurrent ? 'is-current' : ''} ${row.isFuture ? 'is-future' : ''} ${row.status}`}
                  >
                    <th scope="row">
                      <div className="tr-month-cell">
                        <strong>{row.monthName}</strong>
                        <span>
                          {row.year}
                          {row.isCurrent && <em className="tr-now-tag">THIS MONTH · LIVE</em>}
                          {!row.isCurrent && row.source === 'recorded' && <em>RECORDED</em>}
                          {row.isFuture && <em>FORECAST</em>}
                        </span>
                      </div>
                    </th>
                    <td data-label="Gross Fees & Subscriptions">
                      <strong>{money(row.grossFees)}</strong>
                      {row.source !== 'forecast' && (
                        <em className="tr-cell-sub">
                          H2H {money(row.h2hFees)} · Tourn {money(row.tournamentFees)} · VIP{' '}
                          {money(row.vipSubscriptions)}
                        </em>
                      )}
                    </td>
                    <td data-label="Affiliate / Cashback / Withdrawal Deductions">
                      <strong className={row.deductions > 0 ? 'crimson' : ''}>
                        {row.deductions > 0 ? `−${money(row.deductions)}` : money(0)}
                      </strong>
                      {row.source !== 'forecast' && (
                        <em className="tr-cell-sub">
                          Affiliate {money(row.affiliateCommissions)} · Cashback{' '}
                          {money(row.cashbackRedeemed)} · Withdrawal API {money(row.payoutApiFees)}
                        </em>
                      )}
                    </td>
                    <td data-label="Net Profit Yours to Take Out">
                      <strong className={row.netProfit > 0 ? 'emerald' : ''}>
                        {money(row.netProfit)}
                      </strong>
                      {row.availableToTransfer > 0 && (
                        <em className="tr-cell-sub">Available {money(row.availableToTransfer)}</em>
                      )}
                    </td>
                    <td data-label="Payment Processor Fees (Tax Shield)">
                      <strong className={row.processorFees > 0 ? 'crimson' : 'tr-total-muted'}>
                        {row.processorFees > 0 ? `−${money(row.processorFees)}` : money(0)}
                      </strong>
                      {row.source !== 'forecast' && (
                        <em className="tr-cell-sub">
                          {row.processorPct}% + {money(row.processorFlatFee)} est.
                        </em>
                      )}
                    </td>
                    <td data-label="RunPod GPU AI Vision Compute">
                      <strong className={row.runpodGpu > 0 ? 'crimson' : 'tr-total-muted'}>
                        {row.runpodGpu > 0 ? `−${money(row.runpodGpu)}` : money(0)}
                      </strong>
                    </td>
                    <td data-label="Cloud Hosting & APIs">
                      <strong className={row.cloudHosting > 0 ? 'crimson' : 'tr-total-muted'}>
                        {row.cloudHosting > 0 ? `−${money(row.cloudHosting)}` : money(0)}
                      </strong>
                    </td>
                    <td data-label="Estimated Net Taxable Profit (After Operating Expenses)">
                      <strong className={row.estimatedNetTaxableProfit > 0 ? 'emerald' : ''}>
                        {money(row.estimatedNetTaxableProfit)}
                      </strong>
                      <em className="tr-cell-sub">
                        Opex {money(row.operatingExpenses)}{row.isFuture ? ' (forecast)' : ''}
                      </em>
                    </td>
                    <td data-label="End-of-Month Player Custody Reserve Required">
                      <strong>{money(row.custodyReserve)}</strong>
                      {row.isCurrent && <em className="tr-cell-sub">Live custody liability</em>}
                    </td>
                    <td data-label="Sweep Status">
                      <span className={`tr-sweep-pill ${row.status}`}>{sweepStatusLabel(row.status)}</span>
                      {monthTransfers.length > 0 && (
                        <em className="tr-cell-sub">
                          {formatDate(monthTransfers[0].transferredAt)} · {monthTransfers[0].reference}
                        </em>
                      )}
                    </td>
                    <td data-label="Action">
                      <div className="tr-row-actions">
                        {row.status === 'available' && row.availableToTransfer > 0 ? (
                          <button
                            type="button"
                            className="btn btn-emerald-outline btn-sm tr-row-transfer"
                            onClick={() => openTransfer(row.monthKey)}
                          >
                            <ArrowRight size={13} /> Transfer
                          </button>
                        ) : row.status === 'transferred' ? (
                          <span className="tr-row-done">
                            <CheckCircle2 size={14} /> Swept
                          </span>
                        ) : (
                          <span className="tr-row-done muted">—</span>
                        )}
                        {!row.isFuture && (
                          <button
                            type="button"
                            className="tr-row-opex"
                            onClick={() => openExpenseModal(row.monthKey)}
                            title={`Edit ${row.monthName} ${row.year} operating expenses`}
                          >
                            <Pencil size={12} /> Opex
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">{year} TOTAL</th>
                <td>{money(totals.gross)}</td>
                <td className="crimson">−{money(totals.deductions)}</td>
                <td className="emerald">{money(totals.net)}</td>
                <td className={totals.processor > 0 ? 'crimson' : 'tr-total-muted'}>
                  {totals.processor > 0 ? `−${money(totals.processor)}` : money(0)}
                </td>
                <td className={totals.runpod > 0 ? 'crimson' : 'tr-total-muted'}>
                  {totals.runpod > 0 ? `−${money(totals.runpod)}` : money(0)}
                </td>
                <td className={totals.cloud > 0 ? 'crimson' : 'tr-total-muted'}>
                  {totals.cloud > 0 ? `−${money(totals.cloud)}` : money(0)}
                </td>
                <td className="emerald">{money(totals.taxable)}</td>
                <td className="tr-total-muted">—</td>
                <td>
                  <span className="tr-total-sweep">
                    Transferred {money(totals.transferred)} · Available {money(totals.available)}
                  </span>
                </td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>

        <div className="tr-transfer-log" id="tr-sweep-log">
          <div className="tr-transfer-log-head">
            <span className="eyebrow">
              <History size={12} /> OWNER TRANSFER LOG // {transfers.length} SWEEP
              {transfers.length === 1 ? '' : 'S'}
            </span>
            <em>Every sweep from Player Custody profit to the Operating account is logged here.</em>
          </div>
          {transfers.length === 0 ? (
            <p className="tr-empty-note">
              No Owner transfers recorded yet. Use “Record Owner Transfer to Operating Account” to log
              the first sweep.
            </p>
          ) : (
            <ul className="tr-transfer-list">
              {transfers.slice(0, 8).map((item) => {
                const row = ledger.find((entry) => entry.monthKey === item.monthKey);
                return (
                  <li key={item.id}>
                    <span className="tr-transfer-icon">
                      <Landmark size={14} />
                    </span>
                    <div className="tr-transfer-copy">
                      <strong>
                        {row ? `${row.monthName} ${row.year}` : item.monthKey} · {money(item.amount)}
                      </strong>
                      <span>
                        {formatDateTime(item.transferredAt)} · {item.transferredBy}
                        {item.note ? ` — “${item.note}”` : ''}
                      </span>
                      <div className="tr-transfer-ids">
                        <span className="tr-transfer-id">SWEEP ID: {item.reference}</span>
                        {item.bankReference ? (
                          <span className="tr-bank-ref">
                            <Link2 size={11} /> BANK REF: {item.bankReference}
                          </span>
                        ) : (
                          <span className="tr-bank-ref muted">BANK REF NOT LOGGED</span>
                        )}
                      </div>
                    </div>
                    <span className="tr-transfer-tag">TRANSFERRED</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </Panel>

      {/* ------------------------- W-9 gate & 1099 tracker ------------------- */}
      <Panel
        id="tr-w9-1099"
        eyebrow={`AUTOMATED W-9 GATE & ANNUAL 1099 TRACKER // TAX YEAR ${year}`}
        title={`W-9 Required at ${money(threshold)} in reportable income.`}
        subtitle="Tracks every user's calendar-year Net Prizes (Total Cash Prizes − Total Cash Entry Fees) and Total Affiliate Commissions Earned. When either reaches the Owner-configured threshold, the account is flagged W-9 Required and a digital Form W-9 (Legal Name, Address, SSN/EIN last 4) must be on file before the next withdrawal can be approved."
        actions={
          <div className="tr-panel-actions">
            <StatusPill tone={missingRows.length > 0 ? 'crimson' : 'emerald'}>
              {missingRows.length} W-9 MISSING
            </StatusPill>
            <StatusPill tone="cyan">{reportableRows.length} REPORTABLE</StatusPill>
            <button type="button" className="btn btn-ghost btn-sm" onClick={export1099Misc}>
              <Download size={14} /> 1099-MISC CSV (PLAYER PRIZES)
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={export1099Nec}>
              <Download size={14} /> 1099-NEC CSV (AFFILIATE PAYOUTS)
            </button>
          </div>
        }
      >
        <div className="tr-tracker-toolbar">
          <div className="adm-chip-row" role="tablist" aria-label="Filter 1099 tracker">
            {filterOptions.map((option) => (
              <button
                key={option.id}
                type="button"
                role="tab"
                aria-selected={trackerFilter === option.id}
                className={`adm-chip ${trackerFilter === option.id ? 'active' : ''}`}
                onClick={() => setTrackerFilter(option.id)}
              >
                {option.label} <em>{option.count}</em>
              </button>
            ))}
          </div>
          <span className="adm-hint">
            Net Prizes feed 1099-MISC · Affiliate Commissions feed 1099-NEC · Threshold editable
            below ({money(threshold)}).
          </span>
        </div>

        <div className="tr-table-wrap">
          <table className="tr-table tr-w9-table">
            <thead>
              <tr>
                <th scope="col">User</th>
                <th scope="col">Total Cash Prizes</th>
                <th scope="col">Total Cash Entry Fees</th>
                <th scope="col">Net Prizes (1099-MISC)</th>
                <th scope="col">Affiliate Commissions (1099-NEC)</th>
                <th scope="col">W-9 Status</th>
                <th scope="col">W-9 Details</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {visibleTracker.map((row) => {
                const status = w9StatusMeta(row);
                return (
                  <tr
                    key={row.userId}
                    className={`${row.payoutBlocked ? 'is-blocked' : ''} ${row.w9Required ? 'is-reportable' : ''}`}
                  >
                    <th scope="row">
                      <div className="tr-user-cell">
                        <Avatar name={row.username} accent="#ff4655" size={30} />
                        <div>
                          <strong>{row.username}</strong>
                          <span>
                            {row.userId}
                            {row.isDemoUser && <em className="tr-now-tag">DEMO PLAYER · LIVE</em>}
                          </span>
                        </div>
                      </div>
                    </th>
                    <td data-label="Total Cash Prizes">{money(row.totalCashPayouts)}</td>
                    <td data-label="Total Cash Entry Fees">−{money(row.totalCashEntryFees)}</td>
                    <td data-label="Net Prizes (1099-MISC)">
                      <strong className={row.netWinnings >= threshold ? 'amber' : ''}>
                        {money(row.netWinnings)}
                      </strong>
                    </td>
                    <td data-label="Affiliate Commissions (1099-NEC)">
                      <strong className={row.affiliateCommissions >= threshold ? 'amber' : ''}>
                        {money(row.affiliateCommissions)}
                      </strong>
                    </td>
                    <td data-label="W-9 Status">
                      <span className={`tr-w9-pill ${status.tone}`}>{status.label}</span>
                    </td>
                    <td data-label="W-9 Details">
                      {row.w9Record ? (
                        (() => {
                          const verifyStatus = row.w9Record.verificationStatus ?? 'pending_tin';
                          const consentLabel =
                            row.w9Record.esignConsent === true
                              ? 'E-Sign Consent Verified'
                              : row.w9Record.esignConsent === false
                                ? 'E-Sign Consent Missing'
                                : 'E-Sign Consent Not Recorded';
                          return (
                            <div className="tr-w9-details">
                              <strong className="tr-w9-name">{row.w9Record.legalName}</strong>
                              <em className="tr-cell-sub">{row.w9Record.address}</em>
                              <em className="tr-cell-sub">
                                {row.w9Record.entityType === 'business' ? 'EIN' : 'SSN'} ••••{row.w9Record.tinLast4}
                              </em>
                              <div className="tr-w9-esign">
                                <span>
                                  <Clock size={11} /> Signed {formatDate(row.w9Record.submittedAt)} ·{' '}
                                  {formatUtcStamp(row.w9Record.submittedAt)}
                                </span>
                                <span>
                                  <ShieldCheck size={11} /> IP: {row.w9Record.signerIp ?? 'Not recorded'} •{' '}
                                  {consentLabel}
                                </span>
                                <button
                                  type="button"
                                  className={`tr-w9-verify ${w9VerifyTone(verifyStatus)}`}
                                  onClick={() => cycleW9Status(row)}
                                  title="Click to toggle: Verified → Pending TIN Check → B-Notice"
                                >
                                  <BadgeCheck size={12} />{' '}
                                  {W9_VERIFICATION_LABELS[verifyStatus] ?? 'Verified'}
                                  <em>Toggle</em>
                                </button>
                              </div>
                            </div>
                          );
                        })()
                      ) : (
                        <span className="tr-row-done muted">No Form W-9 on file</span>
                      )}
                    </td>
                    <td data-label="Action">
                      <button
                        type="button"
                        className={`btn btn-sm ${row.payoutBlocked ? 'btn-primary' : 'btn-ghost'}`}
                        onClick={() => setW9Target(row)}
                      >
                        <FileCheck2 size={14} /> {row.payoutBlocked ? 'Collect W-9' : row.w9Record ? 'Update W-9' : 'Enter W-9'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="tr-card-note">
          <AlertTriangle size={13} /> Flagged accounts ({missingRows.length}) cannot have withdrawals
          approved or released in the Withdrawals queue or on player withdrawal requests until a Form W-9
          is on file for {year}. Players can submit their own digital Form W-9 inside the Withdraw
          modal; the Owner can record a signed W-9 here.
        </p>
      </Panel>

      {/* ------------------------- Owner Settings ----------------------------- */}
      <Panel
        id="tr-treasury-settings"
        eyebrow="OWNER SETTINGS // TREASURY & CPA TAX"
        title="IRS W-9 & 1099 Reporting Threshold"
        subtitle="Dynamic database-backed setting stored in platform_settings.irs_w9_threshold. Default $2,000.00. Change it any time; the player Withdraw modal, W-9 gate and 1099 CSV exports update immediately."
        actions={
          <StatusPill tone="emerald">
            <Settings size={12} /> OWNER ONLY
          </StatusPill>
        }
      >
        <div className="tr-settings-grid">
          <label className="tr-setting-card">
            <span className="eyebrow">IRS W-9 &amp; 1099 REPORTING THRESHOLD</span>
            <div className="tr-setting-input">
              <i>$</i>
              <input
                className="field-input"
                type="number"
                min={100}
                max={10000}
                step={50}
                value={settingsDraft.w9Threshold}
                onChange={(event) =>
                  setSettingsDraft((prev) => ({
                    ...prev,
                    w9Threshold: Number.isFinite(event.target.valueAsNumber)
                      ? event.target.valueAsNumber
                      : 0,
                  }))
                }
                aria-label="IRS W-9 & 1099 Reporting Threshold (USD)"
              />
              <em>per calendar year</em>
            </div>
            <span className="adm-hint">
              Current active threshold: <strong>{money(threshold)}</strong> (default $2,000.00, step $50.00).
              Auto-calculated 80% early-warning trigger:{' '}
              <strong>{money(warningThreshold)}</strong>.
              {settingsDraft.w9Threshold !== threshold && (
                <> Draft trigger: {money(round2(Math.max(0, settingsDraft.w9Threshold) * 0.8))}.</>
              )}
            </span>
            <span className="adm-hint">
              Stored in platform_settings.irs_w9_threshold. When annual net winnings reach this amount,
              the player's withdrawal is hard-locked until a verified Electronic Form W-9 is on file.
            </span>
          </label>
          <label className="tr-setting-card">
            <span className="eyebrow">WITHDRAWAL API FEE</span>
            <div className="tr-setting-input">
              <i>$</i>
              <input
                className="field-input"
                type="number"
                min={0}
                max={5}
                step={0.05}
                value={settingsDraft.payoutApiFee}
                onChange={(event) =>
                  setSettingsDraft((prev) => ({
                    ...prev,
                    payoutApiFee: Number.isFinite(event.target.valueAsNumber)
                      ? event.target.valueAsNumber
                      : 0,
                  }))
                }
                aria-label="Withdrawal API fee per withdrawal (USD)"
              />
              <em>per withdrawal</em>
            </div>
            <span className="adm-hint">
              Default $0.25 per completed withdrawal, deducted from Owner profit each month.
            </span>
          </label>
          <div className="tr-setting-save">
            <span className="adm-hint">
              {db.treasury.updatedAt
                ? `Last saved ${relativeTime(db.treasury.updatedAt)} by ${db.treasury.updatedBy}`
                : 'Using defaults: $2,000.00 IRS W-9 threshold · $0.25 withdrawal API fee'}
            </span>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!settingsDirty}
              onClick={() => setSettingsDialogOpen(true)}
            >
              <Save size={15} /> Save IRS Threshold
            </button>
          </div>
        </div>
      </Panel>

      {/* ------------------------- Transfer modal ----------------------------- */}
      <Modal
        open={Boolean(transfer)}
        onClose={() => {
          setTransfer(null);
          setTransferError('');
        }}
        size="sm"
        labelledBy="tr-transfer-title"
      >
        {transfer && transferRow && (
          <div className="tr-modal">
            <ModalClose
              onClose={() => {
                setTransfer(null);
                setTransferError('');
              }}
            />
            <span className="tr-modal-icon">
              <Landmark size={20} />
            </span>
            <span className="eyebrow">OWNER TRANSFER // CUSTODY → OPERATING</span>
            <h2 id="tr-transfer-title">Record Owner transfer</h2>
            <p className="tr-modal-desc">
              Sweep net Owner profit for <strong>{transferRow.monthName} {transferRow.year}</strong>{' '}
              to the Operating account. Only profit after every player, affiliate, cashback and
              withdrawal cost is available.
            </p>
            <dl className="tr-modal-figures">
              <div>
                <dt>Net profit for {transferRow.monthName}</dt>
                <dd>{money(transferRow.netProfit)}</dd>
              </div>
              <div>
                <dt>Already transferred</dt>
                <dd>{money(transferRow.transferred)}</dd>
              </div>
              <div className="tr-modal-available">
                <dt>Available to transfer</dt>
                <dd>{money(transferRow.availableToTransfer)}</dd>
              </div>
            </dl>
            <label className="adm-field">
              <span>TRANSFER AMOUNT (USD)</span>
              <div className="mono-input-affix">
                <i>$</i>
                <input
                  className="field-input"
                  type="number"
                  min={0.01}
                  max={transferRow.availableToTransfer}
                  step={0.01}
                  value={transfer.amountStr}
                  onChange={(event) => {
                    setTransfer({ ...transfer, amountStr: event.target.value });
                    setTransferError('');
                  }}
                  aria-label="Transfer amount (USD)"
                />
              </div>
            </label>
            <label className="adm-field">
              <span>BANK WIRE / ACH CONFIRMATION / TRACE ID (OPTIONAL)</span>
              <div className="mono-input-affix tr-bank-input">
                <Link2 size={14} />
                <input
                  className="field-input"
                  type="text"
                  maxLength={80}
                  value={transfer.bankReference}
                  onChange={(event) => {
                    setTransfer({ ...transfer, bankReference: event.target.value });
                    setTransferError('');
                  }}
                  placeholder="e.g. ACH-88492019 or FEDWIRE-2601-4821"
                />
              </div>
              <span className="adm-hint">
                Shown as a Bank Reference badge next to the internal SWEEP ID so bank statements
                match sweeps 1-to-1.
              </span>
            </label>
            <label className="adm-field">
              <span>TRANSFER NOTE *</span>
              <textarea
                className="field-input adm-textarea"
                rows={2}
                value={transfer.note}
                onChange={(event) => {
                  setTransfer({ ...transfer, note: event.target.value });
                  setTransferError('');
                }}
                placeholder="e.g. Monthly sweep to Chase Operating ••••4821"
              />
            </label>
            {transferError && (
              <p className="adm-error" role="alert">
                <AlertTriangle size={14} /> {transferError}
              </p>
            )}
            <div className="modal-foot">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setTransfer(null);
                  setTransferError('');
                }}
              >
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={submitTransfer}>
                <ArrowRight size={15} /> Record Transfer
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* ------------------------- W-9 modal ---------------------------------- */}
      <Modal
        open={Boolean(w9Target)}
        onClose={() => setW9Target(null)}
        size="md"
        labelledBy="tr-w9-title"
      >
        {w9Target && (
          <div className="tr-modal tr-w9-modal">
            <ModalClose onClose={() => setW9Target(null)} />
            <span className="tr-modal-icon">
              <FileCheck2 size={20} />
            </span>
            <span className="eyebrow">FORM W-9 // {w9Target.isDemoUser ? 'PLAYER SELF-SUBMISSION' : 'OWNER RECORD'}</span>
            <h2 id="tr-w9-title">
              {w9Target.payoutBlocked ? 'Collect Form W-9' : 'Form W-9'} — {w9Target.username}
            </h2>
            <p className="tr-modal-desc">
              {w9Target.isDemoUser
                ? 'This is your own player account. Submitting the digital Form W-9 unblocks withdrawal approval immediately.'
                : `Record the signed Form W-9 received from ${w9Target.username}. This clears the withdrawal approval block for the calendar year.`}
            </p>
            <dl className="tr-modal-figures compact">
              <div>
                <dt>Net Prizes (1099-MISC)</dt>
                <dd>{money(w9Target.netWinnings)}</dd>
              </div>
              <div>
                <dt>Affiliate Commissions (1099-NEC)</dt>
                <dd>{money(w9Target.affiliateCommissions)}</dd>
              </div>
              <div>
                <dt>Reporting threshold</dt>
                <dd>{money(w9Target.threshold)}</dd>
              </div>
            </dl>
            <W9Form
              userId={w9Target.isDemoUser ? undefined : w9Target.userId}
              username={w9Target.username}
              prefillName={
                w9Target.w9Record?.legalName ??
                (w9Target.isDemoUser ? db.profile.legalName : '')
              }
              requireNote={!w9Target.isDemoUser}
              submitLabel="Save Form W-9"
              onDone={() => setW9Target(null)}
            />
          </div>
        )}
      </Modal>

      {/* ------------------------- Operating expense modal -------------------- */}
      <Modal
        open={Boolean(expenseModal)}
        onClose={() => {
          setExpenseModal(null);
          setExpenseError('');
        }}
        size="md"
        labelledBy="tr-opex-modal-title"
      >
        {expenseModal && (
          <div className="tr-modal tr-opex-modal">
            <ModalClose
              onClose={() => {
                setExpenseModal(null);
                setExpenseError('');
              }}
            />
            <span className="tr-modal-icon">
              <CreditCard size={20} />
            </span>
            <span className="eyebrow">TAX SHIELD // OPERATING &amp; INFRASTRUCTURE DEDUCTIONS</span>
            <h2 id="tr-opex-modal-title">Add / Edit Monthly Operating Expense</h2>
            <p className="tr-modal-desc">
              Log Payment Processor, RunPod GPU AI Vision compute and Cloud Hosting &amp; APIs spend
              for a month of {year}. This is a tax-shield view only — existing fee math, custody
              liability and sweepable profit do not change.
            </p>
            <label className="adm-field">
              <span>EXPENSE MONTH</span>
              <select
                className="field-input"
                value={expenseModal.monthKey}
                onChange={(event) => {
                  const nextKey = event.target.value;
                  const fields = operatingExpenseForMonth(db.treasury, nextKey);
                  const saved = db.treasury.operatingExpenses?.[nextKey];
                  setExpenseError('');
                  setExpenseModal({
                    monthKey: nextKey,
                    processorPct: String(fields.processorPct),
                    processorFlatFee: String(fields.processorFlatFee),
                    runpodGpu: String(fields.runpodGpu),
                    cloudHosting: String(fields.cloudHosting),
                    note: saved?.note ?? '',
                  });
                }}
              >
                {ledger
                  .filter((row) => !row.isFuture)
                  .map((row) => (
                    <option key={row.monthKey} value={row.monthKey}>
                      {row.monthName} {row.year}
                      {row.isCurrent ? ' (live)' : ''}
                    </option>
                  ))}
              </select>
            </label>
            <div className="tr-modal-grid-2">
              <label className="adm-field">
                <span>PAYMENT PROCESSOR PERCENT (%)</span>
                <input
                  className="field-input"
                  type="number"
                  min={0}
                  max={100}
                  step={0.1}
                  value={expenseModal.processorPct}
                  onChange={(event) => {
                    setExpenseModal({ ...expenseModal, processorPct: event.target.value });
                    setExpenseError('');
                  }}
                  aria-label="Payment processor percent fee"
                />
              </label>
              <label className="adm-field">
                <span>PAYMENT PROCESSOR FLAT FEE ($ / TXN)</span>
                <input
                  className="field-input"
                  type="number"
                  min={0}
                  step={0.01}
                  value={expenseModal.processorFlatFee}
                  onChange={(event) => {
                    setExpenseModal({ ...expenseModal, processorFlatFee: event.target.value });
                    setExpenseError('');
                  }}
                  aria-label="Payment processor flat fee per transaction"
                />
              </label>
              <label className="adm-field">
                <span>RUNPOD GPU AI VISION COMPUTE ($)</span>
                <input
                  className="field-input"
                  type="number"
                  min={0}
                  step={0.01}
                  value={expenseModal.runpodGpu}
                  onChange={(event) => {
                    setExpenseModal({ ...expenseModal, runpodGpu: event.target.value });
                    setExpenseError('');
                  }}
                  aria-label="RunPod GPU AI Vision compute monthly spend"
                />
              </label>
              <label className="adm-field">
                <span>CLOUD HOSTING &amp; APIS ($)</span>
                <input
                  className="field-input"
                  type="number"
                  min={0}
                  step={0.01}
                  value={expenseModal.cloudHosting}
                  onChange={(event) => {
                    setExpenseModal({ ...expenseModal, cloudHosting: event.target.value });
                    setExpenseError('');
                  }}
                  aria-label="Cloud hosting and APIs monthly spend"
                />
              </label>
            </div>
            <label className="adm-field">
              <span>NOTE / INVOICE REFERENCE (OPTIONAL)</span>
              <textarea
                className="field-input adm-textarea"
                rows={2}
                maxLength={240}
                value={expenseModal.note}
                onChange={(event) => {
                  setExpenseModal({ ...expenseModal, note: event.target.value });
                  setExpenseError('');
                }}
                placeholder="e.g. RunPod invoice RP-2603-118 · Netlify + Supabase March billing"
              />
            </label>
            {expenseError && (
              <p className="adm-error" role="alert">
                <AlertTriangle size={14} /> {expenseError}
              </p>
            )}
            <div className="modal-foot">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setExpenseModal(null);
                  setExpenseError('');
                }}
              >
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={saveExpenseModal}>
                <Save size={15} /> Save Monthly Operating Expense
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* ------------------------- Chargeback audit modal --------------------- */}
      <Modal
        open={Boolean(chargebackModal)}
        onClose={() => {
          setChargebackModal(null);
          setChargebackError('');
        }}
        size="sm"
        labelledBy="tr-chargeback-modal-title"
      >
        {chargebackModal && (
          <div className="tr-modal tr-chargeback-modal">
            <ModalClose
              onClose={() => {
                setChargebackModal(null);
                setChargebackError('');
              }}
            />
            <span className="tr-modal-icon">
              <AlertTriangle size={20} />
            </span>
            <span className="eyebrow">CARD 1 AUDIT COUNTER // {current.monthName.toUpperCase()} {year}</span>
            <h2 id="tr-chargeback-modal-title">Chargebacks &amp; Deposit Reversals (MTD)</h2>
            <p className="tr-modal-desc">
              Log month-to-date chargeback and deposit-reversal totals for CPA audit proof. This
              informational counter never changes Player Custody Liability, available cash, escrow or
              pending withdrawal figures.
            </p>
            <div className="tr-modal-grid-2">
              <label className="adm-field">
                <span>CHARGEBACK / REVERSAL AMOUNT ($)</span>
                <input
                  className="field-input"
                  type="number"
                  min={0}
                  step={0.01}
                  value={chargebackModal.amount}
                  onChange={(event) => {
                    setChargebackModal({ ...chargebackModal, amount: event.target.value });
                    setChargebackError('');
                  }}
                  aria-label="Month-to-date chargeback and deposit reversal amount"
                />
              </label>
              <label className="adm-field">
                <span>DISPUTE COUNT</span>
                <input
                  className="field-input"
                  type="number"
                  min={0}
                  step={1}
                  value={chargebackModal.count}
                  onChange={(event) => {
                    setChargebackModal({ ...chargebackModal, count: event.target.value });
                    setChargebackError('');
                  }}
                  aria-label="Month-to-date dispute count"
                />
              </label>
            </div>
            <label className="adm-field">
              <span>NOTE / BANK CASE ID (OPTIONAL)</span>
              <textarea
                className="field-input adm-textarea"
                rows={2}
                maxLength={240}
                value={chargebackModal.note}
                onChange={(event) => {
                  setChargebackModal({ ...chargebackModal, note: event.target.value });
                  setChargebackError('');
                }}
                placeholder="e.g. CB-2603-4412 card dispute · 2 deposit reversals"
              />
            </label>
            {chargebackError && (
              <p className="adm-error" role="alert">
                <AlertTriangle size={14} /> {chargebackError}
              </p>
            )}
            <div className="modal-foot">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setChargebackModal(null);
                  setChargebackError('');
                }}
              >
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={saveChargebackModal}>
                <Save size={15} /> Save MTD Counter
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* ------------------------- Owner-only bank verification modal ---------- */}
      <Modal
        open={Boolean(bankModal)}
        onClose={closeBankModal}
        size="sm"
        labelledBy="tr-bank-modal-title"
      >
        {bankModal && (
          <div className="tr-modal tr-bank-modal">
            <ModalClose onClose={closeBankModal} />
            <span className="tr-modal-icon">
              <Landmark size={20} />
            </span>
            <span className="eyebrow">OWNER-ONLY VERIFICATION // PLAYER CUSTODY BANK ACCOUNT</span>
            <h2 id="tr-bank-modal-title">Verify / Update Bank Balance</h2>
            <p className="tr-modal-desc">
              Enter the balance shown on the actual custody bank statement and confirm the statement
              date. Saving locks this value as the last verified balance, recalculates the live variance
              against Player Custody Liability Total, and writes an immutable Audit Log entry. Player
              Custody Liability math does not change.
            </p>
            <dl className="tr-modal-figures">
              <div>
                <dt>Player Custody Liability Total (live)</dt>
                <dd>{money(custody.totalPlayerMoney)}</dd>
              </div>
              <div>
                <dt>Variance preview</dt>
                <dd>
                  {bankDraftVariance === null
                    ? '—'
                    : Math.abs(bankDraftVariance) < 0.005
                      ? '✅ $0.00 — Balanced'
                      : `⚠️ Variance: ${signedMoney(bankDraftVariance)}`}
                </dd>
              </div>
            </dl>
            <div className="tr-modal-grid-2">
              <label className="adm-field">
                <span>Actual Custody Bank Statement Balance ($)</span>
                <input
                  className="field-input"
                  type="number"
                  min={0}
                  step={0.01}
                  inputMode="decimal"
                  value={bankModal.balance}
                  onChange={(event) => {
                    setBankModal({ ...bankModal, balance: event.target.value });
                    setBankError('');
                  }}
                  aria-label="Actual Custody Bank Statement Balance (USD)"
                />
              </label>
              <label className="adm-field">
                <span>Bank Statement Date</span>
                <input
                  className="field-input"
                  type="date"
                  max={todayIsoDate()}
                  value={bankModal.statementDate}
                  onChange={(event) => {
                    setBankModal({ ...bankModal, statementDate: event.target.value });
                    setBankError('');
                  }}
                  aria-label="Bank Statement Date"
                />
              </label>
            </div>
            <label className="adm-field">
              <span>Statement / Account Reference Note (optional)</span>
              <textarea
                className="field-input adm-textarea"
                rows={2}
                maxLength={240}
                value={bankModal.note}
                onChange={(event) => {
                  setBankModal({ ...bankModal, note: event.target.value });
                  setBankError('');
                }}
                placeholder="e.g. Chase custody statement ending 4821 · PDF on file"
              />
            </label>
            <p className="tr-bank-owner-note">
              <Lock size={12} /> Owner-only save. Every verified check is recorded in the Audit Log with
              the actor, timestamp, statement date, balance, liability total and variance.
            </p>
            {bankError && (
              <p className="adm-error" role="alert">
                <AlertTriangle size={14} /> {bankError}
              </p>
            )}
            <div className="modal-foot">
              <button type="button" className="btn btn-ghost" onClick={closeBankModal}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={saveBankModal}>
                <ShieldCheck size={15} /> Verify &amp; Save Balance
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* ------------------------- Settings reason dialog --------------------- */}
      <ReasonDialog
        open={settingsDialogOpen}
        title="Save IRS W-9 & 1099 Reporting Threshold"
        description={
          settingsDirty
            ? `This updates platform_settings.irs_w9_threshold (${money(threshold)} → ${money(settingsDraft.w9Threshold)}) with an 80% early-warning trigger at ${money(round2(Math.max(0, settingsDraft.w9Threshold) * 0.8))} and withdrawal API fee (${money(db.treasury.payoutApiFee)} → ${money(settingsDraft.payoutApiFee)}). The player Withdraw modal, W-9 lock, Withdrawals Queue and 1099 CSV exports update immediately.`
            : ''
        }
        confirmLabel="Save IRS Threshold"
        placeholder="e.g. CPA confirmed the updated IRS reporting threshold for this tax year."
        onConfirm={(reason) => {
          const result = saveTreasurySettings(
            {
              w9Threshold: settingsDraft.w9Threshold,
              payoutApiFee: settingsDraft.payoutApiFee,
            },
            reason,
          );
          if (result.ok && backend.signedIn && settingsDraft.w9Threshold !== threshold) {
            void saveIrsW9Threshold(settingsDraft.w9Threshold, reason).catch((error) => {
              toast(
                error instanceof Error && error.message
                  ? error.message
                  : 'Could not persist the IRS threshold to platform_settings.',
                'error',
              );
            });
          }
          return result.ok ? null : result.error ?? 'Could not save Treasury settings.';
        }}
        onClose={() => setSettingsDialogOpen(false)}
      />
    </div>
  );
}
