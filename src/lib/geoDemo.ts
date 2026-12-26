/**
 * Owner/Admin Geo & VPN Demo Mode client state.
 *
 * The toggle + active simulated scenario are UI preferences only. The geo-check
 * Edge Function independently verifies that the caller is an active Owner or
 * Manager before honoring demo_mode, and regular players always run live checks.
 */

export type GeoDemoScenario = 'allowed_state' | 'restricted_state' | 'vpn_timezone' | 'low_accuracy';

export const GEO_DEMO_MODE_KEY = 'vanta.geoDemoMode';
export const GEO_DEMO_SCENARIO_KEY = 'vanta.geoDemoScenario';
/** check_method stamped on receipts issued from a simulated Owner/Admin check. */
export const GEO_DEMO_CHECK_METHOD = 'owner_demo_simulation';

export interface GeoDemoConfig {
  enabled: boolean;
  scenario: GeoDemoScenario;
}

export interface GeoDemoStaffIdentity {
  role?: string | null;
  staff_status?: string | null;
}

/**
 * True only for an active Owner or Manager (Admin) profile. geo-check and
 * assert_paid_action_allowed apply the same rule on the server.
 */
export function isActiveGeoDemoStaff(profile: GeoDemoStaffIdentity | null | undefined): boolean {
  const role = String(profile?.role ?? '');
  const status = String(profile?.staff_status ?? '');
  return (role === 'owner' || role === 'manager') && status === 'active';
}

export interface GeoDemoScenarioMeta {
  /** Full preset label (matches the Staff Console buttons). */
  label: string;
  /** Compact label for banners and toasts. */
  shortLabel: string;
  /** What the simulated check does. */
  description: string;
}

export const GEO_DEMO_SCENARIOS: GeoDemoScenario[] = [
  'allowed_state',
  'restricted_state',
  'vpn_timezone',
  'low_accuracy',
];

export const GEO_DEMO_SCENARIO_META: Record<GeoDemoScenario, GeoDemoScenarioMeta> = {
  allowed_state: {
    label: 'Simulated Allowed State (e.g., Texas / Florida)',
    shortLabel: 'Simulated Allowed State',
    description:
      'Uses test coordinates inside an allowed state. The real point-in-polygon check and the live State Access & Mode Permissions table decide the result.',
  },
  restricted_state: {
    label: 'Simulated Restricted State (e.g., Washington / Arizona)',
    shortLabel: 'Simulated Restricted State',
    description:
      'Uses test coordinates inside a restricted state. Paid actions block while Free ($0) Tournaments stay open only where the live table allows them.',
  },
  vpn_timezone: {
    label: 'Simulated VPN / Proxy / Timezone Mismatch',
    shortLabel: 'Simulated VPN / Timezone Mismatch',
    description:
      'Simulates a flagged VPN/proxy with a GPS/timezone mismatch. geo-check fails closed and blocks the transaction with "VPN/Proxy Detected".',
  },
  low_accuracy: {
    label: 'Simulated Low GPS Accuracy (accuracy 25000 m)',
    shortLabel: 'Simulated Low GPS Accuracy',
    description:
      'Sends accuracy 25000 m. geo-check rejects the check as too imprecise to verify a state.',
  },
};

export function isGeoDemoScenario(value: unknown): value is GeoDemoScenario {
  return typeof value === 'string' && (GEO_DEMO_SCENARIOS as string[]).includes(value);
}

export function geoDemoDiagnosticLabel(scenario: string): string {
  if (scenario === 'live_gps') return 'Live Real GPS (Browser Pop-up)';
  if (scenario === 'live') return 'Live check';
  return isGeoDemoScenario(scenario) ? GEO_DEMO_SCENARIO_META[scenario].label : scenario;
}

function readEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(GEO_DEMO_MODE_KEY) === '1';
  } catch {
    return false;
  }
}

function readScenario(): GeoDemoScenario {
  if (typeof window === 'undefined') return 'allowed_state';
  try {
    const stored = window.localStorage.getItem(GEO_DEMO_SCENARIO_KEY);
    return isGeoDemoScenario(stored) ? stored : 'allowed_state';
  } catch {
    return 'allowed_state';
  }
}

let config: GeoDemoConfig = { enabled: readEnabled(), scenario: readScenario() };
const listeners = new Set<() => void>();

function persist(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(GEO_DEMO_MODE_KEY, config.enabled ? '1' : '0');
    window.localStorage.setItem(GEO_DEMO_SCENARIO_KEY, config.scenario);
  } catch {
    // Storage can be unavailable in private windows; the toggle still works in memory.
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

/** Stable snapshot for useSyncExternalStore / direct reads at request time. */
export function getGeoDemoConfig(): GeoDemoConfig {
  return config;
}

export function subscribeGeoDemo(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setGeoDemoEnabled(enabled: boolean): void {
  if (config.enabled === enabled) return;
  config = { ...config, enabled };
  persist();
  emit();
}

export function setGeoDemoScenario(scenario: GeoDemoScenario): void {
  if (!isGeoDemoScenario(scenario) || config.scenario === scenario) return;
  config = { ...config, scenario };
  persist();
  emit();
}

// Keep open tabs in sync: turning Demo Mode off in one tab disarms every tab.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== null && event.key !== GEO_DEMO_MODE_KEY && event.key !== GEO_DEMO_SCENARIO_KEY) return;
    const next: GeoDemoConfig = { enabled: readEnabled(), scenario: readScenario() };
    if (next.enabled === config.enabled && next.scenario === config.scenario) return;
    config = next;
    emit();
  });
}
