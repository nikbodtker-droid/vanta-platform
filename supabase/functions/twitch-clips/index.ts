// POST /functions/v1/twitch-clips — create a Twitch clip as VOD evidence (Support / Manager / Owner).
// Calls POST https://api.twitch.tv/helix/clips, then stores the clip URL in anti_cheat_flags.
// Body: { broadcaster_user_id, dispute_id?, match_id?, user_id?, username?, reason? }
// Secrets: TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET
import {
  json,
  preflight,
  readReason,
  requireStaff,
  serviceClient,
  writeAudit,
} from '../_shared/http.ts';

async function appAccessToken(clientId: string, clientSecret: string): Promise<string> {
  const response = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
    }),
  });
  if (!response.ok) throw new Error(`twitch_token_failed: ${response.status}`);
  const data = (await response.json()) as { access_token: string };
  return data.access_token;
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'disputes.resolve');
  if ('error' in auth) return auth.error;
  const { staff } = auth;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const broadcasterId = String(body.broadcaster_user_id ?? '').trim();
    const reason = readReason({ reason: body.reason ?? 'clip evidence' }) ?? 'clip evidence';
    if (!/^\d{2,20}$/.test(broadcasterId)) {
      return json({ error: 'INVALID_BROADCASTER', message: 'broadcaster_user_id is required (Twitch numeric user id).' }, 400);
    }

    const clientId = Deno.env.get('TWITCH_CLIENT_ID');
    const clientSecret = Deno.env.get('TWITCH_CLIENT_SECRET');
    if (!clientId || !clientSecret) return json({ error: 'TWITCH_NOT_CONFIGURED' }, 500);

    const token = await appAccessToken(clientId, clientSecret);
    const clipResponse = await fetch(
      `https://api.twitch.tv/helix/clips?broadcaster_id=${encodeURIComponent(broadcasterId)}&has_delay=false`,
      {
        method: 'POST',
        headers: { 'Client-Id': clientId, Authorization: `Bearer ${token}` },
      },
    );
    if (clipResponse.status === 404) {
      return json({ error: 'STREAM_OFFLINE', message: 'Twitch could not clip: broadcaster is offline or has no active stream.' }, 404);
    }
    if (!clipResponse.ok) {
      console.error('[twitch-clips] helix error', clipResponse.status, await clipResponse.text());
      return json({ error: 'CLIP_FAILED', status: clipResponse.status }, 502);
    }
    const clipJson = (await clipResponse.json()) as { data?: Array<{ id: string; edit_url?: string }> };
    const clip = clipJson.data?.[0];
    if (!clip?.id) return json({ error: 'CLIP_FAILED', message: 'Twitch returned no clip.' }, 502);

    const clipUrl = `https://clips.twitch.tv/${clip.id}`;
    const flag = {
      type: 'clip_created' as const,
      user_id: typeof body.user_id === 'string' ? body.user_id : null,
      username: typeof body.username === 'string' ? body.username : null,
      match_id: typeof body.match_id === 'string' ? body.match_id : null,
      dispute_id: typeof body.dispute_id === 'string' ? body.dispute_id : null,
      detail: `Clip created via POST /helix/clips for evidence (${clip.id}).`,
      source: 'helix_api' as const,
      url: clipUrl,
    };
    const { data: saved, error } = await supabase.from('anti_cheat_flags').insert(flag).select('*').single();
    if (error) return json({ error: error.message }, 400);

    await writeAudit(supabase, staff, {
      actionType: 'anticheat.clip_create',
      targetTable: 'anti_cheat_flags',
      targetId: saved.id,
      summary: `Created Twitch clip ${clip.id} as evidence${body.dispute_id ? ` for dispute ${body.dispute_id}` : ''}.`,
      reason,
      before: null,
      after: saved,
    });

    return json({ ok: true, clip_id: clip.id, clip_url: clipUrl, edit_url: clip.edit_url ?? null, flag: saved }, 201);
  } catch (error) {
    console.error('[twitch-clips]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
