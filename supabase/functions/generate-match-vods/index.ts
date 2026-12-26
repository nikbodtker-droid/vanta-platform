// POST /functions/v1/generate-match-vods  Body: { match_id }
// Triggered when a match ends normally, when a player opens a dispute, or when
// stream.offline fires. Cleans up active EventSub subscriptions, finds each
// player's archive VOD (matched by stream_id) and saves clickable ?t=XhYmZs
// jump links for the match start (minus a 30s buffer) and the match end or
// disconnect time, plus VOD duration and muted-audio state.
//
// Callers: match participants or active staff with disputes.view.
// Secrets: TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET
import { json, preflight, roleCan, serviceClient, type AppRole } from '../_shared/http.ts';
import { canEndMonitoring, generateMatchVods } from '../_shared/twitchVods.ts';

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return json({ error: 'AUTH_REQUIRED', message: 'Sign in to generate match VOD links.' }, 401);

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ error: 'BAD_REQUEST', message: 'Missing request body.' }, 400);
  }
  const matchId = typeof body.match_id === 'string' ? body.match_id.trim() : '';
  if (!/^[0-9a-f-]{36}$/i.test(matchId)) {
    return json({ error: 'INVALID_MATCH', message: 'Match id is required.' }, 400);
  }

  const supabase = serviceClient();
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  const user = userData?.user;
  if (userError || !user) return json({ error: 'INVALID_TOKEN', message: 'Sign in again and retry.' }, 401);

  const { data: match } = await supabase
    .from('matches')
    .select('id, status, player_a, player_b, teammate1_id, teammate2_id, match_ended_at')
    .eq('id', matchId)
    .maybeSingle();
  if (!match) return json({ error: 'MATCH_NOT_FOUND', message: 'This match no longer exists.' }, 404);

  const isParticipant = [match.player_a, match.player_b, match.teammate1_id, match.teammate2_id].includes(user.id);
  let allowed = isParticipant;
  if (!allowed) {
    const { data: profileData } = await supabase
      .from('profiles')
      .select('role, staff_status')
      .eq('id', user.id)
      .maybeSingle();
    const profile = profileData as { role?: AppRole; staff_status?: string } | null;
    if (profile?.role && profile.role !== 'player' && profile.staff_status === 'active' && roleCan(profile.role, 'disputes.view')) {
      allowed = true;
    }
  }
  if (!allowed) {
    return json({ error: 'FORBIDDEN', message: 'Only match players or dispute staff can generate VOD links.' }, 403);
  }

  // Never tear down disconnect monitoring while a match is still active. This is
  // also enforced inside generateMatchVods; the webhook (match already disputed)
  // and the match room after completion/dispute are the only valid triggers.
  if (!canEndMonitoring(match)) {
    return json(
      {
        error: 'MATCH_STILL_ACTIVE',
        message: 'Twitch VOD links and disconnect monitoring stay active while the match is live.',
      },
      409,
    );
  }

  try {
    const result = await generateMatchVods(supabase, matchId);
    return json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = (error as { status?: number })?.status === 404 ? 404 : 502;
    console.error('[generate-match-vods]', message);
    if (message.includes('TWITCH_NOT_CONFIGURED')) {
      return json({ error: 'TWITCH_NOT_CONFIGURED', message: 'Twitch API keys are not configured on the server yet.' }, 500);
    }
    if (message.includes('MATCH_NOT_FOUND')) return json({ error: 'MATCH_NOT_FOUND', message: 'This match no longer exists.' }, 404);
    return json(
      { error: 'VOD_GENERATION_FAILED', message: 'Twitch VOD links could not be generated right now. Try again in a moment.' },
      status,
    );
  }
});
