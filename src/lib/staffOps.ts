import type {
  AppDatabase,
  AuditLogEntry,
  BracketMatch,
  BracketMode,
  BracketTournamentTemplate,
  DisputeResolution,
  EmergencyControls,
  Enforcement,
  FormResult,
  GameConfig,
  GameRulebook,
  H2hFormat,
  KycRecord,
  RulebookSection,
  MatchRulesSettings,
  MonetizationSettings,
  MonthlyOperatingExpense,
  OwnerTransfer,
  PlatformSettings,
  PayoutRail,
  PrizePoolMode,
  StaffMember,
  StaffRole,
  StateComplianceSettings,
  StaffStatus,
  ToastMessage,
  Tournament,
  TournamentDivision,
  TournamentFormat,
  TournamentPrizeStructure,
  TreasuryChargebackEntry,
  W9Record,
  W9VerificationStatus,
  WithdrawalRequest,
  WithdrawalStatus,
} from '../types';
import { formatByName, gameById, ordinal, slugify } from './platform';
import { h2hRoomKey, tournamentRoomKey, withPrivateSystemMessage } from './chat';
import { gamertagRequirement } from './gamertags';
import {
  DEFAULT_BRACKET_PAYOUT_SPLIT,
  MAX_PAID_PLACES,
  bracketDescription,
  bracketModeForGame,
  bracketModeLabel,
  bracketRuleLines,
  bracketTagline,
  isBattleRoyaleGame,
  isBracketCapacity,
} from './tournamentRules';
import { findPlayer } from '../data/seed';
import { NON_AFFILIATION_DISCLAIMER } from '../data/gameCatalog';
import { pctLabel, tournamentFinance } from './fees';
import {
  normalizeStateCompliance,
  stateComplianceSnapshot,
  validateStateCompliance,
  diffStateCompliance,
} from './stateCompliance';
import { formatDateTime, money, monthKey as toMonthKey, round2, uid } from './format';
import {
  W9_VERIFICATION_LABELS,
  buildMonthlyLedger,
  buildW9Tracker,
  computePlayerCustody,
  w9PayoutBlockReason,
} from './treasury';
import { can, roleLabel, type Permission } from './rbac';
import {
  monetizationSnapshot,
  refundSplit,
  splitSentence,
  validateMonetization,
} from './monetization';
import {
  PAYOUT_RAILS,
  computeWithdrawalEligibilityQuote,
  computeWithdrawalSafetyLocks,
  resolveWithdrawalPlayerId,
  withdrawalHoldReason,
} from './withdrawals';
import {
  computeDisputeAwardLedger,
  confirmCheaterCustody,
  creditMockMatchWinner,
  previewCheaterAction,
  reconcileMatchEconomics,
  type DisputeLedgerAdjustment,
} from './disputeLedger';
import { evaluatePlayerGeoCompliance, recordGeoBlockedAttempt } from './geoCompliance';
import {
  EMERGENCY_MESSAGE_MAX,
  breakerMeta,
  emergencyControlsOf,
  withdrawalReleasePausedNotice,
  type CircuitBreakerKey,
} from './emergency';
import { settleH2hMatch } from './settlement';
import { captainEscrowAmount, captainSpendOf, restoreTeammateEntry } from './teamMatch';
import {
  DEFAULT_FREE_REWARDS,
  bracketSeedOrder,
  createBracket,
  prepareTournamentLaunch,
  resolveBracketDispute,
  type TournamentEvent,
} from './tournamentEngine';
import {
  applyFalseReportStrike,
  falseReportStrikeCount,
  rulesSnapshot,
  validateMatchRules,
} from './penalties';
import {
  cloneRulebookSections,
  normalizeRulebookSections,
  rulebookScopeId,
  validateRulebookSections,
} from './rulebooks';

/** Input for Manager/Owner tournament creation in /admin. */
export interface CreateTournamentInput {
  title: string;
  tagline: string;
  game: string;
  format: TournamentFormat;
  division: TournamentDivision;
  entryFee: number;
  /** Maximum team capacity (2–10,000). At start time only registered teams enter the bracket. */
  capacity: number;
  /** Scheduled start date/time as a Unix timestamp in milliseconds. */
  startsAt: number;
  prizeSplit: number[];
  /** Prize pool funding model: dynamic (share of entry fees) or guaranteed fixed $X. */
  prizePoolMode?: PrizePoolMode;
  /** Required when prizePoolMode = 'guaranteed' ($X paid regardless of entrants). */
  guaranteedPrizePool?: number | null;
  /** 1v1 Solo Bracket (default) or 2v2 Duo Team Bracket (BR kill-race titles only). */
  bracketMode?: BracketMode;
  /** Saved Tournament Builder bracket template key: "bracket:<id>". */
  templateId?: string;
}

/** Validate 1–10 prize split percentages that must add up to 100%. */
function validatePayoutPercents(
  raw: number[] | undefined,
  label: string,
): { percents?: number[]; error?: string } {
  const list = Array.isArray(raw) ? raw.map((value) => round2(Number(value))) : [];
  if (list.length < 1 || list.length > MAX_PAID_PLACES) {
    return { error: `${label} needs between 1 and ${MAX_PAID_PLACES} paid places.` };
  }
  if (list.some((part) => !Number.isFinite(part) || part < 0 || part > 100)) {
    return { error: `${label} percentages must be between 0 and 100.` };
  }
  const sum = list.reduce((acc, part) => acc + part, 0);
  if (Math.abs(sum - 100) > 0.01) {
    return { error: `${label} must add up to 100% (currently ${round2(sum)}%).` };
  }
  return { percents: list };
}

export interface OpResult {
  ok: boolean;
  error?: string;
  id?: string;
  next?: AppDatabase;
  toast?: { message: string; tone: ToastMessage['tone'] };
}

export function fail(error: string): OpResult {
  return { ok: false, error };
}

export function ok(next: AppDatabase, message?: string, tone: ToastMessage['tone'] = 'success', id?: string): OpResult {
  return { ok: true, next, id, toast: message ? { message, tone } : undefined };
}

export function staffActor(db: AppDatabase, role: StaffRole): { id: string; name: string } {
  if (role === 'player') return { id: db.profile.id, name: db.profile.username };
  const member =
    db.staff.find((item) => item.role === role && item.status === 'active') ??
    db.staff.find((item) => item.role === role);
  return { id: member?.id ?? `demo_${role}`, name: member?.name ?? roleLabel(role) };
}

interface AuditInput {
  actionType: string;
  targetTable: string;
  targetId: string;
  summary: string;
  reason: string;
  beforeState?: unknown;
  afterState?: unknown;
}

/** Append an immutable audit record for the active demo staff role. */
export function withAudit(db: AppDatabase, input: AuditInput): AppDatabase {
  const actor = staffActor(db, db.viewRole);
  const entry: AuditLogEntry = {
    id: uid('aud'),
    actorId: actor.id,
    actorName: actor.name,
    actorRole: db.viewRole,
    actionType: input.actionType,
    targetTable: input.targetTable,
    targetId: input.targetId,
    summary: input.summary,
    reason: input.reason.trim(),
    beforeState: input.beforeState ?? null,
    afterState: input.afterState ?? null,
    createdAt: Date.now(),
  };
  return { ...db, auditLogs: [entry, ...db.auditLogs] };
}

function guard(db: AppDatabase, perm: Permission): string | null {
  return can(db.viewRole, perm)
    ? null
    : `${roleLabel(db.viewRole)} does not have permission for this action.`;
}

function requireReason(reason: string, label = 'reason'): string | null {
  return reason.trim().length >= 4
    ? null
    : `Add a short ${label} (4+ characters). It is saved in the audit log.`;
}

export function placeholderBracket(
  format: TournamentFormat = 'Single Elimination',
  capacity?: number,
  formatCard?: string,
  gameId?: string,
  bracketMode?: BracketMode,
): BracketMatch[] {
  const matches = createBracket(format, [], { bracketSize: capacity, formatCard, gameId, bracketMode });
  const firstRoundCount = matches.filter((match) => !match.feederA && !match.feederB).length;
  const size = Math.max(2, firstRoundCount * 2);
  const order = bracketSeedOrder(size);
  let seed = 0;
  return matches.map((match) => {
    if (match.feederA || match.feederB) return match;
    const a = `Seed ${order[(seed * 2) % order.length]}`;
    const b = `Seed ${order[(seed * 2 + 1) % order.length]}`;
    seed += 1;
    return { ...match, playerA: a, playerB: b, placeholder: true };
  });
}

/* ------------------------------------------------------------------ */
/* Platform settings                                                   */
/* ------------------------------------------------------------------ */

export function opSaveSettings(db: AppDatabase, input: PlatformSettings, reason: string): OpResult {
  const denied = guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const checks: string[] = [];
  if (!(input.h2hFeePct >= 0 && input.h2hFeePct <= 30)) checks.push('H2H fee must be 0–30%.');
  if (!(input.tournamentFeePct >= 0 && input.tournamentFeePct <= 40)) checks.push('Tournament fee must be 0–40%.');
  if (!(input.achFeePct >= 0 && input.achFeePct <= 5)) checks.push('ACH deposit fee must be 0–5%.');
  if (!(input.achFeeCap >= 0 && input.achFeeCap <= 50)) checks.push('ACH fee cap must be $0–$50.');
  if (!(input.minDeposit >= 5 && input.minDeposit <= 500)) checks.push('Minimum deposit must be $5–$500.');
  if (!(input.minWithdrawal >= 0 && input.minWithdrawal <= 500)) checks.push('Minimum withdrawal must be $0–$500.');
  if (!Number.isInteger(input.freeMonthlyWithdrawals) || input.freeMonthlyWithdrawals < 0 || input.freeMonthlyWithdrawals > 10) {
    checks.push('Free monthly withdrawals must be a whole number from 0 to 10.');
  }
  if (!(input.extraWithdrawalFee >= 0 && input.extraWithdrawalFee <= 25)) checks.push('Extra withdrawal fee must be $0–$25.');
  if (!(input.maxDeposit >= input.minDeposit && input.maxDeposit <= 25000)) checks.push('Maximum deposit must be at least the minimum and at most $25,000.');
  if (!(input.highDollarPayoutThreshold >= 0 && input.highDollarPayoutThreshold <= 10000)) checks.push('Owner approval threshold must be $0–$10,000.');
  if (checks.length) return fail(checks[0]);

  const before = db.settings;
  const actor = staffActor(db, db.viewRole);
  const updated: PlatformSettings = {
    ...input,
    // Terms versioning is changed only through the Owner-only Terms & Rules publisher.
    termsVersion: input.termsVersion ?? before.termsVersion,
    termsContent: input.termsContent ?? before.termsContent,
    termsUpdatedAt: input.termsUpdatedAt ?? before.termsUpdatedAt,
    // Emergency circuit breakers are changed only through their own Owner-only, audited actions.
    emergency: emergencyControlsOf(before),
    updatedAt: Date.now(),
    updatedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
  };
  const fields: Array<[keyof PlatformSettings, string, (v: number) => string]> = [
    ['h2hFeePct', 'H2H Platform Fee', (v) => `${v}%`],
    ['tournamentFeePct', 'Tournament Platform Fee', (v) => `${v}%`],
    ['achFeePct', 'ACH Deposit Fee', (v) => `${v}%`],
    ['achFeeCap', 'ACH Fee Cap', (v) => money(v)],
    ['minDeposit', 'Minimum Deposit', (v) => money(v)],
    ['minWithdrawal', 'Minimum Withdrawal', (v) => money(v)],
    ['freeMonthlyWithdrawals', 'Free Monthly Withdrawals', (v) => `${v}/month`],
    ['extraWithdrawalFee', 'Extra Withdrawal Fee', (v) => money(v)],
    ['highDollarPayoutThreshold', 'Owner Approval Threshold', (v) => money(v)],
    ['maxDeposit', 'Maximum Deposit', (v) => money(v)],
  ];
  const diffs = fields
    .filter(([key]) => Number(before[key]) !== Number(updated[key]))
    .map(([key, label, fmt]) => `${label} ${fmt(Number(before[key]))} → ${fmt(Number(updated[key]))}`);
  if (diffs.length === 0) return fail('No changes to save.');
  const next = withAudit(
    { ...db, settings: updated },
    {
      actionType: 'settings.update',
      targetTable: 'platform_settings',
      targetId: 'global',
      summary: `Updated platform settings: ${diffs.join('; ')}.`,
      reason,
      beforeState: before,
      afterState: updated,
    },
  );
  return ok(next, `Platform settings saved. ${diffs.length} value${diffs.length === 1 ? '' : 's'} changed.`, 'success');
}

export interface PublishPlatformTermsInput {
  version: string;
  content: string;
}

/** Owner-only Terms of Service / Skill-Gaming Rules publisher with immutable audit log. */
export function opPublishPlatformTerms(
  db: AppDatabase,
  input: PublishPlatformTermsInput,
  reason: string,
): OpResult {
  if (db.viewRole !== 'owner') {
    return fail('Owner access required: only the platform Owner can publish Terms & Skill-Gaming Rules.');
  }
  const denied = guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason, 'audit reason');
  if (reasonError) return fail(reasonError);
  const version = input.version.trim().replace(/^v/i, '');
  if (!/^[0-9]+(\.[0-9]+){1,2}$/.test(version)) {
    return fail('Terms version must look like 1.0, 1.1 or 2.0.0.');
  }
  const content = input.content.trim();
  if (content.length < 1) {
    return fail('Paste the Terms & Skill-Gaming Rules text before publishing.');
  }
  if (content.length > 200000) {
    return fail('Terms text is too long. Keep it under 200,000 characters.');
  }
  const before = db.settings;
  const previousVersion = before.termsVersion || '1.0';
  if (version === previousVersion) {
    return fail(`Version ${version} is already active. Enter a new version tag to publish updated Terms.`);
  }
  const now = Date.now();
  const actor = staffActor(db, db.viewRole);
  const updated: PlatformSettings = {
    ...before,
    termsVersion: version,
    termsContent: content,
    termsUpdatedAt: now,
    updatedAt: now,
    updatedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
  };
  const next = withAudit(
    { ...db, settings: updated },
    {
      actionType: 'TERMS_PUBLISHED',
      targetTable: 'platform_settings',
      targetId: 'global',
      summary: `Published Terms & Skill-Gaming Rules v${version} (replaces v${previousVersion}). Returning players must review and re-sign before their next deposit, H2H match or tournament entry.`,
      reason,
      beforeState: {
        terms_version: previousVersion,
        terms_content_length: before.termsContent?.length ?? 0,
        terms_updated_at: before.termsUpdatedAt ?? null,
      },
      afterState: {
        terms_version: version,
        terms_content: content,
        terms_updated_at: now,
      },
    },
  );
  return ok(
    next,
    `Terms & Skill-Gaming Rules v${version} published and written to the immutable Audit Log.`,
    'success',
  );
}

/* ------------------------------------------------------------------ */
/* Emergency circuit breakers (Owner only, immutable audit trail)       */
/* ------------------------------------------------------------------ */

function ownerCircuitBreakerGuard(db: AppDatabase): string | null {
  if (db.viewRole !== 'owner') {
    return 'Owner access required: only the platform Owner can change emergency circuit breakers.';
  }
  return guard(db, 'settings.edit');
}

/** Owner-only toggle for one independent emergency circuit breaker (ON/OFF audit logged). */
export function opSetCircuitBreaker(
  db: AppDatabase,
  key: CircuitBreakerKey,
  on: boolean,
  message: string,
  reason: string,
): OpResult {
  const denied = ownerCircuitBreakerGuard(db);
  if (denied) return fail(denied);
  const reasonError = requireReason(reason, 'emergency reason');
  if (reasonError) return fail(reasonError);
  const meta = breakerMeta(key);
  if (!meta) return fail('Unknown emergency circuit breaker.');
  const before = emergencyControlsOf(db.settings);
  const cleanMessage = message.trim().slice(0, EMERGENCY_MESSAGE_MAX);
  if (on === before[key] && cleanMessage === before.message) {
    return fail(`The ${meta.label} breaker is already ${on ? 'ON' : 'OFF'} with this message.`);
  }
  const now = Date.now();
  const actor = staffActor(db, db.viewRole);
  const emergency: EmergencyControls = {
    ...before,
    [key]: on,
    message: cleanMessage,
    updatedAt: now,
    updatedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
  };
  const next = withAudit(
    { ...db, settings: { ...db.settings, emergency } },
    {
      actionType: 'platform.circuit_breaker',
      targetTable: 'platform_settings',
      targetId: key,
      summary: `Emergency circuit breaker ${on ? 'ON' : 'OFF'} — ${meta.label}${cleanMessage ? `. Status message: "${cleanMessage}"` : ''}.`,
      reason,
      beforeState: { [key]: before[key], message: before.message, updatedAt: before.updatedAt, updatedBy: before.updatedBy },
      afterState: { [key]: on, message: emergency.message, actor: actor.name, actorRole: db.viewRole, changedAt: now },
    },
  );
  return ok(
    next,
    on
      ? `EMERGENCY: ${meta.label} is ON. ${breakerNoticeForToast(emergency, key)}`
      : `${meta.label} is OFF. Normal operation resumed for this control.`,
    on ? 'warn' : 'success',
  );
}

function breakerNoticeForToast(controls: EmergencyControls, key: CircuitBreakerKey): string {
  const custom = controls.message.trim();
  return custom || breakerMeta(key).defaultMessage;
}

/** Owner-only save for the custom status message shown on active maintenance notices. */
export function opUpdateEmergencyMessage(db: AppDatabase, message: string, reason: string): OpResult {
  const denied = ownerCircuitBreakerGuard(db);
  if (denied) return fail(denied);
  const reasonError = requireReason(reason, 'reason');
  if (reasonError) return fail(reasonError);
  const before = emergencyControlsOf(db.settings);
  const cleanMessage = message.trim().slice(0, EMERGENCY_MESSAGE_MAX);
  if (cleanMessage === before.message) return fail('No change to save for the emergency status message.');
  const now = Date.now();
  const actor = staffActor(db, db.viewRole);
  const emergency: EmergencyControls = {
    ...before,
    message: cleanMessage,
    updatedAt: now,
    updatedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
  };
  const next = withAudit(
    { ...db, settings: { ...db.settings, emergency } },
    {
      actionType: 'platform.circuit_message',
      targetTable: 'platform_settings',
      targetId: 'emergency_message',
      summary: cleanMessage
        ? `Updated emergency circuit breaker status message: "${cleanMessage}".`
        : 'Cleared the emergency circuit breaker custom status message (default notices apply).',
      reason,
      beforeState: { message: before.message },
      afterState: { message: cleanMessage, actor: actor.name, actorRole: db.viewRole, changedAt: now },
    },
  );
  return ok(next, cleanMessage ? 'Emergency status message saved.' : 'Custom status message cleared.', 'success');
}

/* ------------------------------------------------------------------ */
/* Monetization, VIP & affiliate settings (Owner only)                 */
/* ------------------------------------------------------------------ */

export function opSaveMonetization(db: AppDatabase, input: MonetizationSettings, reason: string): OpResult {
  if (db.viewRole !== 'owner') {
    return fail('Owner access required: only the platform Owner can edit subscription, cashback and affiliate settings.');
  }
  const denied = guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const before = db.monetization;
  const candidate: MonetizationSettings = {
    ...input,
    tierName: input.tierName.trim(),
    priceMonthly: round2(Number(input.priceMonthly)),
    cashbackPct: round2(Number(input.cashbackPct)),
    vipFreeWithdrawals: Math.round(Number(input.vipFreeWithdrawals)),
    affiliateUnlockH2h: Math.round(Number(input.affiliateUnlockH2h)),
    affiliateUnlockTournaments: Math.round(Number(input.affiliateUnlockTournaments)),
    affiliateCommissionPct: round2(Number(input.affiliateCommissionPct)),
    perks: input.perks.map((perk) => ({
      ...perk,
      label: perk.label.trim(),
      detail: perk.detail.trim(),
    })),
  };
  const error = validateMonetization(candidate, db.settings);
  if (error) return fail(error);

  const actor = staffActor(db, db.viewRole);
  const updated: MonetizationSettings = {
    ...candidate,
    updatedAt: Date.now(),
    updatedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
  };
  const beforeSnap = monetizationSnapshot(before);
  const afterSnap = monetizationSnapshot(updated);
  const changed: string[] = [];
  const fmt = (value: unknown) => {
    if (typeof value === 'boolean') return value ? 'On' : 'Off';
    if (typeof value === 'number') return String(value);
    if (Array.isArray(value)) {
      const on = value.filter((item) => (item as { enabled?: boolean }).enabled !== false).length;
      return `${value.length} perk${value.length === 1 ? '' : 's'} (${on} active)`;
    }
    if (value === 'play_credits') return 'Play Credits';
    if (value === 'available_cash') return 'Available Cash';
    return String(value ?? '—');
  };
  const labels: Record<string, string> = {
    tierName: 'Tier Name',
    priceMonthly: 'Monthly Price',
    vipActive: 'VIP Program',
    cashbackPct: 'VIP Cashback %',
    cashbackBucket: 'Cashback Reward Bucket',
    vipFreeWithdrawalsUnlimited: 'Unlimited VIP Free Withdrawals',
    vipFreeWithdrawals: 'VIP Free Withdrawals / Month',
    vipAffiliateBucket: 'VIP Affiliate Reward Bucket',
    standardAffiliateBucket: 'Standard Affiliate Reward Bucket',
    affiliateUnlockH2h: 'Paid H2H Matches to Unlock',
    affiliateUnlockTournaments: 'Paid Tournaments to Unlock',
    affiliateCommissionPct: 'Affiliate Commission %',
    perks: 'VIP Perks',
  };
  for (const key of Object.keys(labels)) {
    const a = JSON.stringify((beforeSnap as Record<string, unknown>)[key]);
    const b = JSON.stringify((afterSnap as Record<string, unknown>)[key]);
    if (a !== b) {
      const rawA = (beforeSnap as Record<string, unknown>)[key];
      const rawB = (afterSnap as Record<string, unknown>)[key];
      const suffix =
        key === 'priceMonthly'
          ? ' (USD/month)'
          : key === 'cashbackPct' || key === 'affiliateCommissionPct'
            ? '%'
            : '';
      changed.push(`${labels[key]} ${fmt(rawA)}${suffix} → ${fmt(rawB)}${suffix}`);
    }
  }
  if (changed.length === 0) return fail('No changes to save.');

  const next = withAudit(
    { ...db, monetization: updated },
    {
      actionType: 'monetization.update',
      targetTable: 'monetization_settings',
      targetId: 'global',
      summary: `Updated monetization, VIP & affiliate settings: ${changed.join('; ')}.`,
      reason,
      beforeState: beforeSnap,
      afterState: afterSnap,
    },
  );
  return ok(next, `${updated.tierName} settings saved. ${changed.length} change${changed.length === 1 ? '' : 's'} written to the audit log.`, 'success');
}

/* ------------------------------------------------------------------ */
/* Match rules, timers & penalty ladder (Owner only)                   */
/* ------------------------------------------------------------------ */

export function opSaveMatchRules(db: AppDatabase, input: MatchRulesSettings, reason: string): OpResult {
  if (db.viewRole !== 'owner') {
    return fail('Owner access required: only the platform Owner can edit match rules, timers and the penalty ladder.');
  }
  const denied = guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const before = db.rules;
  const now = Date.now();
  const candidate: MatchRulesSettings = {
    matchExpirationMins: Math.round(Number(input.matchExpirationMins)),
    scoreConfirmMins: Math.round(Number(input.scoreConfirmMins)),
    disputeEvidenceMins: Math.round(Number(input.disputeEvidenceMins)),
    asyncBracketAdvancement: true,
    strikeTiers: input.strikeTiers.map((tier, index) => ({
      id: tier.id && tier.id.trim() ? tier.id.trim() : `strike_${now}_${index + 1}`,
      fineType: tier.fineType,
      fineValue: round2(Number(tier.fineValue)),
      srDeduction: Math.round(Number(tier.srDeduction)),
      action: tier.action,
    })),
    updatedAt: before.updatedAt,
    updatedBy: before.updatedBy,
  };
  const error = validateMatchRules(candidate);
  if (error) return fail(error);

  const actor = staffActor(db, db.viewRole);
  const updated: MatchRulesSettings = {
    ...candidate,
    updatedAt: now,
    updatedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
  };

  const changed: string[] = [];
  const pair = (label: string, a: number, b: number, suffix = '') => {
    if (a !== b) changed.push(`${label} ${a}${suffix} → ${b}${suffix}`);
  };
  pair('H2H match expiration timer', before.matchExpirationMins, updated.matchExpirationMins, ' min');
  pair('Score auto-confirm fallback timer', before.scoreConfirmMins, updated.scoreConfirmMins, ' min');
  pair('Dispute evidence window', before.disputeEvidenceMins, updated.disputeEvidenceMins, ' min');
  // Zero-wait bracket advancement is always on; legacy OFF values are normalized to ON on load.
  const tiersBefore = JSON.stringify(rulesSnapshot(before).strikeTiers);
  const tiersAfter = JSON.stringify(rulesSnapshot(updated).strikeTiers);
  if (tiersBefore !== tiersAfter) {
    changed.push(`Strike ladder updated (${before.strikeTiers.length} → ${updated.strikeTiers.length} tier${updated.strikeTiers.length === 1 ? '' : 's'})`);
  }

  const beforeSnap = { ...rulesSnapshot(before), timestamp: before.updatedAt ?? now };
  const afterSnap = { ...rulesSnapshot(updated), timestamp: now };

  const next = withAudit(
    { ...db, rules: updated },
    {
      actionType: 'rules.update',
      targetTable: 'match_rules',
      targetId: 'match_rules',
      summary:
        changed.length > 0
          ? `Match Rules, Timers & Penalty Ladder updated: ${changed.join('; ')}.`
          : 'Match Rules, Timers & Penalty Ladder saved with no value changes (rules confirmed).',
      reason,
      beforeState: beforeSnap,
      afterState: afterSnap,
    },
  );
  return ok(
    next,
    changed.length > 0
      ? `Match rules saved. ${changed.length} change${changed.length === 1 ? '' : 's'} written to the audit log; player warnings and staff dispute tools now use the new rules.`
      : 'Match rules saved and confirmed in the audit log.',
    'success',
  );
}

/* ------------------------------------------------------------------ */
/* Per-state mode permissions (Owner Settings)                         */
/* ------------------------------------------------------------------ */

export function opSaveStateCompliance(
  db: AppDatabase,
  input: StateComplianceSettings,
  reason: string,
): OpResult {
  const denied = guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const before = normalizeStateCompliance(db.stateCompliance);
  const normalized = normalizeStateCompliance(input);
  const validationError = validateStateCompliance(normalized);
  if (validationError) return fail(validationError);

  const now = Date.now();
  const actor = staffActor(db, db.viewRole);
  const saved: StateComplianceSettings = {
    ...normalized,
    updatedAt: now,
    updatedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
  };
  const changes = diffStateCompliance(before, saved);
  const summary =
    changes.length > 0
      ? `Updated per-state mode permissions for ${changes.length} jurisdiction${changes.length === 1 ? '' : 's'}: ${changes
          .map(
            (item) =>
              `${item.name} (${item.code}) — ${item.changes
                .map((change) => `${change.label} ${change.from ? 'ON' : 'OFF'} → ${change.to ? 'ON' : 'OFF'}`)
                .join(', ')}`,
          )
          .join('; ')}.`
      : 'Per-state mode permissions saved with no value changes (grid confirmed).';

  const next = withAudit(
    { ...db, stateCompliance: saved },
    {
      actionType: 'state_compliance.update',
      targetTable: 'state_compliance',
      targetId: '50_states_dc',
      summary,
      reason,
      beforeState: { ...stateComplianceSnapshot(before), timestamp: before.updatedAt },
      afterState: { ...stateComplianceSnapshot(saved), timestamp: now },
    },
  );
  return ok(
    next,
    changes.length > 0
      ? `State permissions saved. ${changes.length} jurisdiction${changes.length === 1 ? '' : 's'} changed — geolocation enforcement updates immediately.`
      : 'State permissions saved and confirmed in the audit log.',
    'success',
  );
}

/* ------------------------------------------------------------------ */
/* Games manager                                                       */
/* ------------------------------------------------------------------ */

export function opUpsertGame(db: AppDatabase, input: GameConfig, reason: string): OpResult {
  const denied = guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const existing = db.games.find((game) => game.id === input.id);
  const name = input.name.trim();
  const shortName = input.shortName.trim() || name;
  if (name.length < 2) return fail('Game title needs at least 2 characters.');
  if (!input.shortName.trim()) return fail('Add a short name for cards and filters.');
  if (!input.platforms.length) return fail('Select at least one supported platform.');
  if (!/^#[0-9a-fA-F]{6}$/.test(input.accent)) return fail('Accent color must be a hex value like #00f0ff.');
  if (input.twitchCategoryId && !/^\d{2,20}$/.test(input.twitchCategoryId.trim())) {
    return fail('Twitch Category ID must be numeric (copy it from the Twitch category URL).');
  }
  if (!(input.queueBase >= 0 && input.queueBase <= 100000)) return fail('Queue size must be between 0 and 100,000.');
  if (input.art.trim().length > 600) return fail('Banner URL is too long. Use a direct image URL under 600 characters.');
  // Restricted Teams list (owner-editable banned teams) + availability toggle.
  const rawRestricted = Array.isArray(input.restrictedTeams) ? input.restrictedTeams : [];
  const restrictedTeams = Array.from(
    new Set(rawRestricted.map((team) => String(team).trim()).filter(Boolean)),
  );
  if (restrictedTeams.length > 20) return fail('Keep up to 20 restricted teams per game.');
  if (restrictedTeams.some((team) => team.length > 40)) {
    return fail('Restricted team names must be 40 characters or fewer.');
  }
  const restrictedTeamsEnabled = Boolean(input.restrictedTeamsEnabled);
  let id = existing ? existing.id : '';
  if (!existing) {
    const base = `g_${slugify(name)}`;
    id = base;
    let n = 2;
    while (db.games.some((game) => game.id === id)) {
      id = `${base}_${n}`;
      n += 1;
    }
  }
  const now = Date.now();
  const riskTier = input.riskTier === 2 ? 2 : 1;
  const category = (input.category ?? 'Custom').trim().slice(0, 80) || 'Custom';
  const disclaimer = riskTier === 2 ? (input.disclaimer ?? '').trim().slice(0, 240) || NON_AFFILIATION_DISCLAIMER : '';
  const nextGame: GameConfig = {
    ...input,
    id,
    name,
    shortName,
    slug: slugify(input.slug || name),
    genre: input.genre.trim() || 'Arena',
    icon: input.icon.trim() || shortName.slice(0, 2).toUpperCase(),
    accent: input.accent.toLowerCase(),
    art: input.art.trim(),
    platforms: Array.from(new Set(input.platforms)),
    twitchCategoryId: input.twitchCategoryId.trim(),
    status: input.status === 'maintenance' ? 'maintenance' : 'active',
    queueBase: Math.round(input.queueBase),
    restrictedTeams,
    restrictedTeamsEnabled,
    category,
    riskTier,
    disclaimer,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  const prevTeams = existing?.restrictedTeams ?? [];
  const restrictedChanged = Boolean(
    existing &&
      (Boolean(existing.restrictedTeamsEnabled) !== restrictedTeamsEnabled ||
        prevTeams.join('|') !== restrictedTeams.join('|')),
  );
  // Turning the game-level option ON makes every "Regular teams" card offer the
  // Restricted Teams checkbox, so the Owner does not have to edit each format too.
  const enablingRestricted = restrictedTeamsEnabled && !existing?.restrictedTeamsEnabled;
  const autoFlagged = enablingRestricted
    ? db.h2hFormats.filter(
        (format) =>
          format.gameId === id && /regular teams/i.test(format.name) && !format.supportsRestrictedTeams,
      )
    : [];
  const nextFormats =
    autoFlagged.length > 0
      ? db.h2hFormats.map((format) =>
          autoFlagged.some((item) => item.id === format.id)
            ? { ...format, supportsRestrictedTeams: true, updatedAt: now }
            : format,
        )
      : db.h2hFormats;
  const restrictedNote = restrictedChanged
    ? ` Restricted Teams option ${restrictedTeamsEnabled ? 'ON' : 'OFF'} (${restrictedTeams.join(', ') || 'no teams listed'}).${
        autoFlagged.length > 0 ? ' Regular teams formats now show the checkbox.' : ''
      }`
    : '';
  const next = withAudit(
    {
      ...db,
      games: existing ? db.games.map((game) => (game.id === id ? nextGame : game)) : [...db.games, nextGame],
      h2hFormats: nextFormats,
    },
    {
      actionType: existing ? 'game.update' : 'game.create',
      targetTable: 'games_config',
      targetId: id,
      summary: existing
        ? `Updated game "${nextGame.name}" — ${nextGame.status}, platforms: ${nextGame.platforms.join(', ')}, gamertag: ${nextGame.gamertagType}, tournaments: Win-and-Advance Single-Elimination brackets only.${restrictedNote}`
        : `Added new game "${nextGame.name}" with ${nextGame.platforms.length} platform(s). Restricted Teams option ${restrictedTeamsEnabled ? 'ON' : 'OFF'}. Tournaments: Win-and-Advance Single-Elimination brackets only.`,
      reason,
      beforeState: existing ?? null,
      afterState: nextGame,
    },
  );
  return ok(
    next,
    existing
      ? `${nextGame.name} updated. H2H Match Setup, format cards and Restricted Teams now use the new settings.`
      : `${nextGame.name} added. It is live in the lobby and match creators now.`,
    'success',
    id,
  );
}

/* ------------------------------------------------------------------ */
/* H2H format builder                                                  */
/* ------------------------------------------------------------------ */

export function opUpsertFormat(db: AppDatabase, input: H2hFormat, reason: string): OpResult {
  const denied = guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const existing = db.h2hFormats.find((format) => format.id === input.id);
  const game = db.games.find((item) => item.id === input.gameId);
  if (!game) return fail('Pick a game for this format.');
  const name = input.name.trim();
  if (name.length < 3) return fail('Format card name needs at least 3 characters.');
  if (name.length > 40) return fail('Format card name must be 40 characters or fewer.');
  const badge = String(input.badge ?? '').trim();
  if (badge.length > 24) return fail('Card badge pill must be 24 characters or fewer.');
  const rawPills = Array.isArray(input.rulePills) ? input.rulePills : [];
  let rulePills = Array.from(new Set(rawPills.map((pill) => String(pill).trim()).filter(Boolean)));
  const battleRoyale = isBattleRoyaleGame(input.gameId);
  if (battleRoyale) {
    // Battle Royale H2H is strictly a Kill Race: highest kills wins.
    const blockedPills = rulePills.filter((pill) =>
      /first to \d+\s*(round|rounds|wins)|round wins|highest score|highest total/i.test(pill),
    );
    if (blockedPills.length > 0) {
      return fail('Battle Royale H2H formats are strictly Kill Races — highest kills wins. Remove scoring rules that are not part of a Kill Race.');
    }
    rulePills = ['Most kills wins', ...rulePills.filter((pill) => !/most kills wins/i.test(pill))];
  }
  if (rulePills.length > 8) return fail('Keep up to 8 rule pills per format card.');
  if (rulePills.some((pill) => pill.length > 40)) {
    return fail('Rule pills must be 40 characters or fewer.');
  }
  const supportsRestrictedTeams = Boolean(input.supportsRestrictedTeams);
  if (
    db.h2hFormats.some(
      (format) =>
        format.gameId === input.gameId &&
        format.name.toLowerCase() === name.toLowerCase() &&
        format.id !== input.id,
    )
  ) {
    return fail('That game already has a format with this name.');
  }
  if (![1, 2, 3, 4, 5, 6].includes(input.teamSize)) return fail('Team size must be 1 to 6 players.');
  const rawTeamSizes = Array.isArray(input.teamSizes) && input.teamSizes.length > 0 ? input.teamSizes : [input.teamSize];
  const teamSizes = Array.from(new Set(rawTeamSizes.map((size) => Math.trunc(Number(size))))).sort((a, b) => a - b);
  if (teamSizes.some((size) => ![1, 2, 3, 4, 5, 6].includes(size))) {
    return fail('Team sizes must be 1 to 6 players per side (1v1 up to 6v6).');
  }
  if (!teamSizes.includes(input.teamSize)) {
    return fail('The default team size must be one of the allowed team sizes.');
  }
  const tiers = Array.from(new Set(input.entryFeeTiers.map((tier) => Math.round(Number(tier))))).sort((a, b) => a - b);
  if (tiers.length === 0) return fail('Add at least one entry fee tier.');
  if (tiers.length > 6) return fail('Keep up to 6 entry fee tiers for a clean match creator.');
  if (tiers.some((tier) => !Number.isFinite(tier) || tier < 5 || tier > 500)) {
    return fail('Entry fee tiers must stay between $5 and $500.');
  }
  if (!Number.isInteger(input.matchTimerMins) || input.matchTimerMins < 5 || input.matchTimerMins > 480) {
    return fail('Match completion timer must be 5–480 minutes.');
  }
  if (!Number.isInteger(input.confirmTimerMins) || input.confirmTimerMins < 1 || input.confirmTimerMins > 180) {
    return fail('Score confirmation timer must be 1–180 minutes.');
  }
  if (!Number.isInteger(input.disputeWindowMins) || input.disputeWindowMins < 1 || input.disputeWindowMins > 180) {
    return fail('Dispute window must be 1–180 minutes.');
  }
  const tiebreakers = Array.from(new Set(input.tiebreakers));
  if (tiebreakers.length === 0) return fail('Select at least one tiebreaker rule.');
  if (!tiebreakers.includes(input.defaultTiebreaker)) {
    return fail('Default tiebreaker must be one of the allowed tiebreaker rules.');
  }
  if (input.partyUpInstructions.trim().length < 12) {
    return fail('Add party-up instructions (at least 12 characters).');
  }
  let id = existing?.id ?? '';
  if (!existing) {
    const base = `${input.gameId}__${slugify(name)}`;
    id = base;
    let n = 2;
    while (db.h2hFormats.some((format) => format.id === id)) {
      id = `${base}_${n}`;
      n += 1;
    }
  }
  const now = Date.now();
  const siblingOrder = db.h2hFormats
    .filter((format) => format.gameId === input.gameId && format.id !== id)
    .reduce((max, format) => Math.max(max, format.sortOrder ?? 0), -1);
  const sortOrder = existing?.sortOrder ?? siblingOrder + 1;
  const nextFormat: H2hFormat = {
    ...input,
    id,
    gameId: input.gameId,
    name,
    badge,
    rulePills,
    supportsRestrictedTeams,
    sortOrder,
    teamSize: input.teamSize,
    teamSizes,
    scoreType: battleRoyale ? 'kill-race' : input.scoreType === 'direct' ? 'direct' : 'kill-race',
    description:
      input.description.trim() ||
      (battleRoyale
        ? `${name} — Battle Royale H2H Kill Race. Highest kills wins.`
        : `${name} · ${game.shortName} head-to-head match.`),
    entryFeeTiers: tiers,
    matchTimerMins: input.matchTimerMins,
    confirmTimerMins: input.confirmTimerMins,
    disputeWindowMins: input.disputeWindowMins,
    tiebreakers,
    defaultTiebreaker: input.defaultTiebreaker,
    partyUpInstructions: input.partyUpInstructions.trim(),
    isActive: input.isActive,
    updatedAt: now,
  };
  // Keep a format's rulebook override attached when the format is renamed.
  let gameRulebooks = db.gameRulebooks;
  let rulebookNote = '';
  if (existing && existing.name !== name) {
    const oldScopeId = rulebookScopeId(existing.gameId, existing.name);
    const newScopeId = rulebookScopeId(nextFormat.gameId, name);
    const oldBook = db.gameRulebooks.find((book) => book.id === oldScopeId);
    if (oldBook && oldScopeId !== newScopeId) {
      const moved: GameRulebook = {
        ...oldBook,
        id: newScopeId,
        gameId: nextFormat.gameId,
        formatName: name,
        version: oldBook.version + 1,
        publishedAt: now,
        source: 'custom',
      };
      gameRulebooks = [
        ...db.gameRulebooks.filter((book) => book.id !== oldScopeId && book.id !== newScopeId),
        moved,
      ];
      rulebookNote = ` Format rulebook override carried over from "${existing.name}" to "${name}" (v${moved.version}); the updated rules apply immediately.`;
    }
  }
  const next = withAudit(
    {
      ...db,
      h2hFormats: existing
        ? db.h2hFormats.map((format) => (format.id === id ? nextFormat : format))
        : [...db.h2hFormats, nextFormat],
      gameRulebooks,
    },
    {
      actionType: existing ? 'format.update' : 'format.create',
      targetTable: 'h2h_formats',
      targetId: id,
      summary: existing
        ? `Updated H2H format "${name}" (${game.shortName}) — badge ${badge || 'none'}, rule pills: ${rulePills.join(' | ') || 'none'}${supportsRestrictedTeams ? ' · Restricted Teams option ON' : ''}, team sizes ${teamSizes.map((size) => `${size}v${size}`).join('/')} (default ${nextFormat.teamSize}v${nextFormat.teamSize}), tiers $${tiers.join('/$')}, timers ${nextFormat.matchTimerMins}/${nextFormat.confirmTimerMins}/${nextFormat.disputeWindowMins} min.${rulebookNote}`
        : `Created H2H format "${name}" for ${game.shortName} — badge ${badge || 'none'}, rule pills: ${rulePills.join(' | ') || 'none'}${supportsRestrictedTeams ? ', Restricted Teams option ON' : ''}, team sizes ${teamSizes.map((size) => `${size}v${size}`).join('/')}.`,
      reason,
      beforeState: existing ?? null,
      afterState: nextFormat,
    },
  );
  return ok(next, `${nextFormat.name} saved for ${game.shortName}. H2H Match Setup, open challenge cards and the Match Room now use it.`, 'success', id);
}

export function opDeleteFormat(db: AppDatabase, id: string, reason: string): OpResult {
  const denied = guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const existing = db.h2hFormats.find((format) => format.id === id);
  if (!existing) return fail('Format not found.');
  const activeSiblings = db.h2hFormats.filter(
    (format) => format.gameId === existing.gameId && format.isActive && format.id !== existing.id,
  );
  if (existing.isActive && activeSiblings.length === 0) {
    return fail('Keep at least one active format per game. Add a replacement first.');
  }
  if (
    existing.isActive &&
    db.challenges.some(
      (challenge) =>
        challenge.status === 'open' &&
        challenge.game === existing.gameId &&
        challenge.format === existing.name,
    )
  ) {
    return fail('Open challenges still use this format. Close them before deleting it.');
  }
  const rulebookId = rulebookScopeId(existing.gameId, existing.name);
  const hadRulebookOverride = db.gameRulebooks.some((book) => book.id === rulebookId);
  const next = withAudit(
    {
      ...db,
      h2hFormats: db.h2hFormats.filter((format) => format.id !== id),
      gameRulebooks: db.gameRulebooks.filter((book) => book.id !== rulebookId),
    },
    {
      actionType: 'format.delete',
      targetTable: 'h2h_formats',
      targetId: id,
      summary: `Deleted H2H format "${existing.name}".${hadRulebookOverride ? ` Removed its format rulebook override (${rulebookId}).` : ''}`,
      reason,
      beforeState: existing,
      afterState: null,
    },
  );
  return ok(next, `Format "${existing.name}" deleted.`, 'info');
}

/* ------------------------------------------------------------------ */
/* Master Game Rulebooks (Owner only, audit-logged)                    */
/* ------------------------------------------------------------------ */

function ownerOnly(db: AppDatabase): string | null {
  return db.viewRole === 'owner'
    ? null
    : 'Owner access required: only the platform Owner can edit or publish Master Game Rulebooks.';
}

export interface PublishRulebookInput {
  gameId: string;
  /** null = game master rulebook (all formats); otherwise a format-specific override. */
  formatName: string | null;
  sections: RulebookSection[];
}

export function opPublishGameRulebook(
  db: AppDatabase,
  input: PublishRulebookInput,
  reason: string,
): OpResult {
  const denied = ownerOnly(db) ?? guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const game = db.games.find((item) => item.id === input.gameId);
  if (!game) return fail('Pick a game before publishing its rulebook.');
  const formatName = input.formatName ? input.formatName.trim() : null;
  if (
    formatName &&
    !db.h2hFormats.some((format) => format.gameId === game.id && format.name === formatName)
  ) {
    return fail('That format card no longer exists for this game. Pick another scope.');
  }
  const sections = normalizeRulebookSections(input.sections);
  const error = validateRulebookSections(sections);
  if (error) return fail(error);
  const id = rulebookScopeId(game.id, formatName);
  const existing = db.gameRulebooks.find((book) => book.id === id) ?? null;
  const actor = staffActor(db, db.viewRole);
  const now = Date.now();
  const saved: GameRulebook = {
    id,
    gameId: game.id,
    formatName,
    sections,
    version: (existing?.version ?? 0) + 1,
    publishedAt: now,
    publishedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
    // Seeded rulebooks show as preloaded until the Owner publishes an edit.
    source: 'custom',
  };
  const scopeLabel = formatName ? `${game.name} · ${formatName}` : `${game.name} (all formats)`;
  const next = withAudit(
    {
      ...db,
      gameRulebooks: existing
        ? db.gameRulebooks.map((book) => (book.id === id ? saved : book))
        : [...db.gameRulebooks, saved],
    },
    {
      actionType: 'rulebook.publish',
      targetTable: 'game_rulebooks',
      targetId: id,
      summary: `${existing ? 'Published' : 'Created & published'} ${scopeLabel} rulebook v${saved.version} — ${sections.length} section${sections.length === 1 ? '' : 's'} (${sections.map((section) => section.title).join(' · ')}). Live in every ${game.name} Match Room now.`,
      reason,
      beforeState: existing,
      afterState: saved,
    },
  );
  return ok(
    next,
    `${scopeLabel} rulebook v${saved.version} published. Live Match Rooms for ${game.name} updated now.`,
    'success',
    id,
  );
}

export function opDeleteGameRulebook(
  db: AppDatabase,
  gameId: string,
  formatName: string | null,
  reason: string,
): OpResult {
  const denied = ownerOnly(db) ?? guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const game = db.games.find((item) => item.id === gameId);
  if (!game) return fail('Game not found.');
  const id = rulebookScopeId(gameId, formatName);
  const existing = db.gameRulebooks.find((book) => book.id === id);
  if (!existing) return fail('No published rulebook exists for this scope.');
  const scopeLabel = formatName ? `${game.name} · ${formatName}` : `${game.name} (all formats)`;
  const next = withAudit(
    { ...db, gameRulebooks: db.gameRulebooks.filter((book) => book.id !== id) },
    {
      actionType: 'rulebook.delete',
      targetTable: 'game_rulebooks',
      targetId: id,
      summary: `Deleted ${scopeLabel} rulebook v${existing.version}. ${
        formatName
          ? 'This format now uses the game master rulebook (or the Master Default Template).'
          : 'Formats without their own override now use the Master Default Template.'
      }`,
      reason,
      beforeState: existing,
      afterState: null,
    },
  );
  return ok(next, `${scopeLabel} rulebook deleted. Live Match Rooms now use the fallback rulebook.`, 'info');
}

export function opSaveRulebookTemplate(
  db: AppDatabase,
  sectionsInput: RulebookSection[],
  reason: string,
): OpResult {
  const denied = ownerOnly(db) ?? guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const sections = normalizeRulebookSections(sectionsInput);
  const error = validateRulebookSections(sections);
  if (error) return fail(error);
  const before = db.rulebookTemplate;
  const actor = staffActor(db, db.viewRole);
  const nextTemplate = {
    sections: cloneRulebookSections(sections),
    version: (before?.version ?? 0) + 1,
    updatedAt: Date.now(),
    updatedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
  };
  const fallbackGames = db.games
    .filter((game) => !db.gameRulebooks.some((book) => book.gameId === game.id && book.formatName === null))
    .map((game) => game.name);
  const next = withAudit(
    { ...db, rulebookTemplate: nextTemplate },
    {
      actionType: 'rulebook.template.publish',
      targetTable: 'master_rulebook_template',
      targetId: 'global',
      summary: `Published Master Default Rulebook Template v${nextTemplate.version} — ${sections.length} section${sections.length === 1 ? '' : 's'} (${sections.map((section) => section.title).join(' · ')}). ${fallbackGames.length} game${fallbackGames.length === 1 ? '' : 's'} without a custom rulebook now use it live (${fallbackGames.join(', ') || 'none'}).`,
      reason,
      beforeState: before,
      afterState: nextTemplate,
    },
  );
  return ok(
    next,
    `Master Default Rulebook Template v${nextTemplate.version} published. Games without a custom rulebook updated live.`,
    'success',
  );
}

/* ------------------------------------------------------------------ */
/* Tournament Builder — Win-and-Advance bracket templates */
/* ------------------------------------------------------------------ */

export function opUpsertTournamentTemplate(db: AppDatabase, input: BracketTournamentTemplate, reason: string): OpResult {
  const denied = guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const existing = db.tournamentTemplates.find((tpl) => tpl.id === input.id);
  const game = db.games.find((item) => item.id === input.gameId);
  if (!game) return fail('Pick a game for this tournament template.');
  const name = input.name.trim();
  if (name.length < 3) return fail('Tournament template name needs at least 3 characters.');
  if (name.length > 70) return fail('Tournament template name must be 70 characters or fewer.');
  const battleRoyale = isBattleRoyaleGame(input.gameId);
  if (!battleRoyale && input.bracketMode === '2v2') {
    return fail('2v2 Duo Team Brackets are only for COD: Warzone, Fortnite and Battlefield 6. All other titles run 1v1 Solo Brackets.');
  }
  const bracketMode: BracketMode = bracketModeForGame(input.gameId, input.bracketMode);
  const bracketSize = Math.round(Number(input.bracketSize));
  if (!isBracketCapacity(bracketSize)) {
    return fail('Bracket Size must be a whole number from 2 to 10,000 entrants.');
  }
  const formatCard = input.formatCard.trim();
  const format = db.h2hFormats.find((item) => item.gameId === input.gameId && item.name === formatCard);
  if (!format) return fail(`Pick a Format Card for ${game.shortName} from the game's H2H formats.`);
  if (battleRoyale) {
    if (format.scoreType !== 'kill-race') {
      return fail(`${game.shortName} tournaments must use a Kill-Race Format Card.`);
    }
    const expectedTeamSize = bracketMode === '2v2' ? 2 : 1;
    if ((format.teamSize ?? 1) !== expectedTeamSize) {
      return fail(
        bracketMode === '2v2'
          ? 'Pick a 2v2 Kill-Race Format Card for a 2v2 Duo Team Bracket.'
          : 'Pick a 1v1 Kill-Race Format Card for a 1v1 Solo Bracket.',
      );
    }
  } else if (bracketMode !== '1v1' || format.scoreType !== 'direct') {
    return fail(`${game.shortName} tournaments run as 1v1 Win-and-Advance brackets with a direct 1v1 Format Card.`);
  }
  const prizeStructure: TournamentPrizeStructure = input.prizeStructure === 'guaranteed' ? 'guaranteed' : 'dynamic';
  const splitResult = validatePayoutPercents(input.payoutSplit ?? DEFAULT_BRACKET_PAYOUT_SPLIT, 'Prize split');
  if (splitResult.error) return fail(splitResult.error);
  let id = existing?.id ?? '';
  if (!existing) {
    const base = `tpl_${input.gameId}_${bracketMode}_${slugify(name).slice(0, 24)}`;
    id = base;
    let n = 2;
    while (db.tournamentTemplates.some((tpl) => tpl.id === id)) {
      id = `${base}_${n}`;
      n += 1;
    }
  }
  const actor = staffActor(db, db.viewRole);
  const nextTemplate: BracketTournamentTemplate = {
    ...input,
    id,
    gameId: input.gameId,
    name,
    bracketMode,
    bracketSize,
    formatCard,
    prizeStructure,
    payoutSplit: splitResult.percents!,
    isActive: Boolean(input.isActive),
    updatedAt: Date.now(),
    updatedBy: actor.name,
  };
  const list = existing
    ? db.tournamentTemplates.map((tpl) => (tpl.id === id ? nextTemplate : tpl))
    : [...db.tournamentTemplates, nextTemplate];
  const structureLabel =
    prizeStructure === 'guaranteed'
      ? 'Guaranteed Fixed Prize Pool'
      : `Dynamic ${pctLabel(100 - db.settings.tournamentFeePct)} Pool`;
  const payoutLabel = nextTemplate.payoutSplit.map((pct, index) => `${ordinal(index + 1)} ${pct}%`).join(' / ');
  const next = withAudit(
    { ...db, tournamentTemplates: list },
    {
      actionType: existing ? 'tournament_template.update' : 'tournament_template.create',
      targetTable: 'tournament_templates',
      targetId: id,
      summary: `${existing ? 'Updated' : 'Created'} bracket template "${name}" for ${game.shortName} — ${bracketModeLabel(bracketMode)}, max ${bracketSize} entrants Win-and-Advance Single-Elimination bracket, Format Card "${formatCard}", ${structureLabel}, split ${payoutLabel} · ${nextTemplate.isActive ? 'Active' : 'Standby'}.`,
      reason,
      beforeState: existing ?? null,
      afterState: nextTemplate,
    },
  );
  return ok(next, `Tournament template "${name}" saved${nextTemplate.isActive ? ' and active' : ' on standby'}.`, 'success', id);
}

/* ------------------------------------------------------------------ */
/* Tournaments                                                         */
/* ------------------------------------------------------------------ */

export function opCreateTournament(db: AppDatabase, input: CreateTournamentInput, reason: string): OpResult {
  const denied = guard(db, 'tournaments.manage');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const game = db.games.find((item) => item.id === input.game);
  if (!game) return fail('Pick a game for the tournament.');
  if (game.status !== 'active') return fail(`${game.name} is in maintenance. Set it Active in Platform Settings first.`);
  const title = input.title.trim();
  if (title.length < 4 || title.length > 60) return fail('Tournament title must be 4–60 characters.');
  const format: TournamentFormat = 'Single Elimination';
  if (!['Open Division', 'Gold & Under', 'Silver & Under'].includes(input.division)) return fail('Pick a valid division.');
  let entryFee = round2(Number(input.entryFee));
  // $0 is allowed for free-entry events (they never count toward affiliate unlock progress).
  if (!Number.isFinite(entryFee) || entryFee < 0 || entryFee > 500) return fail('Entry fee must be $0–$500. Use $0 for a free-entry event.');
  // Resolve a saved Tournament Builder bracket template ("bracket:<id>").
  const templateRef = input.templateId?.trim() ?? '';
  let bracketTemplate: BracketTournamentTemplate | null = null;
  if (templateRef) {
    if (!templateRef.startsWith('bracket:')) return fail('Invalid Tournament Builder template.');
    const tplId = templateRef.slice('bracket:'.length);
    const tpl = db.tournamentTemplates.find((item) => item.id === tplId);
    if (!tpl) return fail('Tournament Builder bracket template not found.');
    if (tpl.gameId !== input.game) return fail('That Tournament Builder template is for a different game. Re-pick the template.');
    if (!tpl.isActive) return fail('That Tournament Builder template is toggled off. Activate it or pick another template.');
    bracketTemplate = tpl;
  }
  const bracketMode: BracketMode = bracketModeForGame(input.game, bracketTemplate?.bracketMode ?? input.bracketMode);
  const formatCard = bracketTemplate?.formatCard ?? '';
  if (isBattleRoyaleGame(input.game)) {
    const chosenFormat = db.h2hFormats.find(
      (item) => item.gameId === input.game && item.name === formatCard && item.scoreType === 'kill-race',
    );
    if (!chosenFormat) {
      return fail('COD: Warzone, Fortnite and Battlefield 6 tournaments need a Kill-Race bracket template. Pick a Tournament Builder template.');
    }
    if ((chosenFormat.teamSize ?? 1) !== (bracketMode === '2v2' ? 2 : 1)) {
      return fail('Pick a bracket template with a Format Card that matches the bracket mode.');
    }
  }
  const capacity = Math.round(Number(input.capacity ?? bracketTemplate?.bracketSize));
  if (!isBracketCapacity(capacity)) {
    return fail('Team capacity must be a whole number from 2 to 10,000. The bracket starts with only the teams that register.');
  }
  const now = Date.now();
  const startsAt = Math.round(Number(input.startsAt));
  if (!Number.isFinite(startsAt) || startsAt <= now) return fail('Pick a start date and time in the future.');
  const templateSplit = bracketTemplate?.payoutSplit;
  // A selected template provides default paid places; the creator can customize them for this event.
  const split =
    Array.isArray(input.prizeSplit) && input.prizeSplit.length > 0
      ? input.prizeSplit.map((part) => Number(part))
      : (templateSplit ?? []).map((pct) => pct / 100);
  if (split.length < 1 || split.length > MAX_PAID_PLACES) {
    return fail(`Prize split needs between 1 and ${MAX_PAID_PLACES} paid places.`);
  }
  if (split.some((part) => !Number.isFinite(part) || part < 0 || part > 1)) {
    return fail('Prize split percentages must be between 0% and 100%.');
  }
  const splitTotal = split.reduce((sum, part) => sum + part, 0);
  if (Math.abs(splitTotal - 1) > 0.001) return fail('Prize split must add up to 100%.');
  const wantsGuaranteed = bracketTemplate
    ? bracketTemplate.prizeStructure === 'guaranteed'
    : input.prizePoolMode === 'guaranteed';
  // Guaranteed-prize tournaments are always free to enter ($0). The platform funds the fixed prize pool.
  if (wantsGuaranteed) entryFee = 0;
  const poolMode: PrizePoolMode = wantsGuaranteed ? 'guaranteed' : 'dynamic';
  let guaranteedPool: number | null = null;
  if (poolMode === 'guaranteed') {
    const amount = round2(Number(input.guaranteedPrizePool));
    if (!Number.isFinite(amount) || amount < 1 || amount > 1_000_000) {
      return fail('Guaranteed prize pool must be between $1 and $1,000,000.');
    }
    guaranteedPool = amount;
  }
  const settings = db.settings;
  const finance = tournamentFinance(capacity, entryFee, settings, poolMode, guaranteedPool);
  const poolRule =
    poolMode === 'guaranteed'
      ? `Free entry ($0). Guaranteed Fixed Prize Pool: ${money(finance.pool)} is guaranteed and paid to the top finishers regardless of entrant count. The platform funds the full guaranteed pool.`
      : entryFee === 0
        ? 'Free entry ($0) reward tournament — top finishers earn Play Credits, RP and badges. No cash entry and no cash prize pool.'
        : `Entry fee ${money(entryFee)}. The platform fee (${settings.tournamentFeePct}%) is taken from the prize pool, so the pool is entrants × entry fee × (1 − ${settings.tournamentFeePct}%).`;
  const id = `t_${uid('new').slice(2, 8)}`;
  const gamertagLabel = gamertagRequirement(game).label;
  const payoutPercentLabel = split
    .map((part, index) => `${ordinal(index + 1)} ${pctLabel(part * 100)}`)
    .join(' / ');
  const structureLabel =
    poolMode === 'guaranteed' ? 'Guaranteed Fixed Prize Pool' : `Dynamic ${pctLabel(100 - settings.tournamentFeePct)} Pool`;
  const templateRuleLines: string[] = [];
  if (bracketTemplate) {
    templateRuleLines.push(
      `Tournament Builder template: ${bracketTemplate.name} — ${bracketModeLabel(bracketMode)}, max ${capacity} entrants · Format card: ${formatCard} · Win-and-Advance Single-Elimination bracket · Starts automatically with all registered teams at the scheduled date and time · Asynchronous bracket advancement · ${structureLabel} · Prize split (${split.length} paid places: ${payoutPercentLabel}).`,
    );
  }
  const templateDescription = bracketTemplate
    ? ` Bracket mode: ${bracketModeLabel(bracketMode)}. Format card: ${formatCard}. Team capacity: up to ${capacity} entrants; the bracket starts with every registered team at the scheduled date and time. Prize split (${split.length} paid places): ${payoutPercentLabel}.`
    : '';
  const sharedRules = [
    `${input.division} eligibility applies at registration lock.`,
    poolRule,
    'Matches must be played and a score reported within 2 hours (02:00:00) of acceptance. If no score is submitted when the 2-hour timer expires, both players automatically receive a 100% full refund ($0 fee).',
    'When both players or teams report or confirm the same score, funds release instantly and the winner advances immediately. Otherwise, the opponent has 10 minutes to confirm or dispute before the score auto-confirms at 00:00.',
    'Record every match in 720p or higher and keep your Twitch VOD until prizes are paid.',
    'One account per player. Sharing accounts, boosting, or collusion results in a ban and forfeiture of entry.',
  ];
  const tournament: Tournament = {
    id,
    title,
    tagline: input.tagline.trim() || bracketTagline(game.shortName, input.division, input.game, bracketMode),
    game: input.game,
    format,
    bracketMode,
    division: input.division,
    entryFee,
    capacity,
    grossEntries: finance.gross,
    platformFee: finance.fee,
    prizePool: finance.pool,
    prizePoolMode: poolMode,
    guaranteedPrizePool: guaranteedPool,
    prizeSplit: split,
    startsAt,
    description: `${bracketDescription(title, capacity, game.name, input.game, bracketMode, gamertagLabel)}${templateDescription}`,
    rules: [...bracketRuleLines(gamertagLabel, input.game, bracketMode), ...templateRuleLines, ...sharedRules],
    registeredPlayers: [],
    bracket: placeholderBracket(format, capacity, formatCard, input.game, bracketMode),
    featured: false,
    status: 'scheduled',
    ...(bracketTemplate ? { formatCard } : {}),
    ...(templateRef ? { templateId: templateRef } : {}),
    createdAt: now,
    createdInStaffConsole: true,
    ...(entryFee === 0 && poolMode !== 'guaranteed' ? { awards: DEFAULT_FREE_REWARDS.map((award) => ({ ...award })) } : {}),
  };
  const templateNote = bracketTemplate
    ? ` via Tournament Builder template "${bracketTemplate.name}" (${bracketModeLabel(bracketMode)} · ${bracketTemplate.formatCard} · max ${bracketTemplate.bracketSize} entrants)`
    : '';
  const paidPlacesNote = `${split.length} paid place${split.length === 1 ? '' : 's'} (${payoutPercentLabel})`;
  const next = withAudit(
    { ...db, tournaments: [tournament, ...db.tournaments] },
    {
      actionType: 'tournament.create',
      targetTable: 'tournaments',
      targetId: id,
      summary: `Created tournament "${title}" (${game.shortName}, Win-and-Advance ${format} · ${bracketModeLabel(bracketMode)}, $${entryFee} entry, max ${capacity} entrants, ${poolMode === 'guaranteed' ? `free entry · guaranteed ${money(finance.pool)} fixed prize pool funded by the platform` : entryFee === 0 ? 'free entry · Play Credits/RP/badges rewards' : 'dynamic prize pool'}, ${paidPlacesNote}, starts ${formatDateTime(startsAt)}; starts automatically with all registered teams)${templateNote}.`,
      reason,
      beforeState: null,
      afterState: {
        title,
        game: input.game,
        format,
        bracketMode,
        division: input.division,
        entryFee,
        capacity,
        startsAt,
        prizeSplit: split,
        prizePoolMode: poolMode,
        guaranteedPrizePool: guaranteedPool,
        prizePool: finance.pool,
        ...(templateRef ? { templateId: templateRef } : {}),
        ...(bracketTemplate ? { formatCard } : {}),
      },
    },
  );
  return ok(next, `"${title}" created. Use Launch when registration closes.`, 'success', id);
}

export function opSetTournamentStatus(db: AppDatabase, id: string, action: 'launch' | 'cancel', reason: string): OpResult {
  const denied = guard(db, 'tournaments.manage');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const tournament = db.tournaments.find((item) => item.id === id);
  if (!tournament) return fail('Tournament not found.');
  const now = Date.now();
  const before = { status: tournament.status ?? 'scheduled', startsAt: tournament.startsAt };
  if (action === 'launch') {
    if (tournament.status === 'live') return fail('This tournament is already live.');
    if (tournament.status === 'cancelled' || tournament.status === 'completed') return fail(`A ${tournament.status} tournament cannot be launched.`);
    if (tournament.registeredPlayers.length < 2) {
      return fail('At least 2 registered entrants are required to launch a bracket tournament.');
    }
    const launched = prepareTournamentLaunch(tournament, db.rules, now);
    const next = withAudit(
      { ...db, tournaments: db.tournaments.map((item) => (item.id === id ? launched : item)) },
      {
        actionType: 'tournament.launch',
        targetTable: 'tournaments',
        targetId: id,
        summary: `Launched tournament "${tournament.title}" — registration locked with ${tournament.registeredPlayers.length}/${tournament.capacity} entrants. ${launched.format} bracket armed (${launched.bracket.length} match slots, asynchronous advancement ${db.rules.asyncBracketAdvancement ? 'ON' : 'OFF'}).`,
        reason,
        beforeState: before,
        afterState: {
          status: 'live',
          startsAt: now,
          bracketMatches: launched.bracket.length,
          asyncBracketAdvancement: db.rules.asyncBracketAdvancement,
        },
      },
    );
    return ok(
      next,
      `"${tournament.title}" is live. ${launched.format} bracket armed — Round 1 match rooms are open.`,
      'success',
    );
  }
  if (tournament.status === 'cancelled') return fail('This tournament is already cancelled.');
  if (tournament.status === 'completed') return fail('Completed tournaments cannot be cancelled.');
  // 100% Mass Refund applies only before the event starts. Live events follow the no-refund policy.
  const beforeStart = (tournament.status ?? 'scheduled') === 'scheduled';
  const userEntry = tournament.registeredPlayers.find((player) => player.isUser);
  const refund = beforeStart && userEntry ? round2(tournament.entryFee) : 0;
  let next: AppDatabase = {
    ...db,
    tournaments: db.tournaments.map((item) => (item.id === id ? { ...item, status: 'cancelled' as const } : item)),
  };
  if (refund > 0) {
    // Restore the exact funding split: Play Credits back to Play Credits, cash back to cash.
    next = {
      ...next,
      wallet: refundSplit(next.wallet, refund, userEntry?.spend),
      transactions: [
        {
          id: uid('tx'),
          type: 'refund',
          title: `Tournament cancelled · 100% Mass Refund · ${tournament.title}`,
          detail: `Full entry refunded before start · ${tournament.division} · ${splitSentence(userEntry?.spend, refund)}`,
          amount: refund,
          status: 'Completed',
          createdAt: now,
          split: userEntry?.spend ?? undefined,
        },
        ...next.transactions,
      ],
    };
  }
  // Claw back VIP cashback that was credited when the cancelled entry was paid (pre-start refunds only).
  let cashbackReversed = 0;
  const cashbackDue = beforeStart && userEntry?.cashback && userEntry.cashback > 0 ? round2(userEntry.cashback) : 0;
  const cashbackBucket = userEntry?.cashbackBucket ?? null;
  if (beforeStart && cashbackDue > 0 && cashbackBucket) {
    const bucketBalance =
      cashbackBucket === 'play_credits' ? next.wallet.playCredits : next.wallet.available;
    cashbackReversed = round2(Math.max(0, Math.min(bucketBalance, cashbackDue)));
    if (cashbackReversed > 0) {
      next = {
        ...next,
        wallet:
          cashbackBucket === 'play_credits'
            ? { ...next.wallet, playCredits: round2(next.wallet.playCredits - cashbackReversed) }
            : { ...next.wallet, available: round2(next.wallet.available - cashbackReversed) },
        membership: {
          ...next.membership,
          cashbackEarned: Math.max(0, round2(next.membership.cashbackEarned - cashbackReversed)),
        },
        transactions: [
          {
            id: uid('tx'),
            type: 'adjustment',
            title: `Cashback reversed · ${tournament.title} cancelled`,
            detail: `${cashbackBucket === 'play_credits' ? 'Play Credits' : 'Available Cash'} · VIP cashback on the cancelled entry`,
            amount: -cashbackReversed,
            status: 'Completed',
            createdAt: now,
            bucket: cashbackBucket,
          },
          ...next.transactions,
        ],
      };
    }
  }
  next = withAudit(next, {
    actionType: 'tournament.cancel',
    targetTable: 'tournaments',
    targetId: id,
    summary: beforeStart
      ? `Cancelled tournament "${tournament.title}" before start — 100% Mass Refund${refund > 0 ? ` of ${money(refund)} entry fee` : ''}${cashbackReversed > 0 ? `, reversed ${money(cashbackReversed)} VIP cashback` : ''}.`
      : `Cancelled live tournament "${tournament.title}" — no refunds issued (entries are non-refundable once play starts).`,
    reason,
    beforeState: { ...before, timestamp: now },
    afterState: {
      status: 'cancelled',
      refunded: refund,
      cashback_reversed: cashbackReversed,
      mass_refund: beforeStart,
      refund_pct: beforeStart ? 100 : 0,
      timestamp: now,
    },
  });
  if (!beforeStart) {
    return ok(
      next,
      `"${tournament.title}" cancelled. Live tournament entries are non-refundable — no refunds issued.`,
      'warn',
    );
  }
  return ok(
    next,
    `"${tournament.title}" cancelled with 100% Mass Refund.${refund > 0 ? ` ${money(refund)} refunded to its original wallet buckets.` : ' No paid entry on file.'}${cashbackReversed > 0 ? ` ${money(cashbackReversed)} VIP cashback reversed.` : ''}`,
    'info',
  );
}

/* ------------------------------------------------------------------ */
/* Withdrawal review queue                                             */
/* ------------------------------------------------------------------ */

export interface WithdrawalReleaseInput {
  rail: PayoutRail;
  reference: string;
}

export function opReviewWithdrawal(
  db: AppDatabase,
  id: string,
  action: 'approve' | 'send_to_owner' | 'reject' | 'mark_paid',
  reason: string,
  payout?: WithdrawalReleaseInput,
): OpResult {
  const denied = guard(db, 'payouts.review');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason, 'review note');
  if (reasonError) return fail(reasonError);
  const item = db.withdrawals.find((entry) => entry.id === id);
  if (!item) return fail('Withdrawal request not found.');
  // Once Paid, a withdrawal is permanently locked so it can never be paid twice.
  if (item.status === 'Paid') {
    return fail('This withdrawal is already Paid and permanently locked — double payment is blocked.');
  }
  // Owner emergency circuit breaker: Approve and Mark Paid release actions stay locked.
  if (action === 'approve' || action === 'mark_paid') {
    const pauseNotice = withdrawalReleasePausedNotice(emergencyControlsOf(db.settings));
    if (pauseNotice) {
      return fail(`WITHDRAWAL_RELEASES_PAUSED: ${pauseNotice}`);
    }
  }
  const role = db.viewRole;
  const actor = staffActor(db, role);
  // Geo / VPN compliance gate: a restricted jurisdiction or active VPN/proxy blocks
  // approval and release, and every blocked attempt is logged in Compliance + Audit Log.
  if (action === 'approve' || action === 'mark_paid') {
    const locks = computeWithdrawalSafetyLocks(db, item);
    const geoLock = locks.find((lock) => lock.code === 'GEO_VPN_COMPLIANCE');
    if (geoLock) {
      const playerId = resolveWithdrawalPlayerId(db, item);
      const username = item.playerName ?? db.profile.username;
      const geo = evaluatePlayerGeoCompliance(db, playerId, username, 'withdrawal');
      const signature = `${geo.reason}:${geo.stateCode}:${geo.vpnFlag}`;
      const logged = recordGeoBlockedAttempt(db, {
        playerId,
        username,
        stateCode: geo.stateCode,
        vpnFlag: geo.vpnFlag,
        action: 'withdrawal_approval',
        reason: geo.reason ?? 'geo_hold',
        title: geo.title,
        message: geo.message,
        actor: { id: actor.id, name: actor.name, role },
        targetTable: 'withdrawals',
        targetId: item.id,
        signature,
      });
      return {
        ...fail(`${geoLock.label} — ${geo.message || geoLock.detail}`),
        next: logged,
      };
    }
  }
  // W-9 gate: players over the annual reporting threshold must have a Form W-9 on file
  // before their next withdrawal can be approved or released.
  if (action === 'approve' || action === 'mark_paid') {
    const w9Block = w9PayoutBlockReason(db, item.playerId ?? db.profile.id);
    if (w9Block) return fail(w9Block);
    // Hard safety locks: geo/VPN hold, open dispute / AI grace, discipline / ban risk,
    // duplicate payout handle and per-request ledger math must all be clear before approval or release.
    const hold = withdrawalHoldReason(db, item);
    if (hold) return fail(hold);
  }
  const threshold = db.settings.highDollarPayoutThreshold;
  const highValue = item.amount > threshold;
  const now = Date.now();
  const pending = item.status === 'Pending Review' || item.status === 'Pending Owner Approval';
  let nextStatus: WithdrawalStatus = item.status;
  let actionType = '';
  let summary = '';
  let message = '';
  let releaseRail: PayoutRail | null = null;
  let releaseReference: string | null = null;
  if (action === 'approve') {
    if (!pending) return fail(`This request is already ${item.status}.`);
    if (highValue && !can(role, 'payouts.high_value')) {
      return fail(`Withdrawals above ${money(threshold)} need Owner final approval. Send it to the Owner instead.`);
    }
    nextStatus = 'Approved';
    actionType = 'payout.approve';
    summary = `Approved ${money(item.amount)} ${item.method === 'paypal' ? 'PayPal' : 'Venmo'} withdrawal for ${item.playerName ?? 'player'} (net ${money(item.net)}).`;
    message = `${money(item.amount)} withdrawal for ${item.playerName ?? 'player'} approved.`;
  } else if (action === 'send_to_owner') {
    if (!highValue) return fail(`Only withdrawals above ${money(threshold)} go to the Owner. Approve standard requests directly.`);
    if (!pending) return fail(`This request is already ${item.status}.`);
    nextStatus = 'Pending Owner Approval';
    actionType = 'payout.escalate';
    summary = `Sent ${money(item.amount)} withdrawal for ${item.playerName ?? 'player'} to the Owner for final approval (above ${money(threshold)}).`;
    message = `Sent to Owner for final approval (above ${money(threshold)}).`;
  } else if (action === 'reject') {
    if (!pending) return fail(`Only pending requests can be rejected (this one is ${item.status}).`);
    nextStatus = 'Rejected';
    actionType = 'payout.reject';
    summary = `Rejected ${money(item.amount)} withdrawal for ${item.playerName ?? 'player'}.`;
    message = `Withdrawal for ${item.playerName ?? 'player'} rejected.${item.playerId === db.profile.id ? ` ${money(item.amount)} returned to Available Balance.` : ''}`;
  } else {
    if (item.status !== 'Approved') return fail('Approve the request before marking it paid.');
    if (highValue && !can(role, 'payouts.high_value')) return fail('Only the Owner can release high-dollar withdrawals.');
    if (!payout || !PAYOUT_RAILS.includes(payout.rail)) {
      return fail('Select PayPal, Venmo, ACH or Instant Payout as the external payout rail.');
    }
    const reference = String(payout.reference ?? '').trim();
    if (reference.length < 4) {
      return fail('Enter the External Payout Transaction / Reference ID (at least 4 characters) before marking this withdrawal Paid.');
    }
    if (reference.length > 80) {
      return fail('External Payout Transaction / Reference ID must be 80 characters or fewer.');
    }
    const duplicateRef = db.withdrawals.find(
      (entry) =>
        entry.id !== item.id &&
        entry.status === 'Paid' &&
        (entry.payoutReference ?? '').trim().toLowerCase() === reference.toLowerCase(),
    );
    if (duplicateRef) {
      return fail(
        `External Payout Reference ${reference} is already attached to Paid withdrawal ${duplicateRef.id} — double payment is blocked.`,
      );
    }
    releaseRail = payout.rail;
    releaseReference = reference;
    nextStatus = 'Paid';
    actionType = 'payout.mark_paid';
    summary = `Marked ${money(item.net)} withdrawal to ${item.playerName ?? 'player'} as paid via ${releaseRail} (external ref ${releaseReference}). Card permanently locked — double payment blocked and Treasury withdrawal API fee count synced.`;
    message = `Withdrawal to ${item.playerName ?? 'player'} marked as Paid via ${releaseRail} (ref ${releaseReference}). Card permanently locked.`;
  }
  const updated: WithdrawalRequest = {
    ...item,
    status: nextStatus,
    reviewedBy: action === 'mark_paid' ? item.reviewedBy ?? actor.name : actor.name,
    reviewedAt: now,
    reviewNote: reason.trim(),
    paidAt: nextStatus === 'Paid' ? now : item.paidAt ?? null,
    paidBy: nextStatus === 'Paid' ? `${actor.name} (${roleLabel(role)})` : item.paidBy ?? null,
    payoutReference: nextStatus === 'Paid' ? releaseReference : item.payoutReference ?? null,
    payoutRail: nextStatus === 'Paid' ? releaseRail : item.payoutRail ?? null,
  };
  let next: AppDatabase = {
    ...db,
    withdrawals: db.withdrawals.map((entry) => (entry.id === id ? updated : entry)),
  };
  // Keep the player's own wallet ledger and balance in sync with staff decisions.
  if (item.playerId === db.profile.id) {
    const methodLabel = item.method === 'paypal' ? 'PayPal' : 'Venmo';
    const ledgerStatus = action === 'approve' ? 'Processing' : action === 'mark_paid' ? 'Completed' : action === 'reject' ? 'Rejected' : null;
    if (ledgerStatus) {
      next = {
        ...next,
        transactions: next.transactions.map((tx) =>
          tx.type === 'withdrawal' && (tx.reference === item.id || (tx.status === 'Pending Review' && tx.amount === -item.amount))
            ? { ...tx, status: ledgerStatus, reference: item.id }
            : tx,
        ),
      };
    }
    if (action === 'reject') {
      next = {
        ...next,
        wallet: { ...next.wallet, available: round2(next.wallet.available + item.amount) },
        transactions: [
          {
            id: uid('tx'),
            type: 'refund',
            title: `Withdrawal reversed · ${methodLabel}`,
            detail: `Request ${item.id.replace(/_/g, '-').toUpperCase()} rejected by ${actor.name}`,
            amount: item.amount,
            status: 'Completed',
            createdAt: now,
          },
          ...next.transactions,
        ],
      };
    }
  }
  next = withAudit(next, {
    actionType,
    targetTable: 'withdrawals',
    targetId: id,
    summary,
    reason,
    beforeState: {
      status: item.status,
      reviewNote: item.reviewNote ?? null,
      paidAt: item.paidAt ?? null,
      payoutReference: item.payoutReference ?? null,
    },
    afterState: {
      status: nextStatus,
      reviewNote: reason.trim(),
      paidAt: updated.paidAt ?? null,
      payoutReference: updated.payoutReference ?? null,
      payoutRail: updated.payoutRail ?? null,
      paidBy: updated.paidBy ?? null,
    },
  });
  return ok(next, message, action === 'reject' ? 'warn' : 'success');
}

/**
 * Surface a GEO / VPN COMPLIANCE HOLD on the Withdrawals queue and record the blocked
 * approval once per player/geo signature so Compliance and Audit Log show the attempt.
 */
export function opLogWithdrawalGeoHold(db: AppDatabase, withdrawalId: string): OpResult {
  const denied = guard(db, 'payouts.review');
  if (denied) return fail(denied);
  const item = db.withdrawals.find((entry) => entry.id === withdrawalId);
  if (!item || !['Pending Review', 'Pending Owner Approval', 'Approved'].includes(item.status)) {
    return ok(db);
  }
  const playerId = resolveWithdrawalPlayerId(db, item);
  const username = item.playerName ?? db.profile.username;
  const geo = evaluatePlayerGeoCompliance(db, playerId, username, 'withdrawal');
  if (!geo.flagged) return ok(db);
  const signature = `${geo.reason}:${geo.stateCode}:${geo.vpnFlag}`;
  const alreadyLogged = db.auditLogs.some(
    (entry) =>
      entry.actionType === 'ACTION_BLOCKED_GEO' &&
      entry.targetTable === 'withdrawals' &&
      entry.targetId === item.id &&
      (entry.afterState as { geoSignature?: string } | null)?.geoSignature === signature,
  );
  if (alreadyLogged) return ok(db);
  const role = db.viewRole;
  const actor = staffActor(db, role);
  const next = recordGeoBlockedAttempt(db, {
    playerId,
    username,
    stateCode: geo.stateCode,
    vpnFlag: geo.vpnFlag,
    action: 'withdrawal_approval',
    reason: geo.reason ?? 'geo_hold',
    title: geo.title,
    message: geo.message,
    actor: { id: actor.id, name: actor.name, role },
    targetTable: 'withdrawals',
    targetId: item.id,
    signature,
  });
  return ok(next);
}

/* ------------------------------------------------------------------ */
/* Dispute & anti-cheat queue                                          */
/* ------------------------------------------------------------------ */

function finalizeUserMatch(db: AppDatabase, matchId: string, result: 'win' | 'loss'): AppDatabase {
  // Same settlement engine as the player flow: prizes to Available Cash and
  // (for active VIPs) cashback on completed paid matches.
  return settleH2hMatch(db, matchId, result, 'staff').db;
}

function voidUserMatch(db: AppDatabase, matchId: string, actorName: string): AppDatabase {
  const match = db.matches.find((item) => item.id === matchId);
  if (!match || match.status === 'voided' || match.status === 'cancelled') return db;
  const now = Date.now();
  const game = gameById(db.games, match.game);
  const refund = round2(captainEscrowAmount(match));
  const spend = captainSpendOf(match);
  const restored = restoreTeammateEntry(db, match, now);
  const teammateRefund = restored.amount;
  const teamNote =
    match.team && teammateRefund > 0
      ? ` · teammate ${match.team.teammateUsername} Split Entry share ${splitSentence(null, teammateRefund)} returned to their wallet`
      : '';
  return {
    ...restored.db,
    matches: restored.db.matches.map((item) =>
      item.id === matchId
        ? {
            ...item,
            status: 'voided' as const,
            result: null,
            ...(item.team
              ? {
                  team: {
                    ...item.team,
                    refundedAmount: round2(refund + teammateRefund),
                    refundedAt: now,
                  },
                }
              : {}),
          }
        : item,
    ),
    wallet: refundSplit(restored.db.wallet, refund, spend),
    transactions: [
      {
        id: uid('tx'),
        type: 'refund',
        title: 'Match voided · entry refunded',
        detail: `${game.shortName} · ${match.roomCode}${match.team ? ` · 2v2 Total Prize Pool ${money(match.team.totalPot)}` : ''} · ${splitSentence(spend, refund)}${teamNote} · resolved by ${actorName}`,
        amount: refund,
        status: 'Completed',
        createdAt: now,
        split: spend ?? undefined,
      },
      ...restored.db.transactions,
    ],
  };
}

export function opResolveDispute(db: AppDatabase, id: string, action: DisputeResolution | 'escalate', reason: string): OpResult {
  const denied = guard(db, 'disputes.resolve');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason, 'resolution note');
  if (reasonError) return fail(reasonError);
  const item = db.disputes.find((entry) => entry.id === id);
  if (!item) return fail('Dispute not found.');
  if (item.status === 'resolved' || item.status === 'voided') return fail('This dispute is already closed.');
  const role = db.viewRole;
  // Escalated cases moved to the Manager queue: Support Agents can no longer rule on them.
  if (action !== 'escalate' && item.status === 'escalated' && role !== 'manager' && role !== 'owner') {
    return fail('Manager override required: escalated disputes can only be ruled on by a Manager or the Owner.');
  }
  const actor = staffActor(db, role);
  const now = Date.now();
  if (action === 'escalate') {
    if (!can(role, 'disputes.escalate')) return fail('Only Support Agents escalate cases to a Manager.');
    if (item.status !== 'open') return fail('Only open disputes can be escalated.');
    const next = withAudit(
      {
        ...db,
        disputes: db.disputes.map((entry) =>
          entry.id === id
            ? {
                ...entry,
                status: 'escalated' as const,
                escalatedAt: now,
                escalatedBy: actor.name,
                messages: [
                  ...entry.messages,
                  { id: uid('dm'), sender: 'support' as const, senderName: actor.name, body: `Escalated to Manager: ${reason.trim()}`, at: now },
                ],
              }
            : entry,
        ),
      },
      {
        actionType: 'dispute.escalate',
        targetTable: 'disputes',
        targetId: id,
        summary: `Escalated dispute ${id} (${item.game} · ${item.format}) to Manager.`,
        reason,
        beforeState: { status: item.status },
        afterState: { status: 'escalated', escalatedBy: actor.name },
      },
    );
    return ok(next, 'Dispute escalated to a Manager. It now appears in the Manager queue.', 'info');
  }
  const resolution: DisputeResolution = action;
  if (resolution === 'confirm_cheater') {
    return fail('Use Confirm Cheater — Ban & Forfeit Balance to ban the player, cancel withdrawals and forfeit the balance.');
  }
  const isPenalty = resolution === 'award_a_penalize_b' || resolution === 'award_b_penalize_a';
  const nextStatus = resolution === 'void_refund' ? 'voided' : 'resolved';
  const winnerSide =
    resolution === 'award_a' || resolution === 'award_a_penalize_b'
      ? 'A'
      : resolution === 'award_b' || resolution === 'award_b_penalize_a'
        ? 'B'
        : null;
  const loser =
    resolution === 'award_a_penalize_b'
      ? item.playerB
      : resolution === 'award_b_penalize_a'
        ? item.playerA
        : null;
  const winnerName = winnerSide === 'A' ? item.playerA.username : winnerSide === 'B' ? item.playerB.username : null;
  const userIsA = item.playerA.id === db.profile.id;
  const userInMatch = userIsA || item.playerB.id === db.profile.id;
  const userWon = winnerSide === 'A' ? userIsA : winnerSide === 'B' ? !userIsA : false;
  const isBracketCaseEarly = Boolean(item.tournamentId && item.bracketMatchId);
  const awardPreview =
    winnerSide && !isBracketCaseEarly ? computeDisputeAwardLedger(db, item, winnerSide) : null;
  let ledgerSummary: string | null =
    resolution === 'void_refund'
      ? `${money(item.entryFee)} entry fee refunded to its original wallet buckets (match voided; no platform fee).`
      : (awardPreview?.summary ?? null);
  let ledgerAdjustment: DisputeLedgerAdjustment | null =
    resolution === 'void_refund'
      ? {
          kind: 'void',
          pot: round2(item.pot),
          platformFeePct: db.settings.h2hFeePct,
          platformFee: 0,
          netPrize: 0,
          refundUser: item.entryFee,
        }
      : awardPreview
        ? {
            kind: 'award',
            winnerSide,
            winnerName,
            winnerUsername: winnerName,
            pot: awardPreview.pot,
            platformFeePct: awardPreview.platformFeePct,
            platformFee: awardPreview.platformFee,
            netPrize: awardPreview.netPrize,
            userWalletDelta: 0,
            teamMode: awardPreview.teamMode,
            captainSharePct: awardPreview.captainSharePct,
            teammateSharePct: awardPreview.teammateSharePct,
            captainPayout: awardPreview.captainPayout,
            teammatePayout: awardPreview.teammatePayout,
          }
        : null;
  const messageBody =
    resolution === 'void_refund'
      ? `Case voided and both entries refunded: ${reason.trim()}`
      : isPenalty && loser
        ? `Win awarded to ${winnerName}. False-report strike issued to ${loser.username}: ${reason.trim()}`
        : `Win awarded to ${winnerName}: ${reason.trim()}`;
  let next: AppDatabase = {
    ...db,
    disputes: db.disputes.map((entry) =>
      entry.id === id
        ? {
            ...entry,
            status: nextStatus,
            resolution,
            resolutionNote: reason.trim(),
            resolvedBy: actor.name,
            resolvedByRole: role,
            resolvedAt: now,
            messages: [
              ...entry.messages,
              {
                id: uid('dm'),
                sender: 'support' as const,
                senderName: actor.name,
                body: messageBody,
                at: now,
              },
            ],
          }
        : entry,
    ),
    antiCheatFlags: db.antiCheatFlags.map((flag) =>
      flag.disputeId === id || (item.matchId && flag.matchId === item.matchId) ? { ...flag, resolved: true } : flag,
    ),
  };
  // Bracket score disputes: award the match to a player, or void it and reset the match room for a replay.
  let bracketEvents: TournamentEvent[] = [];
  const isBracketCase = Boolean(item.tournamentId && item.bracketMatchId);
  if (isBracketCase) {
    const bracketResolution =
      resolution === 'void_refund'
        ? 'void_refund'
        : resolution === 'award_a' || resolution === 'award_a_penalize_b'
          ? 'award_a'
          : 'award_b';
    const res = resolveBracketDispute(next, item, bracketResolution, now);
    next = res.db;
    bracketEvents = res.events;
  }
  if (userInMatch && item.matchId) {
    const localMatch = next.matches.find((match) => match.id === item.matchId);
    const matchActive = Boolean(
      localMatch && !['completed', 'voided', 'cancelled'].includes(localMatch.status),
    );
    if (resolution !== 'void_refund' && localMatch && matchActive) {
      next = reconcileMatchEconomics(next, localMatch);
    }
    next = resolution === 'void_refund'
      ? voidUserMatch(next, item.matchId, actor.name)
      : finalizeUserMatch(next, item.matchId, userWon ? 'win' : 'loss');
    if (resolution !== 'void_refund' && winnerSide && !userWon && matchActive) {
      const credited = creditMockMatchWinner(next, item, winnerSide, now);
      next = credited.db;
      ledgerSummary = credited.summary;
      ledgerAdjustment = credited.adjustment;
    } else if (resolution !== 'void_refund' && winnerSide && userWon && matchActive && awardPreview) {
      ledgerSummary = awardPreview.summary;
      if (ledgerAdjustment) {
        ledgerAdjustment = { ...ledgerAdjustment, userWalletDelta: awardPreview.userWalletDelta };
      }
    }
  }
  // Penalty resolutions: run the Owner-configured strike ladder against the
  // player confirmed to have submitted the false result.
  let penaltyAfter: Record<string, unknown> | null = null;
  let penaltyToast = '';
  if (isPenalty && loser) {
    const applied = applyFalseReportStrike(next, {
      playerId: loser.id || `guest:${loser.username}`,
      username: loser.username,
      matchId: item.matchId ?? null,
      disputeId: item.id,
      reference: `dispute:${item.id}`,
      reason: `False score report confirmed in dispute ${item.id}: ${reason.trim()}`,
      actorName: actor.name,
      actorRole: role,
    });
    next = applied.db;
    const strike = applied.strike;
    const parts: string[] = [];
    if (strike.fineCharged > 0) parts.push(`${money(strike.fineCharged)} fine`);
    if (strike.forfeited > 0) parts.push(`${money(strike.forfeited)} balance forfeited`);
    parts.push(`-${strike.srDeduction} SR`);
    if (strike.banned) parts.push('permanent ban + blacklist');
    else if (strike.suspensionDays) parts.push(`${strike.suspensionDays}-day suspension`);
    else parts.push('warning only');
    penaltyToast = ` ${loser.username}: ${strike.tierLabel} — ${parts.join(', ')}.`;
    penaltyAfter = {
      penalizedPlayer: loser.username,
      penalizedPlayerId: loser.id,
      strikeId: strike.id,
      tier: strike.tierLabel,
      fineType: strike.fineType,
      fineValue: strike.fineValue,
      fineCharged: strike.fineCharged,
      balanceForfeited: strike.forfeited,
      srDeduction: strike.srDeduction,
      action: strike.action,
      suspensionDays: strike.suspensionDays,
      suspendedUntil: strike.suspendedUntil,
      banned: strike.banned,
      blacklist: strike.blacklist,
      timestamp: now,
    };
  }
  if (ledgerSummary) {
    next = {
      ...next,
      disputes: next.disputes.map((entry) =>
        entry.id === id ? { ...entry, ledgerSummary } : entry,
      ),
    };
  }
  next = withAudit(next, {
    actionType: 'dispute.resolve',
    targetTable: 'disputes',
    targetId: id,
    summary:
      resolution === 'void_refund'
        ? `Dispute ${id}: match voided and entries refunded to both players. ${ledgerSummary ?? ''}`.trim()
        : `${isPenalty && loser ? `Dispute ${id}: win awarded to ${winnerName}; false-report ${penaltyAfter?.tier ?? 'strike'} issued to ${loser.username}.` : `Dispute ${id}: win awarded to ${winnerName} (${winnerSide === 'A' ? item.playerA.username : item.playerB.username}).`}${ledgerSummary ? ` Ledger: ${ledgerSummary}` : ''}`,
    reason,
    beforeState: {
      status: item.status,
      falseReportStrikes: {
        [item.playerA.username]: falseReportStrikeCount(db, item.playerA.id, item.playerA.username),
        [item.playerB.username]: falseReportStrikeCount(db, item.playerB.id, item.playerB.username),
      },
      timestamp: now,
    },
    afterState: {
      status: nextStatus,
      resolution,
      ...(ledgerSummary ? { ledgerSummary } : {}),
      ...(ledgerAdjustment ? { ledgerAdjustment } : {}),
      ...(resolution !== 'void_refund' && userInMatch
        ? {
            maxEligibleRightNow: computeWithdrawalEligibilityQuote(next, next.profile.id).maxRequest,
            walletAfter: round2((next.wallet.unplayedDeposit ?? 0) + next.wallet.available + next.wallet.playCredits),
          }
        : {}),
      ...(penaltyAfter ? { penalty: penaltyAfter } : {}),
      timestamp: now,
    },
  });
  // Close the linked support flag / staff-card thread as part of the dispute ruling.
  const resolvedRoomKey =
    item.staffCard?.roomKey ??
    (item.tournamentId && item.bracketMatchId
      ? tournamentRoomKey(item.tournamentId, item.bracketMatchId)
      : item.matchId
        ? h2hRoomKey(item.matchId)
        : null);
  if (resolvedRoomKey) {
    const ownsFlag = (flag: { roomKey: string; resolvedAt?: number | null; disputeCaseId?: string | null }) =>
      flag.roomKey === resolvedRoomKey &&
      !flag.resolvedAt &&
      (!flag.disputeCaseId || flag.disputeCaseId === item.id);
    if (next.chat.adminFlags.some(ownsFlag)) {
      next = {
        ...next,
        chat: {
          ...next.chat,
          adminFlags: next.chat.adminFlags.map((flag) =>
            ownsFlag(flag)
              ? {
                  ...flag,
                  resolvedAt: now,
                  resolvedBy: actor.name,
                  resolvedByRole: role,
                  resolutionTag: flag.resolutionTag ?? 'Escalated to AI Dispute',
                  resolutionNote: flag.resolutionNote ?? `Dispute ${id} ${nextStatus}.`,
                }
              : flag,
          ),
        },
      };
    }
  }
  const tail = isBracketCase
    ? resolution === 'void_refund'
      ? ' Bracket match reset — both players replay with a fresh match clock.'
      : ` ${winnerName} advances in the bracket.`
    : userInMatch
      ? resolution === 'void_refund'
        ? ` ${money(item.entryFee)} entry fee refunded to its original wallet buckets.`
        : userWon
          ? ' Prize and Skill Rating updated.'
          : ' Skill Rating updated.'
      : '';
  const released = bracketEvents.find((ev): ev is Extract<TournamentEvent, { type: 'rewards_released' }> => ev.type === 'rewards_released');
  const rewardTail = released ? ` Tournament finalized — ${released.userPlace ? `you placed #${released.userPlace}. ${released.note}` : `${released.champion ?? 'The champion'} takes the title.`}` : '';

  // Post the ruling to the private match room so the permanent transcript explains the lock.
  if (isBracketCase && item.tournamentId && item.bracketMatchId) {
    const roomBody =
      resolution === 'void_refund'
        ? 'Admin voided the dispute — entries refunded and the bracket match is reset for a replay.'
        : `Admin resolved the dispute — win awarded to ${winnerName ?? 'the winner'}. Chat is now read-only.`;
    next = withPrivateSystemMessage(next, tournamentRoomKey(item.tournamentId, item.bracketMatchId), roomBody, now);
  } else if (item.matchId) {
    const roomBody =
      resolution === 'void_refund'
        ? 'Admin resolved the dispute — match voided and entries refunded. Chat is now read-only.'
        : `Admin resolved the dispute — win awarded to ${winnerName ?? 'the winner'}. Chat is now read-only.`;
    next = withPrivateSystemMessage(next, h2hRoomKey(item.matchId), roomBody, now);
  }
  return ok(
    next,
    isBracketCase
      ? resolution === 'void_refund'
        ? `Bracket match voided — replay scheduled.${tail}`
        : `Bracket win awarded to ${winnerName}.${tail}${penaltyToast}${rewardTail}`
      : resolution === 'void_refund'
        ? `Match voided and both entries refunded.${tail}`
        : `Win awarded to ${winnerName}.${tail}${penaltyToast}`,
    'success',
  );
}

export function opConfirmCheater(
  db: AppDatabase,
  disputeId: string,
  side: 'A' | 'B',
  reason: string,
): OpResult {
  const denied = guard(db, 'disputes.resolve');
  if (denied) return fail(denied);
  if (!can(db.viewRole, 'enforcement.manage')) {
    return fail('Owner/Manager action required: only the Owner or a Manager can confirm a cheater and forfeit a balance.');
  }
  const reasonError = requireReason(reason, 'cheater confirmation note');
  if (reasonError) return fail(reasonError);
  const item = db.disputes.find((entry) => entry.id === disputeId);
  if (!item) return fail('Dispute not found.');
  if (item.status === 'resolved' || item.status === 'voided') {
    return fail('This dispute is already closed.');
  }
  const role = db.viewRole;
  const actor = staffActor(db, role);
  const now = Date.now();
  const preview = previewCheaterAction(db, item, side);
  const beforeLogs = preview.disciplineLogCount;
  const token = `dispute:${disputeId}:${side}`;
  if (db.auditLogs.some((entry) => entry.actionType === 'dispute.confirm_cheater' && entry.reason === reason.trim() && (entry.afterState as { token?: string } | null)?.token === token)) {
    return fail('This cheater confirmation is already recorded.');
  }
  const custody = confirmCheaterCustody(db, item, side, {
    reason: reason.trim(),
    actorName: actor.name,
    actorRole: role,
    now,
  });
  const culprit = preview.culprit;
  const opponent = preview.opponent;
  const messageBody = `Cheater confirmed — @${culprit.username} banned and remaining balance transferred to TOS-Forfeited Fraud/Cheat Balances. ${custody.matchOutcome} ${custody.cancelledWithdrawalIds.length > 0 ? `${custody.cancelledWithdrawalIds.length} open withdrawal request(s) auto-cancelled.` : 'No open withdrawals.'} Reason: ${reason.trim()}`;
  let next: AppDatabase = {
    ...custody.db,
    disputes: custody.db.disputes.map((entry) =>
      entry.id === disputeId
        ? {
            ...entry,
            status: 'resolved' as const,
            resolution: 'confirm_cheater' as const,
            resolutionNote: reason.trim(),
            resolvedBy: actor.name,
            resolvedByRole: role,
            resolvedAt: now,
            ledgerSummary: custody.summary,
            cheaterId: culprit.id || null,
            cheaterUsername: culprit.username,
            forfeitedAmount: custody.forfeited,
            messages: [
              ...entry.messages,
              { id: uid('dm'), sender: 'support' as const, senderName: actor.name, body: messageBody, at: now },
            ],
          }
        : entry,
    ),
    antiCheatFlags: custody.db.antiCheatFlags.map((flag) =>
      flag.disputeId === disputeId || (item.matchId && flag.matchId === item.matchId)
        ? { ...flag, resolved: true }
        : flag,
    ),
  };
  const resolvedRoomKey = item.staffCard?.roomKey ?? (item.matchId ? h2hRoomKey(item.matchId) : null);
  if (resolvedRoomKey) {
    const ownsFlag = (flag: { roomKey: string; resolvedAt?: number | null; disputeCaseId?: string | null }) =>
      flag.roomKey === resolvedRoomKey &&
      !flag.resolvedAt &&
      (!flag.disputeCaseId || flag.disputeCaseId === item.id);
    if (next.chat.adminFlags.some(ownsFlag)) {
      next = {
        ...next,
        chat: {
          ...next.chat,
          adminFlags: next.chat.adminFlags.map((flag) =>
            ownsFlag(flag)
              ? {
                  ...flag,
                  resolvedAt: now,
                  resolvedBy: actor.name,
                  resolvedByRole: role,
                  resolutionTag: flag.resolutionTag ?? 'Escalated to AI Dispute',
                  resolutionNote: flag.resolutionNote ?? `Dispute ${disputeId} resolved — cheater banned & balance forfeited.`,
                }
              : flag,
          ),
        },
      };
    }
  }
  next = withAudit(next, {
    actionType: 'dispute.confirm_cheater',
    targetTable: 'disputes',
    targetId: disputeId,
    summary: `Dispute ${disputeId}: @${culprit.username} confirmed cheater — banned, ${money(custody.forfeited)} forfeited to TOS-Forfeited Fraud/Cheat Balances, ${custody.cancelledWithdrawalIds.length} open withdrawal(s) cancelled (${money(custody.cancelledTotal)}). Ledger: ${custody.matchOutcome}`,
    reason,
    beforeState: {
      status: item.status,
      cheater: culprit.username,
      cheaterId: culprit.id,
      walletBalance: preview.walletBalance,
      disciplineLogs: beforeLogs,
      openWithdrawals: preview.openWithdrawals.length,
      openWithdrawalTotal: preview.openWithdrawalTotal,
      matchStatus: preview.matchStatus,
      timestamp: now,
    },
    afterState: {
      token,
      status: 'resolved',
      resolution: 'confirm_cheater',
      cheaterId: culprit.id,
      cheaterUsername: culprit.username,
      banned: true,
      forfeited: custody.forfeited,
      forfeitedTo: 'TOS-Forfeited Fraud/Cheat Balances',
      cancelledWithdrawals: custody.cancelledWithdrawalIds,
      cancelledTotal: custody.cancelledTotal,
      disciplineLogs: beforeLogs + 1,
      enforcementId: custody.enforcementId,
      opponentAwarded: opponent.username,
      matchSettled: custody.matchSettled,
      ledgerAdjustment: custody.ledgerAdjustment,
      ledgerSummary: custody.summary,
      timestamp: now,
    },
  });
  if (item.matchId) {
    next = withPrivateSystemMessage(
      next,
      h2hRoomKey(item.matchId),
      `Admin confirmed cheating — @${culprit.username} banned, balance forfeited, and match awarded to @${opponent.username}. Chat is now read-only.`,
      now,
    );
  }
  return ok(
    next,
    `@${culprit.username} banned. ${money(custody.forfeited)} forfeited to TOS-Forfeited Fraud/Cheat Balances · ${custody.cancelledWithdrawalIds.length} open withdrawal(s) cancelled · discipline tracker +1. ${custody.matchOutcome}`,
    'success',
    custody.enforcementId,
  );
}

export function opIssueEnforcement(
  db: AppDatabase,
  input: { playerId?: string; username: string; type: Enforcement['type']; reason: string; days?: number },
  note: string,
): OpResult {
  const denied = guard(db, 'enforcement.manage');
  if (denied) return fail(denied);
  const reasonError = requireReason(note, 'reason');
  if (reasonError) return fail(reasonError);
  if (!input.username.trim()) return fail('Pick a player first.');
  const username = input.username.trim();
  const actor = staffActor(db, db.viewRole);
  const now = Date.now();
  const days = input.type === 'suspend' ? Math.max(1, Math.round(input.days ?? 7)) : 0;
  const enforcement: Enforcement = {
    id: uid('enf'),
    playerId: input.playerId ?? `guest:${username}`,
    username,
    type: input.type,
    reason: input.reason.trim() || note.trim(),
    expiresAt: input.type === 'suspend' ? now + days * 86_400_000 : null,
    active: true,
    issuedBy: actor.name,
    issuedByRole: db.viewRole,
    createdAt: now,
  };
  const label = input.type === 'ban' ? 'Permanent ban' : input.type === 'suspend' ? `${days}-day suspension` : 'Official warning';
  const next = withAudit(
    { ...db, enforcements: [enforcement, ...db.enforcements] },
    {
      actionType: 'enforcement.issue',
      targetTable: 'enforcements',
      targetId: enforcement.id,
      summary: `${label} issued to ${username} — ${enforcement.reason}`,
      reason: note,
      beforeState: null,
      afterState: { type: enforcement.type, expiresAt: enforcement.expiresAt, username },
    },
  );
  return ok(next, `${username}: ${label.toLowerCase()} recorded.`, 'success', enforcement.id);
}

export function opReviewFlag(db: AppDatabase, flagId: string, resolved: boolean): OpResult {
  const denied = guard(db, 'disputes.resolve');
  if (denied) return fail(denied);
  const flag = db.antiCheatFlags.find((item) => item.id === flagId);
  if (!flag) return fail('Signal not found.');
  const next = withAudit(
    { ...db, antiCheatFlags: db.antiCheatFlags.map((item) => (item.id === flagId ? { ...item, resolved } : item)) },
    {
      actionType: 'flag.review',
      targetTable: 'anti_cheat_flags',
      targetId: flagId,
      summary: `${resolved ? 'Cleared' : 'Reopened'} anti-cheat signal "${flag.type.replace(/_/g, ' ')}" for ${flag.username}.`,
      reason: resolved ? 'Reviewed against VOD and chat logs — no further action.' : 'Reopened for a second review.',
      beforeState: { resolved: flag.resolved },
      afterState: { resolved },
    },
  );
  return ok(next, `Signal ${resolved ? 'cleared' : 'reopened'}.`, 'info');
}

/* ------------------------------------------------------------------ */
/* Staff roster (HR / Owner)                                           */
/* ------------------------------------------------------------------ */

export function opInviteStaff(
  db: AppDatabase,
  input: { name: string; email: string; role: StaffMember['role'] },
  reason: string,
): OpResult {
  const denied = guard(db, 'staff.manage');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const name = input.name.trim();
  if (name.length < 2 || name.length > 60) return fail('Enter the staff member\'s full name (2–60 characters).');
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Enter a valid work email.');
  if (db.staff.some((member) => member.email.toLowerCase() === email)) return fail('A staff member with this email already exists.');
  if (!['manager', 'support', 'hr'].includes(input.role)) return fail('Invites can assign Manager, Support or HR roles.');
  const now = Date.now();
  const member: StaffMember = {
    id: uid('s'),
    name,
    email,
    role: input.role,
    status: 'invited',
    shift: 'Unassigned · pending onboarding',
    ticketsResolved: 0,
    avgResolutionMins: 0,
    invitedAt: now,
    lastActiveAt: now,
  };
  const next = withAudit(
    { ...db, staff: [...db.staff, member] },
    {
      actionType: 'staff.invite',
      targetTable: 'staff',
      targetId: member.id,
      summary: `Invited ${name} as ${roleLabel(input.role)} (${email}).`,
      reason,
      beforeState: null,
      afterState: { role: member.role, status: member.status, email },
    },
  );
  return ok(next, `Invite sent to ${name} (${roleLabel(input.role)}).`, 'success', member.id);
}

export function opUpdateStaffRole(db: AppDatabase, id: string, role: StaffMember['role'], reason: string): OpResult {
  const denied = guard(db, 'staff.manage');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const target = db.staff.find((member) => member.id === id);
  if (!target) return fail('Staff member not found.');
  if (target.role === 'owner') return fail('The Owner account role cannot be changed here.');
  if (!['manager', 'support', 'hr'].includes(role)) return fail('Role must be Manager, Support or HR.');
  if (target.role === role) return fail(`${target.name} already has the ${roleLabel(role)} role.`);
  const updated: StaffMember = { ...target, role };
  const next = withAudit(
    { ...db, staff: db.staff.map((member) => (member.id === id ? updated : member)) },
    {
      actionType: 'staff.role_update',
      targetTable: 'staff',
      targetId: id,
      summary: `Changed ${target.name}'s role from ${roleLabel(target.role)} to ${roleLabel(role)}.`,
      reason,
      beforeState: { role: target.role },
      afterState: { role },
    },
  );
  return ok(next, `${target.name} is now ${roleLabel(role)}.`, 'success');
}

export function opSetStaffStatus(db: AppDatabase, id: string, status: StaffStatus, reason: string): OpResult {
  const denied = guard(db, 'staff.manage');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);
  const target = db.staff.find((member) => member.id === id);
  if (!target) return fail('Staff member not found.');
  if (target.role === 'owner') return fail('The Owner account cannot be suspended.');
  if (target.status === status) return fail(`${target.name} is already ${status}.`);
  const wasInvited = target.status === 'invited';
  const updated: StaffMember = { ...target, status };
  const next = withAudit(
    { ...db, staff: db.staff.map((member) => (member.id === id ? updated : member)) },
    {
      actionType: status === 'suspended' ? 'staff.suspend' : 'staff.reactivate',
      targetTable: 'staff',
      targetId: id,
      summary: status === 'suspended'
        ? `Suspended ${target.name} (${roleLabel(target.role)}).`
        : wasInvited
          ? `Activated staff account for ${target.name} (${roleLabel(target.role)}).`
          : `Reactivated ${target.name} (${roleLabel(target.role)}).`,
      reason,
      beforeState: { status: target.status },
      afterState: { status },
    },
  );
  return ok(next, status === 'suspended' ? `${target.name} suspended.` : `${target.name} activated.`, status === 'suspended' ? 'warn' : 'success');
}

/* ------------------------------------------------------------------ */
/* KYC / 18+ verification (HR)                                         */
/* ------------------------------------------------------------------ */

export function opReviewKyc(db: AppDatabase, id: string, decision: 'approved' | 'rejected', note: string): OpResult {
  const denied = guard(db, 'kyc.review');
  if (denied) return fail(denied);
  const reasonError = requireReason(note, 'review note');
  if (reasonError) return fail(reasonError);
  const record = db.kycRecords.find((item) => item.id === id);
  if (!record) return fail('KYC record not found.');
  if (record.status !== 'pending') return fail(`This record is already ${record.status}.`);
  // State residence never blocks signup, KYC or free play: per-state mode permissions
  // decide which paid modes a state can access, and VPN / geolocation checks guard paid actions.
  if (decision === 'approved' && record.age < 18) {
    return fail('Cannot approve: the document shows the applicant is under 18.');
  }
  const actor = staffActor(db, db.viewRole);
  const now = Date.now();
  const updated: KycRecord = { ...record, status: decision, reviewedBy: actor.name, reviewedAt: now, note: note.trim() };
  const next = withAudit(
    {
      ...db,
      kycRecords: db.kycRecords.map((item) => (item.id === id ? updated : item)),
      profile: record.playerId === db.profile.id
        ? { ...db.profile, kycStatus: decision === 'approved' ? 'verified' : 'rejected' }
        : db.profile,
    },
    {
      actionType: decision === 'approved' ? 'kyc.approve' : 'kyc.reject',
      targetTable: 'profiles',
      targetId: record.username,
      summary: `${decision === 'approved' ? 'Approved' : 'Rejected'} KYC for ${record.username} (${record.stateCode}, age ${record.age}).`,
      reason: note,
      beforeState: { kyc_status: record.status },
      afterState: { kyc_status: decision === 'approved' ? 'verified' : 'rejected' },
    },
  );
  return ok(next, `${record.username}: KYC ${decision}.`, decision === 'approved' ? 'success' : 'info');
}

/* ------------------------------------------------------------------ */
/* Support tickets                                                     */
/* ------------------------------------------------------------------ */

export function opResolveTicket(db: AppDatabase, id: string, reason: string): OpResult {
  const denied = guard(db, 'tickets.manage');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason, 'resolution note');
  if (reasonError) return fail(reasonError);
  const ticket = db.supportTickets.find((item) => item.id === id);
  if (!ticket) return fail('Ticket not found.');
  if (ticket.status === 'resolved') return fail('This ticket is already resolved.');
  const actor = staffActor(db, db.viewRole);
  const now = Date.now();
  const updated = {
    ...ticket,
    status: 'resolved' as const,
    resolvedAt: now,
    assigneeId: ticket.assigneeId ?? actor.id,
    assigneeName: ticket.assigneeName ?? actor.name,
  };
  const next = withAudit(
    {
      ...db,
      supportTickets: db.supportTickets.map((item) => (item.id === id ? updated : item)),
      staff: db.staff.map((member) => {
        if (member.id !== actor.id) return member;
        const minutes = Math.max(1, Math.round((now - ticket.openedAt) / 60_000));
        const resolvedCount = member.ticketsResolved + 1;
        const avgResolutionMins = Math.round(
          (member.avgResolutionMins * member.ticketsResolved + minutes) / resolvedCount,
        );
        return { ...member, ticketsResolved: resolvedCount, avgResolutionMins, lastActiveAt: now };
      }),
    },
    {
      actionType: 'ticket.resolve',
      targetTable: 'support_tickets',
      targetId: id,
      summary: `Resolved support ticket "${ticket.subject}" for ${ticket.player}.`,
      reason,
      beforeState: { status: 'open' },
      afterState: { status: 'resolved', assignee: updated.assigneeName },
    },
  );
  return ok(next, `Ticket "${ticket.subject}" resolved.`, 'success');
}

/* ------------------------------------------------------------------ */
/* Treasury & CPA Tax (Owner only)                                     */
/* ------------------------------------------------------------------ */

export interface OwnerTransferInput {
  /** Calendar month the profit belongs to (`YYYY-MM`). Defaults to the current month. */
  monthKey?: string;
  /** Amount to sweep; defaults to the full available profit for that month. */
  amount?: number;
  note?: string;
  /** Optional bank wire / ACH confirmation or trace ID from the Operating bank statement. */
  bankReference?: string;
}

/** Log an Owner transfer (sweep) from the Player Custody account to the Operating account. */
export function opRecordOwnerTransfer(
  db: AppDatabase,
  input: OwnerTransferInput,
  reason: string,
): OpResult {
  if (db.viewRole !== 'owner') {
    return fail('Owner access required: only the platform Owner can record transfers out of the Player Custody account.');
  }
  const denied = guard(db, 'treasury.view');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason, 'transfer note');
  if (reasonError) return fail(reasonError);

  const now = Date.now();
  const targetKey = input.monthKey?.trim() || toMonthKey(now);
  const ledger = buildMonthlyLedger(db, now);
  const row = ledger.find((entry) => entry.monthKey === targetKey);
  if (!row) return fail('Choose a month in the current calendar year.');
  if (row.isFuture) return fail(`${row.monthName} ${row.year} has not started yet — no profit is available to transfer.`);
  if (row.netProfit <= 0) {
    return fail(`${row.monthName} ${row.year} has no net profit available to transfer.`);
  }
  const available = row.availableToTransfer;
  if (available <= 0.004) {
    return fail(`${row.monthName} ${row.year} profit has already been fully transferred to the Operating account.`);
  }
  const requested = input.amount === undefined ? available : round2(Number(input.amount));
  if (!Number.isFinite(requested) || requested <= 0) {
    return fail('Transfer amount must be greater than $0.00.');
  }
  if (requested > available + 0.004) {
    return fail(`Transfer amount cannot exceed the ${row.monthName} ${row.year} available profit of ${money(available)}.`);
  }
  const amount = Math.min(available, requested);

  const actor = staffActor(db, db.viewRole);
  const monthTransfers = db.treasury.transfers.filter((transfer) => transfer.monthKey === targetKey).length;
  const bankReference = (input.bankReference ?? '').trim().slice(0, 80);
  const transfer: OwnerTransfer = {
    id: uid('otr'),
    monthKey: targetKey,
    amount,
    transferredAt: now,
    transferredBy: `${actor.name} (${roleLabel(db.viewRole)})`,
    reference: `SWEEP-${targetKey.replace('-', '')}-${String(monthTransfers + 1).padStart(3, '0')}`,
    note: (input.note ?? reason).trim(),
    ...(bankReference ? { bankReference } : {}),
  };
  const treasury = {
    ...db.treasury,
    transfers: [transfer, ...db.treasury.transfers],
  };
  const next = withAudit(
    { ...db, treasury },
    {
      actionType: 'treasury.owner_transfer',
      targetTable: 'treasury_transfers',
      targetId: transfer.id,
      summary: `Recorded Owner transfer of ${money(amount)} for ${row.monthName} ${row.year} profit from the Player Custody account to the Operating account (ref ${transfer.reference}${bankReference ? `, bank ref ${bankReference}` : ''}).`,
      reason,
      beforeState: {
        monthKey: targetKey,
        transferred: row.transferred,
        availableToTransfer: row.availableToTransfer,
        sweepStatus: row.status,
      },
      afterState: {
        monthKey: targetKey,
        transferred: round2(row.transferred + amount),
        availableToTransfer: round2(Math.max(0, row.availableToTransfer - amount)),
        sweepStatus: round2(row.transferred + amount) >= row.netProfit - 0.005 ? 'transferred' : 'available',
        transfer,
      },
    },
  );
  return ok(
    next,
    `Owner transfer of ${money(amount)} for ${row.monthName} ${row.year} recorded (${transfer.reference}).`,
    'success',
    transfer.id,
  );
}

export interface TreasurySettingsInput {
  w9Threshold: number;
  payoutApiFee?: number;
}

/** Owner-only: edit the platform_settings.irs_w9_threshold and withdrawal API fee used by Treasury. */
export function opSaveTreasurySettings(
  db: AppDatabase,
  input: TreasurySettingsInput,
  reason: string,
): OpResult {
  if (db.viewRole !== 'owner') {
    return fail('Owner access required: only the platform Owner can edit Treasury & CPA Tax settings.');
  }
  const denied = guard(db, 'settings.edit');
  if (denied) return fail(denied);
  const reasonError = requireReason(reason);
  if (reasonError) return fail(reasonError);

  const before = db.treasury;
  const beforeThreshold = round2(Number(db.settings.irsW9Threshold ?? before.w9Threshold));
  const threshold = round2(Number(input.w9Threshold));
  if (!Number.isFinite(threshold) || threshold < 100 || threshold > 10000) {
    return fail('W-9 reporting threshold must be between $100.00 and $10,000.00.');
  }
  const apiFee =
    input.payoutApiFee === undefined ? before.payoutApiFee : round2(Number(input.payoutApiFee));
  if (!Number.isFinite(apiFee) || apiFee < 0 || apiFee > 5) {
    return fail('Withdrawal API fee must be between $0.00 and $5.00 per withdrawal.');
  }
  const changed: string[] = [];
  if (threshold !== beforeThreshold) {
    changed.push(`IRS W-9 & 1099 reporting threshold ${money(beforeThreshold)} → ${money(threshold)}`);
  }
  if (apiFee !== before.payoutApiFee) {
    changed.push(`Withdrawal API fee ${money(before.payoutApiFee)} → ${money(apiFee)} per withdrawal`);
  }
  if (changed.length === 0) return fail('No changes to save.');

  const now = Date.now();
  const actor = staffActor(db, db.viewRole);
  const thresholdChanged = threshold !== beforeThreshold;
  const updated = {
    ...before,
    w9Threshold: threshold,
    payoutApiFee: apiFee,
    updatedAt: now,
    updatedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
  };
  const next = withAudit(
    {
      ...db,
      settings: {
        ...db.settings,
        irsW9Threshold: threshold,
        updatedAt: now,
        updatedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
      },
      treasury: updated,
    },
    {
      actionType: thresholdChanged ? 'IRS_THRESHOLD_UPDATED' : 'treasury.settings_update',
      targetTable: thresholdChanged ? 'platform_settings' : 'treasury_settings',
      targetId: 'global',
      summary: thresholdChanged
        ? `Updated IRS W-9 & 1099 Reporting Threshold in platform_settings: ${money(beforeThreshold)} → ${money(threshold)} (80% early warning at ${money(round2(threshold * 0.8))}).`
        : `Updated Treasury & CPA Tax settings: ${changed.join('; ')}.`,
      reason,
      beforeState: {
        irs_w9_threshold: beforeThreshold,
        w9Threshold: beforeThreshold,
        payoutApiFee: before.payoutApiFee,
      },
      afterState: {
        irs_w9_threshold: threshold,
        w9Threshold: threshold,
        warning_threshold: round2(threshold * 0.8),
        payoutApiFee: apiFee,
      },
    },
  );
  return ok(
    next,
    `Treasury settings saved. ${changed.length} change${changed.length === 1 ? '' : 's'} written to the audit log.`,
    'success',
  );
}

export interface W9SubmitInput {
  /** Target user. Omit (or pass your own id) to submit your own digital Form W-9. */
  userId?: string;
  username?: string;
  legalName: string;
  businessName?: string;
  taxClassification?: string;
  address: string;
  tinLast4: string;
  entityType?: 'individual' | 'business';
  signature?: string;
  esignConsent?: boolean;
  note?: string;
  /** Optional e-sign audit IP (a sandbox IP is generated when omitted). */
  signerIp?: string;
}

/** Submit or record a digital Form W-9 (Legal Name, Address, SSN/EIN last 4). */
export function opSubmitW9(db: AppDatabase, input: W9SubmitInput, reason = ''): OpResult {
  const targetIsSelf = !input.userId || input.userId === db.profile.id;
  if (!targetIsSelf && db.viewRole !== 'owner') {
    return fail('Owner access required: only the platform Owner can record a Form W-9 for another player.');
  }
  const noteText = (input.note ?? reason ?? '').trim();
  if (!targetIsSelf) {
    const noteError = requireReason(noteText, 'W-9 note');
    if (noteError) return fail(noteError);
  }

  const legalName = input.legalName.trim();
  const address = input.address.trim();
  const tinLast4 = input.tinLast4.trim();
  const businessName = input.businessName?.trim() || '';
  const taxClassification = input.taxClassification?.trim() || input.entityType || 'individual';
  const entityType: 'individual' | 'business' =
    input.entityType === 'business' || taxClassification !== 'individual' ? 'business' : 'individual';
  if (legalName.length < 2) {
    return fail('Enter the Legal Name shown on your tax return (at least 2 characters).');
  }
  if (legalName.length > 80) return fail('Legal Name must be 80 characters or fewer.');
  if (address.length < 5) {
    return fail('Enter the full mailing address shown on your Form W-9.');
  }
  if (address.length > 160) return fail('Address must be 160 characters or fewer.');
  if (!/^\d{4}$/.test(tinLast4)) {
    return fail('Enter the last 4 digits of your SSN or EIN (exactly 4 numbers).');
  }

  const trackerRow = buildW9Tracker(db).find((row) => row.userId === (targetIsSelf ? db.profile.id : input.userId));
  const targetUserId = targetIsSelf ? db.profile.id : (input.userId as string);
  const targetUsername = targetIsSelf
    ? db.profile.username
    : input.username?.trim() || trackerRow?.username || 'Player';
  const now = Date.now();
  const year = new Date(now).getFullYear();
  const actor = staffActor(db, db.viewRole);
  const existing = db.treasury.w9Records.find(
    (record) => record.userId === targetUserId && record.taxYear === year,
  );
  const signerSeed = `${targetUserId}:${now}`;
  let hash = 0;
  for (let i = 0; i < signerSeed.length; i += 1) hash = (hash * 31 + signerSeed.charCodeAt(i)) % 100000;
  const signerIp = input.signerIp?.trim() || `192.168.${10 + (hash % 200)}.${1 + ((hash >> 3) % 250)}`;
  const record: W9Record = {
    id: existing?.id ?? uid('w9'),
    userId: targetUserId,
    username: targetUsername,
    legalName,
    address,
    tinLast4,
    entityType,
    taxYear: year,
    submittedAt: now,
    submittedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
    signerIp,
    signedAt: now,
    esignConsent: input.esignConsent ?? true,
    businessName: businessName || undefined,
    taxClassification,
    signature: input.signature?.trim() || legalName,
    verificationStatus: existing?.verificationStatus ?? 'verified',
  };
  const w9Records = [
    record,
    ...db.treasury.w9Records.filter(
      (item) => !(item.userId === targetUserId && item.taxYear === year),
    ),
  ];
  const walletWithW9 = targetIsSelf
    ? {
        ...db.wallet,
        w9Status: record.verificationStatus === 'verified' ? ('verified' as const) : ('pending' as const),
        w9SignedAt: now,
        w9SignedIp: signerIp,
        w9LegalName: legalName,
        w9BusinessName: entityType === 'business' ? businessName || legalName : null,
        w9TaxClassification: taxClassification,
        w9Address: address,
        w9TinLast4: tinLast4,
      }
    : db.wallet;
  const next = withAudit(
    { ...db, wallet: walletWithW9, treasury: { ...db.treasury, w9Records } },
    {
      actionType: 'tax.w9_submitted',
      targetTable: 'w9_records',
      targetId: targetUserId,
      summary: `${targetIsSelf ? 'Submitted digital Form W-9' : 'Recorded Form W-9'} for ${targetUsername} (tax year ${year}, ${entityType === 'business' ? 'EIN' : 'SSN'} ending ••••${tinLast4}).`,
      reason: targetIsSelf ? 'Player submitted digital Form W-9.' : noteText,
      beforeState: existing
        ? { status: 'on_file', taxYear: existing.taxYear, tinLast4: existing.tinLast4 }
        : { status: 'missing', taxYear: year },
      afterState: {
        status: 'on_file',
        taxYear: year,
        legalName,
        address,
        tinLast4,
        entityType,
        signerIp,
        esignConsent: true,
        verificationStatus: record.verificationStatus,
      },
    },
  );
  return ok(
    next,
    `Form W-9 saved for ${targetUsername} (${year}). Withdrawal approvals are unblocked for this calendar year.`,
    'success',
    record.id,
  );
}

export interface OperatingExpenseInput {
  monthKey: string;
  processorPct: number;
  processorFlatFee: number;
  runpodGpu: number;
  cloudHosting: number;
  note?: string;
}

/** Owner-only: log or edit monthly operating expenses (tax-shield view only; fee math unchanged). */
export function opSaveOperatingExpense(db: AppDatabase, input: OperatingExpenseInput, reason = ''): OpResult {
  if (db.viewRole !== 'owner') {
    return fail('Owner access required: only the platform Owner can edit operating expenses.');
  }
  const denied = guard(db, 'treasury.view');
  if (denied) return fail(denied);
  const now = Date.now();
  const monthKey = String(input.monthKey ?? '').trim();
  const ledger = buildMonthlyLedger(db, now);
  const row = ledger.find((entry) => entry.monthKey === monthKey);
  if (!row) return fail('Choose a month in the current calendar year.');
  if (row.isFuture) return fail(`${row.monthName} ${row.year} has not started yet — log expenses once the month begins.`);
  const pct = round2(Number(input.processorPct));
  const flat = round2(Number(input.processorFlatFee));
  const runpod = round2(Number(input.runpodGpu));
  const cloud = round2(Number(input.cloudHosting));
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return fail('Payment processor percent fee must be between 0% and 100%.');
  if (!Number.isFinite(flat) || flat < 0 || flat > 50) return fail('Payment processor flat fee must be between $0.00 and $50.00.');
  if (!Number.isFinite(runpod) || runpod < 0 || runpod > 1_000_000) return fail('RunPod GPU compute spend must be between $0.00 and $1,000,000.00.');
  if (!Number.isFinite(cloud) || cloud < 0 || cloud > 1_000_000) return fail('Cloud hosting spend must be between $0.00 and $1,000,000.00.');
  const noteText = (input.note ?? '').trim().slice(0, 240);
  const actor = staffActor(db, db.viewRole);
  const before = db.treasury.operatingExpenses?.[monthKey] ?? null;
  const entry: MonthlyOperatingExpense = {
    processorPct: pct,
    processorFlatFee: flat,
    runpodGpu: runpod,
    cloudHosting: cloud,
    ...(noteText ? { note: noteText } : {}),
    updatedAt: now,
    updatedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
  };
  const treasury = {
    ...db.treasury,
    operatingExpenses: { ...(db.treasury.operatingExpenses ?? {}), [monthKey]: entry },
  };
  const next = withAudit(
    { ...db, treasury },
    {
      actionType: 'treasury.operating_expense',
      targetTable: 'treasury_operating_expenses',
      targetId: monthKey,
      summary: `Logged ${row.monthName} ${row.year} operating expenses: processor ${pct}% + ${money(flat)}, RunPod ${money(runpod)}, cloud hosting & APIs ${money(cloud)}. Tax-shield only — fee math and sweepable profit unchanged.`,
      reason: (reason || noteText || `Monthly operating expenses logged for ${row.monthName} ${row.year}.`).trim(),
      beforeState: before,
      afterState: entry,
    },
  );
  return ok(next, `Operating expenses saved for ${row.monthName} ${row.year}.`, 'success');
}

export interface ChargebackMtdInput {
  amount: number;
  count: number;
  note?: string;
}

/** Owner-only: log month-to-date chargebacks / deposit reversals for the Card 1 audit counter. */
export function opLogChargebackMtd(db: AppDatabase, input: ChargebackMtdInput, reason = ''): OpResult {
  if (db.viewRole !== 'owner') {
    return fail('Owner access required: only the platform Owner can log chargebacks.');
  }
  const denied = guard(db, 'treasury.view');
  if (denied) return fail(denied);
  const amount = round2(Number(input.amount));
  const count = Math.round(Number(input.count));
  if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000_000) {
    return fail('Chargeback / reversal amount must be $0.00 or more.');
  }
  if (!Number.isFinite(count) || count < 0 || count > 100_000) {
    return fail('Dispute count must be a whole number of 0 or more.');
  }
  const now = Date.now();
  const monthKey = toMonthKey(now);
  const actor = staffActor(db, db.viewRole);
  const before = db.treasury.chargebacksByMonth?.[monthKey] ?? null;
  const noteText = (input.note ?? '').trim().slice(0, 240);
  const entry: TreasuryChargebackEntry = {
    amount,
    count,
    ...(noteText ? { note: noteText } : {}),
    updatedAt: now,
    updatedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
  };
  const treasury = {
    ...db.treasury,
    chargebacksByMonth: { ...(db.treasury.chargebacksByMonth ?? {}), [monthKey]: entry },
  };
  const next = withAudit(
    { ...db, treasury },
    {
      actionType: 'treasury.chargeback_logged',
      targetTable: 'treasury_chargebacks',
      targetId: monthKey,
      summary: `Logged MTD chargebacks & deposit reversals: ${money(amount)} across ${count} dispute${count === 1 ? '' : 's'}. Informational audit counter only — Player Custody Liability math unchanged.`,
      reason: (reason || noteText || 'Month-to-date chargebacks logged for CPA audit.').trim(),
      beforeState: before,
      afterState: entry,
    },
  );
  return ok(next, `Chargeback audit counter updated: ${money(amount)} across ${count} dispute${count === 1 ? '' : 's'}.`, 'success');
}

export interface CustodyBankReconciliationInput {
  /** Actual balance shown on the custody bank statement. */
  actualBalance: number;
  /** Bank statement date (`YYYY-MM-DD`). */
  statementDate: string;
  /** Optional statement / account reference note. */
  note?: string;
  /** Optional audit reason; defaults to the note or a clear verification sentence. */
  reason?: string;
}

/**
 * Owner-only: verify and lock the actual custody bank statement balance, bank
 * statement date and optional reference note. Computes the live variance against
 * Player Custody Liability (never changes liability math) and writes an immutable
 * Audit Log entry for every verified check.
 */
export function opLogCustodyBankBalance(db: AppDatabase, input: CustodyBankReconciliationInput, reason = ''): OpResult {
  // Strict Owner-only gate. No other staff role can save a bank reconciliation.
  if (db.viewRole !== 'owner') {
    return fail('Owner access required: only the platform Owner can verify a custody bank balance.');
  }
  const denied = guard(db, 'treasury.view');
  if (denied) return fail(denied);

  const actual = round2(Number(input?.actualBalance));
  if (!Number.isFinite(actual) || actual < 0 || actual > 1_000_000_000) {
    return fail('Enter a valid custody bank statement balance of $0.00 or more.');
  }
  const statementDate = String(input?.statementDate ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(statementDate)) {
    return fail('Choose a valid bank statement date (YYYY-MM-DD).');
  }
  const parsedDate = new Date(`${statementDate}T00:00:00Z`);
  if (!Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== statementDate) {
    return fail('Choose a real calendar date for the bank statement.');
  }
  const now = Date.now();
  const todayIso = new Date(now).toISOString().slice(0, 10);
  if (statementDate > todayIso) {
    return fail('The bank statement date cannot be in the future.');
  }
  const note = String(input?.note ?? '').trim().slice(0, 240);

  const custody = computePlayerCustody(db, now);
  const variance = round2(actual - custody.totalPlayerMoney);
  const actor = staffActor(db, db.viewRole);
  const monthKey = toMonthKey(now);
  const before = {
    custodyBankBalance: db.treasury.custodyBankBalance,
    custodyBankCheckedAt: db.treasury.custodyBankCheckedAt,
    custodyBankCheckedBy: db.treasury.custodyBankCheckedBy,
    custodyBankStatementDate: db.treasury.custodyBankStatementDate ?? null,
    custodyBankNote: db.treasury.custodyBankNote ?? null,
    liabilityTotal: custody.totalPlayerMoney,
  };
  const treasury = {
    ...db.treasury,
    custodyBankBalance: actual,
    custodyBankCheckedAt: now,
    custodyBankCheckedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
    custodyBankStatementDate: statementDate,
    custodyBankNote: note || null,
  };
  const varianceLabel =
    variance === 0
      ? '$0.00 (Balanced)'
      : `${variance > 0 ? '+' : '−'}${money(Math.abs(variance))}`;
  const auditReason = (
    reason ||
    input?.reason ||
    note ||
    `Owner verified the custody bank statement balance dated ${statementDate}.`
  ).trim();
  const next = withAudit(
    { ...db, treasury },
    {
      actionType: 'treasury.custody_bank_reconciliation',
      targetTable: 'treasury_custody_reconciliation',
      targetId: monthKey,
      summary: `Verified custody bank statement balance ${money(actual)} as of ${statementDate} against Player Custody Liability Total ${money(custody.totalPlayerMoney)}. Variance: ${varianceLabel}.${note ? ` Statement / account reference: ${note}.` : ''} Player Custody Liability math unchanged.`,
      reason: auditReason,
      beforeState: before,
      afterState: {
        custodyBankBalance: actual,
        custodyBankCheckedAt: now,
        custodyBankCheckedBy: `${actor.name} (${roleLabel(db.viewRole)})`,
        custodyBankStatementDate: statementDate,
        custodyBankNote: note || null,
        liabilityTotal: custody.totalPlayerMoney,
        variance,
      },
    },
  );
  return ok(next, `Custody bank statement verified: ${varianceLabel}.`, 'success');
}

/** Owner-only: toggle the W-9 verification status badge (Verified / Pending TIN Check / B-Notice). */
export function opSetW9VerificationStatus(
  db: AppDatabase,
  userId: string,
  status: W9VerificationStatus,
  reason = '',
): OpResult {
  if (db.viewRole !== 'owner') {
    return fail('Owner access required: only the platform Owner can change a W-9 verification status.');
  }
  const denied = guard(db, 'treasury.view');
  if (denied) return fail(denied);
  if (status !== 'verified' && status !== 'pending_tin' && status !== 'b_notice') {
    return fail('Choose Verified, Pending TIN Check or B-Notice.');
  }
  const year = new Date().getFullYear();
  const userRecords = db.treasury.w9Records.filter((item) => item.userId === userId);
  const record =
    userRecords.find((item) => item.taxYear === year) ??
    [...userRecords].sort((a, b) => b.submittedAt - a.submittedAt)[0];
  if (!record) return fail('No Form W-9 is on file for this user.');
  const before = record.verificationStatus ?? 'pending_tin';
  if (before === status) return fail(`W-9 verification status is already ${W9_VERIFICATION_LABELS[status]}.`);
  const updated: W9Record = { ...record, verificationStatus: status };
  const w9Records = db.treasury.w9Records.map((item) => (item.id === record.id ? updated : item));
  const next = withAudit(
    { ...db, treasury: { ...db.treasury, w9Records } },
    {
      actionType: 'tax.w9_verification_status',
      targetTable: 'w9_records',
      targetId: userId,
      summary: `Changed W-9 verification status for ${record.username} from ${W9_VERIFICATION_LABELS[before]} to ${W9_VERIFICATION_LABELS[status]}.`,
      reason: (reason || `Owner updated W-9 verification status for ${record.username}.`).trim(),
      beforeState: { verificationStatus: before },
      afterState: { verificationStatus: status },
    },
  );
  return ok(next, `W-9 verification status for ${record.username} set to ${W9_VERIFICATION_LABELS[status]}.`, 'success');
}


