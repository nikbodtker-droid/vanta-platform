// GET/PATCH /functions/v1/admin-disputes — Support / Manager / Owner dispute & anti-cheat queue.
// Actions: award_a | award_b | void_refund | award_a_penalize_b | award_b_penalize_a | escalate.
// Delegates to resolve_dispute() (0008), which enforces RBAC (Support rules on open cases +
// escalates; Manager/Owner override escalated cases), settles wallets/ledger safely, runs the
// Owner-configured false-report strike ladder for penalize actions and appends the immutable audit log.
import {
  json,
  preflight,
  readReason,
  requireStaff,
  rpcError,
  serviceClient,
  userClient,
} from '../_shared/http.ts';

const ACTIONS = [
  'award_a',
  'award_b',
  'void_refund',
  'award_a_penalize_b',
  'award_b_penalize_a',
  'escalate',
];

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'disputes.view');
  if ('error' in auth) return auth.error;
  const { staff } = auth;

  if (req.method === 'GET') {
    const scope = new URL(req.url).searchParams.get('scope') ?? 'active';
    let query = supabase
      .from('disputes')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(100);
    if (scope === 'active') query = query.in('status', ['open', 'escalated']);
    if (scope === 'closed') query = query.in('status', ['resolved', 'voided']);
    const { data: disputes, error } = await query;
    if (error) return json({ error: error.message }, 400);

    const { data: flags } = await supabase
      .from('anti_cheat_flags')
      .select('*')
      .order('resolved', { ascending: true })
      .order('created_at', { ascending: false })
      .limit(100);
    return json({ disputes, flags: flags ?? [], role: staff.role });
  }

  if (req.method !== 'PATCH' && req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const id = typeof body.id === 'string' ? body.id : '';
    const action = String(body.action ?? '');
    const reason = readReason(body);
    if (!id || !ACTIONS.includes(action)) return json({ error: 'INVALID_ACTION', allowed: ACTIONS }, 400);
    if (!reason) return json({ error: 'REASON_REQUIRED' }, 400);

    // Support Agents cannot rule on escalated cases; the RPC raises MANAGER_OVERRIDE_REQUIRED.
    const { data, error } = await userClient(req).rpc('resolve_dispute', {
      p_dispute_id: id,
      p_action: action,
      p_reason: reason,
    });
    if (error) return rpcError(error);
    return json({ ok: true, dispute: data });
  } catch (error) {
    console.error('[admin-disputes]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
