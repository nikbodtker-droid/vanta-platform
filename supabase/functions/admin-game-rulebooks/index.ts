// POST /functions/v1/admin-game-rulebooks — Owner-only Master Game Rulebook System.
// Actions (JSON body with `reason` required, min 3 chars):
//   { action: 'publish', game_id, format_name?: string | null, sections: RulebookSection[] }
//   { action: 'delete',  game_id, format_name?: string | null }
//   { action: 'template', sections: RulebookSection[] }
// GET returns { template, rulebooks } for admin bootstrapping.
// Every publish/delete/template update writes an immutable staff_audit_logs row
// with a before/after snapshot and immediately affects live Match Room queries.
import {
  json,
  preflight,
  readReason,
  requireStaff,
  serviceClient,
  writeAudit,
} from '../_shared/http.ts';

interface RulebookSection {
  id: string;
  title: string;
  content: string;
  key?: string;
}

const QUICK_KEYS = ['how_to_play', 'tiebreaker', 'interference', 'disconnections'];

const MAX_SECTIONS = 30;
const MAX_TITLE_LEN = 80;
const MAX_CONTENT_LEN = 8000;

function scopeId(gameId: string, formatName: string | null): string {
  return `${gameId}::${formatName ?? 'all'}`;
}

/** Mirror of src/lib/rulebooks.ts validation + normalization. */
function normalizeSections(value: unknown): { sections: RulebookSection[]; error?: string } {
  if (!Array.isArray(value)) return { sections: [], error: 'sections must be an array.' };
  if (value.length === 0) return { sections: [], error: 'Add at least one rule section before publishing.' };
  if (value.length > MAX_SECTIONS) {
    return { sections: [], error: `Keep up to ${MAX_SECTIONS} rule sections per rulebook.` };
  }
  const seenTitles = new Set<string>();
  const seenIds = new Set<string>();
  const sections: RulebookSection[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const raw = (value[i] ?? {}) as Record<string, unknown>;
    const rawTitle = typeof raw.title === 'string' ? raw.title.trim().replace(/\s+/g, ' ') : '';
    const content = typeof raw.content === 'string' ? raw.content.replace(/\r\n/g, '\n').trim() : '';
    if (!rawTitle) return { sections: [], error: `Section ${i + 1} needs a title.` };
    if (rawTitle.length > MAX_TITLE_LEN) {
      return { sections: [], error: `Section ${i + 1} title must be ${MAX_TITLE_LEN} characters or fewer.` };
    }
    if (!content) return { sections: [], error: `"${rawTitle}" needs rule text before publishing.` };
    if (content.length > MAX_CONTENT_LEN) {
      return { sections: [], error: `"${rawTitle}" is too long (${MAX_CONTENT_LEN} characters max).` };
    }
    const titleKey = rawTitle.toLowerCase();
    if (seenTitles.has(titleKey)) {
      return { sections: [], error: `Duplicate section title: "${rawTitle}".` };
    }
    seenTitles.add(titleKey);
    let id =
      typeof raw.id === 'string' && raw.id.trim().length > 0
        ? raw.id.trim().slice(0, 80)
        : `rs_${crypto.randomUUID().slice(0, 8)}`;
    while (seenIds.has(id)) id = `rs_${crypto.randomUUID().slice(0, 8)}`;
    seenIds.add(id);
    const quickKey =
      typeof raw.key === 'string' && QUICK_KEYS.includes(raw.key) ? raw.key : undefined;
    sections.push({ id, title: rawTitle, content, ...(quickKey ? { key: quickKey } : {}) });
  }
  return { sections };
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'settings.edit');
  if ('error' in auth) return auth.error;
  const { staff } = auth;

  // Explicit Owner-only gate: settings.edit is already Owner-only in the RBAC
  // matrix, and rulebook edits must never be possible for any other role.
  if (staff.role !== 'owner') {
    return json({ error: 'OWNER_ONLY', message: 'Only the platform Owner can manage Master Game Rulebooks.' }, 403);
  }

  const publisher = `${staff.username ?? 'Owner'} (owner)`;

  try {
    if (req.method === 'GET') {
      const [templateRes, booksRes] = await Promise.all([
        supabase.from('master_rulebook_template').select('*').eq('id', true).maybeSingle(),
        supabase.from('game_rulebooks').select('*').order('game_id').order('format_name'),
      ]);
      if (templateRes.error) return json({ error: templateRes.error.message }, 400);
      if (booksRes.error) return json({ error: booksRes.error.message }, 400);
      return json({ template: templateRes.data, rulebooks: booksRes.data ?? [] });
    }

    if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
      return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    }

    // DELETE may carry its payload in the JSON body or query string; POST/PATCH/PUT use JSON.
    let parsed: Record<string, unknown> = {};
    try {
      const rawBody = await req.text();
      if (rawBody.trim()) parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      if (req.method !== 'DELETE') return json({ error: 'BAD_REQUEST', detail: 'Invalid JSON body.' }, 400);
    }
    const url = new URL(req.url);
    const queryReason = url.searchParams.get('reason') ?? '';
    const body: Record<string, unknown> = {
      ...(req.method === 'DELETE'
        ? {
            reason: parsed.reason ?? queryReason,
            game_id: parsed.game_id ?? url.searchParams.get('game_id') ?? '',
            format_name: parsed.format_name ?? url.searchParams.get('format_name') ?? '',
          }
        : parsed),
    };
    const reason = readReason(body);
    if (!reason) return json({ error: 'REASON_REQUIRED', rule: 'Add a reason (min 3 chars); every rulebook edit is audited.' }, 400);

    const action =
      req.method === 'DELETE'
        ? 'delete'
        : String(body.action ?? 'publish').toLowerCase();

    if (action === 'template') {
      const normalized = normalizeSections(body.sections);
      if (normalized.error) return json({ error: 'INVALID_SECTIONS', message: normalized.error }, 400);

      const { data: before } = await supabase
        .from('master_rulebook_template')
        .select('*')
        .eq('id', true)
        .maybeSingle();
      const version = Number(before?.version ?? 0) + 1;
      const payload = {
        id: true,
        sections: normalized.sections,
        version,
        updated_by: publisher,
        updated_at: new Date().toISOString(),
      };
      const { data: saved, error } = await supabase
        .from('master_rulebook_template')
        .upsert(payload, { onConflict: 'id' })
        .select('*')
        .single();
      if (error) return json({ error: error.message }, 400);

      const [{ data: games }, { data: books }] = await Promise.all([
        supabase.from('games_config').select('id, name'),
        supabase.from('game_rulebooks').select('game_id, format_name'),
      ]);
      const gamesWithMaster = new Set(
        (books ?? []).filter((book) => book.format_name === null).map((book) => book.game_id),
      );
      const fallbackNames = (games ?? [])
        .filter((game) => !gamesWithMaster.has(game.id))
        .map((game) => game.name);

      await writeAudit(supabase, staff, {
        actionType: 'rulebook.template.publish',
        targetTable: 'master_rulebook_template',
        targetId: 'global',
        summary: `Published Master Default Rulebook Template v${version} — ${normalized.sections.length} section${
          normalized.sections.length === 1 ? '' : 's'
        } (${normalized.sections.map((section) => section.title).join(' · ')}). ${
          fallbackNames.length
        } game${fallbackNames.length === 1 ? '' : 's'} without a custom rulebook now use it live (${fallbackNames.join(', ') || 'none'}).`,
        reason,
        before,
        after: saved,
      });
      return json({ ok: true, template: saved });
    }

    const gameId = typeof body.game_id === 'string' ? body.game_id.trim() : '';
    if (!gameId) return json({ error: 'GAME_REQUIRED' }, 400);
    const formatNameRaw = typeof body.format_name === 'string' ? body.format_name.trim() : '';
    const formatName = formatNameRaw ? formatNameRaw : null;

    const { data: game } = await supabase
      .from('games_config')
      .select('id, name')
      .eq('id', gameId)
      .maybeSingle();
    if (!game) return json({ error: 'GAME_NOT_FOUND' }, 404);

    if (formatName) {
      const { data: format } = await supabase
        .from('h2h_formats')
        .select('id, name')
        .eq('game_id', gameId)
        .eq('name', formatName)
        .maybeSingle();
      if (!format) return json({ error: 'FORMAT_NOT_FOUND' }, 404);
    }

    const id = scopeId(gameId, formatName);
    const scopeLabel = formatName ? `${game.name} · ${formatName}` : `${game.name} (all formats)`;
    const { data: before } = await supabase
      .from('game_rulebooks')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (action === 'delete') {
      if (!before) return json({ error: 'RULEBOOK_NOT_FOUND' }, 404);
      const { error } = await supabase.from('game_rulebooks').delete().eq('id', id);
      if (error) return json({ error: error.message }, 400);
      await writeAudit(supabase, staff, {
        actionType: 'rulebook.delete',
        targetTable: 'game_rulebooks',
        targetId: id,
        summary: `Deleted ${scopeLabel} rulebook v${before.version}. ${
          formatName
            ? 'This format now uses the game master rulebook (or the Master Default Template).'
            : 'Formats without their own override now use the Master Default Template.'
        }`,
        reason,
        before,
        after: null,
      });
      return json({ ok: true, id, deleted: true });
    }

    if (action !== 'publish') return json({ error: 'UNKNOWN_ACTION', action }, 400);

    const normalized = normalizeSections(body.sections);
    if (normalized.error) return json({ error: 'INVALID_SECTIONS', message: normalized.error }, 400);

    const version = Number(before?.version ?? 0) + 1;
    const payload = {
      id,
      game_id: gameId,
      format_name: formatName,
      sections: normalized.sections,
      version,
      // Seeded rulebooks show as preloaded until the Owner publishes an edit.
      source: 'custom',
      published_at: new Date().toISOString(),
      published_by: publisher,
    };
    const { data: saved, error } = await supabase
      .from('game_rulebooks')
      .upsert(payload, { onConflict: 'id' })
      .select('*')
      .single();
    if (error) return json({ error: error.message }, 400);

    await writeAudit(supabase, staff, {
      actionType: 'rulebook.publish',
      targetTable: 'game_rulebooks',
      targetId: id,
      summary: `${before ? 'Published' : 'Created & published'} ${scopeLabel} rulebook v${version} — ${
        normalized.sections.length
      } section${normalized.sections.length === 1 ? '' : 's'} (${normalized.sections
        .map((section) => section.title)
        .join(' · ')}). Live in every ${game.name} Match Room now.`,
      reason,
      before,
      after: saved,
    });

    return json({ ok: true, rulebook: saved }, before ? 200 : 201);
  } catch (error) {
    console.error('[admin-game-rulebooks]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
