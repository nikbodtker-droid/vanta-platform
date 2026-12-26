import type {
  AppDatabase,
  AuditLogEntry,
  GeolocationCheck,
  GeolocationLog,
  GeoActionKind,
  GeoBlock,
  PlayerSanction,
  StaffRole,
} from '../types';
import { uid } from './format';
import {
  buildPaidActionCheck,
  evaluateGeoAccess,
  type GeoBlockReason,
  type PaidAccessKind,
} from './geolocation';
import {
  REGION_RESTRICTED_TITLE,
  STATE_RESTRICTED_BADGE,
  VPN_BLOCK_MESSAGE,
  normalizeStateCode,
  paidModesFor,
  stateBlockedMessage,
  stateNameFor,
  statePermissionFor,
  stateSiteBlocked,
} from './stateCompliance';

const MAX_GEO_LOGS = 200;


export const GEO_HOLD_LABEL = 'GEO / VPN COMPLIANCE HOLD';

export type GeoHoldReason = GeoBlockReason | null;

export interface PlayerGeoCompliance {
  flagged: boolean;
  playerId: string;
  username: string;
  stateCode: string | null;
  stateName: string | null;
  vpnFlag: boolean;
  reason: GeoHoldReason;
  title: string;
  message: string;
  source: 'sandbox_check' | 'player_record';
}

export interface GeoAuditMeta {
  title?: string;
  message?: string;
  actorId?: string;
  actorName?: string;
  actorRole?: StaffRole;
  targetTable?: string;
  targetId?: string;
  signature?: string;
}

export function geoActionLabel(action: GeoActionKind | string): string {
  switch (action) {
    case 'deposit':
      return 'Cash deposit';
    case 'paid_h2h_match':
    case 'create_h2h':
    case 'accept_h2h':
      return 'Paid H2H entry';
    case 'paid_tournament':
    case 'enter_tournament':
      return 'Paid tournament entry';
    case 'free_tournament':
      return 'Free tournament entry';
    case 'withdraw':
    case 'withdrawal':
      return 'Withdrawal request';
    case 'withdrawal_approval':
      return 'Withdrawal approval';
    case 'gps_verification':
      return 'Device GPS verification';
    case 'login':
      return 'Login check';
    case 'demo_simulation':
      return 'Geo simulation';
    default:
      return action;
  }
}

function bumpGeoBlock(blocks: GeoBlock[], log: GeolocationLog, now: number): GeoBlock[] {
  const useVpnBucket = Boolean(log.vpnFlag);
  const code = useVpnBucket ? 'VPN' : (log.detectedState ?? 'UNKNOWN');
  const name = useVpnBucket ? 'VPN / Proxy' : (code === 'UNKNOWN' ? 'Unknown location' : stateNameFor(code) || code);
  const existing = blocks.find((block) => block.stateCode === code);
  if (existing) {
    return blocks.map((block) =>
      block.stateCode === code ? { ...block, stateName: name, attempts: block.attempts + 1, lastAt: now } : block,
    );
  }
  return [...blocks, { stateCode: code, stateName: name, attempts: 1, lastAt: now }];
}

/**
 * Append one geolocation attempt to geolocation_logs. Blocked attempts also bump the
 * Compliance geoBlocks counter and write an append-only Audit Log entry.
 */
export function appendGeoAttempt(db: AppDatabase, log: GeolocationLog, meta: GeoAuditMeta = {}): AppDatabase {
  const geolocation = {
    ...db.geolocation,
    logs: [log, ...db.geolocation.logs].slice(0, MAX_GEO_LOGS),
  };
  if (log.allowed) return { ...db, geolocation };

  const label = geoActionLabel(log.action);
  const reasonText =
    meta.message ||
    (log.reason === 'vpn'
      ? VPN_BLOCK_MESSAGE
      : log.detectedState
        ? stateBlockedMessage(stateNameFor(log.detectedState) || log.detectedState)
        : 'Location could not be verified for this real-money action.');
  const title = meta.title || REGION_RESTRICTED_TITLE;
  const audit: AuditLogEntry = {
    id: uid('aud'),
    actorId: meta.actorId ?? log.userId,
    actorName: meta.actorName ?? log.username,
    actorRole: meta.actorRole ?? 'player',
    actionType: 'ACTION_BLOCKED_GEO',
    targetTable: meta.targetTable ?? 'geolocation_logs',
    targetId: meta.targetId ?? log.id,
    summary: `${label} blocked for @${log.username} — ${title}: ${reasonText}`,
    reason: reasonText,
    beforeState: null,
    afterState: {
      userId: log.userId,
      username: log.username,
      stateCode: log.detectedState,
      vpnFlag: log.vpnFlag,
      geoReason: log.reason ?? null,
      action: log.action,
      actionLabel: label,
      allowed: false,
      title,
      message: reasonText,
      ...(meta.signature ? { geoSignature: meta.signature } : {}),
    },
    createdAt: log.timestamp,
  };
  return {
    ...db,
    geolocation,
    geoBlocks: bumpGeoBlock(db.geoBlocks, log, log.timestamp),
    auditLogs: [audit, ...db.auditLogs],
  };
}

export interface RecordGeoBlockInput {
  playerId: string;
  username: string;
  stateCode?: string | null;
  vpnFlag?: boolean;
  action: GeoActionKind | string;
  reason?: string | null;
  title?: string;
  message?: string;
  actor?: { id: string; name: string; role: StaffRole };
  targetTable?: string;
  targetId?: string;
  signature?: string;
  now?: number;
}

/** Build a blocked geolocation log and apply all Compliance + Audit side effects. */
export function recordGeoBlockedAttempt(db: AppDatabase, input: RecordGeoBlockInput): AppDatabase {
  const now = input.now ?? Date.now();
  const log: GeolocationLog = {
    id: uid('geo'),
    userId: input.playerId,
    username: input.username,
    detectedState: input.stateCode ?? null,
    vpnFlag: Boolean(input.vpnFlag),
    allowed: false,
    action: input.action as GeoActionKind,
    reason: input.reason ?? 'geo_blocked',
    timestamp: now,
  };
  return appendGeoAttempt(db, log, {
    title: input.title,
    message: input.message,
    actorId: input.actor?.id,
    actorName: input.actor?.name,
    actorRole: input.actor?.role,
    targetTable: input.targetTable,
    targetId: input.targetId,
    signature: input.signature,
  });
}

function cleanResult(playerId: string, username: string): PlayerGeoCompliance {
  return {
    flagged: false,
    playerId,
    username,
    stateCode: null,
    stateName: null,
    vpnFlag: false,
    reason: null,
    title: '',
    message: '',
    source: 'player_record',
  };
}

/**
 * Evaluate the active Compliance + Geo/VPN Demo rules for a player:
 * - the signed-in sandbox user gets a fresh location check (Geo & VPN Demo scenarios apply),
 * - other players use the compliance geo state / VPN flag stored on their sanction record.
 */
export function evaluatePlayerGeoCompliance(
  db: AppDatabase,
  playerId: string,
  username: string,
  kind: PaidAccessKind = 'withdrawal',
): PlayerGeoCompliance {
  const isOwn =
    playerId === db.profile.id ||
    username.toLowerCase() === db.profile.username.toLowerCase();

  if (isOwn) {
    const check: GeolocationCheck = buildPaidActionCheck(db);
    const probeDb: AppDatabase = {
      ...db,
      geolocation: { ...db.geolocation, current: check },
    };
    const access = evaluateGeoAccess(probeDb, kind, null);
    if (access.allowed) return cleanResult(playerId, username);
    return {
      flagged: true,
      playerId,
      username,
      stateCode: access.stateCode ?? check.detectedState ?? null,
      stateName: access.stateName ?? check.stateName ?? null,
      vpnFlag: check.vpnFlag,
      reason: access.reason ?? 'unverified',
      title: access.title || GEO_HOLD_LABEL,
      message: access.message || 'Location could not be verified for this real-money action.',
      source: 'sandbox_check',
    };
  }

  const sanction: PlayerSanction | undefined = db.playerSanctions.find(
    (row) => row.playerId === playerId || row.username.toLowerCase() === username.toLowerCase(),
  );
  const stateCode = normalizeStateCode(sanction?.geoState ?? null);
  const stateName = stateCode ? stateNameFor(stateCode) : null;
  const vpnFlag = Boolean(sanction?.geoVpnFlag);

  if (vpnFlag) {
    return {
      flagged: true,
      playerId,
      username,
      stateCode,
      stateName,
      vpnFlag: true,
      reason: 'vpn',
      title: REGION_RESTRICTED_TITLE,
      message: `${VPN_BLOCK_MESSAGE} Cash deposits, paid entries and withdrawal approvals stay on hold until the player passes a clean geo check.`,
      source: 'player_record',
    };
  }

  if (stateCode) {
    const perm = statePermissionFor(db.stateCompliance, stateCode);
    const allPaidOff = paidModesFor(perm).length === 0;
    if (stateSiteBlocked(perm) || (kind === 'withdrawal' && allPaidOff)) {
      return {
        flagged: true,
        playerId,
        username,
        stateCode,
        stateName,
        vpnFlag: false,
        reason: 'state',
        title: stateSiteBlocked(perm) ? REGION_RESTRICTED_TITLE : STATE_RESTRICTED_BADGE,
        message: stateSiteBlocked(perm)
          ? stateBlockedMessage(stateName || stateCode)
          : `${stateName || stateCode} is restricted to free practice — cash withdrawals are on compliance hold.`,
        source: 'player_record',
      };
    }
  }

  return cleanResult(playerId, username);
}

