import type {
  AppDatabase,
  AuditLogEntry,
  CreatorApplicationStatus,
  CreatorCodeHistoryEntry,
  CreatorCommission,
  CreatorPartner,
  CreatorPartnerApplication,
  CreatorPartnerStatus,
  CreatorProgramState,
  CreatorReferredPlayer,
  CreatorSocialHandles,
  StaffRole,
  Tournament,
  UserMatch,
} from '../types';
import { findPlayer } from '../data/seed';
import { can, roleLabel } from './rbac';
import { money, round2, uid } from './format';
import { affiliateProgress } from './monetization';

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

export const CREATOR_PAYOUT_MIN_PCT = 0.5;
export const CREATOR_PAYOUT_MAX_PCT = 10;
export const CREATOR_PAYOUT_DEFAULT_PCT = 2;
export const CREATOR_PAYOUT_STEP_PCT = 0.5;
export const CREATOR_COMMISSION_PCT = CREATOR_PAYOUT_DEFAULT_PCT;
export const CREATOR_COMPLIMENTARY_VIP_PLAN = 'Complimentary Creator VIP';
export const CREATOR_PARTNER_BADGE = creatorPartnerBadge(CREATOR_PAYOUT_DEFAULT_PCT);
export const CREATOR_LEDGER_LABEL = creatorLedgerLabel(CREATOR_PAYOUT_DEFAULT_PCT);
export const VIP_REFERRAL_BADGE =
  'VIP INSTANT UNLOCK · CREDITED TO PLAY CREDITS (PLAY-THROUGH REQUIRED TO WITHDRAW)';
export const FREE_UNLOCKED_REFERRAL_BADGE =
  'UNLOCKED · CREDITED TO PLAY CREDITS (PLAY-THROUGH REQUIRED TO WITHDRAW)';
/** Exact free-tier unlock milestones (either path unlocks the referral link). */
export const FREE_REFERRAL_UNLOCK_H2H = 10;
export const FREE_REFERRAL_UNLOCK_TOURNAMENTS = 10;
export const CREATOR_CODE_MIN = 3;
export const CREATOR_CODE_MAX = 20;
export const CREATOR_CODE_PATTERN = /^[A-Z0-9_-]{3,20}$/;

// Kept in sync with public._creator_validate_code in migration 0015 so demo and
// live (SQL) validation agree on reserved words.
const RESERVED_TOKENS = new Set([
  'ADMIN',
  'ADMINISTRATOR',
  'OWNER',
  'STAFF',
  'SUPPORT',
  'OFFICIAL',
  'MOD',
  'MODERATOR',
  'SYSTEM',
  'ROOT',
  'VANTA',
  'ARENA',
  'LOGIN',
  'SIGNIN',
  'SIGNUP',
  'REGISTER',
  'REFER',
  'REFERRAL',
  'REFERRALS',
  'PLAY',
  'WITHDRAW',
  'WITHDRAWALS',
  'WALLET',
  'DEPOSIT',
  'TREASURY',
  'TOURNAMENT',
  'TOURNAMENTS',
  'H2H',
  'MATCH',
  'MATCHES',
  'PAYOUT',
  'PAYOUTS',
  'PAYMENT',
  'PAYMENTS',
  'BILLING',
  'TAX',
  'CPA',
  'LEGAL',
  'TERMS',
  'PRIVACY',
  'RULES',
  'SECURITY',
  'VERIFY',
  'VERIFIED',
  'HELP',
  'API',
  'WWW',
  'APP',
  'NULL',
  'UNDEFINED',
  'CREATOR',
  'CREATORS',
  'CREATORPARTNER',
  'PARTNER',
  'PARTNERS',
  'AFFILIATE',
  'AFFILIATES',
  'PROMO',
  'CODE',
  'LIVE',
  'WATCH',
  'CHAT',
  'PROFILE',
  'SETTINGS',
  'BOT',
  'SERVICE',
  'TEAM',
  'VIP',
  'PRO',
  'GG',
  'MAIL',
  'SMTP',
  'CDN',
  'STATIC',
  'ASSETS',
  'IMG',
  'IMAGES',
  'FREE',
  'BONUS',
]);

const BANNED_TOKENS = new Set([
  'ASS',
  'SEX',
  'XXX',
  'PORN',
  'TWAT',
  'COCK',
  'TITS',
  'SLUT',
  'CUNT',
  'DICK',
  'FUCK',
  'SHIT',
  'PISS',
  'NAZI',
  'RAPE',
]);

const BANNED_FRAGMENTS = [
  'fuck',
  'shit',
  'bitch',
  'asshole',
  'cunt',
  'dickhead',
  'whore',
  'slut',
  'bastard',
  'nigger',
  'nigga',
  'faggot',
  'retard',
  'rape',
  'nazi',
  'hitler',
  'porn',
  'dildo',
  'penis',
  'vagina',
  'wanker',
  'prick',
  'sexual',
];

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

export function emptyCreatorHandles(): CreatorSocialHandles {
  return { twitch: '', youtube: '', tiktok: '', kick: '' };
}

export function normalizeCreatorCode(raw: string): string {
  return String(raw ?? '').trim().toUpperCase();
}

export function creatorLink(code: string): string {
  return `vanta.gg/c/${normalizeCreatorCode(code)}`;
}

export function emptyCreatorProgram(): CreatorProgramState {
  return { partners: [], applications: [], referrals: [], commissions: [] };
}

/** Trim trailing zeroes for labels (2 -> "2", 2.5 -> "2.5", 0.5 -> "0.5"). */
export function creatorRateLabel(pct: number): string {
  const value = round2(Number.isFinite(Number(pct)) ? Number(pct) : CREATOR_PAYOUT_DEFAULT_PCT);
  return Number.isInteger(value) ? String(value) : String(value);
}

/** One-decimal label for rate badges/KPIs (2 -> "2.0", 0.5 -> "0.5"). */
export function creatorRateBadgeLabel(pct: number): string {
  return round2(Number.isFinite(Number(pct)) ? Number(pct) : CREATOR_PAYOUT_DEFAULT_PCT).toFixed(1);
}

export function creatorPartnerBadge(pct: number): string {
  return `CREATOR PARTNER · ${creatorRateBadgeLabel(pct)}% PER SETTLED MATCH · 0X PLAY-THROUGH · CREDITED TO AVAILABLE CASH`;
}

export function creatorLedgerLabel(pct: number): string {
  return `Creator ${creatorRateLabel(pct)}% Match Commission • 0x Play-Through`;
}

/** Per-creator payout rate (0.5–10.0%), defaulting safely to 2.0% for legacy rows. */
export function creatorPayoutPct(partner: Pick<CreatorPartner, 'payoutPct'> | null | undefined): number {
  const raw = Number(partner?.payoutPct);
  if (!Number.isFinite(raw)) return CREATOR_PAYOUT_DEFAULT_PCT;
  return round2(Math.min(CREATOR_PAYOUT_MAX_PCT, Math.max(CREATOR_PAYOUT_MIN_PCT, raw)));
}

export function isValidCreatorPayoutPct(value: unknown): value is number {
  const pct = Number(value);
  if (!Number.isFinite(pct)) return false;
  if (pct < CREATOR_PAYOUT_MIN_PCT || pct > CREATOR_PAYOUT_MAX_PCT) return false;
  const steps = pct / CREATOR_PAYOUT_STEP_PCT;
  return Math.abs(steps - Math.round(steps)) < 1e-9;
}

export function isCreatorPartnerActive(db: AppDatabase, userId: string): boolean {
  return creatorPartnerForUser(db, userId)?.status === 'active';
}

/** Alias used by the unified referral tiers. */
export const isCreatorPartner = isCreatorPartnerActive;

export function isComplimentaryCreatorVipMembership(membership: { active?: boolean; plan?: string; priceMonthly?: number } | null | undefined): boolean {
  if (!membership?.active) return false;
  return membership.plan === CREATOR_COMPLIMENTARY_VIP_PLAN || Number(membership.priceMonthly) === 0;
}

/** Grants/revokes the demo membership for the profile account (other demo accounts track partner.complimentaryVip). */
function syncComplimentaryVipMembership(db: AppDatabase, userId: string, grant: boolean, now: number): AppDatabase {
  if (userId !== db.profile.id) return db;
  const membership = db.membership;
  if (grant) {
    // Keep an active paid subscription untouched; otherwise grant Comp VIP ($0.00).
    if (membership.active && !isComplimentaryCreatorVipMembership(membership)) return db;
    return {
      ...db,
      membership: {
        ...membership,
        active: true,
        plan: CREATOR_COMPLIMENTARY_VIP_PLAN,
        priceMonthly: 0,
        startedAt: membership.startedAt ?? now,
        renewsAt: null,
        canceledAt: null,
      },
    };
  }
  // Revoke only the complimentary grant. Paid VIP stays active.
  if (!isComplimentaryCreatorVipMembership(membership)) return db;
  return {
    ...db,
    membership: {
      ...membership,
      active: false,
      plan: '',
      priceMonthly: db.monetization?.priceMonthly ?? membership.priceMonthly,
      renewsAt: null,
      canceledAt: now,
    },
  };
}

/** Backfills normalized creator fields on saved demo databases. */
export function normalizeCreatorProgram(db: AppDatabase, now = Date.now()): AppDatabase {
  const program = db.creatorProgram ?? emptyCreatorProgram();
  const partners = (Array.isArray(program.partners) ? program.partners : []).map((partner) => ({
    ...partner,
    handles: partner.handles ?? emptyCreatorHandles(),
    codeHistory: Array.isArray(partner.codeHistory) ? partner.codeHistory : [],
    payoutPct: creatorPayoutPct(partner),
    complimentaryVip: partner.complimentaryVip ?? partner.status === 'active',
  }));
  const next: AppDatabase = {
    ...db,
    creatorProgram: {
      partners,
      applications: Array.isArray(program.applications) ? program.applications : [],
      referrals: Array.isArray(program.referrals) ? program.referrals : [],
      commissions: Array.isArray(program.commissions) ? program.commissions : [],
    },
  };
  const own = partners.find((partner) => partner.userId === next.profile.id);
  if (own) {
    return syncComplimentaryVipMembership(next, own.userId, own.status === 'active' && own.complimentaryVip !== false, now);
  }
  return next;
}

function compactForModeration(code: string): string {
  return code
    .toLowerCase()
    .replace(/[0134578@$]/g, (char) => {
      switch (char) {
        case '0':
          return 'o';
        case '1':
          return 'i';
        case '3':
          return 'e';
        case '4':
          return 'a';
        case '5':
          return 's';
        case '7':
          return 't';
        case '8':
          return 'b';
        default:
          return char;
      }
    })
    .replace(/[^a-z0-9]/g, '');
}

export interface CreatorCodeValidation {
  ok: boolean;
  available: boolean;
  normalized: string;
  unchanged?: boolean;
  error?: string;
}

export interface CreatorCodeValidationOptions {
  /** Validate for this creator: their own current code is not a conflict. */
  forCreatorUserId?: string;
  /** Accept the creator's current code as a no-op (used by staff editing forms). */
  allowUnchanged?: boolean;
  /** Pending application being reviewed (its own requested code does not conflict). */
  applicationId?: string;
  /** Any extra standard referral codes to reserve (live checks happen in SQL). */
  extraStandardCodes?: string[];
}

/**
 * Real-time custom code validation shared by the application modal, creator
 * inline editor, Staff Console and tests. Enforces:
 *   uppercase alphanumeric + underscores/dashes, 3–20 chars,
 *   profanity/reserved-word rules, and uniqueness against every creator code,
 *   active redirect codes, pending applications and standard referral codes.
 */
export function validateCreatorCode(
  db: AppDatabase,
  raw: string,
  opts: CreatorCodeValidationOptions = {},
): CreatorCodeValidation {
  const normalized = normalizeCreatorCode(raw);
  if (!normalized) {
    return { ok: false, available: false, normalized, error: 'Enter a creator code.' };
  }
  if (normalized.length < CREATOR_CODE_MIN || normalized.length > CREATOR_CODE_MAX) {
    return {
      ok: false,
      available: false,
      normalized,
      error: `Creator codes must be ${CREATOR_CODE_MIN}–${CREATOR_CODE_MAX} characters.`,
    };
  }
  if (!CREATOR_CODE_PATTERN.test(normalized)) {
    return {
      ok: false,
      available: false,
      normalized,
      error: 'Use uppercase letters, numbers, underscores or dashes only.',
    };
  }

  const tokens = normalized.split(/[_-]+/).filter(Boolean);
  const compact = compactForModeration(normalized);
  if (
    tokens.some((token) => RESERVED_TOKENS.has(token)) ||
    compact.startsWith('vanta') ||
    compact === 'admin' ||
    compact === 'administrator' ||
    compact === 'owner' ||
    compact === 'staff' ||
    compact === 'support' ||
    compact === 'official' ||
    compact === 'moderator' ||
    compact === 'creatorpartner'
  ) {
    return {
      ok: false,
      available: false,
      normalized,
      error: 'That code is reserved by VANTA. Choose a different creator code.',
    };
  }
  if (tokens.some((token) => BANNED_TOKENS.has(token)) || BANNED_FRAGMENTS.some((part) => compact.includes(part))) {
    return {
      ok: false,
      available: false,
      normalized,
      error: 'That code contains blocked language. Choose a clean creator code.',
    };
  }

  const program = db.creatorProgram ?? emptyCreatorProgram();
  const own = opts.forCreatorUserId
    ? program.partners.find((partner) => partner.userId === opts.forCreatorUserId)
    : undefined;

  if (own && normalizeCreatorCode(own.code) === normalized) {
    if (opts.allowUnchanged) {
      return { ok: true, available: true, normalized, unchanged: true };
    }
    return {
      ok: false,
      available: false,
      normalized,
      unchanged: true,
      error: 'That is already your current creator code.',
    };
  }

  if (program.partners.some((partner) => normalizeCreatorCode(partner.code) === normalized)) {
    return {
      ok: false,
      available: false,
      normalized,
      error: 'That creator code is already taken.',
    };
  }

  for (const partner of program.partners) {
    const reservedRedirect = partner.codeHistory?.find(
      (entry) => Boolean(entry.redirectedTo) && normalizeCreatorCode(entry.code) === normalized,
    );
    if (reservedRedirect) {
      return {
        ok: false,
        available: false,
        normalized,
        error: 'That code is reserved as a redirect for an existing Creator Partner.',
      };
    }
  }

  const standardCodes = new Set<string>();
  if (db.affiliate?.referralCode) standardCodes.add(normalizeCreatorCode(db.affiliate.referralCode));
  for (const extra of opts.extraStandardCodes ?? []) standardCodes.add(normalizeCreatorCode(extra));
  if (standardCodes.has(normalized)) {
    return {
      ok: false,
      available: false,
      normalized,
      error: 'That code is already in use as a standard player referral code.',
    };
  }

  const pendingConflict = program.applications.some(
    (app) =>
      app.status === 'Pending' &&
      app.id !== opts.applicationId &&
      app.applicantUserId !== opts.forCreatorUserId &&
      normalizeCreatorCode(app.requestedCode) === normalized,
  );
  if (pendingConflict) {
    return {
      ok: false,
      available: false,
      normalized,
      error: 'That code is already requested by another pending creator application.',
    };
  }

  return { ok: true, available: true, normalized };
}

export function creatorPartnerForUser(db: AppDatabase, userId: string): CreatorPartner | null {
  return (db.creatorProgram?.partners ?? []).find((partner) => partner.userId === userId) ?? null;
}

/**
 * Resolve a code entered by a new player. Live creator codes win; retired old
 * codes resolve only when the creator opted into redirecting them. Released old
 * codes resolve to null.
 */
export function resolveCreatorCode(
  db: AppDatabase,
  rawCode: string,
): { partner: CreatorPartner; viaCode: string; redirected: boolean } | null {
  const program = db.creatorProgram ?? emptyCreatorProgram();
  let current = normalizeCreatorCode(rawCode);
  if (!current) return null;
  const initially = current;
  let redirected = false;
  for (let hop = 0; hop < 6; hop += 1) {
    const direct = program.partners.find((partner) => normalizeCreatorCode(partner.code) === current);
    if (direct) {
      return { partner: direct, viaCode: direct.code, redirected };
    }
    const redirect = program.partners
      .flatMap((partner) => partner.codeHistory ?? [])
      .find((entry) => Boolean(entry.redirectedTo) && normalizeCreatorCode(entry.code) === current);
    if (!redirect?.redirectedTo) return null;
    current = normalizeCreatorCode(redirect.redirectedTo);
    redirected = true;
  }
  return null;
}

function latestApplicationForUser(
  db: AppDatabase,
  userId: string,
): CreatorPartnerApplication | null {
  const apps = (db.creatorProgram?.applications ?? [])
    .filter((app) => app.applicantUserId === userId)
    .sort((a, b) => b.submittedAt - a.submittedAt);
  return apps[0] ?? null;
}

export function creatorApplicationForUser(
  db: AppDatabase,
  userId: string,
): CreatorPartnerApplication | null {
  return latestApplicationForUser(db, userId);
}

function referralsForCreator(db: AppDatabase, creatorUserId: string): CreatorReferredPlayer[] {
  return (db.creatorProgram?.referrals ?? []).filter(
    (referral) => referral.creatorUserId === creatorUserId,
  );
}

function creditedCommissionsForCreator(db: AppDatabase, creatorUserId: string): CreatorCommission[] {
  return (db.creatorProgram?.commissions ?? [])
    .filter((item) => item.creatorUserId === creatorUserId && item.status === 'Credited')
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function creatorReferredPlayers(db: AppDatabase, creatorUserId: string): CreatorReferredPlayer[] {
  return referralsForCreator(db, creatorUserId);
}

export function creatorRecentCommissions(
  db: AppDatabase,
  creatorUserId: string,
  limit?: number,
): CreatorCommission[] {
  const rows = creditedCommissionsForCreator(db, creatorUserId);
  return typeof limit === 'number' ? rows.slice(0, limit) : rows;
}

export function creatorBlockedCommissions(db: AppDatabase, creatorUserId: string): CreatorCommission[] {
  return (db.creatorProgram?.commissions ?? [])
    .filter((item) => item.creatorUserId === creatorUserId && item.status === 'Blocked')
    .sort((a, b) => b.createdAt - a.createdAt);
}

export interface CreatorDashboardStats {
  totalReferredPlayers: number;
  referredMatchesSettled: number;
  totalCommissionEarned: number;
  availableCash: number;
  totalPaidOut: number;
  totalVolume: number;
  blockedCount: number;
  feed: CreatorCommission[];
}

/**
 * Five live creator KPI cards + commission feed. Available Cash is the real
 * wallet balance (cash commissions have 0x play-through and are spendable 1:1).
 */
export function creatorDashboardStats(db: AppDatabase, creatorUserId: string): CreatorDashboardStats {
  const referrals = referralsForCreator(db, creatorUserId);
  const credited = creditedCommissionsForCreator(db, creatorUserId);
  const blocked = creatorBlockedCommissions(db, creatorUserId);
  const totalCommissionEarned = round2(credited.reduce((sum, item) => sum + item.amount, 0));
  const totalVolume = round2(credited.reduce((sum, item) => sum + item.base, 0));
  const own = creatorUserId === db.profile.id;
  const sanction = db.playerSanctions.find((item) => item.playerId === creatorUserId);
  const availableCash = own
    ? round2(Math.max(0, db.wallet.available))
    : round2(Math.max(0, Number(sanction?.walletBalance) || 0));
  const totalPaidOut = round2(
    db.withdrawals
      .filter(
        (item) =>
          item.status === 'Paid' &&
          (item.playerId ? item.playerId === creatorUserId : own),
      )
      .reduce((sum, item) => sum + item.amount, 0),
  );
  return {
    totalReferredPlayers: referrals.length,
    referredMatchesSettled: credited.length,
    totalCommissionEarned,
    availableCash,
    totalPaidOut,
    totalVolume,
    blockedCount: blocked.length,
    feed: credited,
  };
}

export function creatorVolume(db: AppDatabase, creatorUserId: string): number {
  return round2(creditedCommissionsForCreator(db, creatorUserId).reduce((sum, item) => sum + item.base, 0));
}

/** Creator cash commissions credited to a user in a calendar year (0x play-through). */
export function creatorCommissionsForYear(
  db: AppDatabase,
  userId: string,
  year: number,
): number {
  return round2(
    (db.creatorProgram?.commissions ?? [])
      .filter(
        (item) =>
          item.creatorUserId === userId &&
          item.status === 'Credited' &&
          new Date(item.createdAt).getFullYear() === year,
      )
      .reduce((sum, item) => sum + item.amount, 0),
  );
}

/** Credited creator cash commissions for a user that are still inside Available Cash (capped at the live balance). */
export function creatorCommissionsCash(db: AppDatabase, userId: string): number {
  const credited = round2(
    (db.creatorProgram?.commissions ?? [])
      .filter((item) => item.creatorUserId === userId && item.status === 'Credited' && item.bucket === 'available_cash')
      .reduce((sum, item) => sum + item.amount, 0),
  );
  const available =
    userId === db.profile.id
      ? db.wallet.available
      : db.playerSanctions.find((row) => row.playerId === userId)?.walletBalance ?? 0;
  return round2(Math.min(credited, Math.max(0, available)));
}

/* ------------------------------------------------------------------ */
/* Audit helpers                                                       */
/* ------------------------------------------------------------------ */

interface CreatorAuditInput {
  actionType: string;
  targetTable: string;
  targetId: string;
  summary: string;
  reason: string;
  beforeState?: unknown;
  afterState?: unknown;
  createdAt?: number;
}

function auditActor(db: AppDatabase, role: StaffRole): { id: string; name: string } {
  if (role === 'player') return { id: db.profile.id, name: db.profile.username };
  const member =
    db.staff.find((item) => item.role === role && item.status === 'active') ??
    db.staff.find((item) => item.role === role);
  return { id: member?.id ?? `demo_${role}`, name: member?.name ?? roleLabel(role) };
}

function appendCreatorAudit(
  db: AppDatabase,
  input: CreatorAuditInput,
  role: StaffRole = db.viewRole,
): AppDatabase {
  const actor = auditActor(db, role);
  const entry: AuditLogEntry = {
    id: uid('aud'),
    actorId: actor.id,
    actorName: actor.name,
    actorRole: role,
    actionType: input.actionType,
    targetTable: input.targetTable,
    targetId: input.targetId,
    summary: input.summary,
    reason: input.reason.trim(),
    beforeState: input.beforeState ?? null,
    afterState: input.afterState ?? null,
    createdAt: input.createdAt ?? Date.now(),
  };
  return { ...db, auditLogs: [entry, ...db.auditLogs] };
}

/* ------------------------------------------------------------------ */
/* Op results + application / staff actions                            */
/* ------------------------------------------------------------------ */

export interface CreatorOpResult {
  ok: boolean;
  error?: string;
  id?: string;
  next?: AppDatabase;
  toast?: { message: string; tone: 'success' | 'warn' | 'info' };
}

function fail(error: string): CreatorOpResult {
  return { ok: false, error };
}

function ok(next: AppDatabase, message?: string, id?: string): CreatorOpResult {
  return { ok: true, next, id, ...(message ? { toast: { message, tone: 'success' as const } } : {}) };
}

function guardStaff(db: AppDatabase, perm: 'payouts.review'): string | null {
  return can(db.viewRole, perm)
    ? null
    : `${roleLabel(db.viewRole)} does not have permission for Creator Affiliate management. Owner or Manager access is required.`;
}

function requireReason(reason: string): string | null {
  return String(reason ?? '').trim().length >= 4
    ? null
    : 'Add a short reason (4+ characters). It is saved in the audit log.';
}

function cleanHandles(raw: Partial<CreatorSocialHandles> | undefined): CreatorSocialHandles {
  const clean = (value: unknown) => String(value ?? '').trim().replace(/^@+/, '').slice(0, 60);
  return {
    twitch: clean(raw?.twitch),
    youtube: clean(raw?.youtube),
    tiktok: clean(raw?.tiktok),
    kick: clean(raw?.kick),
  };
}

function handleCount(handles: CreatorSocialHandles): number {
  return [handles.twitch, handles.youtube, handles.tiktok, handles.kick].filter(Boolean).length;
}

function validPrimaryLink(link: string): boolean {
  const clean = link.trim();
  if (!clean) return false;
  try {
    const url = new URL(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`);
    return Boolean(url.hostname) && url.hostname.includes('.') && !/\s/.test(clean);
  } catch {
    return false;
  }
}

export interface CreatorApplicationInput {
  handles: CreatorSocialHandles;
  primaryLink: string;
  followerCount: number;
  requestedCode: string;
}

/** Non-creator submits an application for Owner/Manager review in Staff Console. */
export function opApplyCreatorPartner(
  db: AppDatabase,
  input: CreatorApplicationInput,
  now = Date.now(),
): CreatorOpResult {
  const userId = db.profile.id;
  if (creatorPartnerForUser(db, userId)) {
    return fail('This account is already an approved Creator Partner.');
  }
  const latest = latestApplicationForUser(db, userId);
  if (latest?.status === 'Pending') {
    return fail('Your Creator Partner application is already pending Owner/Manager review.');
  }
  const handles = cleanHandles(input.handles);
  if (handleCount(handles) === 0) {
    return fail('Add at least one Twitch, YouTube, TikTok or Kick handle.');
  }
  const primaryLink = String(input.primaryLink ?? '').trim();
  if (!validPrimaryLink(primaryLink)) {
    return fail('Enter a valid primary channel or content link.');
  }
  const followerCount = Number(input.followerCount);
  if (!Number.isFinite(followerCount) || followerCount < 0) {
    return fail('Enter a valid follower count.');
  }
  const codeCheck = validateCreatorCode(db, input.requestedCode, { forCreatorUserId: userId });
  if (!codeCheck.ok) return fail(codeCheck.error ?? 'Choose an available creator code.');

  const application: CreatorPartnerApplication = {
    id: uid('capp'),
    applicantUserId: userId,
    username: db.profile.username,
    handles,
    primaryLink: primaryLink.replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
    followerCount: Math.floor(followerCount),
    requestedCode: codeCheck.normalized,
    status: 'Pending',
    submittedAt: now,
    reviewedAt: null,
    reviewedBy: null,
    reviewNote: null,
    assignedCode: null,
  };
  const program = db.creatorProgram ?? emptyCreatorProgram();
  const next: AppDatabase = {
    ...db,
    creatorProgram: {
      ...program,
      applications: [application, ...program.applications],
    },
  };
  return ok(
    next,
    `Application submitted for ${codeCheck.normalized}. Owner/Manager review is pending in Staff Console → Team & HR → Creator Affiliates.`,
    application.id,
  );
}

export function opReviewCreatorApplication(
  db: AppDatabase,
  applicationId: string,
  decision: 'Approved' | 'Rejected',
  opts: { code?: string; reason: string },
  now = Date.now(),
): CreatorOpResult {
  const denied = guardStaff(db, 'payouts.review');
  if (denied) return fail(denied);
  const reasonError = requireReason(opts.reason);
  if (reasonError) return fail(reasonError);
  const program = db.creatorProgram ?? emptyCreatorProgram();
  const application = program.applications.find((item) => item.id === applicationId);
  if (!application) return fail('Creator Partner application not found.');
  if (application.status !== 'Pending') return fail(`This application is already ${application.status}.`);
  if (application.applicantUserId === db.profile.id && !creatorPartnerForUser(db, application.applicantUserId)) {
    // The demo user can be reviewed like any other applicant.
  }
  const actor = auditActor(db, db.viewRole);

  if (decision === 'Rejected') {
    const rejected: CreatorPartnerApplication = {
      ...application,
      status: 'Rejected',
      reviewedAt: now,
      reviewedBy: actor.name,
      reviewNote: opts.reason.trim(),
      assignedCode: null,
    };
    let next: AppDatabase = {
      ...db,
      creatorProgram: {
        ...program,
        applications: program.applications.map((item) =>
          item.id === application.id ? rejected : item,
        ),
      },
    };
    next = appendCreatorAudit(next, {
      actionType: 'creator.application.reject',
      targetTable: 'creator_partner_applications',
      targetId: application.id,
      summary: `Rejected Creator Partner application from @${application.username} (requested ${application.requestedCode}).`,
      reason: opts.reason,
      beforeState: { status: application.status, requested_code: application.requestedCode },
      afterState: { status: 'Rejected', reviewed_by: actor.name, reviewed_at: now },
      createdAt: now,
    });
    return ok(next, `Rejected @${application.username}'s Creator Partner application.`, application.id);
  }

  if (creatorPartnerForUser(db, application.applicantUserId)) {
    return fail('This applicant is already an approved Creator Partner.');
  }
  const requestedCode = opts.code?.trim() ? opts.code : application.requestedCode;
  const codeCheck = validateCreatorCode(db, requestedCode, {
    forCreatorUserId: application.applicantUserId,
    applicationId: application.id,
  });
  if (!codeCheck.ok) return fail(codeCheck.error ?? 'Choose an available creator code.');

  const partner: CreatorPartner = {
    userId: application.applicantUserId,
    username: application.username,
    code: codeCheck.normalized,
    status: 'active',
    handles: { ...application.handles },
    primaryLink: application.primaryLink,
    followerCount: application.followerCount,
    approvedAt: now,
    approvedBy: actor.name,
    codeHistory: [],
    payoutPct: CREATOR_PAYOUT_DEFAULT_PCT,
    complimentaryVip: true,
  };
  const approved: CreatorPartnerApplication = {
    ...application,
    status: 'Approved' as CreatorApplicationStatus,
    reviewedAt: now,
    reviewedBy: actor.name,
    reviewNote: opts.reason.trim(),
    assignedCode: codeCheck.normalized,
  };
  let next: AppDatabase = {
    ...db,
    creatorProgram: {
      ...program,
      partners: [...program.partners, partner],
      applications: program.applications.map((item) =>
        item.id === application.id ? approved : item,
      ),
    },
  };
  next = syncComplimentaryVipMembership(next, partner.userId, true, now);
  next = appendCreatorAudit(next, {
    actionType: 'creator.application.approve',
    targetTable: 'creator_partner_applications',
    targetId: application.id,
    summary: `Approved @${application.username} as Creator Partner with code ${codeCheck.normalized}.`,
    reason: opts.reason,
    beforeState: { status: 'Pending', requested_code: application.requestedCode },
    afterState: {
      status: 'Approved',
      creator_user_id: partner.userId,
      code: partner.code,
      previous_requested_code: application.requestedCode,
      reviewed_by: actor.name,
      reviewed_at: now,
    },
    createdAt: now,
  });
  return ok(next, `@${application.username} approved as Creator Partner · code ${codeCheck.normalized}.`, partner.userId);
}

function accountInfoForUser(
  db: AppDatabase,
  userId: string,
  fallbackUsername?: string,
): { userId: string; username: string } | null {
  if (userId === db.profile.id) return { userId, username: db.profile.username };
  const sanction = db.playerSanctions.find((item) => item.playerId === userId);
  if (sanction) return { userId, username: sanction.username };
  const partner = creatorPartnerForUser(db, userId);
  if (partner) return { userId, username: partner.username };
  if (fallbackUsername?.trim()) return { userId, username: fallbackUsername.trim() };
  return null;
}

/**
 * Manual promote any account to Creator Partner, or staff-edit any creator's
 * custom code. Code changes keep attribution on creator_user_id and record the
 * old code, new code, redirect choice and timestamp in the audit log.
 */
export function opUpsertCreatorPartner(
  db: AppDatabase,
  input: {
    userId: string;
    username?: string;
    code: string;
    redirectOldCode?: boolean;
    handles?: CreatorSocialHandles;
    primaryLink?: string;
    followerCount?: number;
  },
  reason: string,
  now = Date.now(),
): CreatorOpResult {
  const denied = guardStaff(db, 'payouts.review');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const account = accountInfoForUser(db, input.userId, input.username);
  if (!account) return fail('Choose an account to promote or update.');
  const program = db.creatorProgram ?? emptyCreatorProgram();
  const existing = creatorPartnerForUser(db, account.userId);
  const codeCheck = validateCreatorCode(db, input.code, {
    forCreatorUserId: account.userId,
    allowUnchanged: true,
  });
  if (!codeCheck.ok) return fail(codeCheck.error ?? 'Choose an available creator code.');
  const actor = auditActor(db, db.viewRole);
  const handles = input.handles ? cleanHandles(input.handles) : undefined;
  const primaryLink = input.primaryLink?.trim();
  const followerCount = input.followerCount;

  if (existing) {
    const oldCode = existing.code;
    const changedCode = !codeCheck.unchanged && codeCheck.normalized !== oldCode;
    const history: CreatorCodeHistoryEntry[] = changedCode
      ? [
          {
            code: oldCode,
            retiredAt: now,
            changedBy: actor.name,
            reason: reason.trim(),
            redirectedTo: input.redirectOldCode ? codeCheck.normalized : null,
          },
          ...(existing.codeHistory ?? []),
        ]
      : existing.codeHistory ?? [];
    const updated: CreatorPartner = {
      ...existing,
      code: codeCheck.normalized,
      codeHistory: history,
      payoutPct: creatorPayoutPct(existing),
      complimentaryVip: existing.complimentaryVip ?? existing.status === 'active',
      ...(handles ? { handles } : {}),
      ...(primaryLink && validPrimaryLink(primaryLink)
        ? { primaryLink: primaryLink.replace(/^https?:\/\//i, '').replace(/\/+$/, '') }
        : {}),
      ...(typeof followerCount === 'number' && Number.isFinite(followerCount) && followerCount >= 0
        ? { followerCount: Math.floor(followerCount) }
        : {}),
    };
    let next: AppDatabase = {
      ...db,
      creatorProgram: {
        ...program,
        partners: program.partners.map((item) => (item.userId === existing.userId ? updated : item)),
      },
    };
    next = syncComplimentaryVipMembership(next, existing.userId, updated.status === 'active' && updated.complimentaryVip !== false, now);
    next = appendCreatorAudit(next, {
      actionType: changedCode ? 'creator.code.update' : 'creator.partner.update',
      targetTable: 'creator_partners',
      targetId: existing.userId,
      summary: changedCode
        ? `Staff updated @${existing.username}'s Creator Partner code from ${oldCode} to ${updated.code}${input.redirectOldCode ? ' (old code redirected)' : ' (old code released)'}.`
        : `Staff updated Creator Partner profile for @${existing.username} (code ${updated.code}).`,
      reason,
      beforeState: { code: oldCode, creator_user_id: existing.userId, status: existing.status },
      afterState: {
        code: updated.code,
        old_code: changedCode ? oldCode : null,
        new_code: changedCode ? updated.code : null,
        previous_code: changedCode ? oldCode : null,
        changed_at: now,
        timestamp: now,
        redirect_old_code: changedCode ? Boolean(input.redirectOldCode) : false,
        creator_user_id: existing.userId,
        status: updated.status,
      },
      createdAt: now,
    });
    return ok(
      next,
      changedCode
        ? `@${existing.username}'s creator code updated to ${updated.code}. ${existing.username} keeps all previously referred players.`
        : `Creator Partner @${existing.username} updated.`,
      existing.userId,
    );
  }

  const partner: CreatorPartner = {
    userId: account.userId,
    username: account.username,
    code: codeCheck.normalized,
    status: 'active',
    handles: handles ?? emptyCreatorHandles(),
    primaryLink: (primaryLink ?? '').replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
    followerCount:
      typeof followerCount === 'number' && Number.isFinite(followerCount) && followerCount >= 0
        ? Math.floor(followerCount)
        : 0,
    approvedAt: now,
    approvedBy: actor.name,
    codeHistory: [],
    payoutPct: CREATOR_PAYOUT_DEFAULT_PCT,
    complimentaryVip: true,
  };
  let next: AppDatabase = {
    ...db,
    creatorProgram: {
      ...program,
      partners: [...program.partners, partner],
    },
  };
  next = syncComplimentaryVipMembership(next, partner.userId, true, now);
  next = appendCreatorAudit(next, {
    actionType: 'creator.partner.promote',
    targetTable: 'creator_partners',
    targetId: partner.userId,
    summary: `Manually promoted @${partner.username} to Creator Partner with code ${partner.code}.`,
    reason,
    beforeState: { creator_partner: false },
    afterState: {
      creator_partner: true,
      creator_user_id: partner.userId,
      code: partner.code,
      status: partner.status,
      promoted_by: actor.name,
      promoted_at: now,
    },
    createdAt: now,
  });
  return ok(next, `@${account.username} promoted to Creator Partner · code ${partner.code}.`, partner.userId);
}

export function opSetCreatorPartnerStatus(
  db: AppDatabase,
  userId: string,
  status: CreatorPartnerStatus,
  reason: string,
  now = Date.now(),
): CreatorOpResult {
  const denied = guardStaff(db, 'payouts.review');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  if (status !== 'active' && status !== 'paused') return fail('Status must be active or paused.');
  const program = db.creatorProgram ?? emptyCreatorProgram();
  const partner = program.partners.find((item) => item.userId === userId);
  if (!partner) return fail('Creator Partner not found.');
  if (partner.status === status) return fail(`@${partner.username} is already ${status}.`);
  const actor = auditActor(db, db.viewRole);
  const updated: CreatorPartner = {
    ...partner,
    status,
    payoutPct: creatorPayoutPct(partner),
    complimentaryVip: status === 'active',
  };
  let next: AppDatabase = {
    ...db,
    creatorProgram: {
      ...program,
      partners: program.partners.map((item) => (item.userId === userId ? updated : item)),
    },
  };
  next = syncComplimentaryVipMembership(next, userId, status === 'active', now);
  next = appendCreatorAudit(next, {
    actionType: 'creator.partner.status',
    targetTable: 'creator_partners',
    targetId: partner.userId,
    summary: `Set Creator Partner @${partner.username} (${partner.code}) to ${status}.`,
    reason,
    beforeState: { status: partner.status, code: partner.code },
    afterState: { status, code: partner.code, changed_by: actor.name, changed_at: now },
    createdAt: now,
  });
  return ok(
    next,
    status === 'paused'
      ? `@${partner.username}'s creator code ${partner.code} is paused. New credits are blocked until reactivated.`
      : `@${partner.username}'s creator code ${partner.code} is active.`,
    partner.userId,
  );
}

/* ------------------------------------------------------------------ */
/* Player Inspector: Creator Partner terms (Owner / Manager only)      */
/* ------------------------------------------------------------------ */

export interface CreatorPartnerTermsInput {
  userId: string;
  username?: string;
  /** Master toggle: ON activates Creator Partner + Complimentary VIP; OFF revokes both but keeps history. */
  isCreatorPartner: boolean;
  payoutPct: number;
}

/** Generates a clean available code when staff turn a player into a Creator Partner. */
function autoCreatorCode(db: AppDatabase, userId: string, username: string): string {
  const base =
    String(username ?? '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 16) || 'CREATOR';
  for (let suffix = 0; suffix < 200; suffix += 1) {
    const code = suffix === 0 ? base : `${base.slice(0, 16)}${suffix + 1}`;
    if (validateCreatorCode(db, code, { forCreatorUserId: userId, allowUnchanged: true }).ok) return code;
  }
  const tail = userId.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(-8) || 'PARTNER';
  for (let suffix = 0; suffix < 100; suffix += 1) {
    const code = `VNT${tail}${suffix || ''}`.slice(0, 20);
    if (validateCreatorCode(db, code, { forCreatorUserId: userId, allowUnchanged: true }).ok) return code;
  }
  return `VNT${Date.now().toString(36).toUpperCase().slice(-8)}`;
}

/**
 * Player Inspector "Save Partner Terms" operation.
 * Strictly Owner/Manager (payouts.review). Toggling ON activates the existing
 * creator record (or creates one with a clean automatic code), grants
 * Complimentary Creator VIP ($0.00), and never changes the Player Custody
 * Liability math. Toggling OFF pauses the partner and revokes only the
 * complimentary VIP grant; code, attribution (creator_user_id), referrals,
 * commissions and 1099-NEC history stay intact.
 */
export function opSaveCreatorPartnerTerms(
  db: AppDatabase,
  input: CreatorPartnerTermsInput,
  reason = '',
  now = Date.now(),
): CreatorOpResult {
  const denied = guardStaff(db, 'payouts.review');
  if (denied) return fail(denied);
  if (!isValidCreatorPayoutPct(input.payoutPct)) {
    return fail(`Creator payout rate must be between ${CREATOR_PAYOUT_MIN_PCT.toFixed(1)}% and ${CREATOR_PAYOUT_MAX_PCT.toFixed(1)}% in ${CREATOR_PAYOUT_STEP_PCT.toFixed(1)}% steps.`);
  }
  const payoutPct = round2(Number(input.payoutPct));
  const account = accountInfoForUser(db, input.userId, input.username);
  if (!account) return fail('Choose an account to update.');
  const program = db.creatorProgram ?? emptyCreatorProgram();
  const existing = creatorPartnerForUser(db, account.userId);
  const wasCreator = existing?.status === 'active';
  const oldPct = creatorPayoutPct(existing);
  const oldCode = existing?.code ?? null;
  const oldComp = Boolean(existing?.complimentaryVip);
  const actor = auditActor(db, db.viewRole);
  const wantsOn = Boolean(input.isCreatorPartner);

  if (!wantsOn && !existing) {
    return fail('@' + account.username + ' is not a Creator Partner.');
  }

  let partner: CreatorPartner;
  let code = oldCode;
  let codeChanged = false;
  if (existing) {
    code = existing.code;
    partner = {
      ...existing,
      username: account.username,
      status: wantsOn ? 'active' : 'paused',
      payoutPct,
      complimentaryVip: wantsOn,
    };
  } else {
    code = autoCreatorCode(db, account.userId, account.username);
    codeChanged = true;
    partner = {
      userId: account.userId,
      username: account.username,
      code,
      status: wantsOn ? 'active' : 'paused',
      handles: emptyCreatorHandles(),
      primaryLink: '',
      followerCount: 0,
      approvedAt: now,
      approvedBy: actor.name,
      codeHistory: [],
      payoutPct,
      complimentaryVip: wantsOn,
    };
  }

  let next: AppDatabase = {
    ...db,
    creatorProgram: {
      ...program,
      partners: existing
        ? program.partners.map((item) => (item.userId === existing.userId ? partner : item))
        : [...program.partners, partner],
    },
  };
  next = syncComplimentaryVipMembership(next, account.userId, wantsOn, now);
  const vipAfter = account.userId === next.profile.id ? next.membership.active : wantsOn;
  const auditReason =
    reason.trim() ||
    `Creator Partner terms ${wantsOn ? 'activated' : 'deactivated'} in Player Inspector for @${account.username}.`;
  next = appendCreatorAudit(next, {
    actionType: 'CREATOR_PARTNER_UPDATED',
    targetTable: 'creator_partners',
    targetId: account.userId,
    summary:
      `@${account.username}: Creator Partner ${wasCreator ? 'ON' : 'OFF'} -> ${wantsOn ? 'ON' : 'OFF'} · payout ${creatorRateBadgeLabel(oldPct)}% -> ${creatorRateBadgeLabel(payoutPct)}%` +
      (codeChanged ? ` · promo code ${oldCode ?? '(none)'} -> ${code}` : '') +
      `. Complimentary Creator VIP: ${wantsOn ? 'granted ($0.00)' : 'revoked (paid VIP preserved)'}. Referred players stay bound to creator_user_id ${account.userId}.`,
    reason: auditReason,
    beforeState: {
      creator_user_id: account.userId,
      is_creator_partner: wasCreator,
      status: existing?.status ?? 'none',
      payout_pct: oldPct,
      code: oldCode,
      complimentary_vip: oldComp,
    },
    afterState: {
      creator_user_id: account.userId,
      is_creator_partner: wantsOn,
      status: partner.status,
      payout_pct: payoutPct,
      old_payout_pct: oldPct,
      new_payout_pct: payoutPct,
      code: partner.code,
      old_code: oldCode,
      new_code: partner.code,
      old_is_creator_partner: wasCreator,
      new_is_creator_partner: wantsOn,
      complimentary_vip: wantsOn,
      vip_active: vipAfter,
      changed_by: actor.name,
      changed_at: now,
      timestamp: now,
    },
    createdAt: now,
  });
  return ok(
    next,
    wantsOn
      ? `@${account.username} is now a Creator Partner · ${creatorRateBadgeLabel(payoutPct)}% per settled match · Complimentary Creator VIP active.`
      : `@${account.username} returned to a standard account · Complimentary Creator VIP revoked · history and 1099-NEC earnings preserved.`,
    account.userId,
  );
}

/* ------------------------------------------------------------------ */
/* Unified 3-tier referral eligibility & payout state                  */
/* ------------------------------------------------------------------ */

export type ReferralTier = 'creator_partner' | 'vip' | 'free_unlocked' | 'free_locked';

export interface ReferralTierState {
  userId: string;
  tier: ReferralTier;
  isCreatorPartner: boolean;
  isVip: boolean;
  isComplimentaryVip: boolean;
  unlocked: boolean;
  bucket: 'play_credits' | 'available_cash';
  /** Creator cash is 0x play-through; standard/VIP rewards are Play Credits requiring play-through in paid matches. */
  playThrough: 0 | null;
  payoutPct: number;
  badge: string;
  paidH2h: number;
  paidTournaments: number;
  h2hTarget: number;
  tournamentTarget: number;
  partner: CreatorPartner | null;
}

/**
 * One source of truth for the three referral tiers:
 *  1. Creator Partner: instant unlock, Complimentary VIP, custom 0.5–10% rate, Available Cash 0x play-through.
 *  2. Standard VIP: instant unlock, standard referral rate, Play Credits (play-through required).
 *  3. Free tier: locked below 10 settled H2H OR 10 settled tournament entries; then Play Credits.
 */
export function referralTierForUser(db: AppDatabase, userId: string = db.profile.id): ReferralTierState {
  const partner = creatorPartnerForUser(db, userId);
  const creator = partner?.status === 'active';
  const isOwn = userId === db.profile.id;
  const compVip = Boolean(creator && partner?.complimentaryVip !== false);
  const isVip = isOwn ? Boolean(db.membership?.active) : compVip;
  const progress = affiliateProgress(db);
  const paidH2h = isOwn ? progress.paidH2h : 0;
  const paidTournaments = isOwn ? progress.paidTournaments : 0;
  const h2hTarget = FREE_REFERRAL_UNLOCK_H2H;
  const tournamentTarget = FREE_REFERRAL_UNLOCK_TOURNAMENTS;
  const milestonesDone = paidH2h >= h2hTarget || paidTournaments >= tournamentTarget;
  const unlocked = creator || isVip || milestonesDone;
  const tier: ReferralTier = creator
    ? 'creator_partner'
    : isVip
      ? 'vip'
      : unlocked
        ? 'free_unlocked'
        : 'free_locked';
  const payoutPct = creator ? creatorPayoutPct(partner) : round2(db.monetization.affiliateCommissionPct);
  const badge = creator
    ? creatorPartnerBadge(payoutPct)
    : isVip
      ? VIP_REFERRAL_BADGE
      : unlocked
        ? FREE_UNLOCKED_REFERRAL_BADGE
        : '';
  return {
    userId,
    tier,
    isCreatorPartner: creator,
    isVip,
    isComplimentaryVip: creator ? compVip : isComplimentaryCreatorVipMembership(db.membership),
    unlocked,
    bucket: creator ? 'available_cash' : 'play_credits',
    playThrough: creator ? 0 : null,
    payoutPct,
    badge,
    paidH2h,
    paidTournaments,
    h2hTarget,
    tournamentTarget,
    partner: partner ?? null,
  };
}

/** Lifetime credited Creator Partner commissions (all reportable on 1099-NEC). */
export function creatorLifetimeCommissions(db: AppDatabase, userId: string): number {
  return round2(creditedCommissionsForCreator(db, userId).reduce((sum, item) => sum + item.amount, 0));
}

/* ------------------------------------------------------------------ */
/* Sandbox 1-Click Test Login personas                                 */
/* ------------------------------------------------------------------ */

export type TestLoginPersona = 'owner' | 'creator' | 'vip' | 'free';

/**
 * Sandbox-only switcher used by the 1-Click Test Login Selector. It sets the
 * demo account to each referral tier without touching protected fee math,
 * forecasts or historical commissions.
 */
export function applyTestLoginPersona(db: AppDatabase, persona: TestLoginPersona, now = Date.now()): AppDatabase {
  // Pre-seed every built-in 1-Click Test Login account as onboarded on the active Terms version.
  const activeTerms = db.settings?.termsVersion?.trim() || '1.0';
  db = {
    ...db,
    profile: {
      ...db.profile,
      onboarding_completed: true,
      accepted_terms_version: activeTerms,
      accepted_terms_at: db.profile.accepted_terms_at ?? now,
      terms_esign_signature: db.profile.terms_esign_signature ?? db.profile.legalName ?? db.profile.username,
      terms_esign_ip: db.profile.terms_esign_ip ?? '192.168.1.24',
      terms_signature_history:
        db.profile.terms_signature_history?.length
          ? db.profile.terms_signature_history
          : [
              {
                version: activeTerms,
                signature: db.profile.terms_esign_signature ?? db.profile.legalName ?? db.profile.username,
                signedAt: db.profile.accepted_terms_at ?? now,
                ip: db.profile.terms_esign_ip ?? '192.168.1.24',
                legalName: db.profile.legalName ?? db.profile.username,
              },
            ],
    },
  };
  const ownId = db.profile.id;
  const program = db.creatorProgram ?? emptyCreatorProgram();
  const existing = creatorPartnerForUser(db, ownId);
  const plan = db.monetization;
  if (persona === 'owner') {
    return { ...db, viewRole: 'owner' };
  }
  if (persona === 'creator') {
    let partner = existing;
    if (!partner) {
      const code = autoCreatorCode(db, ownId, db.profile.username);
      partner = {
        userId: ownId,
        username: db.profile.username,
        code,
        status: 'active',
        handles: emptyCreatorHandles(),
        primaryLink: '',
        followerCount: 0,
        approvedAt: now,
        approvedBy: 'Sandbox Test Login',
        codeHistory: [],
        payoutPct: CREATOR_PAYOUT_DEFAULT_PCT,
        complimentaryVip: true,
      };
    } else {
      partner = {
        ...partner,
        status: 'active',
        complimentaryVip: true,
        payoutPct: creatorPayoutPct(partner),
      };
    }
    const next: AppDatabase = {
      ...db,
      viewRole: 'player',
      creatorProgram: {
        ...program,
        partners: existing
          ? program.partners.map((item) => (item.userId === ownId ? partner : item))
          : [...program.partners, partner],
      },
      membership: {
        ...db.membership,
        active: true,
        plan: CREATOR_COMPLIMENTARY_VIP_PLAN,
        priceMonthly: 0,
        startedAt: db.membership.startedAt ?? now,
        renewsAt: null,
        canceledAt: null,
      },
    };
    return next;
  }
  const pausedPartners = existing
    ? program.partners.map((item) =>
        item.userId === ownId ? { ...item, status: 'paused' as const, complimentaryVip: false } : item,
      )
    : program.partners;
  const base: AppDatabase = {
    ...db,
    viewRole: 'player',
    creatorProgram: { ...program, partners: pausedPartners },
  };
  if (persona === 'vip') {
    return {
      ...base,
      membership: {
        ...db.membership,
        active: true,
        plan: plan.tierName || 'VIP Pass',
        priceMonthly: plan.priceMonthly,
        startedAt: now,
        renewsAt: now + 30 * 24 * 3600_000,
        canceledAt: null,
      },
    };
  }
  return {
    ...base,
    membership: {
      ...db.membership,
      active: false,
      plan: '',
      priceMonthly: plan.priceMonthly,
      renewsAt: null,
      canceledAt: now,
    },
  };
}

/** Creator updates their own code from the Creator Partner Dashboard. */
export function opUpdateMyCreatorCode(
  db: AppDatabase,
  newCode: string,
  opts: { redirectOldCode?: boolean; now?: number } = {},
): CreatorOpResult {
  const now = opts.now ?? Date.now();
  const partner = creatorPartnerForUser(db, db.profile.id);
  if (!partner) return fail('Only approved Creator Partners can update a creator code.');
  const check = validateCreatorCode(db, newCode, { forCreatorUserId: db.profile.id });
  if (!check.ok) return fail(check.error ?? 'Choose an available creator code.');
  const oldCode = partner.code;
  const historyEntry: CreatorCodeHistoryEntry = {
    code: oldCode,
    retiredAt: now,
    changedBy: db.profile.username,
    reason: 'Creator requested custom code update',
    redirectedTo: opts.redirectOldCode ? check.normalized : null,
  };
  const updated: CreatorPartner = {
    ...partner,
    code: check.normalized,
    codeHistory: [historyEntry, ...(partner.codeHistory ?? [])],
  };
  const program = db.creatorProgram ?? emptyCreatorProgram();
  let next: AppDatabase = {
    ...db,
    creatorProgram: {
      ...program,
      partners: program.partners.map((item) => (item.userId === partner.userId ? updated : item)),
    },
  };
  next = appendCreatorAudit(
    next,
    {
      actionType: 'creator.code.update',
      targetTable: 'creator_partners',
      targetId: partner.userId,
      summary: `Creator code changed from ${oldCode} to ${check.normalized}${opts.redirectOldCode ? ' (old code redirected)' : ' (old code released)'}.`,
      reason: 'Creator Partner self-service code update. Referred players stay permanently bound to creator_user_id.',
      beforeState: { code: oldCode, creator_user_id: partner.userId },
      afterState: {
        code: check.normalized,
        old_code: oldCode,
        new_code: check.normalized,
        previous_code: oldCode,
        changed_at: now,
        timestamp: now,
        redirect_old_code: Boolean(opts.redirectOldCode),
        creator_user_id: partner.userId,
      },
      createdAt: now,
    },
    'player',
  );
  return ok(
    next,
    `Creator code updated to ${check.normalized}. Your link is now ${creatorLink(check.normalized)}. All previously referred players remain linked.`,
    partner.userId,
  );
}

/* ------------------------------------------------------------------ */
/* 2% match-end commission engine                                      */
/* ------------------------------------------------------------------ */

export interface CreatorCreditNotice {
  eventKey: string;
  creatorUserId: string;
  creatorCode: string;
  referredUserId: string;
  referredUsername: string;
  source: 'h2h' | 'tournament';
  game: string;
  matchId: string;
  base: number;
  amount: number;
  bucket: 'available_cash';
}

export interface CreatorCommissionSettlement {
  db: AppDatabase;
  credits: CreatorCreditNotice[];
}

interface CreatorCommissionParticipant {
  userId: string | null;
  username: string;
  entryAmount: number;
}

interface CreatorCommissionEvent {
  source: 'h2h' | 'tournament';
  game: string;
  matchId: string;
  reference: string;
  now: number;
  overturned?: boolean;
  eventId?: string;
  participants: CreatorCommissionParticipant[];
}

function findReferralForParticipant(
  db: AppDatabase,
  participant: CreatorCommissionParticipant,
): CreatorReferredPlayer | null {
  const referrals = db.creatorProgram?.referrals ?? [];
  if (participant.userId) {
    const byId = referrals.find((item) => item.referredUserId === participant.userId);
    if (byId) return byId;
  }
  const name = participant.username.trim().toLowerCase();
  if (!name) return null;
  return referrals.find((item) => item.username.trim().toLowerCase() === name) ?? null;
}

function creditCreatorWallet(
  db: AppDatabase,
  creatorUserId: string,
  amount: number,
): Pick<AppDatabase, 'wallet' | 'playerSanctions'> {
  const own = creatorUserId === db.profile.id;
  if (own) {
    return {
      wallet: { ...db.wallet, available: round2(db.wallet.available + amount) },
      playerSanctions: db.playerSanctions,
    };
  }
  return {
    wallet: db.wallet,
    playerSanctions: db.playerSanctions.map((row) =>
      row.playerId === creatorUserId
        ? { ...row, walletBalance: round2((Number(row.walletBalance) || 0) + amount), updatedAt: Date.now() }
        : row,
    ),
  };
}

/**
 * Core 2% cash commission settlement. Runs only from a valid H2H match or
 * paid tournament completion path. Each referred player's event key is
 * idempotent; blocked attempts are recorded separately with $0.
 */
function settleCreatorCommissionEvent(
  db: AppDatabase,
  event: CreatorCommissionEvent,
): CreatorCommissionSettlement {
  const program = db.creatorProgram ?? emptyCreatorProgram();
  const credits: CreatorCreditNotice[] = [];
  let nextDb = db;

  for (const participant of event.participants) {
    const referral = findReferralForParticipant(nextDb, participant);
    if (!referral) continue;

    const partner = creatorPartnerForUser(nextDb, referral.creatorUserId);
    const creatorCodeAtSettlement = partner?.code ?? referral.codeAtSignup;
    const eventKey = `${event.source}:${event.eventId ?? event.matchId}:${referral.referredUserId}`;
    if ((nextDb.creatorProgram?.commissions ?? []).some((item) => item.eventKey === eventKey)) {
      continue;
    }

    const entryAmount = round2(Math.max(0, Number(participant.entryAmount) || 0));
    let blockedReason: string | undefined;
    const isSelf =
      Boolean(referral.selfReferralFlagged) ||
      referral.creatorUserId === referral.referredUserId ||
      (participant.userId != null && participant.userId === referral.creatorUserId) ||
      (participant.username.trim().toLowerCase() ===
        (creatorPartnerForUser(nextDb, referral.creatorUserId)?.username ?? '').trim().toLowerCase());

    if (isSelf) {
      blockedReason = 'SELF_REFERRAL_BLOCKED: Creator commission cannot be earned on your own account.';
    } else if (referral.ipFlagged || referral.deviceFlagged) {
      blockedReason =
        'SAME_IP_OR_DEVICE_BLOCKED: Matching IP or device fingerprint detected; commission blocked.';
    } else if (event.overturned) {
      blockedReason =
        'OVERTURNED_OR_CHEATER_FORFEIT: The match was overturned or forfeited for cheating; no commission is paid.';
    } else if (entryAmount <= 0) {
      blockedReason = 'FREE_ENTRY_NOT_ELIGIBLE: Free entries never earn creator commission.';
    } else if (!partner) {
      blockedReason = 'CREATOR_PARTNER_NOT_FOUND: Creator Partner record is missing.';
    } else if (partner.status !== 'active') {
      blockedReason = 'CREATOR_PAUSED: The creator code is paused; commission credit is blocked until reactivated.';
    }

    const payoutPct = partner ? creatorPayoutPct(partner) : CREATOR_PAYOUT_DEFAULT_PCT;
    const amount = blockedReason ? 0 : round2(entryAmount * (payoutPct / 100));
    const commission: CreatorCommission = {
      id: uid('ccom'),
      creatorUserId: referral.creatorUserId,
      creatorCodeAtSettlement,
      referredUserId: referral.referredUserId,
      referredUsername: referral.username,
      source: event.source,
      game: event.game,
      matchId: event.matchId,
      reference: event.reference,
      base: entryAmount,
      amount,
      commissionPct: payoutPct,
      bucket: 'available_cash',
      playThrough: 0,
      status: blockedReason ? 'Blocked' : 'Credited',
      ...(blockedReason ? { reason: blockedReason } : {}),
      label: creatorLedgerLabel(payoutPct),
      createdAt: event.now,
      eventKey,
    };

    if (blockedReason) {
      nextDb = {
        ...nextDb,
        creatorProgram: {
          ...(nextDb.creatorProgram ?? program),
          commissions: [commission, ...(nextDb.creatorProgram?.commissions ?? [])],
        },
      };
      continue;
    }

    const updatedReferral: CreatorReferredPlayer = {
      ...referral,
      paidH2h: referral.paidH2h + (event.source === 'h2h' ? 1 : 0),
      paidTournaments: referral.paidTournaments + (event.source === 'tournament' ? 1 : 0),
      commissionEarned: round2(referral.commissionEarned + amount),
      lastSettledAt: event.now,
    };
    const creditedWallet = creditCreatorWallet(nextDb, referral.creatorUserId, amount);
    const transaction = {
      id: uid('tx'),
      type: 'commission' as const,
      title: creatorLedgerLabel(payoutPct),
      detail: `${event.game} · Match ${event.matchId} · ${money(entryAmount)} paid entry · +${money(amount)} (${creatorRateLabel(payoutPct)}%) credited to Available Cash · 0x play-through · referred player @${referral.username}`,
      amount,
      status: 'Completed' as const,
      createdAt: event.now,
      reference: `creator-commission:${eventKey}`,
      bucket: 'available_cash' as const,
      ...(referral.creatorUserId === nextDb.profile.id ? {} : { playerId: referral.creatorUserId }),
    };

    nextDb = {
      ...nextDb,
      wallet: creditedWallet.wallet,
      playerSanctions: creditedWallet.playerSanctions,
      transactions: [transaction, ...nextDb.transactions],
      creatorProgram: {
        ...(nextDb.creatorProgram ?? program),
        commissions: [commission, ...(nextDb.creatorProgram?.commissions ?? [])],
        referrals: (nextDb.creatorProgram?.referrals ?? []).map((item) =>
          item.id === referral.id ? updatedReferral : item,
        ),
      },
    };

    credits.push({
      eventKey,
      creatorUserId: referral.creatorUserId,
      creatorCode: creatorCodeAtSettlement,
      referredUserId: referral.referredUserId,
      referredUsername: referral.username,
      source: event.source,
      game: event.game,
      matchId: event.matchId,
      base: entryAmount,
      amount,
      bucket: 'available_cash',
    });
  }

  return { db: nextDb, credits };
}

/**
 * H2H settlement hook. Called only when the match has a valid final winner
 * (score confirmed / matching score / auto-confirm / staff ruling / tiebreak).
 * Cancelled, expired, refunded and voided matches never call this.
 * `cheaterForfeit` / `overturned` records a blocked $0 commission instead.
 */
export function settleCreatorH2hCommission(
  db: AppDatabase,
  match: UserMatch,
  opponent: { id?: string | null; username?: string | null } | null | undefined,
  now: number,
  opts: { cheaterForfeit?: boolean; overturned?: boolean } = {},
): CreatorCommissionSettlement {
  if (match.entryFee <= 0) return { db, credits: [] };
  const opponentInfo = match.opponentId ? findPlayer(match.opponentId) : null;
  const participants: CreatorCommissionParticipant[] = [
    {
      userId: match.opponentId ?? opponent?.id ?? null,
      username: opponentInfo?.username ?? opponent?.username ?? '',
      entryAmount: match.entryFee,
    },
    {
      userId: db.profile.id,
      username: db.profile.username,
      entryAmount: match.entryFee,
    },
  ];
  const deduped = participants.filter(
    (item, index, all) =>
      (item.userId || item.username) &&
      all.findIndex(
        (other) =>
          (item.userId && other.userId === item.userId) ||
          (!item.userId && other.username.trim().toLowerCase() === item.username.trim().toLowerCase()),
      ) === index,
  );
  const game = db.games.find((item) => item.id === match.game)?.name ?? match.game;
  return settleCreatorCommissionEvent(db, {
    source: 'h2h',
    game,
    matchId: match.roomCode || match.id,
    reference: match.id,
    eventId: match.id,
    now,
    overturned: Boolean(opts.cheaterForfeit || opts.overturned),
    participants: deduped,
  });
}

/**
 * Tournament completion hook. Called once when a paid tournament bracket
 * finalizes with a valid champion; cancelled/refunded tournaments never call it.
 * Commission is 2% of each referred entrant's own paid entry fee.
 */
export function settleCreatorTournamentCommission(
  db: AppDatabase,
  tournament: Tournament,
  now: number,
  opts: { overturned?: boolean; cheaterForfeit?: boolean } = {},
): CreatorCommissionSettlement {
  if (tournament.entryFee <= 0) return { db, credits: [] };
  const game = db.games.find((item) => item.id === tournament.game)?.name ?? tournament.game;
  const players = tournament.registeredPlayers.filter((player) => {
    const name = (player.username ?? '').trim().toLowerCase();
    return Boolean(name) && name !== 'bye' && name !== 'tbd' && !name.startsWith('seed ');
  });
  const participants: CreatorCommissionParticipant[] = [];
  for (const player of players) {
    if (player.duo) {
      // 2v2 Duo Tournament: entryFee is the team entry. Split Entry pays half
      // from each player; Single Payer (captain_covers) pays the full team
      // entry from the captain and $0 from the teammate. Only paid entries earn 2%.
      const duo = player.duo;
      const splitShare = round2(tournament.entryFee / 2);
      const captainPaid = duo.paymentMode === 'split_entry' ? splitShare : round2(tournament.entryFee);
      const teammatePaid = duo.paymentMode === 'split_entry' ? splitShare : 0;
      if (duo.captainId && captainPaid > 0) {
        participants.push({
          userId: duo.captainId,
          username: duo.captainUsername || player.username,
          entryAmount: captainPaid,
        });
      }
      if (duo.teammateId && teammatePaid > 0) {
        participants.push({
          userId: duo.teammateId,
          username: duo.teammateUsername || '',
          entryAmount: teammatePaid,
        });
      }
      continue;
    }
    participants.push({
      userId: player.playerId ?? null,
      username: player.username,
      entryAmount: tournament.entryFee,
    });
  }
  return settleCreatorCommissionEvent(db, {
    source: 'tournament',
    game,
    matchId: tournament.id,
    reference: tournament.id,
    eventId: tournament.id,
    now,
    overturned: Boolean(opts.overturned || opts.cheaterForfeit),
    participants,
  });
}

/* ------------------------------------------------------------------ */
/* Staff Console table helpers                                         */
/* ------------------------------------------------------------------ */

export interface CreatorAffiliateStaffRow {
  partner: CreatorPartner;
  referredPlayers: number;
  totalVolume: number;
  commissionEarned: number;
  totalPaidOut: number;
  blockedCount: number;
}

export function creatorAffiliateStaffRows(db: AppDatabase): CreatorAffiliateStaffRow[] {
  const program = db.creatorProgram ?? emptyCreatorProgram();
  return program.partners
    .map((partner) => {
      const stats = creatorDashboardStats(db, partner.userId);
      return {
        partner,
        referredPlayers: stats.totalReferredPlayers,
        totalVolume: stats.totalVolume,
        commissionEarned: stats.totalCommissionEarned,
        totalPaidOut: stats.totalPaidOut,
        blockedCount: stats.blockedCount,
      };
    })
    .sort((a, b) => b.totalVolume - a.totalVolume || a.partner.username.localeCompare(b.partner.username));
}

export interface CreatorAccountOption {
  userId: string;
  username: string;
  isCreator: boolean;
  code?: string;
}

/** Accounts that can be manually promoted in Staff Console. */
export function creatorAccountOptions(db: AppDatabase): CreatorAccountOption[] {
  const program = db.creatorProgram ?? emptyCreatorProgram();
  const partners = new Map(program.partners.map((partner) => [partner.userId, partner]));
  const rows: CreatorAccountOption[] = [];
  const seen = new Set<string>();
  const push = (userId: string, username: string) => {
    if (!userId || seen.has(userId)) return;
    seen.add(userId);
    const partner = partners.get(userId);
    rows.push({ userId, username, isCreator: Boolean(partner), code: partner?.code });
  };
  push(db.profile.id, db.profile.username);
  for (const sanction of db.playerSanctions) push(sanction.playerId, sanction.username);
  for (const partner of program.partners) push(partner.userId, partner.username);
  return rows.sort((a, b) => Number(b.isCreator) - Number(a.isCreator) || a.username.localeCompare(b.username));
}

/** Previous code history plus code-change audit entries, newest first. */
export function creatorCodeHistoryForStaff(
  db: AppDatabase,
  partner: CreatorPartner,
): Array<{ oldCode: string; newCode: string; timestamp: number; changedBy: string; reason: string; redirectTo: string | null }> {
  const fromHistory = (partner.codeHistory ?? []).map((entry) => ({
    oldCode: entry.code,
    newCode: entry.redirectedTo ?? '(released)',
    timestamp: entry.retiredAt,
    changedBy: entry.changedBy,
    reason: entry.reason,
    redirectTo: entry.redirectedTo ?? null,
  }));
  const fromAudit = db.auditLogs
    .filter(
      (entry) =>
        entry.actionType === 'creator.code.update' &&
        entry.targetId === partner.userId &&
        entry.afterState &&
        typeof entry.afterState === 'object',
    )
    .map((entry) => {
      const after = entry.afterState as Record<string, unknown>;
      const before = (entry.beforeState ?? {}) as Record<string, unknown>;
      const oldCode = String(after.old_code ?? after.previous_code ?? before.code ?? '');
      const newCode = String(after.new_code ?? after.code ?? '');
      const redirect = after.redirect_old_code === true ? newCode : null;
      return {
        oldCode,
        newCode: redirect ?? '(released)',
        timestamp: Number(after.changed_at ?? after.timestamp ?? entry.createdAt),
        changedBy: entry.actorName,
        reason: entry.reason,
        redirectTo: redirect,
      };
    });
  const seen = new Set<string>();
  return [...fromHistory, ...fromAudit]
    .filter((row) => {
      const key = `${row.oldCode}:${row.timestamp}:${row.changedBy}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.timestamp - a.timestamp);
}
