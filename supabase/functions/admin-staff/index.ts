// GET/POST/PATCH /functions/v1/admin-staff — HR + Owner staff roster.
// POST  { action: 'invite', email, username, role: 'manager'|'support'|'hr', reason }
// PATCH { action: 'role', user_id, role, reason }
// PATCH { action: 'status', user_id, status: 'active'|'suspended', reason }
// Invites assign Manager / Support / HR only. The Owner role cannot be granted or suspended here.
import {
  json,
  preflight,
  readReason,
  requireStaff,
  serviceClient,
  writeAudit,
} from '../_shared/http.ts';

const ASSIGNABLE = ['manager', 'support', 'hr'];
const DEFAULT_SHIFT: Record<string, string> = {
  manager: 'Mon–Fri · 09:00–17:00 ET',
  hr: 'Mon–Fri · 10:00–18:00 ET',
  support: 'Rotating · pending onboarding',
};

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'staff.manage');
  if ('error' in auth) return auth.error;
  const { staff } = auth;

  try {
    if (req.method === 'GET') {
      const { data, error } = await supabase
        .from('staff_roster')
        .select('*')
        .order('role')
        .order('username');
      if (error) return json({ error: error.message }, 400);
      return json({ staff: data });
    }
    if (req.method !== 'POST' && req.method !== 'PATCH') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

    const body = (await req.json()) as Record<string, unknown>;
    const reason = readReason(body);
    if (!reason) return json({ error: 'REASON_REQUIRED' }, 400);
    const action = String(body.action ?? (req.method === 'POST' ? 'invite' : ''));

    /* ------------------------------ INVITE ------------------------------ */
    if (req.method === 'POST' && action === 'invite') {
      const email = String(body.email ?? '').trim().toLowerCase();
      const username = String(body.username ?? '').trim();
      const role = String(body.role ?? '');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'INVALID_EMAIL' }, 400);
      if (username.length < 2 || username.length > 60) return json({ error: 'INVALID_NAME' }, 400);
      if (!ASSIGNABLE.includes(role)) return json({ error: 'INVALID_ROLE', allowed: ASSIGNABLE }, 403);

      const { data: invited, error: inviteError } = await supabase.auth.admin.inviteUserByEmail(email, {
        data: { username: username.replace(/[^a-zA-Z0-9_]/g, '') || email.split('@')[0] },
      });
      if (inviteError || !invited.user) return json({ error: 'INVITE_FAILED', detail: inviteError?.message }, 400);

      // handle_new_user() created a player profile + wallet; elevate it to invited staff.
      const { data: updated, error: updateError } = await supabase
        .from('profiles')
        .update({
          role,
          staff_status: 'invited',
          shift: DEFAULT_SHIFT[role],
          display_name: username,
          last_active_at: new Date().toISOString(),
        })
        .eq('id', invited.user.id)
        .select('id, username, role, staff_status, shift')
        .single();
      if (updateError) return json({ error: updateError.message }, 400);

      await writeAudit(supabase, staff, {
        actionType: 'staff.invite',
        targetTable: 'profiles',
        targetId: updated.id,
        summary: `Invited ${username} as ${role} (${email}).`,
        reason,
        before: null,
        after: { role, staff_status: 'invited', email },
      });
      return json({ ok: true, staff: updated }, 201);
    }

    const userId = String(body.user_id ?? '');
    if (!userId) return json({ error: 'USER_REQUIRED' }, 400);
    const { data: target } = await supabase
      .from('profiles')
      .select('id, username, role, staff_status, shift')
      .eq('id', userId)
      .maybeSingle();
    if (!target) return json({ error: 'STAFF_NOT_FOUND' }, 404);
    if (target.role === 'owner') return json({ error: 'OWNER_PROTECTED', message: 'The Owner account cannot be changed here.' }, 403);
    // Regular player accounts must be invited as staff first — never promoted directly.
    if (target.role === 'player') {
      return json({ error: 'NOT_STAFF', message: 'Invite this player as staff before assigning an operations role.' }, 400);
    }

    /* --------------------------- ROLE CHANGE ---------------------------- */
    if (action === 'role') {
      const role = String(body.role ?? '');
      if (!ASSIGNABLE.includes(role)) return json({ error: 'INVALID_ROLE', allowed: ASSIGNABLE }, 403);
      if (target.role === role) return json({ error: 'NO_CHANGE' }, 400);
      const { data: updated, error } = await supabase
        .from('profiles')
        .update({ role, ...(target.shift ? {} : { shift: DEFAULT_SHIFT[role] }) })
        .eq('id', userId)
        .select('id, username, role, staff_status')
        .single();
      if (error) return json({ error: error.message }, 400);
      await writeAudit(supabase, staff, {
        actionType: 'staff.role_update',
        targetTable: 'profiles',
        targetId: userId,
        summary: `Changed ${target.username}'s role from ${target.role} to ${role}.`,
        reason,
        before: { role: target.role },
        after: { role },
      });
      return json({ ok: true, staff: updated });
    }

    /* -------------------------- STATUS CHANGE --------------------------- */
    if (action === 'status') {
      const status = String(body.status ?? '');
      if (!['active', 'suspended'].includes(status)) return json({ error: 'INVALID_STATUS' }, 400);
      if (target.staff_status === status) return json({ error: 'NO_CHANGE' }, 400);
      const { data: updated, error } = await supabase
        .from('profiles')
        .update({ staff_status: status, last_active_at: new Date().toISOString() })
        .eq('id', userId)
        .select('id, username, role, staff_status')
        .single();
      if (error) return json({ error: error.message }, 400);
      await writeAudit(supabase, staff, {
        actionType: status === 'suspended' ? 'staff.suspend' : 'staff.reactivate',
        targetTable: 'profiles',
        targetId: userId,
        summary: status === 'suspended'
          ? `Suspended ${target.username} (${target.role}).`
          : `Activated staff account for ${target.username} (${target.role}).`,
        reason,
        before: { staff_status: target.staff_status },
        after: { staff_status: status },
      });
      return json({ ok: true, staff: updated });
    }

    return json({ error: 'INVALID_ACTION' }, 400);
  } catch (error) {
    console.error('[admin-staff]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
