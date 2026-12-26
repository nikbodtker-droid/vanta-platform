import type { PrizePoolMode, StateModeKey } from '../types';
import type { GeoAccessResult, GeoBlockReason, PaidAccessKind } from './geolocation';
import { GEO_DEMO_CHECK_METHOD, getGeoDemoConfig } from './geoDemo';
import {
  REGION_RESTRICTED_TITLE,
  STATE_MODE_META,
  normalizeStateCode,
  stateBlockedMessage,
  stateNameFor,
} from './stateCompliance';

/**
 * Live (Supabase) state eligibility bridge.
 *
 * The Edge Function geo-check writes a signed, non-PII 24h receipt and the live
 * State access & mode permissions table drives every button lock. This module
 * keeps a tiny in-memory mirror so AppContext.geoAccess() and the real backend
 * wrappers stay in sync without prop drilling.
 */

export interface LiveModes {
  paid_h2h_matches: boolean;
  dynamic_pot_paid_tournaments: boolean;
  guaranteed_fixed_prize_tournaments: boolean;
  free_tournaments: boolean;
}

export interface LiveStateRow extends LiveModes {
  state_code: string;
  state_name: string;
  site_access: boolean;
  updated_by?: string | null;
  updated_at?: string | null;
}

export interface LiveGeoReceipt {
  receipt_id: string;
  detected_state: string;
  state_name?: string | null;
  site_access: boolean;
  allowed_modes: LiveModes;
  check_method: string;
  consent_version: string;
  consent_verified_at?: string | null;
  verified_at: string;
  expires_at: string;
  status_badge?: string | null;
  /** True when this receipt came from an Owner/Admin simulated demo check. */
  demo_mode?: boolean;
}

export interface LiveGeoSnapshot {
  /** True when a Supabase session is active (live gating replaces the sandbox). */
  active: boolean;
  /** True once the live permissions grid has been loaded at least once. */
  loaded: boolean;
  rows: Record<string, LiveStateRow>;
  receipt: LiveGeoReceipt | null;
  /** Player's profile state of record (free-play fallback after declining consent). */
  profileState: string | null;
}

const EMPTY_MODES: LiveModes = {
  paid_h2h_matches: false,
  dynamic_pot_paid_tournaments: false,
  guaranteed_fixed_prize_tournaments: false,
  free_tournaments: false,
};

let snapshot: LiveGeoSnapshot = { active: false, loaded: false, rows: {}, receipt: null, profileState: null };
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeLiveGeo(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLiveGeoSnapshot(): LiveGeoSnapshot {
  return snapshot;
}

export function isLiveGeoActive(): boolean {
  return snapshot.active;
}

export function publishLiveGeoRows(rows: LiveStateRow[]): void {
  const map: Record<string, LiveStateRow> = {};
  for (const row of rows) {
    const code = String(row.state_code ?? '').trim().toUpperCase();
    if (code) map[code] = { ...row, state_code: code };
  }
  snapshot = { ...snapshot, rows: map, loaded: true };
  emit();
}

export function publishLiveGeoReceipt(receipt: LiveGeoReceipt | null): void {
  snapshot = { ...snapshot, receipt };
  emit();
}

export function publishLiveGeoActive(active: boolean, receipt: LiveGeoReceipt | null = null): void {
  snapshot = {
    ...snapshot,
    active,
    receipt: active ? receipt : null,
    profileState: active ? snapshot.profileState : null,
  };
  emit();
}

export function publishLiveGeoProfileState(stateInput: string | null): void {
  const code = String(stateInput ?? '').trim().toUpperCase();
  const profileState = /^[A-Z]{2}$/.test(code) ? code : null;
  if (snapshot.profileState === profileState) return;
  snapshot = { ...snapshot, profileState };
  emit();
}

export function receiptIsActive(receipt: LiveGeoReceipt | null): boolean {
  if (!receipt) return false;
  const expires = Date.parse(receipt.expires_at);
  return Number.isFinite(expires) && expires > Date.now();
}

function rowFromReceipt(receipt: LiveGeoReceipt): LiveStateRow {
  return {
    state_code: receipt.detected_state,
    state_name: receipt.state_name ?? stateNameFor(receipt.detected_state) ?? receipt.detected_state,
    site_access: receipt.site_access === true,
    ...receipt.allowed_modes,
  };
}

function liveRowFor(stateCode: string, receipt: LiveGeoReceipt): LiveStateRow | null {
  if (snapshot.rows[stateCode]) return snapshot.rows[stateCode];
  // Before the first permissions fetch completes, fall back to the receipt snapshot.
  if (!snapshot.loaded) return rowFromReceipt(receipt);
  return null;
}

function anyPaidOn(modes: LiveModes): boolean {
  return modes.paid_h2h_matches || modes.dynamic_pot_paid_tournaments || modes.guaranteed_fixed_prize_tournaments;
}

/** Exact status badge for a live state row (mirrors geo-check statusBadge). */
export function liveStatusBadge(stateCodeInput: string | null | undefined, rowInput: LiveStateRow | null | undefined): string {
  const stateCode = normalizeStateCode(stateCodeInput);
  if (!stateCode || !rowInput || rowInput.site_access !== true) return '';
  const paid = anyPaidOn(rowInput);
  if (!paid && !rowInput.free_tournaments) return '';
  if (
    rowInput.paid_h2h_matches &&
    rowInput.dynamic_pot_paid_tournaments &&
    rowInput.guaranteed_fixed_prize_tournaments &&
    rowInput.free_tournaments
  ) {
    return `Verified Eligible (${stateCode})`;
  }
  if (!paid && rowInput.free_tournaments) {
    return 'Free ($0) Tournaments Available in Your State — Paid Cash Play Currently Restricted';
  }
  return `Verified Eligible (${stateCode}) — Limited Modes`;
}

/** Badge string for the active receipt, evaluated against the live permission row. */
export function liveReceiptBadge(receipt: LiveGeoReceipt | null = snapshot.receipt): string {
  if (!receipt) return '';
  const stateCode = normalizeStateCode(receipt.detected_state);
  if (!stateCode) return '';
  const row = liveRowFor(stateCode, receipt);
  return liveStatusBadge(stateCode, row);
}

export function liveReceiptModes(receipt: LiveGeoReceipt | null = snapshot.receipt): LiveModes {
  if (!receipt) return EMPTY_MODES;
  const stateCode = normalizeStateCode(receipt.detected_state);
  const row = stateCode ? liveRowFor(stateCode, receipt) : null;
  return row ? { ...row } : EMPTY_MODES;
}

function modeKeyForLive(
  kind: PaidAccessKind,
  poolMode: PrizePoolMode | null | undefined,
  row: LiveStateRow,
): StateModeKey {
  if (kind === 'paid_h2h') return 'paidH2H';
  if (kind === 'free_tournament') return 'freeTournaments';
  if (kind === 'paid_tournament') {
    return poolMode === 'guaranteed' ? 'guaranteedPaidTournaments' : 'dynamicPaidTournaments';
  }
  if (row.paid_h2h_matches) return 'paidH2H';
  if (row.dynamic_pot_paid_tournaments) return 'dynamicPaidTournaments';
  return 'guaranteedPaidTournaments';
}

/**
 * Evaluate a paid/free action against the live permissions table + 24h receipt.
 * Returns null when no live Supabase session is active (caller falls back to demo).
 */
export function liveAccessFor(
  kind: PaidAccessKind,
  poolMode: PrizePoolMode | null = null,
): GeoAccessResult | null {
  if (!snapshot.active) return null;
  const currentReceipt = receiptIsActive(snapshot.receipt) ? snapshot.receipt : null;
  // A simulated demo receipt never satisfies live access once Demo Mode is OFF.
  const receipt =
    currentReceipt &&
    (currentReceipt.demo_mode === true || currentReceipt.check_method === GEO_DEMO_CHECK_METHOD) &&
    !getGeoDemoConfig().enabled
      ? null
      : currentReceipt;

  if (!receipt) {
    // Free ($0) play after declining consent: use the profile state of record,
    // but only when the live state row keeps site_access + free_tournaments ON.
    if (kind === 'free_tournament' && snapshot.profileState) {
      const code = snapshot.profileState;
      const row = snapshot.rows[code];
      if (row) {
        const paid = anyPaidOn(row);
        const name = stateNameFor(code);
        const base = {
          kind,
          stateCode: code,
          stateName: name,
          modeKey: 'freeTournaments' as StateModeKey,
          allPaidOff: !paid,
          siteBlocked: false,
        };
        if (row.site_access === true && row.free_tournaments) {
          return {
            ...base,
            allowed: true,
            reason: null,
            title: '',
            message: '',
            badge: !paid ? 'Free ($0) Tournaments Available in Your State — Paid Cash Play Currently Restricted' : null,
          };
        }
        return {
          ...base,
          allowed: false,
          reason: 'state' as GeoBlockReason,
          title:
            row.site_access === true ? `Free ($0) Tournaments restricted in ${name}` : REGION_RESTRICTED_TITLE,
          message:
            row.site_access === true
              ? `Free ($0) Tournaments are currently restricted in ${name}.`
              : stateBlockedMessage(name),
          badge: null,
        };
      }
    }
    return {
      allowed: false,
      reason: 'unverified',
      kind,
      stateCode: null,
      stateName: null,
      modeKey: 'paidH2H',
      allPaidOff: false,
      siteBlocked: false,
      title: 'Location check required',
      message:
        'Verify your state eligibility to enter paid competitions, deposit funds, or register for tournaments.',
      badge: null,
    };
  }

  const detected = String(receipt.detected_state ?? '').toUpperCase();
  if (detected === 'OUTSIDE_US' || detected === 'UNKNOWN' || !normalizeStateCode(detected)) {
    return {
      allowed: false,
      reason: 'state',
      kind,
      stateCode: null,
      stateName: 'Outside the United States',
      modeKey: 'paidH2H',
      allPaidOff: true,
      siteBlocked: true,
      title: REGION_RESTRICTED_TITLE,
      message: 'Paid competitions are only available within eligible US states.',
      badge: null,
    };
  }

  const stateCode = normalizeStateCode(detected)!;
  const stateName = stateNameFor(stateCode);
  const row = liveRowFor(stateCode, receipt);
  if (!row) {
    return {
      allowed: false,
      reason: 'state',
      kind,
      stateCode,
      stateName,
      modeKey: 'paidH2H',
      allPaidOff: true,
      siteBlocked: true,
      title: REGION_RESTRICTED_TITLE,
      message: stateBlockedMessage(stateName),
      badge: null,
    };
  }

  const paid = anyPaidOn(row);
  const allPaidOff = !paid;
  const siteOpen = row.site_access === true && (paid || row.free_tournaments);
  const modeKey = modeKeyForLive(kind, poolMode, row);
  const freeOnlyBadge = 'Free ($0) Tournaments Available in Your State — Paid Cash Play Currently Restricted';
  const base = {
    kind,
    stateCode,
    stateName,
    modeKey,
    allPaidOff,
    siteBlocked: !siteOpen,
  };

  if (!siteOpen) {
    return {
      ...base,
      allowed: false,
      reason: 'state',
      title: REGION_RESTRICTED_TITLE,
      message: stateBlockedMessage(stateName),
      badge: null,
    };
  }

  let allowed = false;
  if (kind === 'free_tournament') allowed = row.free_tournaments;
  else if (kind === 'deposit' || kind === 'withdrawal') allowed = paid;
  else if (kind === 'paid_h2h') allowed = row.paid_h2h_matches;
  else if (kind === 'paid_tournament') {
    allowed = poolMode === 'guaranteed' ? row.guaranteed_fixed_prize_tournaments : row.dynamic_pot_paid_tournaments;
  }

  if (allowed) {
    return {
      ...base,
      allowed: true,
      reason: null,
      title: '',
      message: '',
      badge: allPaidOff && row.free_tournaments ? freeOnlyBadge : null,
    };
  }

  const meta = STATE_MODE_META[modeKey];
  return {
    ...base,
    allowed: false,
    reason: 'state' as GeoBlockReason,
    title: `${meta.short} restricted in ${stateName}`,
    message:
      allPaidOff && row.free_tournaments
        ? freeOnlyBadge
        : `${meta.label} are currently restricted in ${stateName}.`,
    badge: allPaidOff && row.free_tournaments ? freeOnlyBadge : null,
  };
}

/* ------------------------------------------------------------------ */
/* Bridge between React callers / backend.ts and the consent provider  */
/* ------------------------------------------------------------------ */

export type GeoVerifyKind = 'deposit' | 'withdrawal' | 'paid_h2h' | 'paid_tournament' | 'free_tournament' | 'login';

export type GeoActionType =
  | 'deposit'
  | 'paid_h2h_match'
  | 'paid_tournament'
  | 'withdrawal'
  | 'free_tournament'
  | 'gps_verification'
  | 'login';

export interface GeoVerifyRequest {
  action?: string;
  action_type?: GeoActionType | string;
  kind?: GeoVerifyKind;
  poolMode?: PrizePoolMode | null;
  force?: boolean;
  /** Skip Owner Demo simulation (Live Real GPS / explicit live re-verify). */
  liveOnly?: boolean;
}

export interface GeoVerifyOutcome {
  declined?: boolean;
  allowed: boolean;
  approved?: boolean;
  state: string | null;
  state_name?: string | null;
  detected_state?: string | null;
  site_access: boolean;
  site_blocked?: boolean;
  modes?: LiveModes;
  message: string;
  reason?: string | null;
  title?: string | null;
  mode?: string | null;
  receipt_id?: string | null;
  geo_receipt_id?: string | null;
  receipt_state?: string | null;
  expires_at?: string | null;
  status_badge?: string | null;
  action_type?: string;
  vpn_detected?: boolean;
  status?: 'APPROVED' | 'BLOCKED' | string;
  block_reason?: string | null;
  compliance_log?: Record<string, unknown> | null;
  raw_coordinates_stored?: boolean;
  timezone_ok?: boolean | null;
  region_ok?: boolean | null;
  country_ok?: boolean | null;
  demo_mode?: boolean;
  demo_scenario?: string | null;
}

export interface GeoDiagnosticRecord {
  scenario: string;
  at: number;
  result: GeoVerifyOutcome;
}

const GEO_ACTION_TYPES: GeoActionType[] = [
  'deposit',
  'paid_h2h_match',
  'paid_tournament',
  'withdrawal',
  'free_tournament',
  'gps_verification',
  'login',
];

export function isGeoActionType(value: unknown): value is GeoActionType {
  return typeof value === 'string' && GEO_ACTION_TYPES.includes(value.trim().toLowerCase() as GeoActionType);
}

/** Resolve the canonical compliance action_type for a verification request. */
export function actionTypeForRequest(req: GeoVerifyRequest): GeoActionType {
  if (isGeoActionType(req.action_type)) return req.action_type.trim().toLowerCase() as GeoActionType;
  const token = String(req.action ?? '').trim().toLowerCase();
  if (token === 'deposit') return 'deposit';
  if (['paid_h2h_match', 'paid_h2h', 'create_h2h', 'accept_h2h'].includes(token)) return 'paid_h2h_match';
  if (['paid_tournament', 'enter_tournament'].includes(token)) return 'paid_tournament';
  if (['withdrawal', 'withdraw'].includes(token)) return 'withdrawal';
  if (token === 'free_tournament') return 'free_tournament';
  if (token === 'gps_verification') return 'gps_verification';
  if (token === 'login') return 'login';
  if (req.kind === 'deposit') return 'deposit';
  if (req.kind === 'withdrawal') return 'withdrawal';
  if (req.kind === 'paid_h2h') return 'paid_h2h_match';
  if (req.kind === 'paid_tournament') return 'paid_tournament';
  if (req.kind === 'free_tournament') return 'free_tournament';
  return 'login';
}

export function geoKindForActionType(actionType: GeoActionType): GeoVerifyKind {
  if (actionType === 'deposit') return 'deposit';
  if (actionType === 'paid_h2h_match') return 'paid_h2h';
  if (actionType === 'paid_tournament') return 'paid_tournament';
  if (actionType === 'withdrawal') return 'withdrawal';
  if (actionType === 'free_tournament') return 'free_tournament';
  return 'login';
}

let lastGeoDiagnostic: GeoDiagnosticRecord | null = null;
const diagnosticListeners = new Set<() => void>();

export function publishGeoDiagnostic(scenario: string, result: GeoVerifyOutcome): void {
  lastGeoDiagnostic = { scenario, at: Date.now(), result };
  for (const listener of diagnosticListeners) listener();
}

export function getLastGeoDiagnostic(): GeoDiagnosticRecord | null {
  return lastGeoDiagnostic;
}

export function subscribeGeoDiagnostic(listener: () => void): () => void {
  diagnosticListeners.add(listener);
  return () => {
    diagnosticListeners.delete(listener);
  };
}

type VerifyHandler = (request: GeoVerifyRequest) => Promise<GeoVerifyOutcome>;
let verifyHandler: VerifyHandler | null = null;

export function registerGeoVerifyHandler(handler: VerifyHandler): () => void {
  verifyHandler = handler;
  return () => {
    if (verifyHandler === handler) verifyHandler = null;
  };
}

export async function requestGeoVerification(request: GeoVerifyRequest = {}): Promise<GeoVerifyOutcome> {
  if (!verifyHandler) {
    return {
      allowed: false,
      state: null,
      site_access: false,
      message: 'Location verification is unavailable right now. Sign in and try again.',
      reason: 'unavailable',
    };
  }
  return verifyHandler(request);
}

/** Convert a live access result into the shape returned by geo-check. */
export function outcomeFromLiveAccess(
  receipt: LiveGeoReceipt | null,
  access: GeoAccessResult,
  allowed: boolean,
): GeoVerifyOutcome {
  return {
    allowed,
    approved: allowed,
    state: receipt?.detected_state ?? access.stateCode,
    state_name: receipt?.state_name ?? access.stateName,
    detected_state: receipt?.detected_state ?? null,
    site_access: receipt ? receipt.site_access === true : false,
    site_blocked: access.siteBlocked,
    modes: receipt ? receipt.allowed_modes : undefined,
    message: access.message,
    reason: access.reason,
    title: access.title,
    receipt_id: receipt?.receipt_id ?? null,
    geo_receipt_id: receipt?.receipt_id ?? null,
    expires_at: receipt?.expires_at ?? null,
    status_badge: receipt ? liveReceiptBadge(receipt) : null,
    status: allowed ? 'APPROVED' : 'BLOCKED',
    vpn_detected: access.reason === 'vpn',
    block_reason: allowed ? null : (access.reason ?? null),
    raw_coordinates_stored: false,
  };
}

/* ------------------------------------------------------------------ */
/* Live permissions refresh bridge (after Owner saves in Staff Console) */
/* ------------------------------------------------------------------ */

let rowsRefresher: (() => Promise<void>) | null = null;

export function registerLiveRowsRefresher(fn: () => Promise<void>): () => void {
  rowsRefresher = fn;
  return () => {
    if (rowsRefresher === fn) rowsRefresher = null;
  };
}

export async function refreshLivePermissions(): Promise<void> {
  if (rowsRefresher) await rowsRefresher();
}
