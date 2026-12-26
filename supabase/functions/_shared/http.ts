// Shared helpers for VANTA Skill Arena Edge Functions (Deno / Supabase Edge Runtime).
// Every admin-* function validates the caller's JWT, re-checks RBAC from public.profiles
// and writes an immutable staff_audit_logs row before returning.

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { corsHeaders, json, preflight } from './httpLite.ts';

export { corsHeaders, json, preflight };

/** Service-role client. Bypasses RLS — use only inside verified server-side flows. */
export function serviceClient(): SupabaseClient {
  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

/**
 * Caller-scoped client (anon key + the caller's JWT). Use this to call SECURITY DEFINER
 * RPCs that rely on auth.uid() / current_app_role() (withdrawals, disputes, KYC, tickets).
 */
export function userClient(req: Request): SupabaseClient {
  const url = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  if (!url || !anonKey) throw new Error('Missing SUPABASE_URL or SUPABASE_ANON_KEY');
  const authHeader = req.headers.get('Authorization') ?? '';
  return createClient(url, anonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export type AppRole = 'player' | 'support' | 'hr' | 'manager' | 'owner';

interface Profile {
  id: string;
  username: string | null;
  role: AppRole;
  staff_status: string | null;
}

export interface StaffContext {
  id: string;
  username: string | null;
  role: AppRole;
}

/** Permission matrix — keep in sync with src/lib/rbac.ts and public.has_permission(). */
export const ROLE_PERMISSIONS: Record<AppRole, string[] | '*'> = {
  owner: '*',
  manager: [
    'overview.view', 'analytics.view', 'tournaments.manage', 'payouts.review',
    'disputes.view', 'disputes.resolve', 'enforcement.manage', 'tickets.manage', 'audit.view', 'chat.moderate',
  ],
  hr: ['overview.view', 'staff.manage', 'kyc.review', 'compliance.view', 'tickets.manage', 'audit.view'],
  support: ['overview.view', 'disputes.view', 'disputes.resolve', 'disputes.escalate', 'tickets.manage', 'chat.moderate'],
  player: [],
};

export function roleCan(role: AppRole, permission: string): boolean {
  const allowed = ROLE_PERMISSIONS[role];
  return allowed === '*' || (Array.isArray(allowed) && allowed.includes(permission));
}

/**
 * Validate the caller's Supabase JWT and require an active staff profile with `permission`.
 * Returns { staff } on success or { error: Response } to return immediately.
 */
export async function requireStaff(
  req: Request,
  supabase: SupabaseClient,
  permission: string,
): Promise<{ staff: StaffContext } | { error: Response }> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return { error: json({ error: 'AUTH_REQUIRED' }, 401) };

  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  if (userError || !userData.user) return { error: json({ error: 'INVALID_TOKEN' }, 401) };

  const { data: profile } = await supabase
    .from('profiles')
    .select('id, username, role, staff_status')
    .eq('id', userData.user.id)
    .single<Profile>();

  if (!profile) return { error: json({ error: 'PROFILE_NOT_FOUND' }, 403) };
  if (profile.role !== 'player' && profile.staff_status !== 'active') {
    return { error: json({ error: 'STAFF_ACCOUNT_INACTIVE' }, 403) };
  }
  if (!roleCan(profile.role, permission)) {
    return { error: json({ error: 'FORBIDDEN', permission }, 403) };
  }
  return { staff: { id: profile.id, username: profile.username, role: profile.role } };
}

/** Staff actions require a written reason (min 3 chars) that lands in the audit log. */
export function readReason(body: Record<string, unknown>): string | null {
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  return reason.length >= 3 ? reason.slice(0, 500) : null;
}

export interface AuditInput {
  actionType: string;
  targetTable: string;
  targetId: string;
  summary: string;
  reason: string;
  before?: unknown;
  after?: unknown;
}

/** Append to the immutable audit log. Uses the service role; clients can never write it. */
export async function writeAudit(
  supabase: SupabaseClient,
  staff: StaffContext,
  entry: AuditInput,
): Promise<void> {
  const { error } = await supabase.from('staff_audit_logs').insert({
    actor_id: staff.id,
    actor_name: staff.username,
    actor_role: staff.role,
    action_type: entry.actionType,
    target_table: entry.targetTable,
    target_id: entry.targetId,
    summary: entry.summary,
    reason: entry.reason,
    before_state: entry.before ?? null,
    after_state: entry.after ?? null,
  });
  if (error) throw new Error(`audit_write_failed: ${error.message}`);
}

/** Maps Postgres error codes/messages raised by RPCs to HTTP responses. */
export function rpcError(error: { message: string; code?: string }): Response {
  const message = error.message ?? 'UNKNOWN_ERROR';
  if (message.includes('FORBIDDEN')) return json({ error: 'FORBIDDEN' }, 403);
  if (message.includes('OWNER_APPROVAL_REQUIRED') || message.includes('MANAGER_OVERRIDE_REQUIRED') || message.includes('ONLY_SUPPORT_ESCALATES')) {
    return json({ error: message }, 403);
  }
  if (message.includes('NOT_FOUND')) return json({ error: message }, 404);
  // Geolocation / anti-VPN / state mode enforcement (20261221000010).
  if (/VPN_DETECTED|GEO_CHECK_REQUIRED|GEO_MISMATCH|STATE_MODE_LOCKED|REGION_RESTRICTED/.test(message)) {
    const code = message.split(':')[0].trim();
    return json({ error: code, detail: message }, 403);
  }
  // Conflict-style state errors: already settled, wrong status, duplicate/late action.
  if (/ALREADY_|MUST_BE_|NOT_HIGH_VALUE|NO_CHANGE|INVALID_STATUS|NOT_KILL_RACE|NOT_DISPUTED|MATCH_NOT_DISPUTED|TOURNAMENT_CLOSED|TOURNAMENT_NOT_LIVE|TOURNAMENT_FULL|REGISTRATION_CLOSED|MATCH_NOT_OPEN|MATCH_FULL|NOT_SUBSCRIBED|VIP_PROGRAM_PAUSED|SELF_REFERRAL_BLOCKED/.test(message)) {
    return json({ error: message }, 409);
  }
  // Caller-fixable input errors.
  if (/INVALID_|REQUIRED|NOT_REGISTERED|NOT_OPEN|ONLY_OPEN|INSUFFICIENT_FUNDS|BELOW_MINIMUM|ABOVE_MAXIMUM|UNDERAGE|STATE_BLOCKED/.test(message)) {
    return json({ error: message }, 400);
  }
  console.error('[vanta-edge] rpc error', error);
  return json({ error: 'RPC_FAILED', detail: message }, 500);
}
