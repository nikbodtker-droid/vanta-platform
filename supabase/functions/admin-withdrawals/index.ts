// GET/PATCH /functions/v1/admin-withdrawals — Manager + Owner withdrawal queue.
// Actions: approve | send_to_owner | reject | mark_paid. Delegates to review_withdrawal(),
// which enforces: Manager approves <= threshold; withdrawals > threshold need Owner final approval.
import {
  json,
  preflight,
  readReason,
  requireStaff,
  rpcError,
  serviceClient,
  userClient,
} from '../_shared/http.ts';

const ACTIONS = ['approve', 'send_to_owner', 'reject', 'mark_paid'];

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'payouts.review');
  if ('error' in auth) return auth.error;
  const { staff } = auth;

  if (req.method === 'GET') {
    const { data, error } = await supabase
      .from('withdrawals')
      .select('*, profiles!withdrawals_user_id_fkey (username)')
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) return json({ error: error.message }, 400);
    return json({ withdrawals: data, role: staff.role });
  }
  if (req.method !== 'PATCH' && req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const id = typeof body.id === 'string' ? body.id : '';
    const action = String(body.action ?? '');
    const reason = readReason(body);
    if (!id || !ACTIONS.includes(action)) return json({ error: 'INVALID_ACTION', allowed: ACTIONS }, 400);
    if (!reason) return json({ error: 'REASON_REQUIRED', message: 'Add a review note (3+ chars) — it is sent to the player and audited.' }, 400);

    // Call the RPC as the authenticated staff user so auth.uid()/current_app_role() apply.
    const { data, error } = await userClient(req).rpc('review_withdrawal', {
      p_id: id,
      p_action: action,
      p_reason: reason,
    });
    if (error) return rpcError(error);
    return json({ ok: true, withdrawal: data });
  } catch (error) {
    console.error('[admin-withdrawals]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
