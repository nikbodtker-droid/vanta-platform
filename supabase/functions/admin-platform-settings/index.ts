// PATCH /functions/v1/admin-platform-settings — Owner-only global fee & wallet controls.
// H2H fee, Tournament fee, GoCardless ACH fee + cap, min deposit/withdrawal, free monthly withdrawals.
import {
  json,
  preflight,
  readReason,
  requireStaff,
  serviceClient,
  writeAudit,
} from '../_shared/http.ts';

const RANGES: Record<string, [number, number]> = {
  h2h_fee_pct: [0, 30],
  tournament_fee_pct: [0, 40],
  ach_fee_pct: [0, 5],
  ach_fee_cap: [0, 50],
  min_deposit: [5, 500],
  min_withdrawal: [5, 500],
  free_monthly_withdrawals: [0, 10],
  extra_withdrawal_fee: [0, 25],
  max_deposit: [5, 25000],
  high_dollar_payout_threshold: [0, 10000],
};

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'settings.edit');
  if ('error' in auth) return auth.error;
  const { staff } = auth;

  try {
    const { data: before, error: readError } = await supabase.from('platform_settings').select('*').eq('id', true).single();
    if (readError || !before) return json({ error: 'SETTINGS_NOT_FOUND' }, 500);
    if (req.method === 'GET') return json({ settings: before });
    if (req.method !== 'PATCH' && req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

    const body = (await req.json()) as Record<string, unknown>;
    const reason = readReason(body);
    if (!reason) return json({ error: 'REASON_REQUIRED' }, 400);

    const patch: Record<string, number> = {};
    for (const [key, [min, max]] of Object.entries(RANGES)) {
      if (body[key] === undefined) continue;
      const value = Number(body[key]);
      if (!Number.isFinite(value) || value < min || value > max) {
        return json({ error: 'OUT_OF_RANGE', field: key, min, max }, 400);
      }
      if (key === 'free_monthly_withdrawals' && !Number.isInteger(value)) {
        return json({ error: 'MUST_BE_INTEGER', field: key }, 400);
      }
      patch[key] = key === 'free_monthly_withdrawals' ? value : Math.round(value * 100) / 100;
    }
    if (Object.keys(patch).length === 0) return json({ error: 'NO_CHANGES' }, 400);
    if ((patch.max_deposit ?? before.max_deposit) < (patch.min_deposit ?? before.min_deposit)) {
      return json({ error: 'MAX_DEPOSIT_BELOW_MIN' }, 400);
    }

    const { data: saved, error } = await supabase
      .from('platform_settings')
      .update({ ...patch, updated_by: staff.id, updated_at: new Date().toISOString() })
      .eq('id', true)
      .select('*')
      .single();
    if (error) return json({ error: error.message }, 400);

    const changed = Object.keys(patch).map((key) => ({
      field: key,
      from: (before as Record<string, unknown>)[key],
      to: (saved as Record<string, unknown>)[key],
    }));
    await writeAudit(supabase, staff, {
      actionType: 'settings.update',
      targetTable: 'platform_settings',
      targetId: 'global',
      summary: `Updated platform settings: ${changed.map((c) => `${c.field} ${c.from} → ${c.to}`).join('; ')}.`,
      reason,
      before,
      after: saved,
    });
    return json({ ok: true, settings: saved });
  } catch (error) {
    console.error('[admin-platform-settings]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
