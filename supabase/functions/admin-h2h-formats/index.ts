// POST/PATCH/DELETE /functions/v1/admin-h2h-formats — Owner-only H2H Format Builder.
// Configures format card badge pills, rule pills, Restricted Teams option, entry fee tiers
// ($5–$500), timers, tiebreakers and party-up instructions. Writes staff_audit_logs.
import {
  json,
  preflight,
  readReason,
  requireStaff,
  serviceClient,
  writeAudit,
} from '../_shared/http.ts';

const TIEBREAKERS = ['Highest Damage', 'Rematch', 'Total Score', 'Replay Review', 'Best K/D', 'Sudden Death'];
const MAX_BADGE_LENGTH = 24;
const MAX_RULE_PILLS = 8;
const MAX_RULE_PILL_LENGTH = 40;

/** Normalizes rule pills: trim, collapse spaces, drop blanks, dedupe (case-insensitive). */
function cleanRulePills(value: unknown): { pills: string[]; error?: string } {
  if (value === undefined || value === null) return { pills: [] };
  if (!Array.isArray(value)) return { pills: [], error: 'rule_pills must be an array of strings.' };
  const pills: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const pill = String(raw ?? '').trim().replace(/\s+/g, ' ');
    if (!pill) continue;
    if (pill.length > MAX_RULE_PILL_LENGTH) {
      return { pills: [], error: `Rule pills must be ${MAX_RULE_PILL_LENGTH} characters or fewer.` };
    }
    const key = pill.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    pills.push(pill);
  }
  if (pills.length > MAX_RULE_PILLS) {
    return { pills: [], error: `Keep up to ${MAX_RULE_PILLS} rule pills per format card.` };
  }
  return { pills };
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'settings.edit');
  if ('error' in auth) return auth.error;
  const { staff } = auth;

  try {
    const body = (req.method === 'GET' ? {} : await req.json()) as Record<string, unknown>;

    if (req.method === 'GET') {
      const { data, error } = await supabase
        .from('h2h_formats')
        .select('*')
        .order('game_id')
        .order('sort_order')
        .order('name');
      if (error) return json({ error: error.message }, 400);
      return json({ formats: data });
    }
    if (!['POST', 'PATCH', 'DELETE'].includes(req.method)) return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

    const reason = readReason(body);
    if (!reason) return json({ error: 'REASON_REQUIRED' }, 400);
    const id = typeof body.id === 'string' ? body.id : null;
    const { data: before } = id
      ? await supabase.from('h2h_formats').select('*').eq('id', id).maybeSingle()
      : { data: null };

    if (req.method === 'DELETE') {
      if (!id || !before) return json({ error: 'FORMAT_NOT_FOUND' }, 404);
      const { error } = await supabase.from('h2h_formats').delete().eq('id', id);
      if (error) return json({ error: error.message }, 400);
      await writeAudit(supabase, staff, {
        actionType: 'h2h_format.delete',
        targetTable: 'h2h_formats',
        targetId: id,
        summary: `Deleted H2H format "${before.name}" (${before.game_id}).`,
        reason,
        before,
        after: null,
      });
      return json({ ok: true, id });
    }

    const tiers: number[] = Array.isArray(body.entry_fee_tiers) ? body.entry_fee_tiers.map(Number) : before?.entry_fee_tiers ?? [];
    if (tiers.length < 1 || tiers.length > 6 || tiers.some((t: number) => !Number.isFinite(t) || t < 5 || t > 500)) {
      return json({ error: 'INVALID_ENTRY_FEE_TIERS', rule: '1–6 whole-dollar tiers between $5 and $500' }, 400);
    }
    const allowedTiebreakers = Array.isArray(body.tiebreakers)
      ? body.tiebreakers.map(String).filter((t: string) => TIEBREAKERS.includes(t))
      : before?.tiebreakers ?? ['Highest Damage', 'Rematch', 'Total Score'];
    const defaultTiebreaker = String(body.tiebreaker ?? before?.tiebreaker ?? allowedTiebreakers[0] ?? 'Highest Damage');
    if (!allowedTiebreakers.length || !allowedTiebreakers.includes(defaultTiebreaker)) {
      return json({ error: 'INVALID_TIEBREAKER' }, 400);
    }

    const inRange = (value: unknown, fallback: unknown, min: number, max: number) => {
      const n = Math.round(Number(value ?? fallback));
      return Number.isInteger(n) && n >= min && n <= max ? n : null;
    };
    const matchTimer = inRange(body.match_timer_mins, before?.match_timer_mins ?? 120, 5, 480);
    const confirmTimer = inRange(body.confirm_timer_mins, before?.confirm_timer_mins ?? 30, 1, 180);
    const disputeWindow = inRange(body.dispute_window_mins, before?.dispute_window_mins ?? 10, 1, 180);
    if (matchTimer === null || confirmTimer === null || disputeWindow === null) {
      return json({ error: 'INVALID_TIMERS', rule: 'match 5–480, confirm 1–180, dispute 1–180 minutes' }, 400);
    }

    const badge = String(body.badge ?? before?.badge ?? '').trim();
    if (badge.length > MAX_BADGE_LENGTH) {
      return json({ error: 'INVALID_BADGE', rule: `badge must be ${MAX_BADGE_LENGTH} characters or fewer` }, 400);
    }
    let rulePills: string[] = Array.isArray(before?.rule_pills) ? before.rule_pills : [];
    if (body.rule_pills !== undefined) {
      const cleanedPills = cleanRulePills(body.rule_pills);
      if (cleanedPills.error) return json({ error: 'INVALID_RULE_PILLS', message: cleanedPills.error }, 400);
      rulePills = cleanedPills.pills;
    }
    const supportsRestrictedTeams =
      typeof body.supports_restricted_teams === 'boolean'
        ? body.supports_restricted_teams
        : Boolean(before?.supports_restricted_teams ?? false);
    const gameId = String(body.game_id ?? before?.game_id ?? '');
    let rawSortOrder = body.sort_order ?? before?.sort_order;
    if (rawSortOrder === undefined || rawSortOrder === null) {
      if (before) {
        rawSortOrder = before.sort_order ?? 0;
      } else {
        // New formats append after the existing cards for this game.
        const { data: last } = await supabase
          .from('h2h_formats')
          .select('sort_order')
          .eq('game_id', gameId)
          .order('sort_order', { ascending: false })
          .limit(1);
        rawSortOrder = (last?.[0]?.sort_order ?? -1) + 1;
      }
    }
    const sortOrder = Number(rawSortOrder);
    if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 999) {
      return json({ error: 'INVALID_SORT_ORDER', rule: 'sort_order must be an integer between 0 and 999' }, 400);
    }

    const payload = {
      ...(id ? { id } : {}),
      game_id: gameId,
      name: String(body.name ?? before?.name ?? '').trim(),
      badge,
      rule_pills: rulePills,
      supports_restricted_teams: supportsRestrictedTeams,
      sort_order: sortOrder,
      team_size: Number(body.team_size ?? before?.team_size ?? 1),
      score_type: String(body.score_type ?? before?.score_type ?? 'kill_race') === 'direct' ? 'direct' : 'kill_race',
      description: body.description ?? before?.description ?? null,
      rules_markdown: body.rules_markdown ?? before?.rules_markdown ?? null,
      tiebreaker: defaultTiebreaker,
      tiebreakers: Array.from(new Set(allowedTiebreakers)),
      platform_fee_pct: Number(body.platform_fee_pct ?? before?.platform_fee_pct ?? 10),
      entry_fee_tiers: Array.from(new Set(tiers)).sort((a, b) => a - b),
      match_timer_mins: matchTimer,
      confirm_timer_mins: confirmTimer,
      dispute_window_mins: disputeWindow,
      party_up_instructions: body.party_up_instructions ?? before?.party_up_instructions ?? null,
      is_active: typeof body.is_active === 'boolean' ? body.is_active : before?.is_active ?? true,
    };
    if (!payload.game_id || payload.name.length < 3) return json({ error: 'INVALID_FORMAT' }, 400);

    const { data: saved, error } = await supabase
      .from('h2h_formats')
      .upsert(payload, { onConflict: 'id' })
      .select('*')
      .single();
    if (error) return json({ error: error.message }, 400);

    await writeAudit(supabase, staff, {
      actionType: before ? 'h2h_format.update' : 'h2h_format.create',
      targetTable: 'h2h_formats',
      targetId: saved.id,
      summary: `${before ? 'Updated' : 'Created'} H2H format "${saved.name}" (${saved.game_id}) — badge ${saved.badge || '—'}, rule pills: ${saved.rule_pills?.length ? saved.rule_pills.join(' | ') : '—'}, Restricted Teams option ${saved.supports_restricted_teams ? 'ON' : 'OFF'}, tiers ${saved.entry_fee_tiers.join('/')}, timers ${saved.match_timer_mins}/${saved.confirm_timer_mins}/${saved.dispute_window_mins} min.`,
      reason,
      before,
      after: saved,
    });
    return json({ ok: true, format: saved }, before ? 200 : 201);
  } catch (error) {
    console.error('[admin-h2h-formats]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
