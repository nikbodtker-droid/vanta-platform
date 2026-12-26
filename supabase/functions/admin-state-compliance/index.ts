// GET/PATCH/POST /functions/v1/admin-state-compliance — Owner-only per-state mode
// permissions (50 states + D.C.) and the geolocation_logs audit trail.
//
//   GET -> { states: [...51 rows...], geolocation_logs: [...newest first...], updated_at, updated_by }
//   PATCH|POST {
//     states: [{
//       state_code | code,
//       site_access | siteAccess,
//       paid_h2h | paidH2H,
//       dynamic_paid_tournaments | dynamicPaidTournaments,
//       guaranteed_paid_tournaments | guaranteedPaidTournaments,
//       free_tournaments | freeTournaments
//     }, ... all 51 jurisdictions ...],
//     reason
//   } -> validates every jurisdiction and boolean, updates changed rows, writes an
//        audited state_compliance.update row with before/after snapshots + diff.
//
// The frontend UI (and the backend paid RPCs via public.assert_paid_action_allowed)
// read state_mode_permissions, so saving here enforces the new permissions live.
import {
  json,
  preflight,
  readReason,
  requireStaff,
  serviceClient,
  writeAudit,
} from '../_shared/http.ts';

const MODES: Array<{ key: ModeKey; camel: string; label: string }> = [
  { key: 'paid_h2h', camel: 'paidH2H', label: 'Paid H2H Matches' },
  { key: 'dynamic_paid_tournaments', camel: 'dynamicPaidTournaments', label: 'Dynamic Prize Pool Tournaments' },
  {
    key: 'guaranteed_paid_tournaments',
    camel: 'guaranteedPaidTournaments',
    label: 'Guaranteed Fixed-Prize Tournaments (Free Entry)',
  },
  { key: 'free_tournaments', camel: 'freeTournaments', label: 'Free ($0) Tournaments' },
];

type ModeKey =
  | 'paid_h2h'
  | 'dynamic_paid_tournaments'
  | 'guaranteed_paid_tournaments'
  | 'free_tournaments';

interface StateRow {
  state_code: string;
  state_name: string;
  site_access: boolean;
  paid_h2h: boolean;
  dynamic_paid_tournaments: boolean;
  guaranteed_paid_tournaments: boolean;
  free_tournaments: boolean;
  updated_by?: string | null;
  updated_at?: string | null;
}

function pick(raw: Record<string, unknown>, key: string, camel: string): unknown {
  return raw[key] !== undefined ? raw[key] : raw[camel];
}

function snapshot(rows: StateRow[]) {
  return rows.map((row) => ({
    state_code: row.state_code,
    site_access: row.site_access,
    paid_h2h: row.paid_h2h,
    dynamic_paid_tournaments: row.dynamic_paid_tournaments,
    guaranteed_paid_tournaments: row.guaranteed_paid_tournaments,
    free_tournaments: row.free_tournaments,
  }));
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'overview.view');
  if ('error' in auth) return auth.error;
  const { staff } = auth;
  if (staff.role !== 'owner') {
    return json({ error: 'FORBIDDEN', role: staff.role, allowed: ['owner'] }, 403);
  }

  try {
    if (req.method === 'GET') {
      const url = new URL(req.url);
      const rawLimit = Number(url.searchParams.get('limit') ?? 100);
      const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.round(rawLimit))) : 100;

      const { data: states, error } = await supabase
        .from('state_mode_permissions')
        .select('*')
        .order('state_name');
      if (error) return json({ error: error.message }, 500);

      const { data: logs, error: logError } = await supabase
        .from('geolocation_logs')
        .select(
          'id, user_id, detected_state, vpn_flag, allowed, action, ip_state, gps_state, gps_mismatch, vpn_reason, source, reason, created_at',
        )
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(limit);
      if (logError) return json({ error: logError.message }, 500);

      const userIds = Array.from(
        new Set((logs ?? []).map((row) => row.user_id).filter((value): value is string => Boolean(value))),
      );
      const usernames = new Map<string, string>();
      if (userIds.length > 0) {
        const { data: profiles } = await supabase
          .from('profiles')
          .select('id, username')
          .in('id', userIds);
        for (const profile of profiles ?? []) {
          if (profile.id && profile.username) usernames.set(String(profile.id), String(profile.username));
        }
      }

      const stateRows = (states ?? []) as StateRow[];
      const updatedAt = stateRows.reduce<string | null>((latest, row) => {
        if (!row.updated_at) return latest;
        return !latest || row.updated_at > latest ? row.updated_at : latest;
      }, null);
      const updatedBy = stateRows.find((row) => row.updated_at === updatedAt)?.updated_by ?? null;

      return json({
        states: stateRows,
        geolocation_logs: (logs ?? []).map((row) => {
          const extra = row as typeof row & { timestamp?: string | null };
          return {
            ...row,
            timestamp: extra.timestamp ?? row.created_at,
            username: row.user_id ? usernames.get(String(row.user_id)) ?? null : null,
          };
        }),
        updated_at: updatedAt,
        updated_by: updatedBy,
      });
    }

    if (req.method !== 'PATCH' && req.method !== 'POST') {
      return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    }

    const body = (await req.json()) as Record<string, unknown>;
    const reason = readReason(body);
    if (!reason) return json({ error: 'REASON_REQUIRED' }, 400);

    const rawStates = body.states ?? body.permissions;
    if (!Array.isArray(rawStates)) {
      return json({ error: 'STATES_REQUIRED', message: 'Send the full 50-state + D.C. permissions array.' }, 400);
    }

    const { data: beforeData, error: beforeError } = await supabase
      .from('state_mode_permissions')
      .select('*')
      .order('state_name');
    if (beforeError || !beforeData) return json({ error: 'STATE_PERMISSIONS_NOT_FOUND' }, 500);
    const beforeRows = beforeData as StateRow[];
    const beforeByCode = new Map(beforeRows.map((row) => [row.state_code.trim().toUpperCase(), row]));

    interface NextRow extends StateRow {
      state_code: string;
    }
    const nextRows: NextRow[] = [];
    const seen = new Set<string>();

    for (const entry of rawStates) {
      if (!entry || typeof entry !== 'object') {
        return json({ error: 'INVALID_STATE_ROW', message: 'Every state entry must be an object.' }, 400);
      }
      const raw = entry as Record<string, unknown>;
      const code = String(raw.state_code ?? raw.code ?? '').trim().toUpperCase();
      if (code.length !== 2) {
        return json({ error: 'INVALID_STATE_CODE', state_code: raw.state_code ?? raw.code ?? null }, 400);
      }
      const existing = beforeByCode.get(code);
      if (!existing) {
        return json({ error: 'UNKNOWN_STATE_CODE', state_code: code }, 400);
      }
      if (seen.has(code)) {
        return json({ error: 'DUPLICATE_STATE_CODE', state_code: code }, 400);
      }
      seen.add(code);

      const values = {} as Record<ModeKey, boolean>;
      for (const mode of MODES) {
        const value = pick(raw, mode.key, mode.camel);
        if (typeof value !== 'boolean') {
          return json(
            {
              error: 'INVALID_BOOLEAN',
              state_code: code,
              field: mode.key,
              message: `${mode.label} must be true or false.`,
            },
            400,
          );
        }
        values[mode.key] = value;
      }
      const siteAccessRaw =
        raw.site_access !== undefined ? raw.site_access : raw.siteAccess !== undefined ? raw.siteAccess : undefined;
      if (siteAccessRaw !== undefined && typeof siteAccessRaw !== 'boolean') {
        return json(
          {
            error: 'INVALID_BOOLEAN',
            state_code: code,
            field: 'site_access',
            message: 'Site Access must be true or false.',
          },
          400,
        );
      }
      const anyMode = values.paid_h2h || values.dynamic_paid_tournaments || values.guaranteed_paid_tournaments || values.free_tournaments;
      const siteAccess = typeof siteAccessRaw === 'boolean' ? siteAccessRaw : anyMode;
      nextRows.push({
        state_code: code,
        state_name: existing.state_name,
        site_access: siteAccess,
        paid_h2h: values.paid_h2h,
        dynamic_paid_tournaments: values.dynamic_paid_tournaments,
        guaranteed_paid_tournaments: values.guaranteed_paid_tournaments,
        free_tournaments: values.free_tournaments,
      });
    }

    if (seen.size !== beforeRows.length) {
      return json(
        {
          error: 'INCOMPLETE_GRID',
          message: `The compliance grid must include all ${beforeRows.length} jurisdictions (50 states + D.C.).`,
          received: seen.size,
          expected: beforeRows.length,
        },
        400,
      );
    }

    const changes = nextRows
      .map((next) => {
        const prev = beforeByCode.get(next.state_code)!;
        const diffs: Array<{ key: string; label: string; from: boolean; to: boolean }> = [];
        if (prev.site_access !== next.site_access) {
          diffs.push({
            key: 'site_access',
            label: 'Site Access',
            from: prev.site_access === true,
            to: next.site_access === true,
          });
        }
        for (const mode of MODES) {
          if (prev[mode.key] !== next[mode.key]) {
            diffs.push({ key: mode.key, label: mode.label, from: prev[mode.key], to: next[mode.key] });
          }
        }
        return { state_code: next.state_code, state_name: next.state_name, changes: diffs };
      })
      .filter((item) => item.changes.length > 0);

    if (changes.length === 0) {
      return json({ error: 'NO_CHANGES', message: 'The submitted grid matches the live permissions.' }, 400);
    }

    const nowIso = new Date().toISOString();
    for (const next of nextRows) {
      const prev = beforeByCode.get(next.state_code)!;
      const changed =
        prev.site_access !== next.site_access || MODES.some((mode) => prev[mode.key] !== next[mode.key]);
      if (!changed) continue;
      const { error } = await supabase
        .from('state_mode_permissions')
        .update({
          site_access: next.site_access,
          paid_h2h: next.paid_h2h,
          dynamic_paid_tournaments: next.dynamic_paid_tournaments,
          guaranteed_paid_tournaments: next.guaranteed_paid_tournaments,
          free_tournaments: next.free_tournaments,
          updated_by: staff.id,
          updated_at: nowIso,
        })
        .eq('state_code', next.state_code);
      if (error) {
        return json(
          { error: 'STATE_UPDATE_FAILED', state_code: next.state_code, detail: error.message },
          400,
        );
      }
    }

    const { data: afterData, error: afterError } = await supabase
      .from('state_mode_permissions')
      .select('*')
      .order('state_name');
    if (afterError || !afterData) return json({ error: 'STATE_PERMISSIONS_NOT_FOUND' }, 500);
    const afterRows = afterData as StateRow[];

    const summaryText = changes
      .slice(0, 12)
      .map(
        (item) =>
          `${item.state_code}: ${item.changes
            .map((change) => `${change.label} ${change.from ? 'ON' : 'OFF'} → ${change.to ? 'ON' : 'OFF'}`)
            .join(', ')}`,
      )
      .join('; ');
    const summary = `State mode permissions updated for ${changes.length} state${
      changes.length === 1 ? '' : 's'
    }: ${summaryText}${changes.length > 12 ? `; +${changes.length - 12} more` : ''}.`;

    let auditRecorded = true;
    try {
      await writeAudit(supabase, staff, {
        actionType: 'state_compliance.update',
        targetTable: 'state_mode_permissions',
        targetId: 'global',
        summary,
        reason,
        before: { states: snapshot(beforeRows), timestamp: beforeRows[0]?.updated_at ?? null },
        after: { states: snapshot(afterRows), timestamp: nowIso },
      });
    } catch (auditError) {
      auditRecorded = false;
      console.error('[admin-state-compliance] audit write failed after update', auditError);
    }

    return json({ ok: true, states: afterRows, changes, updated_at: nowIso, audit_recorded: auditRecorded });
  } catch (error) {
    console.error('[admin-state-compliance]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
