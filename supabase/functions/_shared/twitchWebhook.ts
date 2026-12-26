// Twitch EventSub webhook handler shared by twitch-eventsub-webhook (current
// callback URL) and twitch-eventsub (legacy alias).
//
// * Verifies Twitch-Eventsub-Message-Signature: HMAC-SHA256(messageId + timestamp + rawBody)
// * Echoes webhook_callback_verification challenges as text/plain 200
// * On stream.offline during an active, unfinished match:
//     - records p1_disconnected_at / p2_disconnected_at
//     - sets dispute_status = 'flagged_disconnect' + appends a system note to dispute_reason
//     - holds the match (status = 'disputed') so automatic prize release is frozen
//     - opens a staff dispute case + anti-cheat flag + system chat note
//     - generates VOD jump links and cleans up EventSub subscriptions
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { webhookSecret } from './twitch.ts';
import { generateMatchVods } from './twitchVods.ts';

export interface TwitchWebhookDeps {
  /** Service-role Supabase client. Defaults to the Edge Function service client. */
  supabase?: SupabaseClient;
  /** VOD generator. Tests inject a stub. */
  generateVods?: (supabase: SupabaseClient, matchId: string) => Promise<unknown>;
  /** Delays before each VOD generation attempt after stream.offline. */
  retryDelaysMs?: number[];
  now?: () => number;
  /** Overrides the TWITCH_WEBHOOK_SECRET lookup. */
  webhookSecret?: string | null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// Twitch publishes archive VODs a few minutes after a stream ends. Wait inside
// the background task (EdgeRuntime.waitUntil) so the links are usually stored
// before staff open the case. Total wait: 110s, inside the wall-clock budget.
const VOD_RETRY_DELAYS_MS = [0, 15_000, 35_000, 60_000];

async function refreshMatchVodsWithRetries(
  supabase: SupabaseClient,
  matchId: string,
  generateVods: (supabase: SupabaseClient, matchId: string) => Promise<unknown>,
  delays: number[],
): Promise<void> {
  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    const delay = delays[attempt];
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const result = (await generateVods(supabase, matchId)) as
        | { p1?: { vod_url?: string | null; note?: string | null }; p2?: { vod_url?: string | null; note?: string | null } }
        | undefined;
      const done = (side?: { vod_url?: string | null; note?: string | null }) =>
        !side || Boolean(side.vod_url) || ['NO_TWITCH_ACCOUNT', 'NO_STREAM_ID', 'STREAM_START_UNKNOWN'].includes(side.note ?? '');
      if (done(result?.p1) && done(result?.p2)) return;
    } catch (error) {
      console.warn('[twitch-eventsub-webhook] VOD generation attempt failed', {
        matchId,
        attempt,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyTwitchSignature(
  secret: string,
  messageId: string,
  timestamp: string,
  rawBody: string,
  signatureHeader: string,
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(messageId + timestamp + rawBody));
  const expected = `sha256=${toHex(mac)}`;
  return safeEqual(expected, signatureHeader.trim().toLowerCase());
}

const REPLAY_WINDOW_MS = 10 * 60 * 1000;

export async function handleTwitchWebhook(req: Request, deps: TwitchWebhookDeps = {}): Promise<Response> {
  if (req.method !== 'POST') return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405);

  const secret = deps.webhookSecret !== undefined ? deps.webhookSecret : webhookSecret();
  if (!secret) return jsonResponse({ error: 'WEBHOOK_NOT_CONFIGURED' }, 500);

  const rawBody = await req.text();
  const messageId = req.headers.get('Twitch-Eventsub-Message-Id') ?? '';
  const timestamp = req.headers.get('Twitch-Eventsub-Message-Timestamp') ?? '';
  const messageType = req.headers.get('Twitch-Eventsub-Message-Type') ?? '';
  const signature = req.headers.get('Twitch-Eventsub-Message-Signature') ?? '';
  const headerType = req.headers.get('Twitch-Eventsub-Subscription-Type') ?? '';

  if (!messageId || !timestamp || !signature) return jsonResponse({ error: 'INVALID_SIGNATURE' }, 403);

  const valid = await verifyTwitchSignature(secret, messageId, timestamp, rawBody, signature);
  if (!valid) return jsonResponse({ error: 'INVALID_SIGNATURE' }, 403);

  // Twitch requires rejecting stale messages (older than 10 minutes).
  const nowMs = deps.now ? deps.now() : Date.now();
  const sentAt = Date.parse(timestamp);
  if (!Number.isFinite(sentAt) || Math.abs(nowMs - sentAt) > REPLAY_WINDOW_MS) {
    return jsonResponse({ error: 'STALE_MESSAGE' }, 403);
  }

  // Twitch rejects subscriptions that do not echo the challenge verbatim as text/plain.
  if (messageType === 'webhook_callback_verification') {
    try {
      const payload = JSON.parse(rawBody) as { challenge?: string };
      if (!payload.challenge) return jsonResponse({ error: 'CHALLENGE_MISSING' }, 400);
      return new Response(payload.challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
    } catch {
      return jsonResponse({ error: 'BAD_REQUEST' }, 400);
    }
  }

  if (messageType === 'revocation') {
    console.warn('[twitch-eventsub-webhook] subscription revoked', { headerType, messageId });
    return new Response(null, { status: 204 });
  }

  let payload: {
    subscription?: { type?: string; condition?: Record<string, string> };
    event?: Record<string, unknown>;
  };
  try {
    payload = JSON.parse(rawBody) as typeof payload;
  } catch {
    return jsonResponse({ error: 'BAD_REQUEST' }, 400);
  }

  try {
    const subscriptionType = payload.subscription?.type ?? headerType;
    const event = payload.event ?? {};

    // stream.online and other topics are acknowledged without side effects.
    if (subscriptionType !== 'stream.offline') return new Response(null, { status: 204 });

    const broadcasterId = String(event.broadcaster_user_id ?? '');
    const broadcasterLogin = String(event.broadcaster_user_login ?? 'unknown');
    if (!/^[0-9]{1,20}$/.test(broadcasterId)) return new Response(null, { status: 204 });

    const supabase = deps.supabase ?? (await import('./http.ts')).serviceClient();
    const offlineAt = new Date(nowMs).toISOString();
    const generateVods = deps.generateVods ?? generateMatchVods;
    const retryDelays = deps.retryDelaysMs ?? VOD_RETRY_DELAYS_MS;

    // Active, unfinished matches that this broadcaster is streaming.
    const { data: activeMatches, error: matchError } = await supabase
      .from('matches')
      .select('*')
      .is('match_ended_at', null)
      .not('match_started_at', 'is', null)
      .in('status', ['live', 'score_reported', 'disputed'])
      .or(`p1_twitch_user_id.eq.${broadcasterId},p2_twitch_user_id.eq.${broadcasterId}`);

    if (matchError) {
      console.error('[twitch-eventsub-webhook] active match lookup failed', matchError);
      return jsonResponse({ error: 'MATCH_LOOKUP_FAILED' }, 500);
    }

    const matches = activeMatches ?? [];
    // No active match: this is a normal offline after the match ended or before it started.
    if (matches.length === 0) return new Response(null, { status: 204 });

    // VOD generation calls Twitch several times. Run it after the 204 response so
    // Twitch never times out and revokes the subscription for slow responses.
    const background: Promise<unknown>[] = [];

    for (const match of matches) {
      const isP1 = match.p1_twitch_user_id === broadcasterId;
      const side = isP1 ? 'p1' : 'p2';
      const playerId = (isP1 ? match.player_a : match.player_b) as string | null;
      const playerLabel = isP1 ? 'Player 1' : 'Player 2';

      const { data: profile } = playerId
        ? await supabase.from('profiles').select('id, username, twitch_username').eq('id', playerId).maybeSingle()
        : { data: null };
      const username = (profile?.username as string | undefined) ?? broadcasterLogin;

      const flagEventId = matches.length === 1 ? messageId : `${messageId}:${match.id}`;
      const pushVodRefresh = () => {
        background.push(
          refreshMatchVodsWithRetries(supabase, match.id, generateVods, retryDelays).catch((error) => {
            console.warn('[twitch-eventsub-webhook] VOD generation failed', error);
          }),
        );
      };
      // The unique twitch_event_id index makes Twitch retries a no-op here.
      // Returns 'created' only for the delivery that inserted the flag, so the chat
      // note can be written once even when an earlier attempt failed mid-way.
      const ensureFlag = async (disputeId: string | null): Promise<'created' | 'duplicate' | 'failed'> => {
        const { error: flagError } = await supabase.from('anti_cheat_flags').insert({
          type: 'stream_offline',
          user_id: playerId ?? null,
          username,
          match_id: match.id,
          dispute_id: disputeId,
          detail: `Twitch EventSub stream.offline: ${broadcasterLogin} went offline mid-match at ${offlineAt}. Automatic prize release is frozen until staff reviews the VOD.`,
          source: 'twitch_eventsub',
          twitch_event_id: flagEventId,
        });
        if (!flagError) return 'created';
        if (flagError.code === '23505') {
          // Duplicate delivery / retry: make sure the existing flag links to the case.
          if (disputeId) {
            const { error: linkError } = await supabase
              .from('anti_cheat_flags')
              .update({ dispute_id: disputeId })
              .eq('twitch_event_id', flagEventId)
              .is('dispute_id', null);
            if (linkError) console.warn('[twitch-eventsub-webhook] flag link failed', linkError);
          }
          return 'duplicate';
        }
        console.error('[twitch-eventsub-webhook] flag insert failed', flagError);
        return 'failed';
      };

      // The guarded match update below is the idempotency anchor. A Twitch retry
      // (same message id) or a retry after a partial failure finds the disconnect
      // already recorded and still finishes the dispute case, flag and VOD refresh.
      let disconnectAt = str(match[`${side}_disconnected_at`]) ?? offlineAt;
      let claimedHere = false;

      if (!match[`${side}_disconnected_at`]) {
        const note = `${playerLabel} (@${username}) stream went offline mid-match at ${offlineAt}`;
        const priorReason = typeof match.dispute_reason === 'string' ? match.dispute_reason.trim() : '';
        const disputeReason = priorReason
          ? `${priorReason}\n${note}. Automatic prize release is frozen for admin review.`
          : `${note}. Automatic prize release is frozen for admin review.`;
        const nextStatus = ['live', 'ready_check', 'score_reported'].includes(String(match.status))
          ? 'disputed'
          : match.status;

        const { data: claimed, error: updateError } = await supabase
          .from('matches')
          .update({
            [`${side}_disconnected_at`]: offlineAt,
            dispute_status: match.dispute_status === 'resolved' ? 'resolved' : 'flagged_disconnect',
            dispute_reason: disputeReason,
            status: nextStatus,
            disputed_at: match.disputed_at ?? offlineAt,
            confirmation_deadline: null,
          })
          .eq('id', match.id)
          .is('match_ended_at', null)
          .is(`${side}_disconnected_at`, null)
          .select('id')
          .maybeSingle();
        if (updateError) {
          console.error('[twitch-eventsub-webhook] match update failed', updateError);
          return jsonResponse({ error: 'MATCH_UPDATE_FAILED' }, 500);
        }
        if (claimed) {
          claimedHere = true;
        } else {
          // Match ended in the meantime, or a concurrent delivery won the claim.
          const { data: freshData } = await supabase
            .from('matches')
            .select('id, match_ended_at, p1_disconnected_at, p2_disconnected_at')
            .eq('id', match.id)
            .maybeSingle();
          const fresh = freshData as Record<string, unknown> | null;
          if (!fresh || fresh.match_ended_at !== null) continue; // normal offline after the match ended
          disconnectAt = str(fresh[`${side}_disconnected_at`]) ?? disconnectAt;
        }
      }

      const note = `${playerLabel} (@${username}) stream went offline mid-match at ${disconnectAt}`;
      const priorReason = typeof match.dispute_reason === 'string' ? match.dispute_reason.trim() : '';
      const disputeReason = priorReason || `${note}. Automatic prize release is frozen for admin review.`;

      // Open one active staff dispute case per match.
      let disputeId: string | null = null;
      const { data: existingDispute } = await supabase
        .from('disputes')
        .select('id')
        .eq('match_id', match.id)
        .in('status', ['open', 'escalated'])
        .maybeSingle();
      if (existingDispute?.id) {
        disputeId = String(existingDispute.id);
      } else {
        const { data: createdDispute, error: disputeError } = await supabase
          .from('disputes')
          .insert({
            match_id: match.id,
            opened_by: null,
            game_id: match.game_id,
            format_name: match.format_name,
            entry_fee: match.entry_fee ?? 0,
            pot: match.prize_pool ?? 0,
            player_a: match.player_a,
            player_b: match.player_b,
            status: 'open',
            reason: note,
            details: disputeReason,
            flagged_signals: ['stream_offline'],
          })
          .select('id')
          .maybeSingle();
        if (createdDispute?.id) {
          disputeId = String(createdDispute.id);
        } else {
          // Unique active-per-match race: fetch the existing case.
          const { data: raced } = await supabase
            .from('disputes')
            .select('id')
            .eq('match_id', match.id)
            .in('status', ['open', 'escalated'])
            .maybeSingle();
          disputeId = raced?.id ? String(raced.id) : null;
          if (!disputeId) {
            console.error('[twitch-eventsub-webhook] dispute insert failed', disputeError);
            return jsonResponse({ error: 'DISPUTE_INSERT_FAILED' }, 500);
          }
        }
      }

      const flagResult = await ensureFlag(disputeId);
      if (flagResult === 'failed') return jsonResponse({ error: 'FLAG_INSERT_FAILED' }, 500);

      // System note in the match room chat (once: by the claiming delivery, or by a
      // retry that just created the flag after an earlier attempt failed before it).
      if (claimedHere || flagResult === 'created') {
        const { error: messageError } = await supabase.from('match_messages').insert({
          match_id: match.id,
          sender_id: null,
          sender_name: 'System',
          sender_role: 'system',
          kind: 'system',
          body: `${note}. Match held for admin review — automatic prize release is frozen.`,
        });
        if (messageError) console.warn('[twitch-eventsub-webhook] system message failed', messageError);
      }

      // VOD jump links + EventSub cleanup for both players (after the 204 response).
      pushVodRefresh();
    }

    const edgeRuntime = (globalThis as { EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void } })
      .EdgeRuntime;
    if (edgeRuntime?.waitUntil) {
      for (const task of background) edgeRuntime.waitUntil(task);
    } else {
      await Promise.allSettled(background);
    }

    return new Response(null, { status: 204 });
  } catch (error) {
    // Unexpected failure (database/import/network): answer 5xx so Twitch retries
    // with the same message id and the idempotent steps above can finish.
    console.error('[twitch-eventsub-webhook]', error);
    return jsonResponse({ error: 'WEBHOOK_PROCESSING_FAILED' }, 500);
  }
}
