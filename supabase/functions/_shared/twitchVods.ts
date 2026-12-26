// Shared VOD timestamping + EventSub cleanup for a finished, disputed or
// disconnected match. Used by the generate-match-vods Edge Function and
// directly by the twitch-eventsub-webhook handler.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import {
  deleteEventSubSubscription,
  formatTwitchOffset,
  getTwitchVideoById,
  listArchiveVideos,
  parseTwitchDuration,
  twitchConfig,
  twitchVodTimestampUrl,
  type HelixVideo,
  type TwitchConfig,
} from './twitch.ts';

type Side = 'p1' | 'p2';

export interface VodGenerationDeps {
  /** Twitch API config. Defaults to TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET. */
  config?: TwitchConfig | null;
  listArchiveVideos?: (userId: string, cfg?: TwitchConfig | null) => Promise<HelixVideo[]>;
  getTwitchVideoById?: (videoId: string, cfg?: TwitchConfig | null) => Promise<HelixVideo | null>;
  deleteEventSubSubscription?: (id: string, cfg?: TwitchConfig | null) => Promise<boolean>;
  now?: () => number;
}

export interface SideVodResult {
  side: Side;
  twitch_user_id: string | null;
  stream_id: string | null;
  vod_url: string | null;
  start_url: string | null;
  end_url: string | null;
  start_timestamp: string | null;
  end_timestamp: string | null;
  vod_duration: string | null;
  has_muted_audio: boolean | null;
  note: string | null;
}

export interface MatchVodResult {
  ok: boolean;
  match_id: string;
  p1: SideVodResult;
  p2: SideVodResult;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** True when a match is over or on hold, so its disconnect monitoring may end. */
export function canEndMonitoring(row: { match_ended_at?: unknown; status?: unknown }): boolean {
  return (
    Boolean(str(row.match_ended_at)) ||
    ['completed', 'disputed', 'voided', 'cancelled', 'expired'].includes(String(row.status))
  );
}

function isoMs(value: unknown): number | null {
  const text = str(value);
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

const VOD_COLUMNS =
  'id, status, match_started_at, match_ended_at, player_a, player_b, ' +
  'p1_twitch_user_id, p2_twitch_user_id, p1_stream_id, p1_stream_started_at, p1_disconnected_at, p1_eventsub_id, ' +
  'p2_stream_id, p2_stream_started_at, p2_disconnected_at, p2_eventsub_id';

/**
 * Clean up active EventSub subscriptions, locate each player's archive VOD that
 * matches the match stream_id, and store clickable ?t=XhYmZs jump links.
 */
export async function generateMatchVods(
  supabase: SupabaseClient,
  matchId: string,
  deps: VodGenerationDeps = {},
): Promise<MatchVodResult> {
  const cfg = deps.config !== undefined ? deps.config : twitchConfig();
  const listVideos = deps.listArchiveVideos ?? listArchiveVideos;
  const getVideo = deps.getTwitchVideoById ?? getTwitchVideoById;
  const deleteSubscription = deps.deleteEventSubSubscription ?? deleteEventSubSubscription;
  const nowMs = deps.now ?? (() => Date.now());
  if (!cfg) {
    const error = new Error('TWITCH_NOT_CONFIGURED') as Error & { status?: number };
    error.status = 500;
    throw error;
  }

  const { data: match, error: matchError } = await supabase
    .from('matches')
    .select(VOD_COLUMNS)
    .eq('id', matchId)
    .maybeSingle();
  if (matchError) throw new Error(`MATCH_LOOKUP_FAILED: ${matchError.message}`);
  if (!match) {
    const error = new Error('MATCH_NOT_FOUND') as Error & { status?: number };
    error.status = 404;
    throw error;
  }
  const row = match as unknown as Record<string, unknown>;

  // Disconnect monitoring may only be torn down once the match is over or on hold;
  // an active match must keep its stream.offline subscriptions.
  const monitoringCanEnd = canEndMonitoring(row);

  const patch: Record<string, unknown> = {};
  const results: Record<Side, SideVodResult> = {
    p1: emptyResult('p1'),
    p2: emptyResult('p2'),
  };

  for (const side of ['p1', 'p2'] as const) {
    const playerId = str(row[side === 'p1' ? 'player_a' : 'player_b']);
    let twitchId = str(row[`${side}_twitch_user_id`]);
    if (!twitchId && playerId) {
      const { data: profile } = await supabase
        .from('profiles')
        .select('twitch_user_id')
        .eq('id', playerId)
        .maybeSingle();
      twitchId = str((profile as Record<string, unknown> | null)?.twitch_user_id);
    }

    // Clean up active EventSub subscriptions so finished matches never alert later.
    // Twitch allows one stream.offline subscription per broadcaster + callback, so
    // another unfinished match for the same broadcaster may share this id: drop the
    // column here but keep the Twitch subscription until its last match ends.
    const subscriptionId = str(row[`${side}_eventsub_id`]);
    if (subscriptionId && monitoringCanEnd) {
      let sharedWithActiveMatch = false;
      let holderCheckFailed = false;
      try {
        const { data: holders, error: holderError } = await supabase
          .from('matches')
          .select('id')
          .neq('id', matchId)
          .is('match_ended_at', null)
          .or(`p1_eventsub_id.eq.${subscriptionId},p2_eventsub_id.eq.${subscriptionId}`)
          .limit(1);
        if (holderError) throw new Error(holderError.message);
        sharedWithActiveMatch = (holders?.length ?? 0) > 0;
      } catch (error) {
        // Conservative: when the check fails, keep the subscription and its id.
        holderCheckFailed = true;
        console.warn('[generate-match-vods] shared subscription check failed; keeping subscription', {
          matchId,
          side,
          error: String(error),
        });
      }
      if (!holderCheckFailed) {
        if (sharedWithActiveMatch) {
          patch[`${side}_eventsub_id`] = null;
        } else {
          try {
            await deleteSubscription(subscriptionId, cfg);
            patch[`${side}_eventsub_id`] = null;
          } catch (error) {
            console.warn('[generate-match-vods] EventSub cleanup failed', { matchId, side, error: String(error) });
          }
        }
      }
    }

    const result = results[side];
    result.twitch_user_id = twitchId;
    const streamId = str(row[`${side}_stream_id`]);
    result.stream_id = streamId;

    // Existing VOD columns are never wiped on a miss or a Twitch error: a VOD that
    // is not published yet, or a temporary API failure, must keep good stored links.
    if (!twitchId) {
      result.note = 'NO_TWITCH_ACCOUNT';
      continue;
    }
    if (!streamId) {
      result.note = 'NO_STREAM_ID';
      continue;
    }

    let videos;
    try {
      videos = await listVideos(twitchId, cfg);
    } catch (error) {
      result.note = `TWITCH_LOOKUP_FAILED: ${error instanceof Error ? error.message : String(error)}`;
      continue;
    }

    const vod = videos.find((video) => video.stream_id && String(video.stream_id) === streamId) ?? null;
    if (!vod) {
      // Twitch publishes the archive VOD a short time after the stream ends.
      result.note = 'VOD_NOT_READY';
      continue;
    }

    const streamStartedMs = isoMs(row[`${side}_stream_started_at`]);
    const matchStartedMs = isoMs(row.match_started_at);
    const disconnectedMs = isoMs(row[`${side}_disconnected_at`]);
    const matchEndedMs = isoMs(row.match_ended_at);

    let startTimestamp: string | null = null;
    let endTimestamp: string | null = null;
    if (streamStartedMs !== null) {
      const startRef = matchStartedMs ?? streamStartedMs;
      // Match start minus a 30-second buffer, never below 0.
      const rawStart = Math.max(0, Math.floor((startRef - streamStartedMs) / 1000) - 30);
      const endRef = disconnectedMs ?? matchEndedMs ?? nowMs();
      const rawEnd = Math.max(0, Math.floor((endRef - streamStartedMs) / 1000));

      const vodSeconds = parseTwitchDuration(vod.duration);
      let startSeconds = rawStart;
      let endSeconds = Math.max(rawStart, rawEnd);
      if (vodSeconds > 0) {
        startSeconds = Math.min(startSeconds, vodSeconds);
        endSeconds = Math.min(Math.max(endSeconds, startSeconds), vodSeconds);
      }
      startTimestamp = formatTwitchOffset(startSeconds);
      endTimestamp = formatTwitchOffset(endSeconds);
    } else {
      result.note = 'STREAM_START_UNKNOWN';
    }

    let hasMutedAudio: boolean | null = null;
    try {
      const detail = await getVideo(vod.id, cfg);
      if (detail) hasMutedAudio = Array.isArray(detail.muted_segments) && detail.muted_segments.length > 0;
    } catch {
      hasMutedAudio = null;
    }

    const vodUrl = str(vod.url);
    result.vod_url = vodUrl;
    result.vod_duration = str(vod.duration);
    result.start_timestamp = startTimestamp;
    result.end_timestamp = endTimestamp;
    result.has_muted_audio = hasMutedAudio;
    if (vodUrl && startTimestamp) {
      const startSeconds = parseTwitchDuration(startTimestamp);
      result.start_url = twitchVodTimestampUrl(vodUrl, startSeconds);
    }
    if (vodUrl && endTimestamp) {
      const endSeconds = parseTwitchDuration(endTimestamp);
      result.end_url = twitchVodTimestampUrl(vodUrl, endSeconds);
    }

    patch[`${side}_vod_url`] = vodUrl;
    patch[`${side}_vod_start_timestamp`] = startTimestamp;
    patch[`${side}_vod_end_timestamp`] = endTimestamp;
    patch[`${side}_vod_duration`] = str(vod.duration);
    patch[`${side}_has_muted_audio`] = hasMutedAudio;
  }

  if (Object.keys(patch).length > 0) {
    const { error: updateError } = await supabase.from('matches').update(patch).eq('id', matchId);
    if (updateError) throw new Error(`VOD_SAVE_FAILED: ${updateError.message}`);
  }

  return { ok: true, match_id: matchId, p1: results.p1, p2: results.p2 };
}

function emptyResult(side: Side): SideVodResult {
  return {
    side,
    twitch_user_id: null,
    stream_id: null,
    vod_url: null,
    start_url: null,
    end_url: null,
    start_timestamp: null,
    end_timestamp: null,
    vod_duration: null,
    has_muted_audio: null,
    note: null,
  };
}

