// GET/PATCH/POST /functions/v1/admin-match-rules — Match Rules, Timers &
// Penalty Ladder backend for the Owner panel plus staff penalty execution.
//
//   GET                         -> read match_rules_settings (Owner / settings.edit)
//   PATCH|POST (no action)      -> Owner-only save; every change writes a
//                                  rules.update audit row with before/after
//                                  snapshots + timestamps.
//   POST action=apply_false_report_strike  -> run public.apply_false_report_strike
//   POST action=expire_match               -> run public.expire_unplayed_match
//
// Staff actions are Manager/Owner only and call the service-role RPCs created
// in 20261221000007_match_rules_rpc.sql / 20261221000012_streamlined_match_rules.sql.
import {
  json,
  preflight,
  readReason,
  requireStaff,
  roleCan,
  rpcError,
  serviceClient,
  writeAudit,
} from '../_shared/http.ts';

const MAX_STRIKE_TIERS = 10;
const FINE_TYPES = ['fixed', 'percent'];
const ACTIONS = ['warning', 'suspend_24h', 'suspend_3d', 'suspend_7d', 'ban'];

interface StrikeTierRow {
  id: string;
  fineType: 'fixed' | 'percent';
  fineValue: number;
  srDeduction: number;
  action: string;
}

const FIELD_LABELS: Record<string, string> = {
  match_expiration_mins: 'H2H Match Expiration Timer (mins)',
  score_confirm_mins: 'Score Auto-Confirm Fallback Timer (mins)',
  dispute_evidence_mins: 'Dispute Evidence Window (mins)',
  async_bracket_advancement: 'Asynchronous Bracket Advancement',
  strike_tiers: 'Strike Ladder',
};

const INT_FIELDS: Array<{ key: string; camel: string; min: number; max: number }> = [
  { key: 'match_expiration_mins', camel: 'matchExpirationMins', min: 5, max: 720 },
  { key: 'score_confirm_mins', camel: 'scoreConfirmMins', min: 1, max: 60 },
  { key: 'dispute_evidence_mins', camel: 'disputeEvidenceMins', min: 1, max: 120 },
];

function pick(body: Record<string, unknown>, snake: string, camel: string): unknown {
  return body[snake] !== undefined ? body[snake] : body[camel];
}

function normalizeTiers(input: unknown): StrikeTierRow[] | string {
  if (!Array.isArray(input)) return 'STRIKE_TIERS_MUST_BE_ARRAY';
  if (input.length < 1) return 'MIN_ONE_STRIKE_TIER';
  if (input.length > MAX_STRIKE_TIERS) return 'TOO_MANY_STRIKE_TIERS';
  const seen = new Set<string>();
  const rows: StrikeTierRow[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const raw = (input[i] ?? {}) as Record<string, unknown>;
    const label = `Strike ${i + 1}`;
    const fineType = String(raw.fineType ?? raw.fine_type ?? 'fixed');
    if (!FINE_TYPES.includes(fineType)) return `${label.toUpperCase()}_INVALID_FINE_TYPE`;
    const fineValue = Number(raw.fineValue ?? raw.fine_value);
    if (!Number.isFinite(fineValue)) return `${label.toUpperCase()}_INVALID_FINE_VALUE`;
    if (fineType === 'fixed') {
      if (fineValue < 0.01 || fineValue > 100000) return `${label.toUpperCase()}_FIXED_FINE_OUT_OF_RANGE`;
    } else if (fineValue < 0 || fineValue > 100) {
      return `${label.toUpperCase()}_PERCENT_FINE_OUT_OF_RANGE`;
    }
    const srDeduction = Number(raw.srDeduction ?? raw.sr_deduction);
    if (!Number.isInteger(srDeduction) || srDeduction < 0 || srDeduction > 1000) {
      return `${label.toUpperCase()}_INVALID_SR_DEDUCTION`;
    }
    const action = String(raw.action ?? 'warning');
    if (!ACTIONS.includes(action)) return `${label.toUpperCase()}_INVALID_ACTION`;
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 40) : `strike_${i + 1}`;
    if (seen.has(id)) return 'DUPLICATE_STRIKE_TIER_ID';
    seen.add(id);
    rows.push({
      id,
      fineType: fineType as 'fixed' | 'percent',
      fineValue: Math.round(fineValue * 100) / 100,
      srDeduction,
      action,
    });
  }
  return rows;
}

function describe(field: string, value: unknown): string {
  if (field === 'async_bracket_advancement') return value ? 'ON' : 'OFF';
  if (field === 'strike_tiers' && Array.isArray(value)) {
    const tiers = value as StrikeTierRow[];
    return `${tiers.length} tier${tiers.length === 1 ? '' : 's'} (${tiers
      .map((tier, i) => {
        const fine = tier.fineType === 'fixed' ? `$${tier.fineValue}` : `${tier.fineValue}%`;
        return `Strike ${i + 1}: ${fine} / -${tier.srDeduction} SR / ${tier.action}`;
      })
      .join(' | ')})`;
  }
  return String(value);
}

function canRunStrikeActions(role: string): boolean {
  return (role === 'manager' || role === 'owner') && roleCan(role as 'manager' | 'owner', 'disputes.resolve');
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'overview.view');
  if ('error' in auth) return auth.error;
  const { staff } = auth;

  try {
    if (req.method === 'GET') {
      if (staff.role !== 'owner' && !roleCan(staff.role, 'settings.edit')) {
        return json({ error: 'FORBIDDEN', role: staff.role }, 403);
      }
      const { data, error } = await supabase
        .from('match_rules_settings')
        .select('*')
        .eq('id', true)
        .single();
      if (error || !data) return json({ error: 'RULES_NOT_FOUND' }, 500);
      return json({ settings: data });
    }

    if (req.method !== 'PATCH' && req.method !== 'POST') {
      return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    }

    const body = (await req.json()) as Record<string, unknown>;
    const reason = readReason(body);
    if (!reason) return json({ error: 'REASON_REQUIRED' }, 400);
    const action = typeof body.action === 'string' && body.action.trim() ? body.action.trim() : 'save_rules';

    /* ---------------------------------------------------------------- */
    /* Staff penalty execution actions                                   */
    /* ---------------------------------------------------------------- */
    if (action !== 'save_rules') {
      if (!canRunStrikeActions(staff.role)) {
        return json({ error: 'FORBIDDEN', role: staff.role, allowed: ['manager', 'owner'] }, 403);
      }

      if (action === 'apply_false_report_strike') {
        const userId = typeof body.user_id === 'string' ? body.user_id : typeof body.userId === 'string' ? body.userId : '';
        if (!userId) return json({ error: 'USER_ID_REQUIRED' }, 400);
        const { data, error } = await supabase.rpc('apply_false_report_strike', {
          p_user: userId,
          p_match_id: (body.match_id ?? body.matchId ?? null) as string | null,
          p_dispute_id: (body.dispute_id ?? body.disputeId ?? null) as string | null,
          p_tournament_id: (body.tournament_id ?? body.tournamentId ?? null) as string | null,
          p_reference: (body.reference ?? null) as string | null,
          p_reason: reason,
          p_actor: staff.id,
          p_actor_role: staff.role,
        });
        if (error) return rpcError(error);
        const result = (data ?? {}) as Record<string, unknown>;
        await writeAudit(supabase, staff, {
          actionType: 'strike.false_report',
          targetTable: 'strikes',
          targetId: String(result.strike_id ?? ''),
          summary: `False-report penalty for user ${userId}: ${result.tier ?? 'Strike'} — fine $${Number(result.fine_charged ?? 0).toFixed(2)}, forfeited $${Number(result.forfeited ?? 0).toFixed(2)}, -${result.sr_deduction ?? 0} SR, action ${result.action ?? 'warning'}${result.banned ? ' (permanent ban + blacklist)' : ''}.`,
          reason,
          before: null,
          after: { ...result, action_type: action, timestamp: new Date().toISOString() },
        });
        return json({ ok: true, result });
      }

      if (action === 'expire_match') {
        const matchId = typeof body.match_id === 'string' ? body.match_id : typeof body.matchId === 'string' ? body.matchId : '';
        if (!matchId) return json({ error: 'MATCH_ID_REQUIRED' }, 400);
        const { data, error } = await supabase.rpc('expire_unplayed_match', {
          p_match_id: matchId,
          p_actor: staff.id,
          p_actor_role: staff.role,
        });
        if (error) return rpcError(error);
        const result = (data ?? {}) as Record<string, unknown>;
        await writeAudit(supabase, staff, {
          actionType: 'match.expire',
          targetTable: 'matches',
          targetId: matchId,
          summary: result.expired
            ? `Match ${matchId} expired at 00:00:00 with no score submitted — 100% full refund ($${Number(result.refund ?? 0).toFixed(2)} each) to original wallet buckets, $0 platform fee, no SR penalty. Ledger: Match Expired (Unplayed) — 100% Refund.`
            : `Expiration check for match ${matchId}: not expired (score already on file, not live, or deadline not reached).`,
          reason,
          before: null,
          after: { ...result, action_type: action, timestamp: new Date().toISOString() },
        });
        return json({ ok: true, result });
      }

      return json({ error: 'UNKNOWN_ACTION', action }, 400);
    }

    /* ---------------------------------------------------------------- */
    /* Owner-only rules, timers & strike ladder save                     */
    /* ---------------------------------------------------------------- */
    if (staff.role !== 'owner') {
      return json({ error: 'FORBIDDEN', role: staff.role, allowed: ['owner'] }, 403);
    }

    const { data: before, error: readError } = await supabase
      .from('match_rules_settings')
      .select('*')
      .eq('id', true)
      .single();
    if (readError || !before) return json({ error: 'RULES_NOT_FOUND' }, 500);

    const patch: Record<string, unknown> = {};
    for (const field of INT_FIELDS) {
      const raw = pick(body, field.key, field.camel);
      if (raw === undefined) continue;
      const value = Number(raw);
      if (!Number.isInteger(value) || value < field.min || value > field.max) {
        return json({ error: 'OUT_OF_RANGE', field: field.key, min: field.min, max: field.max, integer: true }, 400);
      }
      patch[field.key] = value;
    }
    const rawAsync = pick(body, 'async_bracket_advancement', 'asyncBracketAdvancement');
    if (rawAsync !== undefined) {
      if (typeof rawAsync !== 'boolean') {
        return json({ error: 'INVALID_BOOLEAN', field: 'async_bracket_advancement' }, 400);
      }
      patch.async_bracket_advancement = rawAsync;
    }
    const rawTiers = pick(body, 'strike_tiers', 'strikeTiers');
    if (rawTiers !== undefined) {
      const tiers = normalizeTiers(rawTiers);
      if (typeof tiers === 'string') return json({ error: tiers }, 400);
      patch.strike_tiers = tiers;
    }

    if (Object.keys(patch).length === 0) return json({ error: 'NO_CHANGES' }, 400);

    const { data: saved, error } = await supabase
      .from('match_rules_settings')
      .update({ ...patch, updated_by: staff.id, updated_at: new Date().toISOString() })
      .eq('id', true)
      .select('*')
      .single();
    if (error) return json({ error: error.message }, 400);

    const beforeRecord = before as Record<string, unknown>;
    const savedRecord = saved as Record<string, unknown>;
    const changed = Object.keys(patch)
      .filter((key) => JSON.stringify(beforeRecord[key]) !== JSON.stringify(savedRecord[key]))
      .map((key) => ({
        field: key,
        label: FIELD_LABELS[key] ?? key,
        from: describe(key, beforeRecord[key]),
        to: describe(key, savedRecord[key]),
      }));

    if (changed.length === 0) {
      return json({ ok: true, settings: saved, changes: 0 });
    }

    await writeAudit(supabase, staff, {
      actionType: 'rules.update',
      targetTable: 'match_rules_settings',
      targetId: 'global',
      summary: `Match Rules, Timers & Penalty Ladder updated: ${changed
        .map((c) => `${c.label} ${c.from} → ${c.to}`)
        .join('; ')}.`,
      reason,
      before: { ...beforeRecord, timestamp: beforeRecord.updated_at ?? null },
      after: { ...savedRecord, timestamp: savedRecord.updated_at ?? new Date().toISOString() },
    });
    return json({ ok: true, settings: saved, changes: changed });
  } catch (error) {
    console.error('[admin-match-rules]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
