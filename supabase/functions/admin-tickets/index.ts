// GET/PATCH /functions/v1/admin-tickets — Support Desk (Support / HR / Manager / Owner).
// PATCH { id, action: 'resolve', note, reason } -> resolve_support_ticket() updates the ticket,
// increments the staff member's resolution metric and writes the immutable audit log.
import {
  json,
  preflight,
  readReason,
  requireStaff,
  rpcError,
  serviceClient,
  userClient,
} from '../_shared/http.ts';

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'tickets.manage');
  if ('error' in auth) return auth.error;
  const { staff } = auth;

  if (req.method === 'GET') {
    const { data: tickets, error } = await supabase
      .from('support_tickets')
      .select('*')
      .order('status', { ascending: true })
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) return json({ error: error.message }, 400);
    const { data: roster } = await supabase
      .from('profiles')
      .select('id, username, role, shift, tickets_resolved, avg_resolution_mins, staff_status')
      .neq('role', 'player')
      .eq('staff_status', 'active');
    return json({ tickets: tickets ?? [], staff: roster ?? [], role: staff.role });
  }

  if (req.method !== 'PATCH' && req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const id = typeof body.id === 'string' ? body.id : '';
    const note = readReason({ reason: body.note ?? body.reason });
    if (!id) return json({ error: 'TICKET_REQUIRED' }, 400);
    if (String(body.action ?? 'resolve') !== 'resolve') return json({ error: 'INVALID_ACTION', allowed: ['resolve'] }, 400);
    if (!note) return json({ error: 'NOTE_REQUIRED', message: 'Add a resolution note (3+ chars).' }, 400);

    const { data, error } = await userClient(req).rpc('resolve_support_ticket', {
      p_ticket_id: id,
      p_note: note,
    });
    if (error) return rpcError(error);
    return json({ ok: true, ticket: data });
  } catch (error) {
    console.error('[admin-tickets]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
