import type {
  PrizePoolMode,
  StateComplianceSettings,
  StateModeKey,
  StateModePermission,
  Tournament,
} from '../types';
import { STATE_CODES, US_STATES } from '../data/games';

/** Badge copy shown to players in a custom "Free only" state where paid modes are OFF. */
export const STATE_RESTRICTED_BADGE =
  'Free ($0) Tournaments Available in Your State — Paid Cash Play Currently Restricted.';

/** Full-screen notice shown when a VPN, proxy or datacenter IP is detected. */
export const VPN_BLOCK_MESSAGE =
  'VPN or Proxy Detected — Please disable your VPN or proxy to access VANTA Skill Arena.';

/** Exact heading of the full-screen hard block. */
export const REGION_RESTRICTED_TITLE = 'Region Restricted';

/** Exact full-screen notice copy for a restricted state. */
export function stateBlockedMessage(stateName: string): string {
  const place = stateName.trim() || 'your state';
  return `VANTA Skill Arena is not currently available in ${place}. Access will unlock automatically if/when your state is enabled.`;
}

/** 14 states pre-configured as hard-blocked (Region Restricted, all modes OFF) by default. */
export const RESTRICTED_DEFAULT_STATE_CODES: string[] = [
  'AZ',
  'AR',
  'CT',
  'DE',
  'FL',
  'HI',
  'IN',
  'LA',
  'MD',
  'MS',
  'MT',
  'SC',
  'SD',
  'TN',
];

export const STATE_MODE_KEYS: StateModeKey[] = [
  'paidH2H',
  'dynamicPaidTournaments',
  'guaranteedPaidTournaments',
  'freeTournaments',
];

export const STATE_MODE_META: Record<
  StateModeKey,
  { label: string; short: string; description: string }
> = {
  paidH2H: {
    label: 'Paid H2H Matches',
    short: 'Paid H2H',
    description: 'Quick Match, open challenge accepts and custom posted paid head-to-head matches.',
  },
  dynamicPaidTournaments: {
    label: 'Dynamic Prize Pool Tournaments',
    short: 'Dynamic paid',
    description:
      'Paid tournaments whose prize pool is a share of entry fees and grows with every registration.',
  },
  guaranteedPaidTournaments: {
    label: 'Guaranteed Fixed-Prize Tournaments',
    short: 'Guaranteed fixed',
    description:
      'Free-entry ($0) tournaments with a fixed $X cash prize pool guaranteed regardless of how many players enter.',
  },
  freeTournaments: {
    label: 'Free ($0) Tournaments',
    short: 'Free',
    description: 'Free-entry tournaments that award Play Credits, RP and badges.',
  },
};

const CODE_TO_NAME: Record<string, string> = Object.fromEntries(
  Object.entries(STATE_CODES).map(([name, code]) => [code, name]),
);

const NAME_TO_CODE: Record<string, string> = Object.fromEntries(
  Object.entries(STATE_CODES).map(([name, code]) => [name.toLowerCase(), code]),
);

/** Resolve a state name or 2-letter code to its canonical U.S. postal code. */
export function normalizeStateCode(value: string | null | undefined): string | null {
  if (!value) return null;
  const raw = value.trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (upper.length === 2 && CODE_TO_NAME[upper]) return upper;
  const byName = NAME_TO_CODE[raw.toLowerCase()];
  if (byName) return byName;
  return null;
}

/** Full state name from a code or name (e.g. "FL" → "Florida"). */
export function stateNameFor(value: string | null | undefined): string {
  const code = normalizeStateCode(value);
  if (code) return CODE_TO_NAME[code];
  return value?.trim() || '';
}

export function isDefaultRestrictedState(code: string | null | undefined): boolean {
  const normalized = normalizeStateCode(code);
  return normalized !== null && RESTRICTED_DEFAULT_STATE_CODES.includes(normalized);
}

/** Default permission row: 14 restricted states → all modes OFF (site-wide block); everyone else → all four ON. */
export function defaultStatePermission(code: string, name?: string): StateModePermission {
  const normalized = normalizeStateCode(code) ?? code.toUpperCase();
  const restricted = RESTRICTED_DEFAULT_STATE_CODES.includes(normalized);
  return {
    code: normalized,
    name: name ?? stateNameFor(normalized) ?? normalized,
    siteAccess: !restricted,
    paidH2H: !restricted,
    dynamicPaidTournaments: !restricted,
    guaranteedPaidTournaments: !restricted,
    freeTournaments: !restricted,
  };
}

/** One-click Site Access: ON enables all four modes; OFF blocks the entire site in that state. */
export function setStateAccess(row: StateModePermission, enabled: boolean): StateModePermission {
  return {
    ...row,
    siteAccess: enabled,
    paidH2H: enabled,
    dynamicPaidTournaments: enabled,
    guaranteedPaidTournaments: enabled,
    freeTournaments: enabled,
  };
}

/** Fresh 50-state + D.C. grid with the required pre-configured defaults. */
export function defaultStateCompliance(): StateComplianceSettings {
  return {
    states: US_STATES.map((name) => defaultStatePermission(STATE_CODES[name], name)),
    updatedAt: null,
    updatedBy: null,
  };
}

/** Fill missing rows / fields from the defaults so older saved databases stay valid. */
export function normalizeStateCompliance(
  input: Partial<StateComplianceSettings> | null | undefined,
): StateComplianceSettings {
  const stored = new Map<string, Partial<StateModePermission>>();
  if (Array.isArray(input?.states)) {
    for (const row of input.states) {
      const code = normalizeStateCode(row?.code ?? row?.name);
      if (code) stored.set(code, row);
    }
  }
  return {
    states: US_STATES.map((name) => {
      const code = STATE_CODES[name];
      const base = defaultStatePermission(code, name);
      const saved = stored.get(code);
      if (!saved) return base;
      return {
        code,
        name,
        siteAccess: typeof saved.siteAccess === 'boolean' ? saved.siteAccess : base.siteAccess,
        paidH2H: typeof saved.paidH2H === 'boolean' ? saved.paidH2H : base.paidH2H,
        dynamicPaidTournaments:
          typeof saved.dynamicPaidTournaments === 'boolean'
            ? saved.dynamicPaidTournaments
            : base.dynamicPaidTournaments,
        guaranteedPaidTournaments:
          typeof saved.guaranteedPaidTournaments === 'boolean'
            ? saved.guaranteedPaidTournaments
            : base.guaranteedPaidTournaments,
        freeTournaments:
          typeof saved.freeTournaments === 'boolean' ? saved.freeTournaments : base.freeTournaments,
      };
    }),
    updatedAt: typeof input?.updatedAt === 'number' ? input.updatedAt : null,
    updatedBy: typeof input?.updatedBy === 'string' ? input.updatedBy : null,
  };
}

/** Permission row for a state; falls back to that state's default when missing. */
export function statePermissionFor(
  compliance: StateComplianceSettings | null | undefined,
  state: string | null | undefined,
): StateModePermission {
  const code = normalizeStateCode(state);
  if (code) {
    const found = compliance?.states?.find((row) => row.code === code);
    if (found) return found;
    return defaultStatePermission(code);
  }
  // Unknown state: fail closed on every mode so the full-site Region Restricted block applies.
  return {
    code: '',
    name: '',
    siteAccess: false,
    paidH2H: false,
    dynamicPaidTournaments: false,
    guaranteedPaidTournaments: false,
    freeTournaments: false,
  };
}

/** True when a state row has every mode OFF: the entire site is hard-blocked there. */
export function stateSiteBlocked(perm: StateModePermission): boolean {
  return perm.siteAccess === false || (paidModesFor(perm).length === 0 && !perm.freeTournaments);
}

/** True when visitors detected in this state must see the full-screen Region Restricted notice. */
export function isStateSiteBlocked(
  compliance: StateComplianceSettings | null | undefined,
  state: string | null | undefined,
): boolean {
  const code = normalizeStateCode(state);
  if (!code) return false;
  return stateSiteBlocked(statePermissionFor(compliance, code));
}

/** State codes currently hard-blocked, in grid order. */
export function blockedStateCodes(compliance: StateComplianceSettings | null | undefined): string[] {
  return (compliance?.states ?? [])
    .filter((row) => stateSiteBlocked(row))
    .map((row) => row.code);
}

/** Paid mode keys that are ON for this state row. */
export function paidModesFor(perm: StateModePermission): StateModeKey[] {
  return (['paidH2H', 'dynamicPaidTournaments', 'guaranteedPaidTournaments'] as StateModeKey[]).filter(
    (key) => perm[key],
  );
}

export function stateAllowsPaidPlay(perm: StateModePermission): boolean {
  return paidModesFor(perm).length > 0;
}

/** Which permission row governs a tournament: free reward, guaranteed fixed prize, or dynamic paid. */
export function tournamentModeKey(
  tournament: Pick<Tournament, 'entryFee' | 'prizePoolMode'>,
): StateModeKey {
  if (tournament.prizePoolMode === 'guaranteed') return 'guaranteedPaidTournaments';
  if (tournament.entryFee <= 0) return 'freeTournaments';
  return 'dynamicPaidTournaments';
}

export function prizePoolModeOf(
  tournament: Pick<Tournament, 'prizePoolMode'> | null | undefined,
): PrizePoolMode {
  return tournament?.prizePoolMode === 'guaranteed' ? 'guaranteed' : 'dynamic';
}

export interface StateStatusSummary {
  kind: 'open' | 'restricted' | 'custom';
  label: string;
}

/** Human status for one state row in the Owner grid. */
export function stateStatusFor(perm: StateModePermission): StateStatusSummary {
  const paid = paidModesFor(perm);
  if (!perm.siteAccess || (paid.length === 0 && !perm.freeTournaments)) {
    return { kind: 'restricted', label: 'RESTRICTED' };
  }
  if (paid.length === 3 && perm.freeTournaments) return { kind: 'open', label: 'OPEN' };
  if (paid.length === 0 && perm.freeTournaments) return { kind: 'custom', label: 'FREE ONLY' };
  return { kind: 'custom', label: 'CUSTOM' };
}

/** Validate a full state permission grid before saving. */
export function validateStateCompliance(next: StateComplianceSettings): string | null {
  if (!next || !Array.isArray(next.states)) return 'State permission grid is missing.';
  const seen = new Set<string>();
  for (const row of next.states) {
    const code = normalizeStateCode(row.code);
    if (!code) return `Unknown state code “${row.code}”.`;
    if (seen.has(code)) return `Duplicate state row for ${code}.`;
    seen.add(code);
    if (typeof row.siteAccess !== 'boolean') {
      return `${stateNameFor(code)} · Site Access must be ON or OFF.`;
    }
    for (const key of STATE_MODE_KEYS) {
      if (typeof row[key] !== 'boolean') {
        return `${stateNameFor(code)} · ${STATE_MODE_META[key].label} must be ON or OFF.`;
      }
    }
  }
  if (seen.size !== US_STATES.length) {
    return `The compliance grid must include all ${US_STATES.length} jurisdictions (50 states + D.C.).`;
  }
  return null;
}

export interface StateChangeSummary {
  code: string;
  name: string;
  changes: Array<{ key: StateModeKey | 'siteAccess'; label: string; from: boolean; to: boolean }>;
}

/** Per-state differences between two grids, used for the unsaved-changes bar and audit log. */
export function diffStateCompliance(
  before: StateComplianceSettings,
  after: StateComplianceSettings,
): StateChangeSummary[] {
  const result: StateChangeSummary[] = [];
  for (const next of after.states) {
    const prev = before.states.find((row) => row.code === next.code);
    if (!prev) continue;
    const changes: StateChangeSummary['changes'] = [];
    if (prev.siteAccess !== next.siteAccess) {
      changes.push({ key: 'siteAccess', label: 'Site Access', from: prev.siteAccess, to: next.siteAccess });
    }
    for (const key of STATE_MODE_KEYS) {
      if (prev[key] !== next[key]) {
        changes.push({ key, label: STATE_MODE_META[key].label, from: prev[key], to: next[key] });
      }
    }
    if (changes.length > 0) result.push({ code: next.code, name: next.name, changes });
  }
  return result;
}

/** Plain serialisable snapshot for staff audit logs. */
export function stateComplianceSnapshot(next: StateComplianceSettings): Record<string, unknown> {
  return {
    states: next.states.map((row) => ({
      code: row.code,
      siteAccess: row.siteAccess,
      paidH2H: row.paidH2H,
      dynamicPaidTournaments: row.dynamicPaidTournaments,
      guaranteedPaidTournaments: row.guaranteedPaidTournaments,
      freeTournaments: row.freeTournaments,
    })),
  };
}
