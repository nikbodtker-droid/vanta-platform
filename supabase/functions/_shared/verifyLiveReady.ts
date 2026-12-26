// \"Ready\" live guard for a locked match (POST /functions/v1/verify-live-ready, body { match_id }):
//   1. Caller must be a team captain with a verified Twitch OAuth link.
//   2. Twitch Helix GET /helix/streams?user_id=<twitch_user_id> must show a live stream.
//   3. Saves stream.id / started_at / game_name / title on the caller's side.
//   4. When BOTH players pass (and the first player is still live), creates
//      stream.offline EventSub webhook subscriptions for both broadcasters FIRST,
//      then sets match_started_at = now() and status = 'live' with the subscription
//      ids. If monitoring cannot be enabled the match is not started.
//
// The handler takes injectable dependencies so Node tests can mock Supabase,
// Twitch and the clock; verify-live-ready/index.ts only wraps it in Deno.serve.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { json, preflight } from './httpLite.ts';
import { ensurePodAwake } from './runpodController.ts';
import {
  createStreamOfflineSubscription as defaultCreateStreamOfflineSubscription,
  deleteEventSubSubscription as defaultDeleteEventSubSubscription,
  getTwitchStreamByUserId as defaultGetTwitchStreamByUserId,
  subscriptionsToCleanup,
  TwitchApiError,
  twitchConfig as defaultTwitchConfig,
  type HelixStream,
  type TwitchConfig,
} from './twitch.ts';

type Side = 'p1' | 'p2';

export interface VerifyLiveReadyDeps {
  /** Service-role Supabase client. Defaults to the Edge Function service client. */
  supabase?: SupabaseClient;
  /** Twitch API config. Defaults to TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET. */
  twitchConfig?: () => TwitchConfig | null;
  getTwitchStreamByUserId?: (userId: string, cfg?: TwitchConfig | null) => Promise<HelixStream | null>;
  createStreamOfflineSubscription?: (
    broadcasterId: string,
    cfg?: TwitchConfig | null,
  ) => Promise<{ id: string; reused: boolean }>;
  deleteEventSubSubscription?: (id: string, cfg?: TwitchConfig | null) => Promise<boolean>;
  /** Best-effort RunPod AI worker wake after a live match starts (never blocks the start). */
  notifyAiWorker?: (matchId: string) => Promise<void> | void;
  now?: () => number;
}

interface MatchRow {
  id: string;
  status: string;
  format?: string | null;
  team_size?: number | null;
  team_payment_mode?: string | null;
  player_a: string | null;
  player_b: string | null;
  teammate1_id: string | null;
  teammate2_id: string | null;
  match_started_at: string | null;
  match_ended_at: string | null;
  p1_stream_id: string | null;
  p2_stream_id: string | null;
  p1_twitch_user_id: string | null;
  p2_twitch_user_id: string | null;
  p1_eventsub_id: string | null;
  p2_eventsub_id: string | null;
  p1_disconnected_at: string | null;
  p2_disconnected_at: string | null;
  dispute_status: string | null;
  [key: string]: unknown;
}

function other(side: Side): Side {
  return side === 'p1' ? 'p2' : 'p1';
}

function sideOf(match: MatchRow, userId: string): Side | null {
  if (match.player_a === userId) return 'p1';
  if (match.player_b === userId) return 'p2';
  return null;
}

export async function handleVerifyLiveReady(
  req: Request,
  deps: VerifyLiveReadyDeps = {},
): Promise<Response> {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return json({ error: 'AUTH_REQUIRED', message: 'Sign in to pass the live check.' }, 401);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'BAD_REQUEST', message: 'Missing request body.' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ error: 'BAD_REQUEST', message: 'Missing request body.' }, 400);
  }
  const rawMatchId = (body as Record<string, unknown>).match_id;
  const matchId = typeof rawMatchId === 'string' ? rawMatchId.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(matchId)) {
    return json({ error: 'INVALID_MATCH', message: 'Match id is required.' }, 400);
  }

  const supabase: SupabaseClient = deps.supabase ?? (await import('./http.ts')).serviceClient();
  const readTwitchConfig = deps.twitchConfig ?? defaultTwitchConfig;
  const getStream = deps.getTwitchStreamByUserId ?? defaultGetTwitchStreamByUserId;
  const subscribe = deps.createStreamOfflineSubscription ?? defaultCreateStreamOfflineSubscription;
  const unsubscribe = deps.deleteEventSubSubscription ?? defaultDeleteEventSubSubscription;
  const notifyAiWorker =
    deps.notifyAiWorker ??
    (async (startedMatchId: string) => {
      await ensurePodAwake(supabase, { source: 'match_start', matchId: startedMatchId });
    });
  const readNow = deps.now ?? (() => Date.now());

  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  const user = userData?.user;
  if (userError || !user) return json({ error: 'INVALID_TOKEN', message: 'Sign in again and retry.' }, 401);

  const { data: matchData, error: matchError } = await supabase
    .from('matches')
    .select('*')
    .eq('id', matchId)
    .maybeSingle();
  if (matchError) return json({ error: 'MATCH_LOOKUP_FAILED', message: 'Could not load this match. Try again.' }, 500);
  if (!matchData) return json({ error: 'MATCH_NOT_FOUND', message: 'This match no longer exists.' }, 404);
  const match = matchData as MatchRow;

  const side = sideOf(match, user.id);
  if (!side) {
    if (match.teammate1_id === user.id || match.teammate2_id === user.id) {
      return json(
        { error: 'NOT_CAPTAIN', message: 'Only the two team captains can pass the Twitch live check.' },
        403,
      );
    }
    return json({ error: 'NOT_PARTICIPANT', message: 'Only the players in this match can pass the live check.' }, 403);
  }

  if (match.match_ended_at || ['completed', 'cancelled', 'voided', 'expired'].includes(match.status)) {
    return json({ error: 'MATCH_FINISHED', message: 'This match is already finished.' }, 409);
  }
  if (match.status === 'live' && match.match_started_at) {
    return json({
      ok: true,
      both_live: true,
      already_live: true,
      status: 'live',
      match_started_at: match.match_started_at,
    });
  }
  if (match.status === 'disputed') {
    return json(
      { error: 'MATCH_UNDER_REVIEW', message: 'This match is on hold for admin review and cannot start again.' },
      409,
    );
  }
  if (!['locked', 'ready_check'].includes(match.status)) {
    return json(
      {
        error: 'INVALID_STATE',
        message: match.status === 'open' ? 'This match has no opponent yet.' : 'This match cannot be readied right now.',
      },
      409,
    );
  }
  if (!match.player_a || !match.player_b) {
    return json({ error: 'MATCH_NOT_READY', message: 'Both players must join before the live check.' }, 409);
  }

  // Team matches (2v2 / 3v3 / 4v4): Mode B individuals must all pay their share
  // before the match can start. The SQL helper returns true for 1v1 and legacy
  // 2v2 matches that have no match_team_members rows.
  const isTeamMatch =
    ['2v2', '3v3', '4v4'].includes(String(match.format ?? '').toLowerCase()) ||
    Number(match.team_size ?? 1) >= 2;
  if (isTeamMatch) {
    const rpc = (supabase as unknown as { rpc?: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }> }).rpc;
    if (typeof rpc !== 'function') {
      return json(
        { error: 'TEAM_ENTRY_CHECK_FAILED', message: 'Could not verify team entry payments. Try again.' },
        500,
      );
    }
    try {
      const { data: entryReady, error: entryError } = await rpc.call(supabase, '_h2h_team_entry_ready', {
        p_match_id: matchId,
      });
      if (entryError) {
        console.error('[verify-live-ready] team entry check failed', entryError);
        return json(
          { error: 'TEAM_ENTRY_CHECK_FAILED', message: 'Could not verify team entry payments. Try again.' },
          500,
        );
      }
      if (entryReady !== true) {
        return json(
          {
            error: 'TEAM_ENTRY_UNPAID',
            message: 'All team members must pay their entry share before the match can start.',
          },
          409,
        );
      }
    } catch (entryCheckError) {
      console.error('[verify-live-ready] team entry check threw', entryCheckError);
      return json(
        { error: 'TEAM_ENTRY_CHECK_FAILED', message: 'Could not verify team entry payments. Try again.' },
        500,
      );
    }
  }

  const cfg = readTwitchConfig();
  if (!cfg) {
    return json(
      { error: 'TWITCH_NOT_CONFIGURED', message: 'Twitch verification is not configured on the server yet.' },
      500,
    );
  }

  const { data: profileData } = await supabase
    .from('profiles')
    .select('id, username, twitch_user_id, twitch_username')
    .eq('id', user.id)
    .maybeSingle();
  const profile = profileData as
    | { id: string; username: string; twitch_user_id: string | null; twitch_username: string | null }
    | null;
  if (!profile?.twitch_user_id) {
    return json(
      {
        error: 'TWITCH_NOT_LINKED',
        message: 'Connect your Twitch account in your profile before you press Ready.',
      },
      409,
    );
  }

  try {
    // 1) Caller must be live right now.
    const stream = await getStream(profile.twitch_user_id, cfg);
    if (!stream) {
      return json(
        {
          error: 'NOT_LIVE',
          message: 'You are not live on Twitch right now. Start your stream, then press Ready again.',
        },
        409,
      );
    }

    const nowMs = readNow();
    const nowIso = new Date(nowMs).toISOString();
    const login = profile.twitch_username || stream.user_login || null;
    const patch: Record<string, unknown> = {
      [`${side}_stream_id`]: stream.id,
      [`${side}_stream_started_at`]: stream.started_at,
      [`${side}_game_name`]: stream.game_name || null,
      [`${side}_stream_title`]: stream.title || null,
      [`${side}_twitch_user_id`]: profile.twitch_user_id,
      [`${side}_disconnected_at`]: null,
      [`${side}_vod_url`]: null,
      [`${side}_vod_start_timestamp`]: null,
      [`${side}_vod_end_timestamp`]: null,
      [`${side}_vod_duration`]: null,
      [`${side}_has_muted_audio`]: null,
      [`twitch_stream_${side}`]: login,
    };

    // 2) Save the caller's live snapshot (only while the match has not started).
    const { data: savedData, error: saveError } = await supabase
      .from('matches')
      .update(patch)
      .eq('id', matchId)
      .is('match_started_at', null)
      .select('*')
      .maybeSingle();
    if (saveError) {
      console.error('[verify-live-ready] save failed', saveError);
      return json({ error: 'READY_SAVE_FAILED', message: 'Could not save your ready check. Try again.' }, 500);
    }
    if (!savedData) {
      const { data: currentData } = await supabase.from('matches').select('*').eq('id', matchId).maybeSingle();
      const current = currentData as MatchRow | null;
      if (current?.match_started_at) {
        return json({
          ok: true,
          both_live: true,
          already_live: true,
          status: 'live',
          match_started_at: current.match_started_at,
        });
      }
      return json({ error: 'READY_FAILED', message: 'Could not save your ready check. Refresh and try again.' }, 409);
    }
    const saved = savedData as MatchRow;
    const opposite = other(side);
    const otherStreamId = saved[`${opposite}_stream_id`];

    // 3) Opponent has not passed yet: move to ready_check and wait.
    if (!otherStreamId) {
      if (saved.status === 'locked') {
        await supabase.from('matches').update({ status: 'ready_check' }).eq('id', matchId).eq('status', 'locked');
      }
      return json({
        ok: true,
        both_live: false,
        status: 'ready_check',
        side,
        stream: {
          id: stream.id,
          started_at: stream.started_at,
          game_name: stream.game_name,
          title: stream.title,
        },
        message: 'You are live. Waiting for your opponent to pass the live check.',
      });
    }

    // 4) Opponent passed earlier: confirm they are STILL live before starting.
    const otherTwitchId = saved[`${opposite}_twitch_user_id`] as string | null;
    const otherStream = otherTwitchId ? await getStream(otherTwitchId, cfg) : null;
    if (!otherStream) {
      // Only clear the opponent's snapshot while the match has not started; if a
      // concurrent Ready won the start race, keep that live match's stream data.
      const { data: cleared } = await supabase
        .from('matches')
        .update({
          [`${opposite}_stream_id`]: null,
          [`${opposite}_stream_started_at`]: null,
          [`${opposite}_game_name`]: null,
          [`${opposite}_stream_title`]: null,
        })
        .eq('id', matchId)
        .is('match_started_at', null)
        .select('id')
        .maybeSingle();
      if (!cleared) {
        const { data: startedData } = await supabase.from('matches').select('*').eq('id', matchId).maybeSingle();
        const started = startedData as MatchRow | null;
        if (started?.match_started_at) {
          return json({
            ok: true,
            both_live: true,
            already_live: true,
            status: 'live',
            match_started_at: started.match_started_at,
          });
        }
      }
      return json(
        {
          ok: false,
          both_live: false,
          other_offline: true,
          error: 'OTHER_NOT_LIVE',
          message:
            'Your opponent is no longer live on Twitch, so the match cannot start yet. Ask them to go live and press Ready again.',
        },
        409,
      );
    }

    // 5) Both live: subscribe both broadcasters to stream.offline BEFORE the match
    // starts, so a started match can never be left without disconnect monitoring.
    let matchMinutes = 120;
    const { data: rules } = await supabase
      .from('match_rules_settings')
      .select('match_expiration_mins')
      .limit(1)
      .maybeSingle();
    if (rules && Number.isFinite(Number(rules.match_expiration_mins))) {
      matchMinutes = Number(rules.match_expiration_mins);
    }
    const deadline = new Date(nowMs + matchMinutes * 60_000).toISOString();

    const subscriptions: Record<Side, string | null> = { p1: null, p2: null };
    const reused: Record<Side, boolean> = { p1: false, p2: false };
    // Delete only ids this request created and that no live match row references.
    const cleanupNewSubscriptions = async (keep: Array<string | null | undefined> = []) => {
      for (const id of subscriptionsToCleanup(subscriptions, reused, keep)) {
        try {
          await unsubscribe(id, cfg);
        } catch (cleanupError) {
          console.warn('[verify-live-ready] EventSub cleanup failed', id, cleanupError);
        }
      }
    };

    for (const key of ['p1', 'p2'] as Side[]) {
      const broadcasterId = saved[`${key}_twitch_user_id`] as string | null;
      if (!broadcasterId) {
        await cleanupNewSubscriptions();
        return json(
          { error: 'TWITCH_NOT_LINKED', message: 'Both players must connect Twitch before the match can start.' },
          409,
        );
      }
      try {
        const sub = await subscribe(broadcasterId, cfg);
        subscriptions[key] = sub.id;
        reused[key] = sub.reused;
      } catch (error) {
        const message = error instanceof TwitchApiError ? error.message : String(error);
        console.error('[verify-live-ready] EventSub subscribe failed', key, message);
        await cleanupNewSubscriptions();
        return json(
          {
            error: 'EVENTSUB_SUBSCRIBE_FAILED',
            message:
              'Twitch could not enable stream disconnect monitoring, so the match was not started. Press Ready again in a moment.',
          },
          502,
        );
      }
    }

    // 6) Atomically claim the start and store the subscription ids (prevents double
    // starts on simultaneous clicks).
    const { data: startedData, error: startError } = await supabase
      .from('matches')
      .update({
        status: 'live',
        match_started_at: nowIso,
        match_deadline: deadline,
        confirmation_deadline: null,
        dispute_status: 'none',
        dispute_reason: null,
        admin_notes: null,
        p1_eventsub_id: subscriptions.p1,
        p2_eventsub_id: subscriptions.p2,
      })
      .eq('id', matchId)
      .in('status', ['locked', 'ready_check'])
      .is('match_started_at', null)
      .not('p1_stream_id', 'is', null)
      .not('p2_stream_id', 'is', null)
      .select('*')
      .maybeSingle();

    if (startError) {
      console.error('[verify-live-ready] start failed', startError);
      await cleanupNewSubscriptions();
      return json({ error: 'START_FAILED', message: 'The match could not start. Refresh and try again.' }, 500);
    }
    if (!startedData) {
      const { data: currentData } = await supabase.from('matches').select('*').eq('id', matchId).maybeSingle();
      const current = currentData as MatchRow | null;
      // A concurrent Ready press may have started the match and stored a subscription
      // that Twitch reported as reused here. Never delete ids the live row uses.
      await cleanupNewSubscriptions([current?.p1_eventsub_id, current?.p2_eventsub_id]);
      if (current?.match_started_at) {
        return json({
          ok: true,
          both_live: true,
          already_live: true,
          status: 'live',
          match_started_at: current.match_started_at,
        });
      }
      return json({ error: 'START_FAILED', message: 'The match could not start. Refresh and try again.' }, 409);
    }

    // System note in the match room chat (best effort).
    const { error: messageError } = await supabase.from('match_messages').insert({
      match_id: matchId,
      sender_id: null,
      sender_name: 'System',
      sender_role: 'system',
      kind: 'system',
      body: 'Both players passed the Twitch live check. Match started. Stream disconnect monitoring is active.',
    });
    if (messageError) console.warn('[verify-live-ready] system message failed', messageError);

    // Wake the RunPod AI worker as soon as the match goes live (best effort; never blocks start).
    try {
      await notifyAiWorker(matchId);
    } catch (wakeError) {
      console.error('[verify-live-ready] AI worker wake failed', wakeError);
    }

    return json({
      ok: true,
      both_live: true,
      status: 'live',
      match_started_at: nowIso,
      subscriptions,
      message: 'Both players are live. Match started. Stream disconnect monitoring is active.',
    });
  } catch (error) {
    if (error instanceof TwitchApiError) {
      console.error('[verify-live-ready] twitch error', error.status, error.message);
      if (error.message === 'TWITCH_NOT_CONFIGURED') {
        return json({ error: 'TWITCH_NOT_CONFIGURED', message: 'Twitch verification is not configured on the server yet.' }, 500);
      }
      return json(
        { error: 'TWITCH_API_ERROR', message: 'Twitch did not answer the live check. Try again in a moment.' },
        502,
      );
    }
    console.error('[verify-live-ready]', error);
    return json({ error: 'READY_FAILED', message: 'The live check failed. Try again.' }, 500);
  }
}
