// POST /functions/v1/geo-check — 100% in-house state eligibility verification.
//
// Input body:
//   { latitude, longitude, accuracy, timezone, consent_given,
//     action_type? | action?, kind?, pool_mode?,
//     demo_mode?, demo_scenario? }
//
// Hosting headers read in memory only: cf-ipcountry, cf-region-code,
// x-vercel-ip-country, x-vercel-ip-country-region.
//
// Privacy (Zero-GPS-Storage / Zero-Raw-IP): raw latitude, longitude, accuracy,
// timezone and hosting headers stay in volatile request memory and are NEVER
// persisted, logged or returned. Only a signed, non-PII receipt
// (geo_verification_receipts) and an append-only compliance log row are written.
//
// Anti-spoofing: consent gate -> coordinate/accuracy sanity -> embedded US state
// point-in-polygon -> host country/region header cross-check -> IANA timezone
// cross-check -> live State access & mode permissions lookup.
//
// Owner/Admin Geo & VPN Demo Mode: active staff with role owner or manager may
// send demo_mode + demo_scenario. Regular players always receive live checks;
// demo flags from any other account fail closed with 403 DEMO_MODE_FORBIDDEN.
import { json, preflight, serviceClient } from '../_shared/http.ts';
import { US_STATES_GEO } from './us-states-data.ts';

const CHECK_METHOD = 'in_house_gps_tz_header';
// Receipts issued from an Owner/Admin simulated scenario carry this method so
// the client never hydrates them as live eligibility after Demo Mode is OFF.
const DEMO_CHECK_METHOD = 'owner_demo_simulation';
const CONSENT_VERSION = 'v1.0';
const ACCURACY_THRESHOLD_M = 5000;
const US_COUNTRY_MESSAGE = 'Paid competitions are only available within eligible US states.';
const TIMEZONE_MISMATCH_MESSAGE = 'Timezone mismatch detected. Please disable VPNs or timezone spoofers and try again.';
const REGION_MISMATCH_MESSAGE = 'Your network region does not match your device location. Please disable any VPN or proxy and try again.';
const VPN_MESSAGE = 'VPN/Proxy Detected — Disable your VPN, proxy, or datacenter IP and try again.';
const VPN_TIMEZONE_DEMO_MESSAGE =
  'VPN/Proxy Detected — A flagged VPN, proxy, or datacenter IP with a GPS/timezone mismatch was detected. Disable your VPN or proxy and try again.';
const OUTSIDE_US_MESSAGE = US_COUNTRY_MESSAGE;
const INVALID_COORDS_MESSAGE = 'Device location coordinates were invalid. Enable location services and try again.';
const IMPRECISE_MESSAGE =
  'Your device location is too imprecise to verify your state. Turn on precise location (GPS) and try again.';

type ModeKey = 'paid_h2h_matches' | 'dynamic_pot_paid_tournaments' | 'guaranteed_fixed_prize_tournaments' | 'free_tournaments';
type Modes = Record<ModeKey, boolean>;
type Kind = 'login' | 'deposit' | 'paid_h2h' | 'paid_tournament' | 'free_tournament' | 'withdrawal';
type ActionType =
  | 'deposit'
  | 'paid_h2h_match'
  | 'paid_tournament'
  | 'withdrawal'
  | 'free_tournament'
  | 'gps_verification'
  | 'login';
type DemoScenario = 'allowed_state' | 'restricted_state' | 'vpn_timezone' | 'low_accuracy';
type ScenarioInput = DemoScenario | 'live_gps' | null;

interface StatePermRow {
  state_code: string;
  state_name: string;
  site_access: boolean;
  paid_h2h_matches: boolean;
  dynamic_pot_paid_tournaments: boolean;
  guaranteed_fixed_prize_tournaments: boolean;
  free_tournaments: boolean;
}

interface UsGeo {
  name: string;
  bbox: [number, number, number, number];
  polygons: number[][][][];
}

// Canonical IANA timezones valid for each state (including multi-timezone states).
const STATE_TIMEZONES: Record<string, string[]> = {
  AL: ['America/Chicago'],
  AK: ['America/Anchorage', 'America/Juneau', 'America/Sitka', 'America/Metlakatla', 'America/Yakutat', 'America/Nome', 'America/Adak'],
  AZ: ['America/Phoenix', 'America/Denver'],
  AR: ['America/Chicago'],
  CA: ['America/Los_Angeles'],
  CO: ['America/Denver'],
  CT: ['America/New_York'],
  DE: ['America/New_York'],
  DC: ['America/New_York'],
  FL: ['America/New_York', 'America/Chicago'],
  GA: ['America/New_York'],
  HI: ['Pacific/Honolulu'],
  ID: ['America/Boise', 'America/Denver', 'America/Los_Angeles'],
  IL: ['America/Chicago'],
  IN: ['America/Indiana/Indianapolis', 'America/Chicago', 'America/Indiana/Knox', 'America/Indiana/Tell_City', 'America/Indiana/Petersburg', 'America/Indiana/Vincennes', 'America/Indiana/Vevay', 'America/Kentucky/Louisville'],
  IA: ['America/Chicago'],
  KS: ['America/Chicago', 'America/Denver'],
  KY: ['America/New_York', 'America/Chicago'],
  LA: ['America/Chicago'],
  ME: ['America/New_York'],
  MD: ['America/New_York'],
  MA: ['America/New_York'],
  MI: ['America/Detroit', 'America/New_York', 'America/Chicago', 'America/Menominee'],
  MN: ['America/Chicago'],
  MS: ['America/Chicago'],
  MO: ['America/Chicago'],
  MT: ['America/Denver'],
  NE: ['America/Chicago', 'America/Denver'],
  NV: ['America/Los_Angeles', 'America/Denver'],
  NH: ['America/New_York'],
  NJ: ['America/New_York'],
  NM: ['America/Denver'],
  NY: ['America/New_York'],
  NC: ['America/New_York'],
  ND: ['America/Chicago', 'America/Denver'],
  OH: ['America/New_York'],
  OK: ['America/Chicago'],
  OR: ['America/Los_Angeles', 'America/Boise'],
  PA: ['America/New_York'],
  RI: ['America/New_York'],
  SC: ['America/New_York'],
  SD: ['America/Chicago', 'America/Denver'],
  TN: ['America/Chicago', 'America/New_York'],
  TX: ['America/Chicago', 'America/Denver', 'America/Phoenix'],
  UT: ['America/Denver'],
  VT: ['America/New_York'],
  VA: ['America/New_York'],
  WA: ['America/Los_Angeles'],
  WV: ['America/New_York'],
  WI: ['America/Chicago'],
  WY: ['America/Denver'],
};

// Legacy IANA aliases some browsers still report.
const TIMEZONE_ALIASES: Record<string, string> = {
  'US/Eastern': 'America/New_York',
  'US/Central': 'America/Chicago',
  'US/Mountain': 'America/Denver',
  'US/Pacific': 'America/Los_Angeles',
  'US/Arizona': 'America/Phoenix',
  'US/Alaska': 'America/Anchorage',
  'US/Hawaii': 'Pacific/Honolulu',
  'US/East-Indiana': 'America/Indiana/Indianapolis',
  'US/Indiana-Starke': 'America/Indiana/Knox',
  'US/Michigan': 'America/Detroit',
  'US/Boise': 'America/Boise',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Fort_Wayne': 'America/Indiana/Indianapolis',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Knox_IN': 'America/Indiana/Knox',
  'Pacific/Samoa': 'Pacific/Pago_Pago',
};

// Land-border neighbours: a hosting region header may differ from the GPS state
// when a border network tower routes through an adjacent state.
const NEIGHBORS: Record<string, string[]> = {
  AL: ['FL', 'GA', 'MS', 'TN'],
  AK: [],
  AZ: ['CA', 'CO', 'NV', 'NM', 'UT'],
  AR: ['LA', 'MS', 'MO', 'OK', 'TN', 'TX'],
  CA: ['AZ', 'NV', 'OR'],
  CO: ['AZ', 'KS', 'NE', 'NM', 'OK', 'UT', 'WY'],
  CT: ['MA', 'NY', 'RI'],
  DE: ['MD', 'NJ', 'PA'],
  DC: ['MD', 'VA'],
  FL: ['AL', 'GA'],
  GA: ['AL', 'FL', 'NC', 'SC', 'TN'],
  HI: [],
  ID: ['MT', 'NV', 'OR', 'UT', 'WA', 'WY'],
  IL: ['IN', 'IA', 'KY', 'MO', 'WI'],
  IN: ['IL', 'KY', 'MI', 'OH'],
  IA: ['IL', 'MN', 'MO', 'NE', 'SD', 'WI'],
  KS: ['CO', 'MO', 'NE', 'OK'],
  KY: ['IL', 'IN', 'MO', 'OH', 'TN', 'VA', 'WV'],
  LA: ['AR', 'MS', 'TX'],
  ME: ['NH'],
  MD: ['DE', 'PA', 'VA', 'WV', 'DC'],
  MA: ['CT', 'NH', 'NY', 'RI', 'VT'],
  MI: ['IN', 'OH', 'WI'],
  MN: ['IA', 'ND', 'SD', 'WI'],
  MS: ['AL', 'AR', 'LA', 'TN'],
  MO: ['AR', 'IL', 'IA', 'KS', 'KY', 'NE', 'OK', 'TN'],
  MT: ['ID', 'ND', 'SD', 'WY'],
  NE: ['CO', 'IA', 'KS', 'MO', 'SD', 'WY'],
  NV: ['AZ', 'CA', 'ID', 'OR', 'UT'],
  NH: ['ME', 'MA', 'VT'],
  NJ: ['DE', 'NY', 'PA'],
  NM: ['AZ', 'CO', 'OK', 'TX', 'UT'],
  NY: ['CT', 'MA', 'NJ', 'PA', 'VT'],
  NC: ['GA', 'SC', 'TN', 'VA'],
  ND: ['MN', 'MT', 'SD'],
  OH: ['IN', 'KY', 'MI', 'PA', 'WV'],
  OK: ['AR', 'CO', 'KS', 'MO', 'NM', 'TX'],
  OR: ['CA', 'ID', 'NV', 'WA'],
  PA: ['DE', 'MD', 'NJ', 'NY', 'OH', 'WV'],
  RI: ['CT', 'MA'],
  SC: ['GA', 'NC'],
  SD: ['IA', 'MN', 'MT', 'NE', 'ND', 'WY'],
  TN: ['AL', 'AR', 'GA', 'KY', 'MS', 'MO', 'NC', 'VA'],
  TX: ['AR', 'LA', 'NM', 'OK'],
  UT: ['AZ', 'CO', 'ID', 'NM', 'NV', 'WY'],
  VT: ['MA', 'NH', 'NY'],
  VA: ['KY', 'MD', 'NC', 'TN', 'WV', 'DC'],
  WA: ['ID', 'OR'],
  WV: ['KY', 'MD', 'OH', 'PA', 'VA'],
  WI: ['IA', 'IL', 'MI', 'MN'],
  WY: ['CO', 'ID', 'MT', 'NE', 'SD', 'UT'],
};

// Test points (state capital / major city) used ONLY by Owner/Admin simulated
// demo presets. They live inside each state polygon, pass through the real
// point-in-polygon check and are discarded with the request.
const DEMO_STATE_POINTS: Record<string, { lat: number; lng: number; timezone: string }> = {
  AL: { lat: 32.3777, lng: -86.3006, timezone: 'America/Chicago' },
  AK: { lat: 61.2181, lng: -149.9003, timezone: 'America/Anchorage' },
  AZ: { lat: 33.4484, lng: -112.074, timezone: 'America/Phoenix' },
  AR: { lat: 34.7465, lng: -92.2896, timezone: 'America/Chicago' },
  CA: { lat: 38.5816, lng: -121.4944, timezone: 'America/Los_Angeles' },
  CO: { lat: 39.7392, lng: -104.9903, timezone: 'America/Denver' },
  CT: { lat: 41.7658, lng: -72.6734, timezone: 'America/New_York' },
  DE: { lat: 39.1582, lng: -75.5244, timezone: 'America/New_York' },
  DC: { lat: 38.9072, lng: -77.0369, timezone: 'America/New_York' },
  FL: { lat: 30.3322, lng: -81.6557, timezone: 'America/New_York' },
  GA: { lat: 33.749, lng: -84.388, timezone: 'America/New_York' },
  HI: { lat: 21.3069, lng: -157.8583, timezone: 'Pacific/Honolulu' },
  ID: { lat: 43.615, lng: -116.2023, timezone: 'America/Boise' },
  IL: { lat: 39.7817, lng: -89.6501, timezone: 'America/Chicago' },
  IN: { lat: 39.7684, lng: -86.1581, timezone: 'America/Indiana/Indianapolis' },
  IA: { lat: 41.5868, lng: -93.625, timezone: 'America/Chicago' },
  KS: { lat: 39.0473, lng: -95.6752, timezone: 'America/Chicago' },
  KY: { lat: 38.2527, lng: -85.7585, timezone: 'America/New_York' },
  LA: { lat: 30.4515, lng: -91.1871, timezone: 'America/Chicago' },
  ME: { lat: 44.3106, lng: -69.7795, timezone: 'America/New_York' },
  MD: { lat: 38.9784, lng: -76.4922, timezone: 'America/New_York' },
  MA: { lat: 42.3601, lng: -71.0589, timezone: 'America/New_York' },
  MI: { lat: 42.7325, lng: -84.5555, timezone: 'America/Detroit' },
  MN: { lat: 44.9778, lng: -93.265, timezone: 'America/Chicago' },
  MS: { lat: 32.2988, lng: -90.1848, timezone: 'America/Chicago' },
  MO: { lat: 38.5767, lng: -92.1735, timezone: 'America/Chicago' },
  MT: { lat: 46.5891, lng: -112.0391, timezone: 'America/Denver' },
  NE: { lat: 40.8136, lng: -96.7026, timezone: 'America/Chicago' },
  NV: { lat: 39.1638, lng: -119.7674, timezone: 'America/Los_Angeles' },
  NH: { lat: 43.2081, lng: -71.5376, timezone: 'America/New_York' },
  NJ: { lat: 40.2206, lng: -74.7597, timezone: 'America/New_York' },
  NM: { lat: 35.687, lng: -105.9378, timezone: 'America/Denver' },
  NY: { lat: 42.6526, lng: -73.7562, timezone: 'America/New_York' },
  NC: { lat: 35.7796, lng: -78.6382, timezone: 'America/New_York' },
  ND: { lat: 46.8083, lng: -100.7837, timezone: 'America/Chicago' },
  OH: { lat: 39.9612, lng: -82.9988, timezone: 'America/New_York' },
  OK: { lat: 35.4676, lng: -97.5164, timezone: 'America/Chicago' },
  OR: { lat: 44.9429, lng: -123.0351, timezone: 'America/Los_Angeles' },
  PA: { lat: 40.2732, lng: -76.8867, timezone: 'America/New_York' },
  RI: { lat: 41.824, lng: -71.4128, timezone: 'America/New_York' },
  SC: { lat: 34.0007, lng: -81.0348, timezone: 'America/New_York' },
  SD: { lat: 43.546, lng: -96.7313, timezone: 'America/Chicago' },
  TN: { lat: 36.1627, lng: -86.7816, timezone: 'America/Chicago' },
  TX: { lat: 30.2672, lng: -97.7431, timezone: 'America/Chicago' },
  UT: { lat: 40.7608, lng: -111.891, timezone: 'America/Denver' },
  VT: { lat: 44.4759, lng: -73.2121, timezone: 'America/New_York' },
  VA: { lat: 37.5407, lng: -77.436, timezone: 'America/New_York' },
  WA: { lat: 47.0379, lng: -122.9007, timezone: 'America/Los_Angeles' },
  WV: { lat: 38.3498, lng: -81.6326, timezone: 'America/New_York' },
  WI: { lat: 43.0731, lng: -89.4012, timezone: 'America/Chicago' },
  WY: { lat: 41.14, lng: -104.8202, timezone: 'America/Denver' },
};

const GEO_ENTRIES: Array<{ code: string; geo: UsGeo }> = Object.entries(
  US_STATES_GEO as Record<string, UsGeo>,
).map(([code, geo]) => ({ code, geo }));

function ringContains(ring: number[][], lat: number, lng: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const crosses = yi > lat !== yj > lat;
    if (crosses && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function locateState(lat: number, lng: number): string {
  for (const { code, geo } of GEO_ENTRIES) {
    const [minLng, minLat, maxLng, maxLat] = geo.bbox;
    if (lng < minLng || lng > maxLng || lat < minLat || lat > maxLat) continue;
    for (const polygon of geo.polygons) {
      if (polygon.length > 0 && ringContains(polygon[0], lat, lng)) return code;
    }
  }
  return 'OUTSIDE_US';
}

function normalizeTimezone(tz: string): string {
  const trimmed = tz.trim();
  return TIMEZONE_ALIASES[trimmed] ?? trimmed;
}

function timezoneMatches(state: string, tz: string): boolean {
  const allowed = STATE_TIMEZONES[state];
  if (!allowed) return false;
  return allowed.includes(normalizeTimezone(tz));
}

function isUsStateCode(value: string): boolean {
  return /^[A-Z]{2}$/.test(value) && Boolean(STATE_TIMEZONES[value]);
}

function headerValue(req: Request, names: string[]): string {
  for (const name of names) {
    const value = req.headers.get(name);
    if (value && value.trim() !== '') return value.trim();
  }
  return '';
}

function parseRegionHeader(raw: string): string {
  if (!raw) return '';
  let code = raw.trim().toUpperCase();
  if (code.startsWith('US-')) code = code.slice(3);
  return isUsStateCode(code) ? code : '';
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeRequest(body: Record<string, unknown>): { kind: Kind; actionType: ActionType; actionLabel: string } {
  const rawActionType = str(body.action_type).toLowerCase();
  const rawAction = str(body.action).toLowerCase();
  const rawKind = str(body.kind).toLowerCase();
  const token = rawActionType || rawAction;

  if (token === 'deposit') return { kind: 'deposit', actionType: 'deposit', actionLabel: token };
  if (['paid_h2h_match', 'paid_h2h', 'create_h2h', 'accept_h2h'].includes(token)) {
    return { kind: 'paid_h2h', actionType: 'paid_h2h_match', actionLabel: token };
  }
  if (['paid_tournament', 'enter_tournament'].includes(token)) {
    return { kind: 'paid_tournament', actionType: 'paid_tournament', actionLabel: token };
  }
  if (['withdrawal', 'withdraw'].includes(token)) {
    return { kind: 'withdrawal', actionType: 'withdrawal', actionLabel: token };
  }
  if (token === 'free_tournament') {
    return { kind: 'free_tournament', actionType: 'free_tournament', actionLabel: token };
  }
  if (token === 'gps_verification') {
    return { kind: 'login', actionType: 'gps_verification', actionLabel: token };
  }
  if (token === 'login') {
    return { kind: 'login', actionType: 'login', actionLabel: token };
  }

  if (rawKind === 'deposit') return { kind: 'deposit', actionType: 'deposit', actionLabel: 'deposit' };
  if (rawKind === 'withdrawal') return { kind: 'withdrawal', actionType: 'withdrawal', actionLabel: 'withdrawal' };
  if (rawKind === 'paid_h2h') return { kind: 'paid_h2h', actionType: 'paid_h2h_match', actionLabel: 'paid_h2h_match' };
  if (rawKind === 'paid_tournament') return { kind: 'paid_tournament', actionType: 'paid_tournament', actionLabel: 'paid_tournament' };
  if (rawKind === 'free_tournament') {
    return { kind: 'free_tournament', actionType: 'free_tournament', actionLabel: 'free_tournament' };
  }
  return { kind: 'login', actionType: 'login', actionLabel: token || 'login' };
}

function normalizeScenario(raw: unknown): ScenarioInput {
  const scenario = str(raw).toLowerCase();
  if (!scenario) return null;
  if (scenario === 'live_gps' || scenario === 'live') return 'live_gps';
  if (['allowed_state', 'allowed', 'simulated_allowed_state'].includes(scenario)) return 'allowed_state';
  if (['restricted_state', 'restricted', 'simulated_restricted_state'].includes(scenario)) return 'restricted_state';
  if (['vpn_timezone', 'vpn', 'vpn_mismatch', 'simulated_vpn_timezone', 'simulated_vpn'].includes(scenario)) {
    return 'vpn_timezone';
  }
  if (['low_accuracy', 'accuracy', 'simulated_low_accuracy'].includes(scenario)) return 'low_accuracy';
  return null;
}

function emptyModes(): Modes {
  return {
    paid_h2h_matches: false,
    dynamic_pot_paid_tournaments: false,
    guaranteed_fixed_prize_tournaments: false,
    free_tournaments: false,
  };
}

function modesFromRow(row: StatePermRow | null): Modes {
  if (!row) return emptyModes();
  return {
    paid_h2h_matches: row.paid_h2h_matches === true,
    dynamic_pot_paid_tournaments: row.dynamic_pot_paid_tournaments === true,
    guaranteed_fixed_prize_tournaments: row.guaranteed_fixed_prize_tournaments === true,
    free_tournaments: row.free_tournaments === true,
  };
}

function snapshotFromRow(row: StatePermRow | null, modes: Modes): Record<string, boolean> {
  return { site_access: row?.site_access === true, ...modes };
}

function anyPaidOn(modes: Modes): boolean {
  return modes.paid_h2h_matches || modes.dynamic_pot_paid_tournaments || modes.guaranteed_fixed_prize_tournaments;
}

function statusBadge(state: string, row: StatePermRow | null, modes: Modes): string {
  if (!state || state === 'OUTSIDE_US' || state === 'UNKNOWN' || !row || row.site_access !== true) return '';
  if (!anyPaidOn(modes) && !modes.free_tournaments) return '';
  if (
    modes.paid_h2h_matches &&
    modes.dynamic_pot_paid_tournaments &&
    modes.guaranteed_fixed_prize_tournaments &&
    modes.free_tournaments
  ) {
    return `Verified Eligible (${state})`;
  }
  if (!anyPaidOn(modes) && modes.free_tournaments) {
    return 'Free ($0) Tournaments Available in Your State — Paid Cash Play Currently Restricted';
  }
  return `Verified Eligible (${state}) — Limited Modes`;
}

function modeRestrictionMessage(kind: Kind, poolMode: string, stateName: string): string {
  if (kind === 'free_tournament') return `Free ($0) tournaments are currently restricted in ${stateName}.`;
  if (kind === 'deposit') return `Cash deposits are currently restricted in ${stateName}.`;
  if (kind === 'withdrawal') return `Withdrawals are currently restricted in ${stateName}.`;
  if (kind === 'paid_h2h') return `Paid H2H matches are currently restricted in ${stateName}.`;
  if (kind === 'paid_tournament') {
    return poolMode === 'guaranteed'
      ? `Guaranteed fixed-prize tournaments are currently restricted in ${stateName}.`
      : `Dynamic prize pool tournaments are currently restricted in ${stateName}.`;
  }
  return `This action is currently restricted in ${stateName}.`;
}

function evaluateKind(kind: Kind, poolMode: string, modes: Modes): { mode: string; allowed: boolean } {
  if (kind === 'free_tournament') return { mode: 'free_tournaments', allowed: modes.free_tournaments };
  if (kind === 'deposit' || kind === 'withdrawal') return { mode: kind, allowed: anyPaidOn(modes) };
  if (kind === 'paid_h2h') return { mode: 'paid_h2h_matches', allowed: modes.paid_h2h_matches };
  if (kind === 'paid_tournament') {
    return poolMode === 'guaranteed'
      ? { mode: 'guaranteed_fixed_prize_tournaments', allowed: modes.guaranteed_fixed_prize_tournaments }
      : { mode: 'dynamic_pot_paid_tournaments', allowed: modes.dynamic_pot_paid_tournaments };
  }
  return { mode: 'site_access', allowed: anyPaidOn(modes) || modes.free_tournaments };
}

function pickAllowedStateRow(rows: StatePermRow[]): StatePermRow | null {
  const full = rows.filter(
    (row) =>
      row.site_access === true &&
      row.paid_h2h_matches === true &&
      row.dynamic_pot_paid_tournaments === true &&
      row.guaranteed_fixed_prize_tournaments === true &&
      row.free_tournaments === true,
  );
  const paid = rows.filter(
    (row) =>
      row.site_access === true &&
      (row.paid_h2h_matches === true ||
        row.dynamic_pot_paid_tournaments === true ||
        row.guaranteed_fixed_prize_tournaments === true),
  );
  for (const code of ['TX', 'FL']) {
    const preferred = paid.find((row) => row.state_code === code);
    if (preferred) return preferred;
  }
  return full[0] ?? paid[0] ?? null;
}

function pickRestrictedStateRow(rows: StatePermRow[]): StatePermRow | null {
  // Prefer a live state where paid modes are OFF but Free ($0) Tournaments stay
  // ON (blocking paid while free stays open). Otherwise pick a blocked state
  // dynamically from the live permissions table (never a hardcoded list).
  const paidOffFreeOn = rows.filter(
    (row) =>
      row.site_access === true &&
      row.free_tournaments === true &&
      row.paid_h2h_matches !== true &&
      row.dynamic_pot_paid_tournaments !== true &&
      row.guaranteed_fixed_prize_tournaments !== true,
  );
  if (paidOffFreeOn.length > 0) {
    return paidOffFreeOn.find((row) => ['WA', 'AZ'].includes(row.state_code)) ?? paidOffFreeOn[0];
  }
  const fullBlocked = rows.filter(
    (row) =>
      row.site_access !== true ||
      (row.paid_h2h_matches !== true &&
        row.dynamic_pot_paid_tournaments !== true &&
        row.guaranteed_fixed_prize_tournaments !== true &&
        row.free_tournaments !== true),
  );
  for (const code of ['AZ', 'WA', 'FL']) {
    const preferred = fullBlocked.find((row) => row.state_code === code);
    if (preferred) return preferred;
  }
  return fullBlocked[0] ?? rows.find((row) => row.site_access !== true) ?? null;
}

function mismatchedTimezoneFor(state: string, pointTimezone: string): string {
  if (pointTimezone !== 'Pacific/Honolulu') return 'Pacific/Honolulu';
  if (!(STATE_TIMEZONES[state] ?? []).includes('America/New_York')) return 'America/New_York';
  return 'America/Los_Angeles';
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED', message: 'Use POST.' }, 405);

  const supabase = serviceClient();
  try {
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
    if (!token) {
      return json({ error: 'AUTH_REQUIRED', allowed: false, message: 'Sign in to verify your state eligibility.' }, 401);
    }
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData.user) {
      return json({ error: 'INVALID_TOKEN', allowed: false, message: 'Your session expired. Sign in again.' }, 401);
    }
    const userId = userData.user.id;

    let body: Record<string, unknown> = {};
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return json({ error: 'BAD_REQUEST', allowed: false, message: 'Invalid request body.' }, 400);
    }

    const nowIso = new Date().toISOString();
    const { kind, actionType, actionLabel } = normalizeRequest(body);
    const poolMode = body.pool_mode === 'guaranteed' || body.poolMode === 'guaranteed' ? 'guaranteed' : 'dynamic';
    const profileRes = await supabase
      .from('profiles')
      .select('username, role, staff_status')
      .eq('id', userId)
      .maybeSingle();
    const username =
      typeof profileRes.data?.username === 'string' && profileRes.data.username ? profileRes.data.username : 'player';
    const profileRole = String(profileRes.data?.role ?? 'player');
    const staffStatus = String(profileRes.data?.staff_status ?? '');
    const isDemoStaff = ['owner', 'manager'].includes(profileRole) && staffStatus === 'active';

    const demoRequested =
      body.demo_mode === true || body.demoMode === true || Boolean(str(body.demo_scenario) || str(body.demoScenario));
    const scenarioInput = normalizeScenario(body.demo_scenario ?? body.demoScenario);

    // Shared helpers: every blocked outcome (including consent/demo-role blocks)
    // issues a value-less blocked receipt and appends an immutable non-PII log.
    const issueBlockedReceipt = async (receiptState: string, checkMethod: string = CHECK_METHOD) => {
      const { data, error } = await supabase.rpc('issue_geo_verification_receipt', {
        p_user: userId,
        p_state: receiptState,
        p_site_access: false,
        p_modes: emptyModes(),
        p_check_method: checkMethod,
        p_consent_version: CONSENT_VERSION,
        p_consent_timestamp: nowIso,
      });
      if (error || !data) return null;
      return data as Record<string, unknown>;
    };

    const writeComplianceLog = async (input: {
      receiptId: string | null;
      detectedState: string;
      snapshot: Record<string, boolean>;
      vpnDetected: boolean;
      status: 'APPROVED' | 'BLOCKED';
      blockReason: string | null;
    }): Promise<Record<string, unknown> | null> => {
      const { data, error } = await supabase
        .from('compliance_action_logs')
        .insert({
          user_id: userId,
          username,
          action_type: actionType,
          geo_receipt_id: input.receiptId,
          verified_state: input.detectedState,
          detected_state: input.detectedState,
          vpn_detected: input.vpnDetected,
          status: input.status,
          block_reason: input.blockReason,
          state_mode_snapshot: input.snapshot,
          reference_id: null,
          amount_cents: null,
          consent_version: CONSENT_VERSION,
        })
        .select(
          'log_id, user_id, username, action_type, geo_receipt_id, verified_state, detected_state, vpn_detected, status, block_reason, state_mode_snapshot, reference_id, amount_cents, consent_version, created_at',
        )
        .single();
      if (error || !data) {
        console.error('[geo-check] compliance log write failed');
        return null;
      }
      return data as Record<string, unknown>;
    };

    // 1) Affirmative consent is mandatory before any location processing.
    if (body.consent_given !== true) {
      const receipt = await issueBlockedReceipt('UNKNOWN');
      const logRow = receipt
        ? await writeComplianceLog({
            receiptId: String(receipt.receipt_id),
            detectedState: 'UNKNOWN',
            snapshot: snapshotFromRow(null, emptyModes()),
            vpnDetected: false,
            status: 'BLOCKED',
            blockReason: 'CONSENT_REQUIRED',
          })
        : null;
      if (!receipt || !logRow) {
        return json(
          { error: 'GEO_STORE_FAILED', allowed: false, approved: false, message: 'Location verification is temporarily unavailable. Try again in a moment.' },
          500,
        );
      }
      const receiptId = String(receipt.receipt_id);
      return json(
        {
          error: 'CONSENT_REQUIRED',
          allowed: false,
          approved: false,
          reason: 'consent',
          action: actionLabel,
          action_type: actionType,
          kind,
          detected_state: 'UNKNOWN',
          vpn_detected: false,
          status: 'BLOCKED',
          block_reason: 'CONSENT_REQUIRED',
          receipt_id: receiptId,
          geo_receipt_id: receiptId,
          compliance_log: logRow,
          demo_mode: false,
          message: 'Explicit consent is required before we can verify your state eligibility.',
          raw_coordinates_stored: false,
        },
        403,
      );
    }

    if (demoRequested && !isDemoStaff) {
      const receipt = await issueBlockedReceipt('UNKNOWN');
      const logRow = receipt
        ? await writeComplianceLog({
            receiptId: String(receipt.receipt_id),
            detectedState: 'UNKNOWN',
            snapshot: snapshotFromRow(null, emptyModes()),
            vpnDetected: false,
            status: 'BLOCKED',
            blockReason: 'DEMO_MODE_FORBIDDEN',
          })
        : null;
      if (!receipt || !logRow) {
        return json(
          { error: 'GEO_STORE_FAILED', allowed: false, approved: false, message: 'Location verification is temporarily unavailable. Try again in a moment.' },
          500,
        );
      }
      const receiptId = String(receipt.receipt_id);
      return json(
        {
          error: 'DEMO_MODE_FORBIDDEN',
          allowed: false,
          approved: false,
          reason: 'forbidden',
          action: actionLabel,
          action_type: actionType,
          kind,
          detected_state: 'UNKNOWN',
          vpn_detected: false,
          status: 'BLOCKED',
          block_reason: 'DEMO_MODE_FORBIDDEN',
          receipt_id: receiptId,
          geo_receipt_id: receiptId,
          compliance_log: logRow,
          title: 'Demo Mode Forbidden',
          message: 'Geo & VPN Demo Mode is restricted to active Owner/Admin staff accounts. Live checks still apply.',
          demo_mode: false,
          raw_coordinates_stored: false,
        },
        403,
      );
    }
    const demoActive = demoRequested && isDemoStaff;
    const simulatedScenario: DemoScenario | null =
      demoActive && scenarioInput && scenarioInput !== 'live_gps' ? scenarioInput : null;

    // Hosting headers: read in memory only, never logged or stored.
    const countryHeaderRaw = headerValue(req, ['cf-ipcountry', 'x-vercel-ip-country']);
    const countryCode = countryHeaderRaw ? countryHeaderRaw.toUpperCase() : '';
    const regionState = parseRegionHeader(headerValue(req, ['cf-region-code', 'x-vercel-ip-country-region']));

    // 2) Coordinate + accuracy inputs. Simulated Owner/Admin presets supply
    //    test coordinates/timezone only when the request omits them; everything
    //    still runs through the real point-in-polygon + live permission checks.
    let latitude = typeof body.latitude === 'number' ? body.latitude : NaN;
    let longitude = typeof body.longitude === 'number' ? body.longitude : NaN;
    let accuracy = typeof body.accuracy === 'number' ? body.accuracy : NaN;
    let timezone = typeof body.timezone === 'string' ? body.timezone.trim() : '';
    let demoVpn = false;

    if (simulatedScenario) {
      const { data: rowsData, error: rowsError } = await supabase
        .from('state_access_mode_permissions')
        .select(
          'state_code, state_name, site_access, paid_h2h_matches, dynamic_pot_paid_tournaments, guaranteed_fixed_prize_tournaments, free_tournaments',
        );
      if (rowsError) {
        console.error('[geo-check] demo state lookup failed');
        return json(
          { error: 'GEO_LOOKUP_FAILED', allowed: false, message: 'Location verification is temporarily unavailable. Try again in a moment.' },
          500,
        );
      }
      const rows = (rowsData ?? []) as StatePermRow[];
      const scenarioRow =
        simulatedScenario === 'restricted_state' ? pickRestrictedStateRow(rows) : pickAllowedStateRow(rows);
      const point = scenarioRow ? DEMO_STATE_POINTS[scenarioRow.state_code] : undefined;
      const fallbackPoint = DEMO_STATE_POINTS.TX;
      const hasValidCoords =
        Number.isFinite(latitude) &&
        Number.isFinite(longitude) &&
        latitude >= -90 &&
        latitude <= 90 &&
        longitude >= -180 &&
        longitude <= 180;
      if (!hasValidCoords) {
        latitude = point?.lat ?? fallbackPoint.lat;
        longitude = point?.lng ?? fallbackPoint.lng;
      }
      const baseTimezone = point?.timezone ?? fallbackPoint.timezone;
      if (simulatedScenario === 'vpn_timezone') {
        demoVpn = true;
        if (!timezone) {
          // Deliberately mismatch the browser timezone with the GPS state to
          // simulate a VPN/proxy/timezone-spoofer signature.
          timezone = mismatchedTimezoneFor(scenarioRow?.state_code ?? 'TX', baseTimezone);
        }
      } else if (!timezone) {
        timezone = baseTimezone;
      }
      if (simulatedScenario === 'low_accuracy') {
        accuracy = 25000;
      } else if (!Number.isFinite(accuracy)) {
        accuracy = 25;
      }
    }

    const baseResponse = (over: Record<string, unknown>) => ({
      allowed: false,
      approved: false,
      reason: null,
      message: '',
      state: null,
      state_name: null,
      detected_state: null,
      title: null,
      site_blocked: false,
      site_access: false,
      modes: emptyModes(),
      status_badge: '',
      badge: '',
      receipt_id: null,
      geo_receipt_id: null,
      receipt_state: null,
      expires_at: null,
      verified_at: null,
      check_method: demoActive ? DEMO_CHECK_METHOD : CHECK_METHOD,
      consent_version: CONSENT_VERSION,
      action: actionLabel,
      action_type: actionType,
      kind,
      mode: null,
      pool_mode: poolMode,
      status: 'BLOCKED',
      block_reason: null,
      vpn_detected: false,
      timezone_ok: null,
      region_ok: null,
      country_ok: null,
      demo_mode: demoActive,
      demo_scenario: simulatedScenario,
      raw_coordinates_stored: false,
      compliance_log: null,
      checked_at: nowIso,
      ...over,
    });

    const blockedResult = async (opts: {
      reason: string;
      title: string;
      message: string;
      detectedState: string;
      stateName?: string | null;
      snapshot?: Record<string, boolean>;
      modes?: Modes;
      statusBadge?: string;
      vpnDetected?: boolean;
      blockReason: string;
      receiptState?: string;
      siteBlocked?: boolean;
      timezoneOk?: boolean | null;
      regionOk?: boolean | null;
      countryOk?: boolean | null;
      extra?: Record<string, unknown>;
      httpStatus?: number;
      errorCode?: string;
    }) => {
      const receipt = await issueBlockedReceipt(
        opts.receiptState ?? 'UNKNOWN',
        demoActive ? DEMO_CHECK_METHOD : CHECK_METHOD,
      );
      if (!receipt) {
        return json(
          { error: 'GEO_STORE_FAILED', allowed: false, message: 'Location verification is temporarily unavailable. Try again in a moment.' },
          500,
        );
      }
      const receiptId = String(receipt.receipt_id);
      const logRow = await writeComplianceLog({
        receiptId,
        detectedState: opts.detectedState,
        snapshot: opts.snapshot ?? snapshotFromRow(null, opts.modes ?? emptyModes()),
        vpnDetected: opts.vpnDetected === true,
        status: 'BLOCKED',
        blockReason: opts.blockReason,
      });
      if (!logRow) {
        await supabase.from('geo_verification_receipts').delete().eq('receipt_id', receiptId);
        return json(
          { error: 'GEO_LOG_FAILED', allowed: false, message: 'Location verification is temporarily unavailable. Try again in a moment.' },
          500,
        );
      }
      return json(
        baseResponse({
          allowed: false,
          approved: false,
          reason: opts.reason,
          title: opts.title,
          message: opts.message,
          state: opts.detectedState,
          state_name: opts.stateName ?? null,
          detected_state: opts.detectedState,
          site_blocked: opts.siteBlocked === true,
          // Keep site_access consistent with the live State Access & Mode
          // Permissions snapshot; approval is carried by allowed/approved.
          site_access: opts.snapshot?.site_access === true,
          modes: opts.modes ?? emptyModes(),
          status_badge: opts.statusBadge ?? '',
          badge: opts.statusBadge ?? '',
          receipt_id: receiptId,
          geo_receipt_id: receiptId,
          receipt_state: opts.receiptState ?? 'UNKNOWN',
          expires_at: receipt.expires_at,
          verified_at: receipt.verified_at,
          status: 'BLOCKED',
          block_reason: opts.blockReason,
          vpn_detected: opts.vpnDetected === true,
          timezone_ok: opts.timezoneOk ?? null,
          region_ok: opts.regionOk ?? null,
          country_ok: opts.countryOk ?? null,
          compliance_log: logRow,
          ...(opts.errorCode ? { error: opts.errorCode } : {}),
          ...(opts.extra ?? {}),
        }),
        opts.httpStatus ?? 200,
      );
    };

    // 3) Coordinate + accuracy sanity checks (raw values stay in memory only).
    const coordsValid =
      Number.isFinite(latitude) &&
      Number.isFinite(longitude) &&
      latitude >= -90 &&
      latitude <= 90 &&
      longitude >= -180 &&
      longitude <= 180 &&
      body.latitude !== null &&
      body.longitude !== null &&
      body.latitude !== '' &&
      body.longitude !== '';
    if (!coordsValid) {
      return blockedResult({
        reason: 'invalid',
        title: 'Location Invalid',
        message: INVALID_COORDS_MESSAGE,
        detectedState: 'UNKNOWN',
        blockReason: 'INVALID_COORDINATES',
        httpStatus: 400,
        errorCode: 'INVALID_COORDINATES',
      });
    }
    if (!Number.isFinite(accuracy) || accuracy < 0) {
      return blockedResult({
        reason: 'accuracy',
        title: 'Low GPS Accuracy',
        message: INVALID_COORDS_MESSAGE,
        detectedState: 'UNKNOWN',
        blockReason: 'INVALID_ACCURACY',
        httpStatus: 400,
        errorCode: 'INVALID_ACCURACY',
      });
    }

    // 4) In-house point-in-polygon state lookup (real RAM-only check).
    const gpsState = locateState(latitude, longitude);

    // 4a) Outside the US from GPS polygon: fail closed, issue a blocked receipt for audit.
    if (gpsState === 'OUTSIDE_US') {
      const modes = emptyModes();
      const snapshot = snapshotFromRow(null, modes);
      return blockedResult({
        reason: 'state',
        title: 'Region Restricted',
        message: OUTSIDE_US_MESSAGE,
        detectedState: 'OUTSIDE_US',
        stateName: 'Outside the United States',
        snapshot,
        modes,
        vpnDetected: false,
        blockReason: 'REGION_RESTRICTED',
        receiptState: 'OUTSIDE_US',
        siteBlocked: true,
        timezoneOk: Boolean(timezone) ? false : null,
        regionOk: null,
        countryOk: countryCode ? countryCode === 'US' : null,
        extra: { state: 'OUTSIDE_US' },
      });
    }

    // 5) Live State access & mode permissions lookup (never hardcoded).
    const { data: rowData, error: rowError } = await supabase
      .from('state_access_mode_permissions')
      .select(
        'state_code, state_name, site_access, paid_h2h_matches, dynamic_pot_paid_tournaments, guaranteed_fixed_prize_tournaments, free_tournaments',
      )
      .eq('state_code', gpsState)
      .maybeSingle();
    if (rowError) {
      console.error('[geo-check] state permission lookup failed');
      return json(
        { error: 'GEO_LOOKUP_FAILED', allowed: false, message: 'Location verification is temporarily unavailable. Try again in a moment.' },
        500,
      );
    }
    const row = (rowData as StatePermRow | null) ?? null;
    const modes = modesFromRow(row);
    const snapshot = snapshotFromRow(row, modes);
    const siteOpen = row?.site_access === true && (anyPaidOn(modes) || modes.free_tournaments);
    const stateName = row?.state_name ?? US_STATES_GEO[gpsState]?.name ?? gpsState;
    const badge = statusBadge(gpsState, row, modes);
    const evaluation = evaluateKind(kind, poolMode, modes);
    const allowed = siteOpen && evaluation.allowed;

    // 6) Low GPS accuracy rejection (> 5,000 m): fail closed + blocked audit row.
    if (accuracy > ACCURACY_THRESHOLD_M) {
      return blockedResult({
        reason: 'accuracy',
        title: 'Low GPS Accuracy',
        message: IMPRECISE_MESSAGE,
        detectedState: gpsState,
        stateName,
        snapshot,
        modes,
        statusBadge: badge,
        vpnDetected: false,
        blockReason: 'LOW_GPS_ACCURACY',
        receiptState: 'UNKNOWN',
        siteBlocked: false,
        timezoneOk: timezone ? timezoneMatches(gpsState, timezone) : null,
        regionOk: regionState ? regionState === gpsState || (NEIGHBORS[gpsState] ?? []).includes(regionState) : null,
        countryOk: countryCode ? countryCode === 'US' : null,
        extra: { accuracy_threshold_m: ACCURACY_THRESHOLD_M },
      });
    }

    // 7) Hosting country header cross-check (only when the header is present).
    if (countryCode && countryCode !== 'US') {
      return blockedResult({
        reason: 'country',
        title: 'Region Restricted',
        message: US_COUNTRY_MESSAGE,
        detectedState: gpsState,
        stateName,
        snapshot,
        modes,
        statusBadge: badge,
        vpnDetected: false,
        blockReason: 'COUNTRY_BLOCKED',
        receiptState: 'UNKNOWN',
        siteBlocked: true,
        timezoneOk: timezone ? timezoneMatches(gpsState, timezone) : null,
        regionOk: null,
        countryOk: false,
      });
    }

    // 8) In-house IANA timezone + hosting region + simulated VPN cross-checks.
    const timezoneOk = Boolean(timezone) && timezoneMatches(gpsState, timezone);
    const regionOk = !regionState || regionState === gpsState || (NEIGHBORS[gpsState] ?? []).includes(regionState);
    const countryOk = !countryCode || countryCode === 'US';

    if (demoVpn || !timezoneOk || !regionOk) {
      const blockReason = demoVpn
        ? 'VPN_PROXY_DETECTED'
        : !timezoneOk
          ? 'TIMEZONE_MISMATCH'
          : 'NETWORK_REGION_MISMATCH';
      const message = demoVpn
        ? VPN_TIMEZONE_DEMO_MESSAGE
        : !timezoneOk
          ? `VPN/Proxy Detected — ${TIMEZONE_MISMATCH_MESSAGE}`
          : `VPN/Proxy Detected — ${REGION_MISMATCH_MESSAGE}`;
      return blockedResult({
        reason: 'vpn',
        title: 'VPN/Proxy Detected',
        message,
        detectedState: gpsState,
        stateName,
        snapshot,
        modes,
        statusBadge: badge,
        vpnDetected: true,
        blockReason,
        receiptState: 'UNKNOWN',
        siteBlocked: false,
        timezoneOk,
        regionOk,
        countryOk,
        extra: {
          vpn_timezone_check: {
            vpn_detected: true,
            timezone_ok: timezoneOk,
            region_ok: regionOk,
            country_ok: countryOk,
          },
        },
      });
    }

    if (!row) {
      return blockedResult({
        reason: 'state',
        title: 'Region Restricted',
        message: 'VANTA Skill Arena is not currently available in your location.',
        detectedState: gpsState,
        stateName,
        snapshot,
        modes,
        statusBadge: '',
        vpnDetected: false,
        blockReason: 'REGION_RESTRICTED',
        receiptState: 'UNKNOWN',
        siteBlocked: true,
        timezoneOk,
        regionOk,
        countryOk,
      });
    }

    // 9) Signed non-PII receipt (24h) — issued for valid US GPS + timezone checks.
    const receiptState = allowed ? gpsState : 'UNKNOWN';
    const { data: receiptData, error: receiptError } = await supabase.rpc('issue_geo_verification_receipt', {
      p_user: userId,
      p_state: receiptState,
      p_site_access: allowed ? row.site_access === true : false,
      p_modes: allowed ? modes : emptyModes(),
      p_check_method: demoActive ? DEMO_CHECK_METHOD : CHECK_METHOD,
      p_consent_version: CONSENT_VERSION,
      p_consent_timestamp: nowIso,
    });
    if (receiptError || !receiptData) {
      console.error('[geo-check] receipt issue failed');
      return json(
        { error: 'GEO_STORE_FAILED', allowed: false, message: 'Location verification is temporarily unavailable. Try again in a moment.' },
        500,
      );
    }
    const receipt = receiptData as Record<string, unknown>;
    const receiptId = String(receipt.receipt_id);

    // 10) Append-only compliance master log (never stores raw coordinates or IP).
    const status: 'APPROVED' | 'BLOCKED' = allowed ? 'APPROVED' : 'BLOCKED';
    let blockReason: string | null = null;
    if (!allowed) blockReason = !siteOpen ? 'REGION_RESTRICTED' : 'STATE_MODE_LOCKED';
    const logRow = await writeComplianceLog({
      receiptId,
      detectedState: gpsState,
      snapshot,
      vpnDetected: false,
      status,
      blockReason,
    });
    if (!logRow) {
      await supabase.from('geo_verification_receipts').delete().eq('receipt_id', receiptId);
      return json(
        { error: 'GEO_LOG_FAILED', allowed: false, message: 'Location verification is temporarily unavailable. Try again in a moment.' },
        500,
      );
    }

    if (!siteOpen) {
      const restrictedMessage = `VANTA Skill Arena is not currently available in ${stateName}. Access unlocks automatically if your state is enabled.`;
      return json(
        baseResponse({
          allowed: false,
          approved: false,
          reason: 'state',
          title: 'Region Restricted',
          message: restrictedMessage,
          state: gpsState,
          state_name: stateName,
          detected_state: gpsState,
          site_blocked: true,
          site_access: false,
          modes,
          status_badge: badge,
          badge,
          receipt_id: receiptId,
          geo_receipt_id: receiptId,
          receipt_state: receiptState,
          expires_at: receipt.expires_at,
          verified_at: receipt.verified_at,
          mode: evaluation.mode,
          status: 'BLOCKED',
          block_reason: blockReason,
          vpn_detected: false,
          timezone_ok: timezoneOk,
          region_ok: regionOk,
          country_ok: countryOk,
          compliance_log: logRow,
        }),
      );
    }

    if (!evaluation.allowed) {
      return json(
        baseResponse({
          allowed: false,
          approved: false,
          reason: 'mode',
          title: 'Mode Restricted',
          message: modeRestrictionMessage(kind, poolMode, stateName),
          state: gpsState,
          state_name: stateName,
          detected_state: gpsState,
          site_access: true,
          modes,
          status_badge: badge,
          badge,
          receipt_id: receiptId,
          geo_receipt_id: receiptId,
          receipt_state: receiptState,
          expires_at: receipt.expires_at,
          verified_at: receipt.verified_at,
          mode: evaluation.mode,
          status: 'BLOCKED',
          block_reason: blockReason,
          vpn_detected: false,
          timezone_ok: timezoneOk,
          region_ok: regionOk,
          country_ok: countryOk,
          compliance_log: logRow,
        }),
      );
    }

    const successMessage = row ? `Location verified for ${stateName}.` : 'Location verified.';
    return json(
      baseResponse({
        allowed: true,
        approved: true,
        reason: null,
        title: 'Verified Eligible',
        message: successMessage,
        state: gpsState,
        state_name: stateName,
        detected_state: gpsState,
        site_access: true,
        modes,
        status_badge: badge,
        badge,
        receipt_id: receiptId,
        geo_receipt_id: receiptId,
        receipt_state: receiptState,
        expires_at: receipt.expires_at,
        verified_at: receipt.verified_at,
        mode: evaluation.mode,
        status: 'APPROVED',
        block_reason: null,
        vpn_detected: false,
        timezone_ok: timezoneOk,
        region_ok: regionOk,
        country_ok: countryOk,
        compliance_log: logRow,
      }),
    );
  } catch (error) {
    console.error('[geo-check] unexpected failure', error instanceof Error ? error.message : 'unknown');
    return json(
      { error: 'GEO_CHECK_FAILED', allowed: false, message: 'Location verification is unavailable right now. Try again in a moment.' },
      500,
    );
  }
});
