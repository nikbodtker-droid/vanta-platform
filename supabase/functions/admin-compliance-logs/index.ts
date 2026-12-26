// GET /functions/v1/admin-compliance-logs — Staff Console → Audit Log master feed.
//
// Append-only compliance_action_logs, readable only by staff with audit.view
// (Owner / Manager / HR via requireStaff). Supports quick filter groups, search
// by username / user id / 2-letter state / receipt id, and CSV export.
//
//   GET ?limit=500&filter=all|geo|deposits|entries|withdrawals|blocked
//       &q=<username | user_id | state | receipt_id>&user_id=<uuid>
//       &state=<XX>&format=json|csv
import { corsHeaders, json, preflight, requireStaff, serviceClient } from '../_shared/http.ts';

const LOG_COLUMNS =
  'log_id, user_id, username, action_type, geo_receipt_id, verified_state, detected_state, vpn_detected, status, block_reason, state_mode_snapshot, reference_id, amount_cents, consent_version, created_at';

const FILTER_ACTIONS: Record<string, string[]> = {
  all: [],
  geo: ['GEO_CONSENT_CHECK', 'gps_verification', 'login', 'free_tournament'],
  deposits: ['DEPOSIT_APPROVED', 'deposit'],
  entries: ['PAID_H2H_ENTRY_APPROVED', 'TOURNAMENT_ENTRY_APPROVED', 'paid_h2h_match', 'paid_tournament'],
  withdrawals: ['WITHDRAWAL_APPROVED', 'withdrawal'],
  blocked: ['ACTION_BLOCKED_GEO'],
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(rows: Record<string, unknown>[]): string {
  const header = [
    'log_id',
    'created_at',
    'username',
    'user_id',
    'action_type',
    'verified_state',
    'detected_state',
    'vpn_detected',
    'status',
    'block_reason',
    'site_access',
    'state_mode_snapshot',
    'geo_receipt_id',
    'reference_id',
    'amount_cents',
    'consent_version',
  ];
  const lines = [header.join(',')];
  for (const row of rows) {
    const snapshot = (row.state_mode_snapshot ?? {}) as Record<string, unknown>;
    lines.push(
      [
        row.log_id,
        row.created_at,
        row.username,
        row.user_id,
        row.action_type,
        row.verified_state,
        row.detected_state,
        row.vpn_detected,
        row.status,
        row.block_reason,
        snapshot.site_access,
        row.state_mode_snapshot,
        row.geo_receipt_id,
        row.reference_id,
        row.amount_cents,
        row.consent_version,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== 'GET') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'audit.view');
  if ('error' in auth) return auth.error;

  try {
    const url = new URL(req.url);
    const rawLimit = Number(url.searchParams.get('limit') ?? 500);
    const limit = Number.isFinite(rawLimit) ? Math.min(2000, Math.max(1, Math.round(rawLimit))) : 500;
    const filter = String(url.searchParams.get('filter') ?? 'all').trim().toLowerCase();
    const q = String(url.searchParams.get('q') ?? '').replace(/[,()%*\\]/g, ' ').trim().slice(0, 80);
    const userId = String(url.searchParams.get('user_id') ?? '').trim();
    const state = String(url.searchParams.get('state') ?? '').trim().toUpperCase();
    const exactAction = String(url.searchParams.get('action_type') ?? '').trim().toUpperCase();
    const format = String(url.searchParams.get('format') ?? 'json').trim().toLowerCase();

    const userIdIsUuid = UUID_RE.test(userId);
    const actionGroup = Array.isArray(FILTER_ACTIONS[filter]) && FILTER_ACTIONS[filter].length > 0 ? filter : 'all';
    const { data, error } = await supabase.rpc('search_compliance_action_logs', {
      p_q: q || null,
      p_filter: actionGroup,
      p_user_id: userIdIsUuid ? userId : null,
      p_state: /^[A-Z]{2}$/.test(state) || state === 'OUTSIDE_US' || state === 'UNKNOWN' ? state : null,
      p_action_type: /^[A-Za-z_]+$/.test(exactAction) ? exactAction : null,
      p_limit: limit,
    });
    if (error) {
      console.error('[admin-compliance-logs] query failed', error.message);
      return json({ error: 'QUERY_FAILED', detail: error.message }, 500);
    }
    const logs = (data ?? []) as Record<string, unknown>[];

    if (format === 'csv') {
      return new Response(toCsv(logs), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="vanta-compliance-audit-${new Date().toISOString().slice(0, 10)}.csv"`,
        },
      });
    }

    return json({ logs, count: logs.length, returned: logs.length, filter: actionGroup });
  } catch (error) {
    console.error('[admin-compliance-logs] unexpected', error instanceof Error ? error.message : 'unknown');
    return json({ error: 'UNEXPECTED_ERROR' }, 500);
  }
});
