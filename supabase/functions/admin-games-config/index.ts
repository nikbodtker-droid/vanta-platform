// POST/PATCH/DELETE /functions/v1/admin-games-config — Owner-only Game Builder.
// Drives the live H2H Match Setup, format cards, Restricted Teams option and gamertag
// requirement. Writes staff_audit_logs.
import {
  json,
  preflight,
  readReason,
  requireStaff,
  serviceClient,
  writeAudit,
} from '../_shared/http.ts';

const PLATFORMS = [
  'PC', 'PlayStation', 'Xbox', 'Crossplay',
  'PlayStation 5', 'PlayStation 4', 'Xbox Series X/S', 'PS/Xbox Controller',
];
const GAMERTAG_LABELS = [
  // Legacy labels kept so existing rows remain editable.
  'Activision ID', 'Epic Games', 'EA Account', 'PlayStation Network', 'Xbox Gamertag',
  // Catalog labels (Master Game Catalog — 39 titles).
  'Epic Games Display Name', 'EA ID',
  '2K Account / PSN / Xbox Gamertag', 'PSN / Xbox Gamertag / MLB The Show ID',
  'PlayStation Network ID', 'Epic Display Name', 'PSN / Xbox Gamertag / EA ID / 2K ID', 'Ubisoft Connect ID',
  'In-Game Display Name', 'Embark ID', 'In-Game UID / Username', 'BattleTag',
  'EA / In-Game Display Name', 'PUBG In-Game Nickname', 'WB Games / Platform ID',
  'Capcom ID / Fighter Name', 'Tekken ID', 'In-Game Username', 'Riot ID + Tagline',
  'UID / In-Game Name', 'Character ID', 'Player Tag #', 'Unique ID',
];
const NON_AFFILIATION_DISCLAIMER =
  'Vanta Skill Arena is an independent platform and is not affiliated with or endorsed by the game publisher.';
const MAX_CATEGORY_LENGTH = 80;
const MAX_DISCLAIMER_LENGTH = 240;
const MAX_RESTRICTED_TEAMS = 20;
const MAX_RESTRICTED_TEAM_LENGTH = 40;

/** Normalizes the Owner's Restricted Teams banned list (trim, drop blanks, dedupe, enforce limits). */
function cleanRestrictedTeams(value: unknown): { teams: string[]; error?: string } {
  if (value === undefined || value === null) return { teams: [] };
  if (!Array.isArray(value)) return { teams: [], error: 'restricted_teams must be an array of team names.' };
  const teams: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const team = String(raw ?? '').trim().replace(/\s+/g, ' ');
    if (!team) continue;
    if (team.length > MAX_RESTRICTED_TEAM_LENGTH) {
      return { teams: [], error: `Restricted team names must be ${MAX_RESTRICTED_TEAM_LENGTH} characters or fewer.` };
    }
    const key = team.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    teams.push(team);
  }
  if (teams.length > MAX_RESTRICTED_TEAMS) {
    return { teams: [], error: `Keep up to ${MAX_RESTRICTED_TEAMS} Restricted Teams per game.` };
  }
  return { teams };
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
      const { data, error } = await supabase.from('games_config').select('*').order('sort_order');
      if (error) return json({ error: error.message }, 400);
      return json({ games: data });
    }

    if (!['POST', 'PATCH', 'DELETE'].includes(req.method)) {
      return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    }

    const reason = readReason(body);
    if (!reason) return json({ error: 'REASON_REQUIRED', message: 'Every change needs an audit reason (3+ chars).' }, 400);

    const id = typeof body.id === 'string' ? body.id : null;
    const { data: before } = id
      ? await supabase.from('games_config').select('*').eq('id', id).maybeSingle()
      : { data: null };

    if (req.method === 'DELETE') {
      if (!id || !before) return json({ error: 'GAME_NOT_FOUND' }, 404);
      const { error } = await supabase.from('games_config').delete().eq('id', id);
      if (error) return json({ error: error.message }, 400);
      await writeAudit(supabase, staff, {
        actionType: 'game.delete',
        targetTable: 'games_config',
        targetId: id,
        summary: `Deleted game "${before.name}" and its formats.`,
        reason,
        before,
        after: null,
      });
      return json({ ok: true, id });
    }

    const name = String(body.name ?? before?.name ?? '').trim();
    const platforms = Array.isArray(body.platforms) ? body.platforms : before?.platforms ?? [];
    const gamertagLabel = String(body.gamertag_label ?? before?.gamertag_label ?? 'Epic Games');
    if (name.length < 2) return json({ error: 'INVALID_NAME' }, 400);
    if (!platforms.length || platforms.some((p: unknown) => !PLATFORMS.includes(String(p)))) {
      return json({ error: 'INVALID_PLATFORMS', allowed: PLATFORMS }, 400);
    }
    if (!GAMERTAG_LABELS.includes(gamertagLabel)) return json({ error: 'INVALID_GAMERTAG_LABEL', allowed: GAMERTAG_LABELS }, 400);

    let restrictedTeams: string[] = Array.isArray(before?.restricted_teams) ? before.restricted_teams : [];
    if (body.restricted_teams !== undefined) {
      const cleaned = cleanRestrictedTeams(body.restricted_teams);
      if (cleaned.error) return json({ error: 'INVALID_RESTRICTED_TEAMS', message: cleaned.error }, 400);
      restrictedTeams = cleaned.teams;
    }
    const restrictedTeamsEnabled =
      typeof body.restricted_teams_enabled === 'boolean'
        ? body.restricted_teams_enabled
        : Boolean(before?.restricted_teams_enabled ?? false);

    const slug = String(body.slug ?? before?.slug ?? name)
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

    const rawRiskTier = body.risk_tier ?? before?.risk_tier ?? 1;
    const riskTier = Number(rawRiskTier) === 2 ? 2 : 1;
    const category =
      String(body.category ?? before?.category ?? 'Custom').trim().slice(0, MAX_CATEGORY_LENGTH) || 'Custom';
    const rawDisclaimer =
      typeof body.disclaimer === 'string' ? body.disclaimer.trim() : String(before?.disclaimer ?? '').trim();
    const disclaimer =
      riskTier === 2
        ? (rawDisclaimer || NON_AFFILIATION_DISCLAIMER).slice(0, MAX_DISCLAIMER_LENGTH)
        : '';

    const payload = {
      ...(id ? { id } : {}),
      name,
      slug,
      genre: String(body.genre ?? before?.genre ?? 'Arena').trim() || 'Arena',
      icon: body.icon ?? before?.icon ?? null,
      accent: String(body.accent ?? before?.accent ?? '#00f0ff'),
      cover_url: body.cover_url ?? before?.cover_url ?? null,
      platforms,
      gamertag_label: gamertagLabel,
      twitch_category_id: body.twitch_category_id ? String(body.twitch_category_id) : null,
      is_active: typeof body.is_active === 'boolean' ? body.is_active : before?.is_active ?? true,
      queue_base: Number(body.queue_base ?? before?.queue_base ?? 250),
      restricted_teams: restrictedTeams,
      restricted_teams_enabled: restrictedTeamsEnabled,
      category,
      risk_tier: riskTier,
      disclaimer,
    };

    const { data: saved, error } = await supabase
      .from('games_config')
      .upsert(payload, { onConflict: 'id' })
      .select('*')
      .single();
    if (error) return json({ error: error.message }, 400);

    // Turning the game-level Restricted Teams option ON makes every "Regular teams"
    // format card offer the checkbox without a second edit in the Format Builder.
    const enablingRestricted = restrictedTeamsEnabled && !before?.restricted_teams_enabled;
    let autoFlaggedFormats = 0;
    if (enablingRestricted) {
      const { data: gameFormats, error: listError } = await supabase
        .from('h2h_formats')
        .select('id, name, supports_restricted_teams')
        .eq('game_id', saved.id);
      if (listError) console.error('[admin-games-config] restricted flag sync', listError.message);
      const toFlag = (gameFormats ?? [])
        .filter((f) => !f.supports_restricted_teams && /regular teams/i.test(String(f.name ?? '')))
        .map((f) => f.id);
      if (toFlag.length) {
        const { error: flagError } = await supabase
          .from('h2h_formats')
          .update({ supports_restricted_teams: true })
          .in('id', toFlag);
        if (flagError) console.error('[admin-games-config] restricted flag sync', flagError.message);
        else autoFlaggedFormats = toFlag.length;
      }
    }

    await writeAudit(supabase, staff, {
      actionType: before ? 'game.update' : 'game.create',
      targetTable: 'games_config',
      targetId: saved.id,
      summary: before
        ? `Updated game "${saved.name}" — ${saved.is_active ? 'Active' : 'Maintenance'}, platforms: ${saved.platforms.join(', ')}, Restricted Teams option ${saved.restricted_teams_enabled ? 'ON' : 'OFF'}${saved.restricted_teams?.length ? ` (${saved.restricted_teams.join(', ')})` : ''}.${autoFlaggedFormats ? ` Regular teams formats now show the Restricted Teams checkbox (${autoFlaggedFormats}).` : ''}`
        : `Added new game "${saved.name}" with ${saved.platforms.length} platform(s) — Restricted Teams option ${saved.restricted_teams_enabled ? 'ON' : 'OFF'}${saved.restricted_teams?.length ? ` (${saved.restricted_teams.join(', ')})` : ''}.`,
      reason,
      before,
      after: saved,
    });
    return json({ ok: true, game: saved }, before ? 200 : 201);
  } catch (error) {
    console.error('[admin-games-config]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
