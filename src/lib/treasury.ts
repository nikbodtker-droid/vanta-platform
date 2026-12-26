import type {
  AppDatabase,
  MonthlyOperatingExpense,
  OwnerTransfer,
  TaxProfileBaseline,
  TreasuryChargebackEntry,
  TreasuryMonthHistory,
  TreasuryState,
  W9Record,
  W9VerificationStatus,
} from '../types';
import { monthKey as toMonthKey, round2, uid } from './format';
import { matchEscrowHeld } from './teamMatch';
import { creatorCommissionsForYear } from './creatorProgram';

/* ------------------------------------------------------------------ */
/* Constants & defaults                                                */
/* ------------------------------------------------------------------ */

export const DEFAULT_W9_THRESHOLD = 2000;
export const DEFAULT_PAYOUT_API_FEE = 0.25;
export const DEFAULT_VIP_SUBSCRIBERS = 18;
export const DEFAULT_PROCESSOR_PCT = 2.9;
export const DEFAULT_PROCESSOR_FLAT_FEE = 0.3;

export const W9_VERIFICATION_LABELS: Record<W9VerificationStatus, string> = {
  verified: 'Verified',
  pending_tin: 'Pending TIN Check',
  b_notice: 'B-Notice',
};

export const W9_VERIFICATION_ORDER: W9VerificationStatus[] = ['verified', 'pending_tin', 'b_notice'];

export const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const DAY = 24 * 3600_000;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function keyFor(year: number, monthIndex: number): string {
  return `${year}-${pad2(monthIndex + 1)}`;
}

/** Seed W-9 records on file for current-year sandbox compliance. */
function seedW9Records(year: number, now: number): W9Record[] {
  return [
    {
      id: 'w9_seed_nova',
      userId: 'p_nova',
      username: 'NovaClutch',
      legalName: 'Daniel Ortiz',
      address: '4412 Palm Grove Dr, Austin, TX 78701',
      tinLast4: '4821',
      entityType: 'individual',
      taxYear: year,
      submittedAt: now - 42 * DAY,
      submittedBy: 'Daniel Ortiz (player)',
      signerIp: '192.168.1.24',
      esignConsent: true,
      verificationStatus: 'verified',
    },
    {
      id: 'w9_seed_shadow',
      userId: 'p_shadow',
      username: 'ShadowStriker',
      legalName: 'Marcus Bell',
      address: '2187 Fairview Ave, Columbus, OH 43201',
      tinLast4: '9034',
      entityType: 'individual',
      taxYear: year,
      submittedAt: now - 27 * DAY,
      submittedBy: 'Marcus Bell (player)',
      signerIp: '192.168.4.117',
      esignConsent: true,
      verificationStatus: 'verified',
    },
    {
      id: 'w9_seed_blaze',
      userId: 'p_blaze',
      username: 'BlazeRunner',
      legalName: 'Tyler Brooks',
      address: '7834 Cedar Ridge Rd, Denver, CO 80211',
      tinLast4: '6612',
      entityType: 'individual',
      taxYear: year,
      submittedAt: now - 12 * DAY,
      submittedBy: 'Tyler Brooks (player)',
      signerIp: '192.168.7.53',
      esignConsent: true,
      verificationStatus: 'pending_tin',
    },
  ];
}

/** Current-year 1099 baselines for sandbox players (the demo player is computed live). */
function seedTaxProfiles(): TaxProfileBaseline[] {
  return [
    { userId: 'p_nova', username: 'NovaClutch', cashPayouts: 4320.0, cashEntryFees: 1479.5, affiliateCommissions: 148.25 },
    { userId: 'p_shadow', username: 'ShadowStriker', cashPayouts: 2450.0, cashEntryFees: 1230.0, affiliateCommissions: 0 },
    { userId: 'p_blaze', username: 'BlazeRunner', cashPayouts: 2810.4, cashEntryFees: 1845.0, affiliateCommissions: 210.8 },
    { userId: 'p_rogue', username: 'RogueTide', cashPayouts: 2100.0, cashEntryFees: 1190.0, affiliateCommissions: 182.5 },
    { userId: 'p_vortex', username: 'VortexKing', cashPayouts: 1540.0, cashEntryFees: 820.0, affiliateCommissions: 0 },
    { userId: 'p_kryptic', username: 'KrypticAce', cashPayouts: 1425.0, cashEntryFees: 880.0, affiliateCommissions: 0 },
    { userId: 'p_echo', username: 'EchoSniper', cashPayouts: 980.0, cashEntryFees: 550.0, affiliateCommissions: 75.0 },
    { userId: 'p_ember', username: 'EmberQuinn', cashPayouts: 640.0, cashEntryFees: 460.0, affiliateCommissions: 640.0 },
    { userId: 'p_luna', username: 'LunaFrag', cashPayouts: 310.0, cashEntryFees: 250.0, affiliateCommissions: 0 },
    { userId: 'p_zero', username: 'ZeroChill', cashPayouts: 85.0, cashEntryFees: 65.0, affiliateCommissions: 0 },
  ];
}

/**
 * Fresh treasury state for the sandbox: current calendar year recorded
 * statements for completed months, swept transfers for earlier months, W-9
 * records on file and 1099 baselines for sandbox players.
 */
export function createTreasuryDefaults(now = Date.now()): TreasuryState {
  const year = new Date(now).getFullYear();
  const currentMonth = new Date(now).getMonth();
  const monthlyHistory: Record<string, TreasuryMonthHistory> = {};
  const transfers: OwnerTransfer[] = [];

  for (let m = 0; m < currentMonth; m += 1) {
    const h2hFees = round2(640 + m * 42 + ((m * 17) % 5) * 31.25);
    const tournamentFees = round2(2180 + m * 96 + ((m * 29) % 7) * 74.5);
    const vipSubscriptions = round2(DEFAULT_VIP_SUBSCRIBERS * 19.99);
    const penaltiesAndFees = round2(120 + m * 11 + ((m * 7) % 3) * 37.5 + 24.75);
    const affiliateCommissions = round2(310 + m * 14 + ((m * 11) % 4) * 22.4);
    const cashbackRedeemed = round2(180 + m * 9 + ((m * 13) % 5) * 14.6);
    const payoutCount = 160 + m * 8 + ((m * 5) % 3) * 12;
    const payoutApiFees = round2(payoutCount * DEFAULT_PAYOUT_API_FEE);
    const custodyReserve = round2(18420 + m * 860 + ((m * 31) % 5) * 412.35);
    monthlyHistory[keyFor(year, m)] = {
      h2hFees,
      tournamentFees,
      vipSubscriptions,
      penaltiesAndFees,
      affiliateCommissions,
      cashbackRedeemed,
      payoutApiFees,
      custodyReserve,
    };

    // Everything except the immediately preceding month has already been swept.
    if (m < currentMonth - 1) {
      const gross = h2hFees + tournamentFees + vipSubscriptions + penaltiesAndFees;
      const netProfit = round2(gross - (affiliateCommissions + cashbackRedeemed + payoutApiFees));
      transfers.push({
        id: `otr_seed_${year}_${pad2(m + 1)}`,
        monthKey: keyFor(year, m),
        amount: netProfit,
        transferredAt: new Date(year, m + 1, 3, 12, 0, 0).getTime(),
        transferredBy: 'Marcus Vale (Owner)',
        reference: `SWEEP-${year}${pad2(m + 1)}-001`,
        bankReference: `ACH-${year}${pad2(m + 1)}8842`,
        note: `Monthly Owner sweep of ${MONTH_NAMES[m]} ${year} net profit to the Operating Account.`,
      });
    }
  }

  return {
    w9Threshold: DEFAULT_W9_THRESHOLD,
    payoutApiFee: DEFAULT_PAYOUT_API_FEE,
    vipSubscribers: DEFAULT_VIP_SUBSCRIBERS,
    monthlyHistory,
    transfers,
    w9Records: seedW9Records(year, now),
    taxProfiles: seedTaxProfiles(),
    operatingExpenses: {},
    chargebacksByMonth: {},
    custodyBankBalance: null,
    custodyBankCheckedAt: null,
    custodyBankCheckedBy: null,
    custodyBankStatementDate: null,
    custodyBankNote: null,
    updatedAt: null,
    updatedBy: null,
  };
}

export interface OperatingExpenseFields {
  processorPct: number;
  processorFlatFee: number;
  processorFeeDeductions?: number;
  runpodGpu: number;
  cloudHosting: number;
}

function finiteNonNegative(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? round2(parsed) : fallback;
}

/** Clean a saved or draft operating expense entry, backfilling defaults. */
export function normalizeOperatingExpenseEntry(
  input: Partial<MonthlyOperatingExpense> | null | undefined,
): MonthlyOperatingExpense {
  const rawPct = Number(input?.processorPct);
  const rawFlat = Number(input?.processorFlatFee);
  const note = typeof input?.note === 'string' ? input.note.trim().slice(0, 240) : '';
  const entry: MonthlyOperatingExpense = {
    processorPct:
      Number.isFinite(rawPct) && rawPct >= 0 && rawPct <= 100 ? round2(rawPct) : DEFAULT_PROCESSOR_PCT,
    processorFlatFee:
      Number.isFinite(rawFlat) && rawFlat >= 0 && rawFlat <= 50 ? round2(rawFlat) : DEFAULT_PROCESSOR_FLAT_FEE,
    processorFeeDeductions: finiteNonNegative(input?.processorFeeDeductions, 0),
    runpodGpu: finiteNonNegative(input?.runpodGpu, 0),
    cloudHosting: finiteNonNegative(input?.cloudHosting, 0),
  };
  if (note) entry.note = note;
  if (typeof input?.updatedAt === 'number' && Number.isFinite(input.updatedAt)) entry.updatedAt = input.updatedAt;
  if (typeof input?.updatedBy === 'string' && input.updatedBy.trim()) entry.updatedBy = input.updatedBy.trim();
  return entry;
}

/** Effective operating expense fields for a month (saved values or defaults). */
export function operatingExpenseForMonth(
  treasury: Pick<TreasuryState, 'operatingExpenses'> | null | undefined,
  monthKey: string,
): OperatingExpenseFields {
  const entry = normalizeOperatingExpenseEntry(treasury?.operatingExpenses?.[monthKey]);
  return {
    processorPct: entry.processorPct,
    processorFlatFee: entry.processorFlatFee,
    processorFeeDeductions: entry.processorFeeDeductions ?? 0,
    runpodGpu: entry.runpodGpu,
    cloudHosting: entry.cloudHosting,
  };
}

function normalizeW9Record(record: W9Record, fallbackYear: number): W9Record {
  const status = record.verificationStatus;
  // Legacy records without e-sign metadata stay unverified; never invent audit proof.
  const verificationStatus: W9VerificationStatus =
    status === 'verified' || status === 'pending_tin' || status === 'b_notice' ? status : 'pending_tin';
  const normalized: W9Record = {
    ...record,
    taxYear: Number.isFinite(Number(record.taxYear)) ? Number(record.taxYear) : fallbackYear,
    verificationStatus,
  };
  const signerIp = typeof record.signerIp === 'string' ? record.signerIp.trim() : '';
  if (signerIp) normalized.signerIp = signerIp;
  else delete normalized.signerIp;
  if (record.esignConsent === true || record.esignConsent === false) normalized.esignConsent = record.esignConsent;
  else delete normalized.esignConsent;
  return normalized;
}

function normalizeChargebackEntry(input: unknown): TreasuryChargebackEntry | null {
  if (!input || typeof input !== 'object') return null;
  const raw = input as Partial<TreasuryChargebackEntry>;
  const amount = Number(raw.amount);
  const count = Number(raw.count);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 240) : '';
  const entry: TreasuryChargebackEntry = {
    amount: round2(amount),
    count: Number.isFinite(count) && count >= 0 ? Math.round(count) : 0,
  };
  if (note) entry.note = note;
  if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) entry.updatedAt = raw.updatedAt;
  if (typeof raw.updatedBy === 'string' && raw.updatedBy.trim()) entry.updatedBy = raw.updatedBy.trim();
  return entry;
}

/** Fill missing treasury fields so older or partial saved databases stay valid. */
export function normalizeTreasury(
  input: Partial<TreasuryState> | null | undefined,
  now = Date.now(),
): TreasuryState {
  const base = createTreasuryDefaults(now);
  if (!input || typeof input !== 'object') return base;
  const threshold = Number(input.w9Threshold);
  const apiFee = Number(input.payoutApiFee);
  const subscribers = Number(input.vipSubscribers);
  const operatingExpenses: Record<string, MonthlyOperatingExpense> = {};
  if (input.operatingExpenses && typeof input.operatingExpenses === 'object') {
    for (const [key, entry] of Object.entries(input.operatingExpenses)) {
      if (/^\d{4}-\d{2}$/.test(key) && entry && typeof entry === 'object') {
        operatingExpenses[key] = normalizeOperatingExpenseEntry(entry);
      }
    }
  }
  const chargebacksByMonth: Record<string, TreasuryChargebackEntry> = {};
  if (input.chargebacksByMonth && typeof input.chargebacksByMonth === 'object') {
    for (const [key, entry] of Object.entries(input.chargebacksByMonth)) {
      if (!/^\d{4}-\d{2}$/.test(key)) continue;
      const normalized = normalizeChargebackEntry(entry);
      if (normalized) chargebacksByMonth[key] = normalized;
    }
  }
  const rawBankBalance = input.custodyBankBalance;
  const custodyBankBalance =
    rawBankBalance === null || rawBankBalance === undefined
      ? null
      : Number.isFinite(Number(rawBankBalance)) && Number(rawBankBalance) >= 0
        ? round2(Number(rawBankBalance))
        : null;
  const w9Records = Array.isArray(input.w9Records)
    ? input.w9Records.map((record) => normalizeW9Record(record, base.w9Records[0]?.taxYear ?? new Date(now).getFullYear()))
    : base.w9Records;
  return {
    w9Threshold: Number.isFinite(threshold) && threshold >= 100 ? round2(threshold) : base.w9Threshold,
    payoutApiFee: Number.isFinite(apiFee) && apiFee >= 0 ? round2(apiFee) : base.payoutApiFee,
    vipSubscribers:
      Number.isFinite(subscribers) && subscribers >= 0 ? Math.round(subscribers) : base.vipSubscribers,
    monthlyHistory:
      input.monthlyHistory && typeof input.monthlyHistory === 'object'
        ? input.monthlyHistory
        : base.monthlyHistory,
    transfers: Array.isArray(input.transfers) ? input.transfers : base.transfers,
    w9Records,
    taxProfiles: Array.isArray(input.taxProfiles) ? input.taxProfiles : base.taxProfiles,
    operatingExpenses,
    chargebacksByMonth,
    custodyBankBalance,
    custodyBankCheckedAt:
      typeof input.custodyBankCheckedAt === 'number' && Number.isFinite(input.custodyBankCheckedAt)
        ? input.custodyBankCheckedAt
        : null,
    custodyBankCheckedBy:
      typeof input.custodyBankCheckedBy === 'string' && input.custodyBankCheckedBy.trim()
        ? input.custodyBankCheckedBy.trim()
        : null,
    custodyBankStatementDate:
      typeof input.custodyBankStatementDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(input.custodyBankStatementDate) &&
      Number.isFinite(Date.parse(`${input.custodyBankStatementDate}T00:00:00Z`)) &&
      new Date(`${input.custodyBankStatementDate}T00:00:00Z`).toISOString().slice(0, 10) === input.custodyBankStatementDate
        ? input.custodyBankStatementDate
        : null,
    custodyBankNote:
      typeof input.custodyBankNote === 'string' && input.custodyBankNote.trim()
        ? input.custodyBankNote.trim().slice(0, 280)
        : null,
    updatedAt: typeof input.updatedAt === 'number' ? input.updatedAt : null,
    updatedBy: typeof input.updatedBy === 'string' ? input.updatedBy : null,
  };
}

/* ------------------------------------------------------------------ */
/* Card 1 — Player Money (Player Custody Bank Account)                 */
/* ------------------------------------------------------------------ */

export interface PlayerCustodySnapshot {
  availableCash: number;
  matchEscrow: number;
  tournamentEscrow: number;
  lockedEscrow: number;
  pendingWithdrawals: number;
  /** Standard affiliate + Creator Partner 2% cash commissions sitting in Available Cash. */
  unclaimedAffiliateCash: number;
  standardUnclaimedAffiliateCash: number;
  creatorUnclaimedAffiliateCash: number;
  totalPlayerMoney: number;
  /** Outstanding non-withdrawable Play Credits (informational only). */
  playCredits: number;
  generatedAt: number;
}

export function computePlayerCustody(db: AppDatabase, now = Date.now()): PlayerCustodySnapshot {
  const playersAvailable = db.playerSanctions.reduce(
    (sum, item) => sum + Math.max(0, Number(item.walletBalance) || 0),
    0,
  );
  const availableCash = round2(Math.max(0, db.wallet.available) + playersAvailable);

  // Includes pending_teammate Captain escrow and 2v2 Total Prize Pool escrow.
  const matchEscrow = round2(
    db.matches.reduce((sum, match) => sum + matchEscrowHeld(match), 0),
  );
  // Pending 2v2 duo invites keep the captain's hold in escrow until the partner accepts or the hold is released.
  const duoPendingEscrow = round2(
    (db.duoInvites ?? [])
      .filter((invite) => invite.status === 'pending')
      .reduce((sum, invite) => sum + invite.captainDue, 0),
  );
  const tournamentEscrow = round2(
    duoPendingEscrow +
      db.tournaments
        .filter(
          (tournament) =>
            (tournament.status === 'scheduled' || tournament.status === 'live') &&
            tournament.entryFee > 0,
        )
        .reduce((sum, tournament) => sum + tournament.registeredPlayers.length * tournament.entryFee, 0),
  );
  const lockedEscrow = round2(matchEscrow + tournamentEscrow);

  const pendingWithdrawals = round2(
    db.withdrawals
      .filter((item) =>
        ['Pending Review', 'Pending Owner Approval', 'Approved'].includes(item.status),
      )
      .reduce((sum, item) => sum + item.amount, 0),
  );

  const standardUnclaimedAffiliateCash = round2(
    db.affiliate.commissions
      .filter((item) => item.status === 'Credited' && item.bucket === 'available_cash')
      .reduce((sum, item) => sum + item.amount, 0),
  );
  // Creator Partner 2% match commissions are credited straight to Available Cash
  // with 0x play-through and are part of the Player Custody Liability.
  const creatorUnclaimedAffiliateCash = round2(
    (db.creatorProgram?.commissions ?? [])
      .filter((item) => item.status === 'Credited' && item.bucket === 'available_cash')
      .reduce((sum, item) => sum + item.amount, 0),
  );
  const unclaimedAffiliateCash = round2(standardUnclaimedAffiliateCash + creatorUnclaimedAffiliateCash);

  const totalPlayerMoney = round2(
    availableCash + lockedEscrow + pendingWithdrawals + unclaimedAffiliateCash,
  );

  return {
    availableCash,
    matchEscrow,
    tournamentEscrow,
    lockedEscrow,
    pendingWithdrawals,
    unclaimedAffiliateCash,
    standardUnclaimedAffiliateCash,
    creatorUnclaimedAffiliateCash,
    totalPlayerMoney,
    playCredits: round2(Math.max(0, db.wallet.playCredits)),
    generatedAt: now,
  };
}

/* ------------------------------------------------------------------ */
/* Card 1 audit counters (informational, never change custody math)    */
/* ------------------------------------------------------------------ */

export interface CustodyAuditSummary {
  chargebacksMtd: number;
  chargebackCountMtd: number;
  disputeRatePct: number;
  depositCountMtd: number;
  depositVolumeMtd: number;
  tosForfeitedMtd: number;
  forfeitureCountMtd: number;
}

/** Month-to-date chargeback and TOS-forfeiture audit counters for Card 1. */
export function computeCustodyAuditCounters(db: AppDatabase, now = Date.now()): CustodyAuditSummary {
  const monthKey = toMonthKey(now);
  const chargebackEntry = normalizeChargebackEntry(db.treasury.chargebacksByMonth?.[monthKey]);
  const chargebacksMtd = round2(chargebackEntry?.amount ?? 0);
  const chargebackCountMtd = Math.max(0, Math.round(chargebackEntry?.count ?? 0));
  const monthTxs = db.transactions.filter(
    (tx) => tx.status === 'Completed' && sameMonth(tx.createdAt, monthKey),
  );
  const deposits = monthTxs.filter((tx) => tx.type === 'deposit');
  const depositCountMtd = deposits.length;
  const depositVolumeMtd = round2(deposits.reduce((sum, tx) => sum + Math.abs(tx.amount), 0));
  const disputeDenominator = depositCountMtd + chargebackCountMtd;
  const disputeRatePct =
    disputeDenominator > 0 ? round2((chargebackCountMtd / disputeDenominator) * 100) : 0;
  const forfeitures = monthTxs.filter((tx) => tx.type === 'ban_forfeiture');
  const tosForfeitedMtd = round2(forfeitures.reduce((sum, tx) => sum + Math.abs(tx.amount), 0));
  return {
    chargebacksMtd,
    chargebackCountMtd,
    disputeRatePct,
    depositCountMtd,
    depositVolumeMtd,
    tosForfeitedMtd,
    forfeitureCountMtd: forfeitures.length,
  };
}

/* ------------------------------------------------------------------ */
/* Card 2 — Monthly Owner Profit & the Jan–Dec ledger                  */
/* ------------------------------------------------------------------ */

export type SweepStatus = 'available' | 'transferred' | 'none';

export interface TreasuryMonthBreakdown {
  monthKey: string;
  year: number;
  monthIndex: number;
  monthName: string;
  isCurrent: boolean;
  isFuture: boolean;
  source: 'live' | 'recorded' | 'forecast';
  h2hFees: number;
  tournamentFees: number;
  vipSubscriptions: number;
  penaltiesAndFees: number;
  affiliateCommissions: number;
  cashbackRedeemed: number;
  payoutApiFees: number;
  payoutCount: number;
  grossFees: number;
  deductions: number;
  netProfit: number;
  custodyReserve: number;
  /** Tax-shield operating expense estimates (never subtracted from netProfit or sweepable profit). */
  processorPct: number;
  processorFlatFee: number;
  processorFees: number;
  runpodGpu: number;
  cloudHosting: number;
  operatingExpenses: number;
  estimatedNetTaxableProfit: number;
  transferred: number;
  availableToTransfer: number;
  status: SweepStatus;
}

export interface OperatingExpenseTotals {
  processorPct: number;
  processorFlatFee: number;
  processorBase: number;
  depositVolume: number;
  depositCount: number;
  vipBillings: number;
  vipCount: number;
  processorFees: number;
  runpodGpu: number;
  cloudHosting: number;
  total: number;
  estimatedNetTaxableProfit: number;
}

type TreasuryMonthCore = Pick<
  TreasuryMonthBreakdown,
  | 'monthKey'
  | 'h2hFees'
  | 'tournamentFees'
  | 'vipSubscriptions'
  | 'penaltiesAndFees'
  | 'affiliateCommissions'
  | 'cashbackRedeemed'
  | 'payoutApiFees'
  | 'payoutCount'
  | 'grossFees'
  | 'deductions'
  | 'netProfit'
  | 'custodyReserve'
>;

/**
 * Estimate monthly operating expenses for the tax-shield view. This helper is
 * display/export only: it never changes the platform fee math, Player Custody
 * Liability, netProfit or availableToTransfer.
 */
export function computeOperatingExpenseTotals(
  db: AppDatabase,
  monthKey: string,
  vipBillings: number,
  netProfit: number,
  fields?: Partial<OperatingExpenseFields>,
): OperatingExpenseTotals {
  const effective = operatingExpenseForMonth(db.treasury, monthKey);
  const processorPct =
    fields?.processorPct !== undefined && Number.isFinite(Number(fields.processorPct))
      ? Math.min(100, Math.max(0, round2(Number(fields.processorPct))))
      : effective.processorPct;
  const processorFlatFee =
    fields?.processorFlatFee !== undefined && Number.isFinite(Number(fields.processorFlatFee))
      ? Math.min(50, Math.max(0, round2(Number(fields.processorFlatFee))))
      : effective.processorFlatFee;
  const runpodGpu =
    fields?.runpodGpu !== undefined && Number.isFinite(Number(fields.runpodGpu))
      ? Math.max(0, round2(Number(fields.runpodGpu)))
      : effective.runpodGpu;
  const cloudHosting =
    fields?.cloudHosting !== undefined && Number.isFinite(Number(fields.cloudHosting))
      ? Math.max(0, round2(Number(fields.cloudHosting)))
      : effective.cloudHosting;

  const monthTxs = db.transactions.filter(
    (tx) => tx.status === 'Completed' && sameMonth(tx.createdAt, monthKey),
  );
  const deposits = monthTxs.filter((tx) => tx.type === 'deposit');
  const depositVolume = round2(deposits.reduce((sum, tx) => sum + Math.abs(tx.amount), 0));
  const vipTxCount = monthTxs.filter((tx) => tx.type === 'vip').length;
  const vipSubscribers = Math.max(0, Math.round(Number(db.treasury.vipSubscribers) || 0));
  const vipBillingsRounded = round2(Math.max(0, vipBillings));
  const vipCount = vipBillingsRounded > 0 ? Math.max(vipTxCount, vipSubscribers, 1) : vipTxCount;
  const processorBase = round2(depositVolume + vipBillingsRounded);
  const processorFees = round2(
    processorBase * (processorPct / 100) + processorFlatFee * (deposits.length + vipCount),
  );
  const total = round2(processorFees + runpodGpu + cloudHosting);
  return {
    processorPct,
    processorFlatFee,
    processorBase,
    depositVolume,
    depositCount: deposits.length,
    vipBillings: vipBillingsRounded,
    vipCount,
    processorFees,
    runpodGpu,
    cloudHosting,
    total,
    estimatedNetTaxableProfit: round2(netProfit - total),
  };
}

function sameMonth(timestamp: number | null | undefined, monthKey: string): boolean {
  return typeof timestamp === 'number' && Number.isFinite(timestamp) && toMonthKey(timestamp) === monthKey;
}

function liveMonthFigures(
  db: AppDatabase,
  monthKey: string,
  custodyReserve: number,
): Omit<TreasuryMonthCore, 'monthKey'> {
  // + H2H platform fees collected (completed matches settled this month).
  const h2hFees = round2(
    db.matches
      .filter((match) => match.status === 'completed' && sameMonth(match.createdAt, monthKey))
      .reduce((sum, match) => sum + (Number(match.fee) || 0), 0),
  );

  // + Tournament platform fees collected (non-cancelled paid events created this month).
  const tournamentFees = round2(
    db.tournaments
      .filter(
        (tournament) =>
          tournament.status !== 'cancelled' &&
          tournament.entryFee > 0 &&
          sameMonth(tournament.createdAt ?? tournament.startsAt, monthKey),
      )
      .reduce((sum, tournament) => {
        if (tournament.platformFee > 0) return sum + tournament.platformFee;
        const gross = (tournament.grossEntries || tournament.registeredPlayers.length) * tournament.entryFee;
        return sum + round2(gross * (db.settings.tournamentFeePct / 100));
      }, 0),
  );

  // + VIP subscriptions billed this month ($19.99/month default per active subscriber).
  const demoVipBillings = db.transactions
    .filter((tx) => tx.type === 'vip' && tx.status === 'Completed' && sameMonth(tx.createdAt, monthKey))
    .reduce((sum, tx) => sum + Math.abs(tx.amount), 0);
  const vipSubscriptions = round2(
    Math.max(0, db.treasury.vipSubscribers) * Math.max(0, db.monetization.priceMonthly) + demoVipBillings,
  );

  // + False-report penalties & extra withdrawal fees collected this month.
  const strikeFines = db.strikes
    .filter((strike) => sameMonth(strike.createdAt, monthKey))
    .reduce((sum, strike) => sum + (Number(strike.fineCharged) || 0), 0);
  const extraWithdrawalFees = db.withdrawals
    .filter(
      (item) =>
        item.status === 'Paid' &&
        item.fee > 0 &&
        sameMonth(item.paidAt ?? item.reviewedAt ?? item.createdAt, monthKey),
    )
    .reduce((sum, item) => sum + item.fee, 0);
  const penaltiesAndFees = round2(strikeFines + extraWithdrawalFees);

  // - 2% affiliate commissions earned this month (standard referrals + Creator Partners).
  const standardAffiliateCommissions = round2(
    db.affiliate.commissions
      .filter((item) => item.status === 'Credited' && sameMonth(item.createdAt, monthKey))
      .reduce((sum, item) => sum + item.amount, 0),
  );
  const creatorAffiliateCommissions = round2(
    (db.creatorProgram?.commissions ?? [])
      .filter((item) => item.status === 'Credited' && sameMonth(item.createdAt, monthKey))
      .reduce((sum, item) => sum + item.amount, 0),
  );
  const affiliateCommissions = round2(standardAffiliateCommissions + creatorAffiliateCommissions);

  // - Redeemed VIP play-credit / cashback credits this month.
  const cashbackRedeemed = round2(
    db.transactions
      .filter((tx) => tx.type === 'cashback' && tx.status === 'Completed' && sameMonth(tx.createdAt, monthKey))
      .reduce((sum, tx) => sum + Math.abs(tx.amount), 0),
  );

  // - Withdrawal API fees ($0.25/withdrawal) on completed withdrawals this month.
  const payoutCount = db.withdrawals.filter(
    (item) =>
      item.status === 'Paid' && sameMonth(item.paidAt ?? item.reviewedAt ?? item.createdAt, monthKey),
  ).length;
  const payoutApiFees = round2(payoutCount * Math.max(0, db.treasury.payoutApiFee));

  const grossFees = round2(h2hFees + tournamentFees + vipSubscriptions + penaltiesAndFees);
  const deductions = round2(affiliateCommissions + cashbackRedeemed + payoutApiFees);
  const netProfit = round2(grossFees - deductions);

  return {
    h2hFees,
    tournamentFees,
    vipSubscriptions,
    penaltiesAndFees,
    affiliateCommissions,
    cashbackRedeemed,
    payoutApiFees,
    payoutCount,
    grossFees,
    deductions,
    netProfit,
    custodyReserve,
  };
}

function recordedMonthFigures(
  history: TreasuryMonthHistory,
): Omit<TreasuryMonthCore, 'monthKey'> {
  const h2hFees = round2(history.h2hFees || 0);
  const tournamentFees = round2(history.tournamentFees || 0);
  const vipSubscriptions = round2(history.vipSubscriptions || 0);
  const penaltiesAndFees = round2(history.penaltiesAndFees || 0);
  const affiliateCommissions = round2(history.affiliateCommissions || 0);
  const cashbackRedeemed = round2(history.cashbackRedeemed || 0);
  const payoutApiFees = round2(history.payoutApiFees || 0);
  const grossFees = round2(h2hFees + tournamentFees + vipSubscriptions + penaltiesAndFees);
  const deductions = round2(affiliateCommissions + cashbackRedeemed + payoutApiFees);
  return {
    h2hFees,
    tournamentFees,
    vipSubscriptions,
    penaltiesAndFees,
    affiliateCommissions,
    cashbackRedeemed,
    payoutApiFees,
    payoutCount: payoutApiFees > 0 ? Math.round(payoutApiFees / DEFAULT_PAYOUT_API_FEE) : 0,
    grossFees,
    deductions,
    netProfit: round2(grossFees - deductions),
    custodyReserve: round2(history.custodyReserve || 0),
  };
}

/** January–December ledger for the calendar year of `now`. */
export function buildMonthlyLedger(db: AppDatabase, now = Date.now()): TreasuryMonthBreakdown[] {
  const year = new Date(now).getFullYear();
  const currentKey = toMonthKey(now);
  const custody = computePlayerCustody(db, now);
  const treasury = db.treasury;
  const rows: TreasuryMonthBreakdown[] = [];

  for (let m = 0; m < 12; m += 1) {
    const key = keyFor(year, m);
    const isCurrent = key === currentKey;
    const isFuture = key > currentKey;
    const history = treasury.monthlyHistory?.[key];

    let figures: Omit<TreasuryMonthCore, 'monthKey'>;
    let source: TreasuryMonthBreakdown['source'];

    if (isFuture) {
      figures = {
        h2hFees: 0,
        tournamentFees: 0,
        vipSubscriptions: 0,
        penaltiesAndFees: 0,
        affiliateCommissions: 0,
        cashbackRedeemed: 0,
        payoutApiFees: 0,
        payoutCount: 0,
        grossFees: 0,
        deductions: 0,
        netProfit: 0,
        custodyReserve: 0,
      };
      source = 'forecast';
    } else if (!isCurrent && history) {
      figures = recordedMonthFigures(history);
      source = 'recorded';
    } else {
      figures = liveMonthFigures(db, key, custody.totalPlayerMoney);
      source = 'live';
    }

    const transferred = round2(
      treasury.transfers
        .filter((transfer) => transfer.monthKey === key)
        .reduce((sum, transfer) => sum + transfer.amount, 0),
    );
    const availableToTransfer = round2(Math.max(0, figures.netProfit - transferred));
    let status: SweepStatus = 'none';
    if (figures.netProfit > 0) {
      status = transferred >= figures.netProfit - 0.005 ? 'transferred' : 'available';
    }

    const opex = computeOperatingExpenseTotals(
      db,
      key,
      figures.vipSubscriptions,
      figures.netProfit,
      operatingExpenseForMonth(treasury, key),
    );
    rows.push({
      monthKey: key,
      year,
      monthIndex: m,
      monthName: MONTH_NAMES[m],
      isCurrent,
      isFuture,
      source,
      ...figures,
      processorPct: opex.processorPct,
      processorFlatFee: opex.processorFlatFee,
      processorFees: opex.processorFees,
      runpodGpu: opex.runpodGpu,
      cloudHosting: opex.cloudHosting,
      operatingExpenses: opex.total,
      estimatedNetTaxableProfit: opex.estimatedNetTaxableProfit,
      transferred,
      availableToTransfer,
      status,
    });
  }

  return rows;
}

/** The live current-month row shown in the Safe-to-Withdraw Owner Profit card. */
export function currentOwnerProfit(
  db: AppDatabase,
  now = Date.now(),
): TreasuryMonthBreakdown {
  return buildMonthlyLedger(db, now).find((row) => row.isCurrent) ?? buildMonthlyLedger(db, now)[0];
}

/* ------------------------------------------------------------------ */
/* W-9 gate & annual 1099 tracker                                      */
/* ------------------------------------------------------------------ */

export interface W9TrackerRow {
  userId: string;
  username: string;
  isDemoUser: boolean;
  totalCashPayouts: number;
  totalCashEntryFees: number;
  netWinnings: number;
  affiliateCommissions: number;
  w9Required: boolean;
  w9Record: W9Record | null;
  hasW9: boolean;
  w9Status: 'on_file' | 'required' | 'not_required';
  payoutBlocked: boolean;
  threshold: number;
}

export function isW9Complete(record: W9Record | null | undefined): boolean {
  return Boolean(
    record &&
      record.legalName.trim().length >= 2 &&
      record.address.trim().length >= 5 &&
      /^\d{4}$/.test(record.tinLast4),
  );
}

/** Latest Form W-9 on file for a user (current tax year preferred). */
export function w9RecordFor(
  db: AppDatabase,
  userId: string,
  year: number,
): W9Record | null {
  const records = db.treasury.w9Records.filter((record) => record.userId === userId && isW9Complete(record));
  const current = records.find((record) => record.taxYear === year);
  if (current) return current;
  const sorted = [...records].sort((a, b) => b.submittedAt - a.submittedAt);
  return sorted[0] ?? null;
}

/** Dynamic IRS W-9 / 1099 threshold from platform_settings.irs_w9_threshold (default $2,000.00). */
export function irsW9ThresholdOf(db: AppDatabase): number {
  const raw = Number(db.settings?.irsW9Threshold ?? db.treasury?.w9Threshold ?? DEFAULT_W9_THRESHOLD);
  return Number.isFinite(raw) && raw >= 0 ? round2(raw) : DEFAULT_W9_THRESHOLD;
}

/** 80% early-warning trigger (default $1,600.00 on a $2,000.00 threshold). */
export function irsW9WarningThresholdOf(db: AppDatabase): number {
  return round2(irsW9ThresholdOf(db) * 0.8);
}

/**
 * Calendar-year 1099 tracker for every user:
 * Net Prizes = Total Cash Prizes − Total Cash Entry Fees, plus affiliate commissions.
 * Reaching the dynamic threshold (default $2,000.00) flags the account W-9 Required.
 */
export function buildW9Tracker(db: AppDatabase, now = Date.now()): W9TrackerRow[] {
  const year = new Date(now).getFullYear();
  const threshold = irsW9ThresholdOf(db);
  const rows: W9TrackerRow[] = [];

  const pushRow = (base: {
    userId: string;
    username: string;
    totalCashPayouts: number;
    totalCashEntryFees: number;
    affiliateCommissions: number;
  }) => {
    const totalCashPayouts = round2(base.totalCashPayouts);
    const totalCashEntryFees = round2(base.totalCashEntryFees);
    const netWinnings = round2(totalCashPayouts - totalCashEntryFees);
    const affiliateCommissions = round2(base.affiliateCommissions);
    const w9Record = w9RecordFor(db, base.userId, year);
    const walletVerified = base.userId === db.profile.id && db.wallet.w9Status === 'verified';
    const hasW9 = isW9Complete(w9Record) || walletVerified;
    const w9Required = netWinnings >= threshold || affiliateCommissions >= threshold;
    const w9Status: W9TrackerRow['w9Status'] = hasW9
      ? 'on_file'
      : w9Required
        ? 'required'
        : 'not_required';
    rows.push({
      userId: base.userId,
      username: base.username,
      isDemoUser: base.userId === db.profile.id,
      totalCashPayouts,
      totalCashEntryFees,
      netWinnings,
      affiliateCommissions,
      w9Required,
      w9Record,
      hasW9,
      w9Status,
      payoutBlocked: w9Required && !hasW9,
      threshold,
    });
  };

  // Demo player: live from the wallet ledger and affiliate commissions for the calendar year.
  const yearTxs = db.transactions.filter(
    (tx) => tx.status === 'Completed' && new Date(tx.createdAt).getFullYear() === year,
  );
  const payoutsLive = yearTxs
    .filter(
      (tx) =>
        tx.type === 'winnings' &&
        tx.amount > 0 &&
        (!tx.playerId || tx.playerId === db.profile.id),
    )
    .reduce((sum, tx) => sum + tx.amount, 0);
  const entryFeesLive = yearTxs
    .filter((tx) => tx.type === 'entry')
    .reduce((sum, tx) => sum + (tx.split ? tx.split.cash : Math.abs(tx.amount)), 0);
  const affiliateLive = round2(
    db.affiliate.commissions
      .filter((item) => item.status === 'Credited' && new Date(item.createdAt).getFullYear() === year)
      .reduce((sum, item) => sum + item.amount, 0) +
      creatorCommissionsForYear(db, db.profile.id, year),
  );
  // The wallet's annual_net_winnings is the canonical current-year figure when present;
  // fall back to the transaction ledger calculation for legacy saved databases.
  const rawWalletAnnualNet = Number(db.wallet.annualNetWinnings);
  const computedDemoNet = round2(payoutsLive - entryFeesLive);
  const demoNet =
    db.wallet.annualNetWinnings !== undefined && Number.isFinite(rawWalletAnnualNet)
      ? round2(rawWalletAnnualNet)
      : computedDemoNet;
  pushRow({
    userId: db.profile.id,
    username: db.profile.username,
    totalCashPayouts: round2(entryFeesLive + demoNet),
    totalCashEntryFees: entryFeesLive,
    affiliateCommissions: affiliateLive,
  });

  // Sandbox players: current-year baselines stored in the treasury table,
  // plus any Creator Partner 2% cash commissions credited to that account.
  const seen = new Set<string>([db.profile.id]);
  for (const profile of db.treasury.taxProfiles ?? []) {
    if (!profile?.userId || seen.has(profile.userId)) continue;
    seen.add(profile.userId);
    pushRow({
      userId: profile.userId,
      username: profile.username,
      totalCashPayouts: profile.cashPayouts,
      totalCashEntryFees: profile.cashEntryFees,
      affiliateCommissions: round2(
        profile.affiliateCommissions + creatorCommissionsForYear(db, profile.userId, year),
      ),
    });
  }
  for (const partner of db.creatorProgram?.partners ?? []) {
    if (seen.has(partner.userId)) continue;
    seen.add(partner.userId);
    pushRow({
      userId: partner.userId,
      username: partner.username,
      totalCashPayouts: 0,
      totalCashEntryFees: 0,
      affiliateCommissions: creatorCommissionsForYear(db, partner.userId, year),
    });
  }

  return rows.sort((a, b) => {
    if (a.payoutBlocked !== b.payoutBlocked) return a.payoutBlocked ? -1 : 1;
    if (a.w9Required !== b.w9Required) return a.w9Required ? -1 : 1;
    return b.netWinnings + b.affiliateCommissions - (a.netWinnings + a.affiliateCommissions);
  });
}

export function w9RowFor(db: AppDatabase, userId: string, now = Date.now()): W9TrackerRow | null {
  return buildW9Tracker(db, now).find((row) => row.userId === userId) ?? null;
}

/** Human-readable block reason for withdrawal approval, or null when the player is cleared. */
export function w9PayoutBlockReason(
  db: AppDatabase,
  userId: string,
  now = Date.now(),
): string | null {
  const row = w9RowFor(db, userId, now);
  if (!row || !row.payoutBlocked) return null;
  return `W-9 Required: ${row.username} reached the ${formatUsd(row.threshold)} annual reporting threshold (Net Prizes ${formatUsd(
    row.netWinnings,
  )} · Affiliate Commissions ${formatUsd(
    row.affiliateCommissions,
  )}). Collect a signed Form W-9 before approving this withdrawal.`;
}

export function missingW9Count(db: AppDatabase, now = Date.now()): number {
  return buildW9Tracker(db, now).filter((row) => row.payoutBlocked).length;
}

/* ------------------------------------------------------------------ */
/* One-click CPA CSV exports                                           */
/* ------------------------------------------------------------------ */

function formatUsd(value: number): string {
  return `$${round2(value).toFixed(2)}`;
}

function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function csvRow(cells: Array<string | number | null | undefined>): string {
  return cells.map(csvCell).join(',');
}

function csvMoney(value: number): string {
  return round2(value).toFixed(2);
}

function isoDateTime(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

export function sweepStatusLabel(status: SweepStatus): string {
  if (status === 'transferred') return 'Transferred';
  if (status === 'available') return 'Available to Transfer';
  return 'No Profit';
}

export function buildMonthlyLedgerCsv(rows: TreasuryMonthBreakdown[]): string {
  const header = [
    'Month',
    'Year',
    'H2H Platform Fees Collected',
    'Tournament Platform Fees Collected',
    'VIP Subscriptions Billed',
    'False-Report Penalties & Extra Withdrawal Fees',
    'Gross Fees & Subscriptions',
    'Affiliate Commissions Earned (2%)',
    'Redeemed VIP Cashback',
    'Withdrawal API Fees',
    'Withdrawal API Fee Count',
    'Affiliate/Cashback/Withdrawal Deductions',
    'Net Profit Yours to Take Out',
    'Payment Processor Fees (Tax Shield)',
    'RunPod GPU AI Vision Compute (Tax Shield)',
    'Cloud Hosting & APIs (Tax Shield)',
    'Total Operating Expenses (Tax Shield)',
    'Estimated Net Taxable Profit (After Operating Expenses)',
    'End-of-Month Player Custody Reserve Required',
    'Transferred Amount',
    'Available to Transfer',
    'Sweep Status',
    'Source',
  ];
  const lines = [csvRow(header)];
  const totals = {
    h2h: 0,
    tour: 0,
    vip: 0,
    pen: 0,
    gross: 0,
    aff: 0,
    cashback: 0,
    api: 0,
    deductions: 0,
    net: 0,
    processor: 0,
    runpod: 0,
    cloud: 0,
    opex: 0,
    taxable: 0,
    custody: 0,
    transferred: 0,
    available: 0,
  };
  for (const row of rows) {
    totals.h2h += row.h2hFees;
    totals.tour += row.tournamentFees;
    totals.vip += row.vipSubscriptions;
    totals.pen += row.penaltiesAndFees;
    totals.gross += row.grossFees;
    totals.aff += row.affiliateCommissions;
    totals.cashback += row.cashbackRedeemed;
    totals.api += row.payoutApiFees;
    totals.deductions += row.deductions;
    totals.net += row.netProfit;
    totals.processor += row.processorFees;
    totals.runpod += row.runpodGpu;
    totals.cloud += row.cloudHosting;
    totals.opex += row.operatingExpenses;
    totals.taxable += row.estimatedNetTaxableProfit;
    totals.custody += row.custodyReserve;
    totals.transferred += row.transferred;
    totals.available += row.availableToTransfer;
    lines.push(
      csvRow([
        row.monthName,
        row.year,
        csvMoney(row.h2hFees),
        csvMoney(row.tournamentFees),
        csvMoney(row.vipSubscriptions),
        csvMoney(row.penaltiesAndFees),
        csvMoney(row.grossFees),
        csvMoney(row.affiliateCommissions),
        csvMoney(row.cashbackRedeemed),
        csvMoney(row.payoutApiFees),
        row.payoutCount,
        csvMoney(row.deductions),
        csvMoney(row.netProfit),
        csvMoney(row.processorFees),
        csvMoney(row.runpodGpu),
        csvMoney(row.cloudHosting),
        csvMoney(row.operatingExpenses),
        csvMoney(row.estimatedNetTaxableProfit),
        csvMoney(row.custodyReserve),
        csvMoney(row.transferred),
        csvMoney(row.availableToTransfer),
        sweepStatusLabel(row.status),
        row.source,
      ]),
    );
  }
  lines.push(
    csvRow([
      'TOTAL',
      rows[0]?.year ?? '',
      csvMoney(totals.h2h),
      csvMoney(totals.tour),
      csvMoney(totals.vip),
      csvMoney(totals.pen),
      csvMoney(totals.gross),
      csvMoney(totals.aff),
      csvMoney(totals.cashback),
      csvMoney(totals.api),
      '',
      csvMoney(totals.deductions),
      csvMoney(totals.net),
      csvMoney(totals.processor),
      csvMoney(totals.runpod),
      csvMoney(totals.cloud),
      csvMoney(totals.opex),
      csvMoney(totals.taxable),
      csvMoney(totals.custody),
      csvMoney(totals.transferred),
      csvMoney(totals.available),
      '',
      '',
    ]),
  );
  return `${lines.join('\n')}\n`;
}

export function buildCustodySnapshotCsv(
  custody: PlayerCustodySnapshot,
  meta: { generatedAt: number; generatedBy: string; year: number },
): string {
  const lines: string[] = [];
  lines.push(csvRow(['VANTA Skill Arena — Player Custody Liability Snapshot']));
  lines.push(csvRow(['Generated At', isoDateTime(meta.generatedAt)]));
  lines.push(csvRow(['Generated By', meta.generatedBy]));
  lines.push(csvRow(['Reporting Year', meta.year]));
  lines.push('');
  lines.push(csvRow(['Line Item', 'Amount (USD)', 'Classification', 'Notes']));
  lines.push(
    csvRow([
      "All Players' Available Cash",
      csvMoney(custody.availableCash),
      'Player Custody Liability',
      'Withdrawable Available Cash held for every player (demo wallet + tracked sandbox player wallets).',
    ]),
  );
  lines.push(
    csvRow([
      'Active Match Locked Escrow',
      csvMoney(custody.matchEscrow),
      'Player Custody Liability',
      'Entry fees locked in open, in-progress, awaiting-confirmation and disputed head-to-head matches.',
    ]),
  );
  lines.push(
    csvRow([
      'Active Tournament Locked Escrow',
      csvMoney(custody.tournamentEscrow),
      'Player Custody Liability',
      'Entry fees locked in scheduled and live paid tournaments.',
    ]),
  );
  lines.push(
    csvRow([
      'Active Match/Tournament Locked Escrow',
      csvMoney(custody.lockedEscrow),
      'Player Custody Liability',
      'Sum of active match escrow and active tournament escrow.',
    ]),
  );
  lines.push(
    csvRow([
      'Pending Withdrawals',
      csvMoney(custody.pendingWithdrawals),
      'Player Custody Liability',
      'Pending Review, Pending Owner Approval and Approved withdrawals not yet marked Paid.',
    ]),
  );
  lines.push(
    csvRow([
      'Unclaimed Cash Affiliate Balances',
      csvMoney(custody.unclaimedAffiliateCash),
      'Player Custody Liability',
      'Credited standard affiliate + Creator Partner 2% cash commissions sitting in withdrawable Available Cash buckets (0x play-through).',
    ]),
  );
  lines.push(
    csvRow([
      'TOTAL PLAYER MONEY — KEEP IN CUSTODY ACCOUNT',
      csvMoney(custody.totalPlayerMoney),
      '100% Owed to Players — Do Not Touch',
      'Available Cash + Active Match/Tournament Locked Escrow + Pending Withdrawals + Unclaimed Cash Affiliate Balances.',
    ]),
  );
  lines.push(
    csvRow([
      'Outstanding Non-Withdrawable Play Credits (Informational)',
      csvMoney(custody.playCredits),
      'Informational Only — Not Cash',
      'Play Credits are non-withdrawable and are excluded from the cash custody liability.',
    ]),
  );
  return `${lines.join('\n')}\n`;
}

export function buildAnnual1099Csv(
  rows: W9TrackerRow[],
  year: number,
  threshold: number,
): string {
  const header = [
    'Calendar Year',
    'User ID',
    'Username',
    'Total Cash Prizes',
    'Total Cash Entry Fees',
    '1099-MISC Net Prizes',
    '1099-NEC Affiliate Commissions',
    'Total Reportable',
    'Reporting Threshold',
    'W-9 Status',
    'W-9 Legal Name',
    'W-9 Address',
    'SSN/EIN Last 4',
    'TIN Type',
    'W-9 Submitted At',
    'Next Withdrawal Approval',
  ];
  const lines = [csvRow(header)];
  const reportable = rows.filter((row) => row.w9Required);
  for (const row of reportable) {
    lines.push(
      csvRow([
        year,
        row.userId,
        row.username,
        csvMoney(row.totalCashPayouts),
        csvMoney(row.totalCashEntryFees),
        csvMoney(row.netWinnings),
        csvMoney(row.affiliateCommissions),
        csvMoney(row.netWinnings + row.affiliateCommissions),
        csvMoney(threshold),
        row.hasW9 ? 'W-9 On File' : 'W-9 Required — Missing',
        row.w9Record?.legalName ?? '',
        row.w9Record?.address ?? '',
        row.w9Record?.tinLast4 ?? '',
        row.w9Record ? (row.w9Record.entityType === 'business' ? 'EIN' : 'SSN') : '',
        row.w9Record ? isoDateTime(row.w9Record.submittedAt) : '',
        row.payoutBlocked ? 'BLOCKED — Collect Form W-9' : 'Cleared',
      ]),
    );
  }
  return `${lines.join('\n')}\n`;
}

function w9ProofCells(row: W9TrackerRow): Array<string | number> {
  const record = row.w9Record;
  const status = record?.verificationStatus ?? 'pending_tin';
  const consentLabel =
    record?.esignConsent === true ? 'Verified' : record?.esignConsent === false ? 'Missing' : 'Not recorded';
  return [
    record ? isoDateTime(record.submittedAt) : '',
    record?.signerIp ?? 'Not recorded',
    consentLabel,
    record ? W9_VERIFICATION_LABELS[status] ?? 'Pending TIN Check' : '',
  ];
}

/** 1099-MISC export: player prize money only (never mixes affiliate NEC payouts). */
export function build1099MiscCsv(rows: W9TrackerRow[], year: number, threshold: number): string {
  const header = [
    'Calendar Year',
    'User ID',
    'Username',
    'Total Cash Prizes',
    'Total Cash Entry Fees',
    '1099-MISC Net Prizes',
    'Reporting Threshold',
    'W-9 Status',
    'W-9 Legal Name',
    'W-9 Address',
    'SSN/EIN Last 4',
    'TIN Type',
    'W-9 Signed At (UTC)',
    'Signer IP',
    'E-Sign Consent',
    'W-9 Verification Status',
    'Next Withdrawal Approval',
  ];
  const lines = [csvRow(header)];
  for (const row of rows.filter((item) => item.netWinnings >= threshold)) {
    lines.push(
      csvRow([
        year,
        row.userId,
        row.username,
        csvMoney(row.totalCashPayouts),
        csvMoney(row.totalCashEntryFees),
        csvMoney(row.netWinnings),
        csvMoney(threshold),
        row.hasW9 ? 'W-9 On File' : 'W-9 Required — Missing',
        row.w9Record?.legalName ?? '',
        row.w9Record?.address ?? '',
        row.w9Record?.tinLast4 ?? '',
        row.w9Record ? (row.w9Record.entityType === 'business' ? 'EIN' : 'SSN') : '',
        ...w9ProofCells(row),
        row.payoutBlocked ? 'BLOCKED — Collect Form W-9' : 'Cleared',
      ]),
    );
  }
  return `${lines.join('\n')}\n`;
}

/** 1099-NEC export: affiliate commissions only (never mixes player prize MISC payouts). */
export function build1099NecCsv(rows: W9TrackerRow[], year: number, threshold: number): string {
  const header = [
    'Calendar Year',
    'User ID',
    'Username',
    '1099-NEC Affiliate Commissions',
    'Reporting Threshold',
    'W-9 Status',
    'W-9 Legal Name',
    'W-9 Address',
    'SSN/EIN Last 4',
    'TIN Type',
    'W-9 Signed At (UTC)',
    'Signer IP',
    'E-Sign Consent',
    'W-9 Verification Status',
    'Next Withdrawal Approval',
  ];
  const lines = [csvRow(header)];
  for (const row of rows.filter((item) => item.affiliateCommissions >= threshold)) {
    lines.push(
      csvRow([
        year,
        row.userId,
        row.username,
        csvMoney(row.affiliateCommissions),
        csvMoney(threshold),
        row.hasW9 ? 'W-9 On File' : 'W-9 Required — Missing',
        row.w9Record?.legalName ?? '',
        row.w9Record?.address ?? '',
        row.w9Record?.tinLast4 ?? '',
        row.w9Record ? (row.w9Record.entityType === 'business' ? 'EIN' : 'SSN') : '',
        ...w9ProofCells(row),
        row.payoutBlocked ? 'BLOCKED — Collect Form W-9' : 'Cleared',
      ]),
    );
  }
  return `${lines.join('\n')}\n`;
}

/** Trigger a browser download for a CSV string. No-op outside the browser. */
export function downloadCsv(filename: string, csv: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return;
  const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Build a fresh transfer id. */
export function newTransferId(): string {
  return uid('otr');
}
