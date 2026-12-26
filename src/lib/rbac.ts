import type { StaffRole } from '../types';

export type Permission =
  | 'overview.view'
  | 'settings.edit'
  | 'treasury.view'
  | 'analytics.view'
  | 'tournaments.manage'
  | 'payouts.review'
  | 'payouts.high_value'
  | 'disputes.view'
  | 'disputes.resolve'
  | 'disputes.escalate'
  | 'enforcement.manage'
  | 'staff.manage'
  | 'kyc.review'
  | 'compliance.view'
  | 'tickets.manage'
  | 'chat.moderate'
  | 'audit.view';

export const ROLE_META: Record<
  StaffRole,
  { label: string; short: string; title: string; accent: string; blurb: string }
> = {
  player: {
    label: 'Player View',
    short: 'Player',
    title: 'Competitor Account',
    accent: '#00f0ff',
    blurb: 'Lobby, tournaments, wallet and disputes only. No staff tools.',
  },
  support: {
    label: 'Support Agent',
    short: 'Support',
    title: 'Dispute & Anti-Cheat Agent',
    accent: '#ffb020',
    blurb: 'Resolve disputes with VOD evidence, escalate to a Manager. No withdrawals or settings.',
  },
  hr: {
    label: 'HR Officer',
    short: 'HR',
    title: 'HR & Compliance Officer',
    accent: '#a78bfa',
    blurb: 'Staff roster, support metrics, KYC reviews and state compliance.',
  },
  manager: {
    label: 'Manager',
    short: 'Manager',
    title: 'Operations & Tournament Director',
    accent: '#00e676',
    blurb: 'Tournaments, standard withdrawals, dispute overrides and anti-cheat enforcement.',
  },
  owner: {
    label: 'Owner',
    short: 'Owner',
    title: 'Super Admin',
    accent: '#ff4560',
    blurb: 'Treasury, fee engine, high-value withdrawals, role assignment and platform settings.',
  },
};

export const ROLE_PERMISSIONS: Record<Permission, StaffRole[]> = {
  'overview.view': ['support', 'hr', 'manager', 'owner'],
  'settings.edit': ['owner'],
  'treasury.view': ['owner'],
  'analytics.view': ['manager', 'owner'],
  'tournaments.manage': ['manager', 'owner'],
  'payouts.review': ['manager', 'owner'],
  'payouts.high_value': ['owner'],
  'disputes.view': ['support', 'manager', 'owner'],
  'disputes.resolve': ['support', 'manager', 'owner'],
  'disputes.escalate': ['support'],
  'enforcement.manage': ['manager', 'owner'],
  'staff.manage': ['hr', 'owner'],
  'kyc.review': ['hr'],
  'compliance.view': ['hr', 'owner'],
  'tickets.manage': ['support', 'hr', 'manager', 'owner'],
  'chat.moderate': ['support', 'manager', 'owner'],
  'audit.view': ['hr', 'manager', 'owner'],
};

export function can(role: StaffRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[permission]?.includes(role) ?? false;
}

export const DEMO_ROLES: StaffRole[] = ['player', 'support', 'hr', 'manager', 'owner'];

export function roleLabel(role: StaffRole): string {
  return ROLE_META[role]?.label ?? role;
}

export interface StaffProfileIdentity {
  role?: string | null;
  staff_status?: string | null;
}

/** Real role for an active staff profile (support, hr, manager, owner), else null. */
export function activeStaffRole(profile: StaffProfileIdentity | null | undefined): StaffRole | null {
  if (String(profile?.staff_status ?? '') !== 'active') return null;
  const role = String(profile?.role ?? '') as StaffRole;
  return ['support', 'hr', 'manager', 'owner'].includes(role) ? role : null;
}

/** True for an active staff profile that may open the Staff Console. */
export function isActiveStaffProfile(profile: StaffProfileIdentity | null | undefined): boolean {
  return activeStaffRole(profile) !== null;
}
