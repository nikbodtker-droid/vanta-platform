// GET/PATCH/POST /functions/v1/admin-monetization — Owner-only configurator for the
// VIP subscription, play-through cashback, withdrawal perks and two-tier affiliate rules.
// Every successful save writes a before/after snapshot to staff_audit_logs.
import {
  json,
  preflight,
  readReason,
  requireStaff,
  serviceClient,
  writeAudit,
} from '../_shared/http.ts';

type Bucket = 'play_credits' | 'available_cash';

interface PerkRow {
  id: string;
  icon: string;
  label: string;
  detail: string;
  enabled: boolean;
}

const BUCKETS: Bucket[] = ['play_credits', 'available_cash'];
const PERK_ICONS = ['sparkles', 'crown', 'banknote', 'shield', 'headset', 'star', 'zap', 'gift'];
const MAX_PERKS = 12;

const LABELS: Record<string, string> = {
  tier_name: 'Tier Name',
  price_monthly: 'Monthly Price',
  vip_active: 'VIP Program Active',
  cashback_pct: 'VIP Cashback %',
  cashback_bucket: 'Cashback Reward Bucket',
  vip_free_withdrawals_unlimited: 'VIP Unlimited Free Withdrawals',
  vip_free_withdrawals: 'VIP Free Withdrawals / Month',
  vip_affiliate_bucket: 'VIP Affiliate Reward Bucket',
  standard_affiliate_bucket: 'Standard Affiliate Reward Bucket',
  affiliate_unlock_h2h: 'Required Paid H2H Matches to Unlock',
  affiliate_unlock_tournaments: 'Required Paid Tournaments to Unlock',
  affiliate_commission_pct: 'Affiliate Commission %',
  perks: 'VIP Perks',
};

function describe(field: string, value: unknown): string {
  if (field === 'price_monthly') return `$${Number(value).toFixed(2)}/month`;
  if (field === 'cashback_pct' || field === 'affiliate_commission_pct') return `${Number(value)}%`;
  if (field === 'cashback_bucket' || field === 'vip_affiliate_bucket' || field === 'standard_affiliate_bucket') {
    return value === 'play_credits' ? 'Play Credits' : 'Available Cash';
  }
  if (field === 'perks' && Array.isArray(value)) {
    return `${value.length} perk${value.length === 1 ? '' : 's'} (${value.filter((p) => (p as PerkRow).enabled).length} enabled)`;
  }
  return String(value);
}

function normalizePerks(input: unknown): PerkRow[] | string {
  if (!Array.isArray(input)) return 'PERKS_MUST_BE_ARRAY';
  if (input.length > MAX_PERKS) return 'TOO_MANY_PERKS';
  const seen = new Set<string>();
  const rows: PerkRow[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const raw = (input[i] ?? {}) as Record<string, unknown>;
    const label = String(raw.label ?? '').trim();
    const detail = String(raw.detail ?? '').trim();
    if (!label) return 'PERK_LABEL_REQUIRED';
    if (label.length > 60) return 'PERK_LABEL_TOO_LONG';
    if (detail.length > 160) return 'PERK_DETAIL_TOO_LONG';
    const key = label.toLowerCase();
    if (seen.has(key)) return 'DUPLICATE_PERK_LABEL';
    seen.add(key);
    const icon = typeof raw.icon === 'string' && PERK_ICONS.includes(raw.icon) ? raw.icon : 'sparkles';
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 40) : `perk_${i + 1}`;
    rows.push({ id, icon, label, detail, enabled: raw.enabled !== false });
  }
  return rows;
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'settings.edit');
  if ('error' in auth) return auth.error;
  const { staff } = auth;
  // Defense-in-depth: this configurator is Owner-only even if another role ever gains settings.edit.
  if (staff.role !== 'owner') return json({ error: 'FORBIDDEN', role: staff.role }, 403);

  try {
    const { data: before, error: readError } = await supabase
      .from('monetization_settings')
      .select('*')
      .eq('id', true)
      .single();
    if (readError || !before) return json({ error: 'SETTINGS_NOT_FOUND' }, 500);
    if (req.method === 'GET') return json({ settings: before });
    if (req.method !== 'PATCH' && req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

    const body = (await req.json()) as Record<string, unknown>;
    const reason = readReason(body);
    if (!reason) return json({ error: 'REASON_REQUIRED' }, 400);

    const { data: platform, error: platformError } = await supabase
      .from('platform_settings')
      .select('h2h_fee_pct, tournament_fee_pct')
      .eq('id', true)
      .single();
    if (platformError || !platform) return json({ error: 'SETTINGS_NOT_FOUND' }, 500);

    const patch: Record<string, unknown> = {};

    if (body.tier_name !== undefined) {
      const tierName = String(body.tier_name).trim();
      if (!tierName || tierName.length > 28) return json({ error: 'INVALID_TIER_NAME', rule: '1–28 characters' }, 400);
      patch.tier_name = tierName;
    }
    if (body.price_monthly !== undefined) {
      const price = Number(body.price_monthly);
      if (!Number.isFinite(price) || price < 0.99 || price > 199.99) {
        return json({ error: 'OUT_OF_RANGE', field: 'price_monthly', min: 0.99, max: 199.99 }, 400);
      }
      patch.price_monthly = Math.round(price * 100) / 100;
    }
    if (body.vip_active !== undefined) {
      if (typeof body.vip_active !== 'boolean') return json({ error: 'INVALID_BOOLEAN', field: 'vip_active' }, 400);
      patch.vip_active = body.vip_active;
    }
    if (body.cashback_pct !== undefined) {
      const pct = Number(body.cashback_pct);
      if (!Number.isFinite(pct) || pct < 0 || pct > 50) {
        return json({ error: 'OUT_OF_RANGE', field: 'cashback_pct', min: 0, max: 50 }, 400);
      }
      const h2hFee = Number(platform.h2h_fee_pct);
      const tournamentFee = Number(platform.tournament_fee_pct);
      if (pct > h2hFee) return json({ error: 'CASHBACK_EXCEEDS_H2H_FEE', max: h2hFee }, 400);
      if (pct > tournamentFee) return json({ error: 'CASHBACK_EXCEEDS_TOURNAMENT_FEE', max: tournamentFee }, 400);
      patch.cashback_pct = Math.round(pct * 100) / 100;
    }
    for (const field of ['cashback_bucket', 'vip_affiliate_bucket', 'standard_affiliate_bucket']) {
      if (body[field] === undefined) continue;
      if (!BUCKETS.includes(body[field] as Bucket)) {
        return json({ error: 'INVALID_BUCKET', field, allowed: BUCKETS }, 400);
      }
      patch[field] = body[field];
    }
    if (body.vip_free_withdrawals_unlimited !== undefined) {
      if (typeof body.vip_free_withdrawals_unlimited !== 'boolean') {
        return json({ error: 'INVALID_BOOLEAN', field: 'vip_free_withdrawals_unlimited' }, 400);
      }
      patch.vip_free_withdrawals_unlimited = body.vip_free_withdrawals_unlimited;
    }
    if (body.vip_free_withdrawals !== undefined) {
      const value = Number(body.vip_free_withdrawals);
      if (!Number.isInteger(value) || value < 0 || value > 100) {
        return json({ error: 'OUT_OF_RANGE', field: 'vip_free_withdrawals', min: 0, max: 100, integer: true }, 400);
      }
      patch.vip_free_withdrawals = value;
    }
    if (body.affiliate_unlock_h2h !== undefined) {
      const value = Number(body.affiliate_unlock_h2h);
      if (!Number.isInteger(value) || value < 1 || value > 100) {
        return json({ error: 'OUT_OF_RANGE', field: 'affiliate_unlock_h2h', min: 1, max: 100, integer: true }, 400);
      }
      patch.affiliate_unlock_h2h = value;
    }
    if (body.affiliate_unlock_tournaments !== undefined) {
      const value = Number(body.affiliate_unlock_tournaments);
      if (!Number.isInteger(value) || value < 1 || value > 50) {
        return json({ error: 'OUT_OF_RANGE', field: 'affiliate_unlock_tournaments', min: 1, max: 50, integer: true }, 400);
      }
      patch.affiliate_unlock_tournaments = value;
    }
    if (body.affiliate_commission_pct !== undefined) {
      const pct = Number(body.affiliate_commission_pct);
      if (!Number.isFinite(pct) || pct < 0 || pct > 10) {
        return json({ error: 'OUT_OF_RANGE', field: 'affiliate_commission_pct', min: 0, max: 10 }, 400);
      }
      patch.affiliate_commission_pct = Math.round(pct * 100) / 100;
    }
    if (body.perks !== undefined) {
      const perks = normalizePerks(body.perks);
      if (typeof perks === 'string') return json({ error: perks }, 400);
      patch.perks = perks;
    }

    if (Object.keys(patch).length === 0) return json({ error: 'NO_CHANGES' }, 400);

    const { data: saved, error } = await supabase
      .from('monetization_settings')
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
        label: LABELS[key] ?? key,
        from: describe(key, beforeRecord[key]),
        to: describe(key, savedRecord[key]),
      }));

    if (changed.length === 0) return json({ ok: true, settings: saved, changes: 0 });

    await writeAudit(supabase, staff, {
      actionType: 'monetization.update',
      targetTable: 'monetization_settings',
      targetId: 'global',
      summary: `Updated monetization, VIP & affiliate settings: ${changed
        .map((c) => `${c.label} ${c.from} → ${c.to}`)
        .join('; ')}.`,
      reason,
      before,
      after: saved,
    });
    return json({ ok: true, settings: saved, changes: changed });
  } catch (error) {
    console.error('[admin-monetization]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
