import type {
  AppDatabase,
  GeoActionKind,
  GeolocationCheck,
  GeolocationLog,
  GeoSimulationMode,
  PrizePoolMode,
  StateComplianceSettings,
  StateModeKey,
} from '../types';
import { uid } from './format';
import { getGeoDemoConfig } from './geoDemo';
import {
  REGION_RESTRICTED_TITLE,
  STATE_MODE_META,
  STATE_RESTRICTED_BADGE,
  VPN_BLOCK_MESSAGE,
  normalizeStateCode,
  paidModesFor,
  stateBlockedMessage,
  stateNameFor,
  statePermissionFor,
  stateSiteBlocked,
} from './stateCompliance';

export type PaidAccessKind = 'deposit' | 'withdrawal' | 'paid_h2h' | 'paid_tournament' | 'free_tournament';

export type GeoBlockReason =
  | 'vpn'
  | 'state'
  | 'unverified'
  | 'gps_mismatch'
  | 'accuracy'
  | 'denied'
  | 'timeout';

export interface GeoAccessResult {
  allowed: boolean;
  reason: GeoBlockReason | null;
  kind: PaidAccessKind;
  stateCode: string | null;
  stateName: string | null;
  modeKey: StateModeKey;
  allPaidOff: boolean;
  /** True when the whole site is hard-blocked (14 restricted states or VPN/proxy). */
  siteBlocked: boolean;
  title: string;
  message: string;
  /** Set to the standard restricted-state badge copy when all paid modes are OFF. */
  badge: string | null;
}

export const GEO_SIMULATION_OPTIONS: Array<{
  value: GeoSimulationMode;
  label: string;
  detail: string;
}> = [
  {
    value: 'auto',
    label: 'Auto — Profile State',
    detail: 'Clean residential IP in the state saved on the player profile (no VPN).',
  },
  {
    value: 'AL',
    label: 'Alabama (Open)',
    detail: 'Clean Alabama IP — full site access unless the Owner flips Alabama OFF.',
  },
  {
    value: 'FL',
    label: 'Florida (Region Restricted)',
    detail: 'Florida is hard-blocked by default — the entire site shows the Region Restricted notice until the Owner enables Florida.',
  },
  {
    value: 'VPN',
    label: 'VPN / Proxy Blocked',
    detail: 'Datacenter IP + proxy headers detected — the entire site is blocked behind the Region Restricted notice.',
  },
];

export function geoSimulationLabel(mode: GeoSimulationMode): string {
  return GEO_SIMULATION_OPTIONS.find((item) => item.value === mode)?.label ?? mode;
}

/* ------------------------------------------------------------------ */
/* Server-side IP geolocation + VPN / proxy / datacenter detection     */
/* (sandbox simulation — mirrors the geo-check edge function)          */
/* ------------------------------------------------------------------ */

export interface ServerIpLookup {
  ipState: string | null;
  vpnFlag: boolean;
  vpnReason: string | null;
}

export function simulateServerIpLookup(
  simulation: GeoSimulationMode,
  profileState: string | null | undefined,
): ServerIpLookup {
  const profile = normalizeStateCode(profileState);
  if (simulation === 'VPN') {
    return {
      ipState: profile,
      vpnFlag: true,
      vpnReason: 'Datacenter IP range + proxy headers detected',
    };
  }
  if (simulation === 'AL') return { ipState: 'AL', vpnFlag: false, vpnReason: null };
  if (simulation === 'FL') return { ipState: 'FL', vpnFlag: false, vpnReason: null };
  return { ipState: profile, vpnFlag: false, vpnReason: null };
}

/**
 * Build one geolocation check result: IP lookup first, then the HTML5 device GPS
 * cross-check when one was requested. In the sandbox the IP lookup is simulated
 * from the Demo View Switcher selection; the real backend calls the geo-check
 * edge function (IP intelligence provider + GPS cross-check).
 */
export function buildGeolocationCheck(
  base: Pick<AppDatabase, 'profile' | 'geolocation'>,
  opts: {
    now?: number;
    simulationOverride?: GeoSimulationMode;
    stateOverride?: string | null;
    gpsState?: string | null;
    gpsChecked?: boolean;
  } = {},
): GeolocationCheck {
  const simulation = opts.simulationOverride ?? base.geolocation?.simulation ?? 'auto';
  const profileState =
    opts.stateOverride !== undefined
      ? normalizeStateCode(opts.stateOverride)
      : normalizeStateCode(base.profile.stateCode);
  const lookup = simulateServerIpLookup(simulation, profileState);
  const gpsState = opts.gpsState !== undefined ? normalizeStateCode(opts.gpsState) : null;
  const gpsChecked = Boolean(opts.gpsChecked ?? gpsState);
  // State eligibility comes from the (simulated) server-side IP lookup only. Device GPS is a
  // cross-check: it can flag a mismatch, never self-assert a state on its own.
  const detectedState = lookup.ipState;
  return {
    userId: base.profile.id,
    detectedState,
    stateName: detectedState ? stateNameFor(detectedState) : null,
    vpnFlag: lookup.vpnFlag,
    vpnReason: lookup.vpnReason,
    ipState: lookup.ipState,
    gpsState,
    gpsChecked,
    simulation,
    source: gpsChecked ? 'ip_gps' : 'demo_ip',
    checkedAt: opts.now ?? Date.now(),
  };
}

/**
 * Build the fresh location check used by real-money action guards (deposit, paid H2H,
 * paid tournament, withdrawal). When the sandbox "Geo & VPN Demo" toggle is enabled,
 * its selected scenario overrides the normal simulation so configured rules are tested live.
 */
export function buildPaidActionCheck(base: Pick<AppDatabase, 'profile' | 'geolocation'>): GeolocationCheck {
  const demo = getGeoDemoConfig();
  if (!demo.enabled) return buildGeolocationCheck(base, {});
  if (demo.scenario === 'allowed_state') return buildGeolocationCheck(base, { simulationOverride: 'AL' });
  if (demo.scenario === 'restricted_state') return buildGeolocationCheck(base, { simulationOverride: 'FL' });
  if (demo.scenario === 'vpn_timezone') return buildGeolocationCheck(base, { simulationOverride: 'VPN' });
  return { ...buildGeolocationCheck(base, { simulationOverride: 'auto' }), lowAccuracy: true };
}

/* ------------------------------------------------------------------ */
/* Access evaluation: VPN + state mode permissions                     */
/* ------------------------------------------------------------------ */

type AccessSource = Pick<AppDatabase, 'profile' | 'stateCompliance' | 'geolocation'>;

function modeKeyFor(
  kind: PaidAccessKind,
  poolMode: PrizePoolMode | null | undefined,
  perm: ReturnType<typeof statePermissionFor>,
): StateModeKey {
  if (kind === 'paid_h2h') return 'paidH2H';
  if (kind === 'free_tournament') return 'freeTournaments';
  if (kind === 'paid_tournament') {
    return poolMode === 'guaranteed' ? 'guaranteedPaidTournaments' : 'dynamicPaidTournaments';
  }
  // Deposit is meaningful when any paid mode is ON; surface the first enabled mode.
  if (perm.paidH2H) return 'paidH2H';
  if (perm.dynamicPaidTournaments) return 'dynamicPaidTournaments';
  return 'guaranteedPaidTournaments';
}

export function evaluateGeoAccess(
  db: AccessSource,
  kind: PaidAccessKind,
  poolMode: PrizePoolMode | null = null,
): GeoAccessResult {
  const current = db.geolocation?.current ?? null;
  const stateCode = current?.detectedState ?? null;
  const stateName = stateCode ? stateNameFor(stateCode) : null;
  const perm = statePermissionFor(db.stateCompliance, stateCode);
  const modeKey = modeKeyFor(kind, poolMode, perm);
  const allPaidOff = paidModesFor(perm).length === 0;
  const siteBlocked = Boolean(current && (current.vpnFlag || (stateCode && stateSiteBlocked(perm))));
  const base = {
    kind,
    stateCode,
    stateName,
    modeKey,
    allPaidOff,
    siteBlocked,
  };
  const allow = (): GeoAccessResult => ({
    ...base,
    allowed: true,
    reason: null,
    title: '',
    message: '',
    badge: null,
  });
  const blockState = (): GeoAccessResult => {
    const place = stateName || 'your state';
    if (allPaidOff) {
      return {
        ...base,
        allowed: false,
        reason: 'state',
        title: STATE_RESTRICTED_BADGE,
        message: STATE_RESTRICTED_BADGE,
        badge: STATE_RESTRICTED_BADGE,
      };
    }
    const meta = STATE_MODE_META[modeKey];
    return {
      ...base,
      allowed: false,
      reason: 'state',
      title: `${meta.short} restricted in ${place}`,
      message: `${meta.label} are currently restricted in ${place}.`,
      badge: null,
    };
  };

  // Free ($0) tournaments respect the state's Free Tournaments toggle only — no VPN or paid-mode gate.
  if (kind === 'free_tournament') {
    if (perm.freeTournaments) return allow();
    return {
      ...base,
      allowed: false,
      reason: 'state',
      title: `Free tournaments are disabled in ${stateName || 'your state'}`,
      message: `Free ($0) tournaments are currently unavailable in ${stateName || 'your state'}.`,
      badge: null,
    };
  }

  // Hard site-wide block: VPN / proxy detected.
  if (current?.vpnFlag) {
    return {
      ...base,
      allowed: false,
      reason: 'vpn',
      title: REGION_RESTRICTED_TITLE,
      message: VPN_BLOCK_MESSAGE,
      badge: null,
    };
  }
  // Hard site-wide block: detected state has every mode OFF (the 14 restricted states by default).
  if (current && stateCode && stateSiteBlocked(perm)) {
    return {
      ...base,
      allowed: false,
      reason: 'state',
      title: REGION_RESTRICTED_TITLE,
      message: stateBlockedMessage(stateName ?? stateCode),
      badge: null,
    };
  }

  if (current?.lowAccuracy) {
    return {
      ...base,
      allowed: false,
      reason: 'accuracy',
      title: 'Location accuracy too low',
      message: 'GPS accuracy is too low to verify your state. Move to an open area, disable any VPN or proxy, and try again.',
      badge: null,
    };
  }

  if (!current) {
    return {
      ...base,
      allowed: false,
      reason: 'unverified',
      title: 'Location check required',
      message: 'Run a location check before paid deposits or paid entries.',
      badge: null,
    };
  }
  if (current.gpsChecked && current.gpsState && current.ipState && current.gpsState !== current.ipState) {
    return {
      ...base,
      allowed: false,
      reason: 'gps_mismatch',
      title: 'Location mismatch detected',
      message:
        'Your device location does not match your network location. Disable any VPN or proxy and verify again.',
      badge: null,
    };
  }
  if (!stateCode) {
    return {
      ...base,
      allowed: false,
      reason: 'unverified',
      title: 'State not verified',
      message:
        'We could not confirm a U.S. network location for this session. Disable any VPN or proxy and try again.',
      badge: null,
    };
  }
  if (kind === 'deposit' || kind === 'withdrawal') {
    return allPaidOff ? blockState() : allow();
  }
  if (perm[modeKey]) return allow();
  return blockState();
}

/* ------------------------------------------------------------------ */
/* Geolocation audit log                                               */
/* ------------------------------------------------------------------ */

export function buildGeolocationLog(
  db: Pick<AppDatabase, 'profile'>,
  check: GeolocationCheck,
  action: GeoActionKind | string,
  allowed: boolean,
  opts: { poolMode?: PrizePoolMode | null; reason?: string | null; now?: number } = {},
): GeolocationLog {
  return {
    id: uid('geo'),
    userId: db.profile.id,
    username: db.profile.username,
    detectedState: check.detectedState,
    vpnFlag: check.vpnFlag,
    allowed,
    action,
    poolMode: opts.poolMode ?? null,
    reason: opts.reason ?? null,
    timestamp: opts.now ?? check.checkedAt,
  };
}

export const MAX_GEOLOCATION_LOGS = 200;

/* ------------------------------------------------------------------ */
/* HTML5 device GPS cross-check (used when the IP check is unresolved) */
/* ------------------------------------------------------------------ */

/** Approximate geographic centers (lat, lng) used for the sandbox GPS → state check. */
const STATE_CENTERS: Record<string, [number, number]> = {
  AL: [32.8, -86.8], AK: [64.2, -149.5], AZ: [34.3, -111.7], AR: [34.9, -92.4],
  CA: [37.2, -119.3], CO: [39.0, -105.5], CT: [41.6, -72.7], DE: [39.0, -75.5],
  DC: [38.9, -77.0], FL: [28.6, -82.4], GA: [32.7, -83.4], HI: [20.3, -156.4],
  ID: [44.4, -114.6], IL: [40.0, -89.2], IN: [39.9, -86.3], IA: [42.1, -93.5],
  KS: [38.5, -98.4], KY: [37.5, -85.3], LA: [31.1, -92.0], ME: [45.4, -69.2],
  MD: [39.0, -76.8], MA: [42.3, -71.8], MI: [44.3, -85.4], MN: [46.3, -94.3],
  MS: [32.7, -89.7], MO: [38.4, -92.5], MT: [47.0, -109.6], NE: [41.5, -99.8],
  NV: [39.3, -116.6], NH: [43.7, -71.6], NJ: [40.2, -74.7], NM: [34.4, -106.1],
  NY: [42.9, -75.5], NC: [35.6, -79.4], ND: [47.5, -100.5], OH: [40.3, -82.8],
  OK: [35.6, -97.5], OR: [43.9, -120.6], PA: [40.9, -77.8], RI: [41.7, -71.6],
  SC: [33.9, -80.9], SD: [44.4, -100.2], TN: [35.9, -86.4], TX: [31.5, -99.3],
  UT: [39.3, -111.7], VT: [44.1, -72.7], VA: [37.5, -78.9], WA: [47.4, -120.5],
  WV: [38.6, -80.6], WI: [44.6, -90.0], WY: [43.0, -107.6],
};

export interface DeviceCoords {
  lat: number;
  lng: number;
  accuracy?: number;
}

export type DeviceGpsErrorKind = 'unsupported' | 'insecure' | 'denied' | 'unavailable' | 'timeout';

export interface DeviceGpsResult {
  ok: boolean;
  coords?: DeviceCoords;
  errorKind?: DeviceGpsErrorKind;
  message?: string;
}

export const GPS_ACCURACY_THRESHOLD_M = 5000;

export const GPS_DENIED_MESSAGE =
  'Browser location permission is blocked. Location permission is required for real-money deposits, paid matches, paid tournament entries, and withdrawals. Re-enable location in your browser site settings, then click Verify Location again. Free ($0) Tournaments remain available where permitted.';

export const GPS_TIMEOUT_MESSAGE =
  'Your location request timed out or was unavailable. Turn on precise location (GPS), check that location services are enabled, then try again.';

/** Nearest state center for device coordinates (sandbox cross-check helper). */
export function stateFromCoordinates(lat: number, lng: number): string | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  let best: string | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const [code, [cLat, cLng]] of Object.entries(STATE_CENTERS)) {
    const dLat = lat - cLat;
    const dLng = (lng - cLng) * Math.cos((lat * Math.PI) / 180);
    const dist = dLat * dLat + dLng * dLng;
    if (dist < bestDist) {
      bestDist = dist;
      best = code;
    }
  }
  return best;
}

/**
 * Browser native HTML5 geolocation pop-up. Must only be called after explicit
 * consent. Uses precise GPS ({ enableHighAccuracy: true, timeout: 10000,
 * maximumAge: 0 }) and returns a typed error for denied/blocked, timeout or
 * unavailable states so the UI can show re-enable and precise-location steps.
 */
export function requestDeviceGps(timeoutMs = 10_000): Promise<DeviceGpsResult> {
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    return Promise.resolve({
      ok: false,
      errorKind: 'insecure',
      message: 'Location services require a secure HTTPS connection. Open the secure site and try again.',
    });
  }
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    return Promise.resolve({
      ok: false,
      errorKind: 'unsupported',
      message: 'This browser does not support location access. Use a modern browser with precise location enabled and try again.',
    });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: DeviceGpsResult) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      navigator.geolocation.getCurrentPosition(
        (position) =>
          finish({
            ok: true,
            coords: {
              lat: position.coords.latitude,
              lng: position.coords.longitude,
              accuracy: position.coords.accuracy,
            },
          }),
        (error) => {
          if (error && error.code === 1) {
            finish({ ok: false, errorKind: 'denied', message: GPS_DENIED_MESSAGE });
            return;
          }
          if (error && error.code === 3) {
            finish({ ok: false, errorKind: 'timeout', message: GPS_TIMEOUT_MESSAGE });
            return;
          }
          finish({ ok: false, errorKind: 'unavailable', message: GPS_TIMEOUT_MESSAGE });
        },
        { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 },
      );
    } catch {
      finish({ ok: false, errorKind: 'unavailable', message: GPS_TIMEOUT_MESSAGE });
    }
  });
}
