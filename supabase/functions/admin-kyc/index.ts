// GET/PATCH /functions/v1/admin-kyc — HR & Compliance KYC / 18+ verification (read-only for Owner).
// Delegates decisions to review_kyc(), which blocks approval when age < 18 or the state is on
// the U.S. geolocation blocklist, then writes the audit log.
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
  // HR holds kyc.review; Owner holds compliance.view. Read requires either, writes need kyc.review.
  let auth = await requireStaff(req, supabase, 'kyc.review');
  if ('error' in auth) {
    if (req.method !== 'GET') return auth.error;
    auth = await requireStaff(req, supabase, 'compliance.view');
    if ('error' in auth) return auth.error;
  }

  if (req.method === 'GET') {
    const { data, error } = await supabase
      .from('kyc_records')
      .select('*')
      .order('status', { ascending: true })
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) return json({ error: error.message }, 400);
    const { data: geo } = await supabase.from('geo_blocks').select('*').order('attempts', { ascending: false });
    return json({ kyc_records: data, geo_blocks: geo ?? [], role: auth.staff.role });
  }

  if (req.method !== 'PATCH' && req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const id = typeof body.id === 'string' ? body.id : '';
    const decision = String(body.decision ?? '');
    const note = readReason({ reason: body.note ?? body.reason });
    if (!id || !['verified', 'rejected'].includes(decision)) {
      return json({ error: 'INVALID_DECISION', allowed: ['verified', 'rejected'] }, 400);
    }
    if (!note) return json({ error: 'NOTE_REQUIRED', message: 'Add a review note (3+ chars).' }, 400);

    const { data, error } = await userClient(req).rpc('review_kyc', {
      p_id: id,
      p_decision: decision,
      p_note: note,
    });
    if (error) return rpcError(error);
    return json({ ok: true, kyc_record: data });
  } catch (error) {
    console.error('[admin-kyc]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
